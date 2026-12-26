import http from 'node:http';
import https from 'node:https';

const MAX_REDIRECTS = 10;
const USER_AGENT = 'Mozilla/5.0 (compatible; DownloadManager/1.0)';

export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(`server answered HTTP ${status}`);
  }
}

/** Makes HTTP requests that always leave through one adapter's local IP. */
export class BoundClient {
  private readonly httpAgent = new http.Agent({ keepAlive: true });
  private readonly httpsAgent = new https.Agent({ keepAlive: true });

  constructor(readonly localAddress: string) {}

  /** GET that follows redirects. Resolves once response headers arrive. */
  async get(
    url: string,
    range: string | undefined,
    signal: AbortSignal,
  ): Promise<{ res: http.IncomingMessage; finalUrl: string }> {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await this.request(current, range, signal);
      const location = res.headers.location;
      if ([301, 302, 303, 307, 308].includes(res.statusCode ?? 0) && location) {
        res.on('error', () => {});
        res.resume();
        current = new URL(location, current).href;
        continue;
      }
      return { res, finalUrl: current };
    }
    throw new Error('too many redirects');
  }

  private request(url: string, range: string | undefined, signal: AbortSignal): Promise<http.IncomingMessage> {
    const target = new URL(url);
    const secure = target.protocol === 'https:';
    if (!secure && target.protocol !== 'http:') {
      return Promise.reject(new Error(`unsupported protocol ${target.protocol}`));
    }
    return new Promise((resolve, reject) => {
      const headers: http.OutgoingHttpHeaders = {
        'user-agent': USER_AGENT,
        accept: '*/*',
        // Compressed responses would make byte offsets meaningless.
        'accept-encoding': 'identity',
      };
      if (range) headers.range = range;
      const req = (secure ? https : http).request(
        target,
        {
          agent: secure ? this.httpsAgent : this.httpAgent,
          localAddress: this.localAddress,
          family: 4, // must match the IPv4 local address
          headers,
          signal,
        },
        resolve,
      );
      req.on('error', reject);
      req.end();
    });
  }

  close(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }
}

/** Aborts when `touch` has not been called for `ms`. */
export class Watchdog {
  private readonly controller = new AbortController();
  private readonly timer: NodeJS.Timeout;

  constructor(ms: number) {
    this.timer = setTimeout(() => this.abort(new Error(`no data for ${ms / 1000}s`)), ms);
  }
  get signal(): AbortSignal {
    return this.controller.signal;
  }
  touch(): void {
    this.timer.refresh();
  }
  abort(reason: Error): void {
    clearTimeout(this.timer);
    this.controller.abort(reason);
  }
  stop(): void {
    clearTimeout(this.timer);
  }
  /** Node reports aborts as a generic AbortError; this returns the real cause. */
  explain(error: unknown): Error {
    if (this.signal.aborted) return this.signal.reason as Error;
    return error instanceof Error ? error : new Error(String(error));
  }
}

export interface RemoteFile {
  finalUrl: string;
  size: number | undefined;
  ranges: boolean;
  /** Identifies the file version, so two networks never mix different files. */
  version: string | undefined;
  disposition: string | undefined;
  webPage: boolean;
}

export function versionOf(headers: http.IncomingHttpHeaders): string | undefined {
  return headers.etag?.replace(/^W\//, '') ?? headers['last-modified'];
}

export function parseContentRange(value: string | undefined): { start: number; end: number; total: number } | undefined {
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(value ?? '');
  return m ? { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) } : undefined;
}

export function statusError(res: http.IncomingMessage): HttpStatusError {
  const seconds = Number(res.headers['retry-after']);
  return new HttpStatusError(res.statusCode ?? 0, Number.isFinite(seconds) ? seconds * 1000 : undefined);
}

/** Asks for a single byte to learn the size and whether ranges work. */
export async function probe(client: BoundClient, url: string, timeoutMs = 15_000): Promise<RemoteFile> {
  const dog = new Watchdog(timeoutMs);
  try {
    const { res, finalUrl } = await client.get(url, 'bytes=0-0', dog.signal);
    res.on('error', () => {});
    const common = {
      finalUrl,
      version: versionOf(res.headers),
      disposition: res.headers['content-disposition'],
      webPage: /^text\/html/i.test(res.headers['content-type'] ?? '') && !res.headers['content-disposition'],
    };
    const range = parseContentRange(res.headers['content-range']);
    if (res.statusCode === 206 && range) {
      res.resume();
      return { ...common, size: range.total, ranges: true };
    }
    res.destroy();
    if (res.statusCode === 200) {
      const length = res.headers['content-length'];
      return { ...common, size: length === undefined ? undefined : Number(length), ranges: false };
    }
    // An empty file has no byte 0; some servers also reject any range.
    if (res.statusCode === 206 || res.statusCode === 416) return { ...common, size: undefined, ranges: false };
    throw statusError(res);
  } catch (error) {
    throw dog.explain(error);
  } finally {
    dog.stop();
  }
}
