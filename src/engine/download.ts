import { setMaxListeners } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Network } from './adapters.js';
import { pickFilename, uniquePath } from './filename.js';
import {
  BoundClient,
  HttpStatusError,
  parseContentRange,
  probe,
  statusError,
  versionOf,
  Watchdog,
  type RemoteFile,
} from './http.js';
import { SpeedMeter } from './speed-meter.js';

const MB = 1024 * 1024;

export type NetworkSetting = Network & {
  /** Defaults to true. */
  enabled?: boolean;
  /** Bytes per second. 0 or missing means no limit. */
  limit?: number;
};

export interface DownloadOptions {
  url: string;
  directory: string;
  networks: NetworkSetting[];
  connectionsPerNetwork?: number;
  minChunk?: number;
  maxChunk?: number;
  /** Drop a connection that delivers nothing for this long. */
  stallTimeoutMs?: number;
  /** Give up when no network delivers anything for this long. */
  giveUpAfterMs?: number;
}

export interface NetworkSnapshot {
  name: string;
  address: string;
  status: 'active' | 'retrying' | 'failed' | 'off' | 'offline';
  speed: number;
  /** Bytes received, including any duplicated by slow-chunk rescue. */
  bytes: number;
  connections: number;
  error?: string;
}

export interface DownloadSnapshot {
  file: string;
  size: number | undefined;
  done: number;
  speed: number;
  etaSeconds: number | undefined;
  /** Slow chunks that were started again on another connection. */
  rescued: number;
  /** The link led to a web page rather than a file. */
  webPage: boolean;
  networks: NetworkSnapshot[];
}

/** Errors that no retry or other network can fix, such as a full disk. */
class FatalError extends Error {}

/** One connection fetching a chunk. A slow chunk can have two of these racing. */
interface Attempt {
  link: Link;
  pos: number;
  readonly dog: Watchdog;
  readonly meter: SpeedMeter;
  readonly startedAt: number;
}

interface Chunk {
  readonly end: number;
  /** Everything before this offset is on disk. */
  done: number;
  readonly attempts: Set<Attempt>;
}

/** One network's state within this download. */
class Link {
  readonly client: BoundClient;
  readonly meter = new SpeedMeter();
  bytes = 0;
  connections = 0;
  /** Typical speed of one connection, used to size chunks. */
  connectionSpeed = 0;
  /** The file was checked on this network and matches the others. */
  ready = false;
  /** The adapter disappeared. This object is never used again. */
  removed = false;
  enabled: boolean;
  limit: number;
  failed = false;
  retrying = false;
  error: string | undefined;
  /** URL to start from; redirects are followed separately on each network. */
  baseUrl = '';
  /** Where the redirects led. */
  currentUrl = '';

  /** The first check of the file, started before the download begins. */
  firstProbe: Promise<RemoteFile> | undefined;
  private nextSendAt = 0;

  constructor(readonly network: NetworkSetting) {
    this.client = new BoundClient(network.address);
    this.enabled = network.enabled ?? true;
    this.limit = network.limit ?? 0;
  }

  get active(): boolean {
    return this.ready && this.enabled && !this.failed && !this.removed;
  }

  /** Waits as needed so all connections together stay under the limit. */
  async throttle(bytes: number, signal: AbortSignal): Promise<void> {
    if (this.limit <= 0) return;
    const now = performance.now();
    this.nextSendAt = Math.max(this.nextSendAt, now - 100) + (bytes / this.limit) * 1000;
    const wait = this.nextSendAt - now;
    if (wait > 0) await delay(wait, undefined, { signal });
  }

  fail(error: unknown): void {
    this.failed = true;
    this.error = error instanceof Error ? error.message : String(error);
  }
}

function statusOf(link: Link): NetworkSnapshot['status'] {
  if (link.removed) return 'offline';
  if (!link.enabled) return 'off';
  if (link.failed) return 'failed';
  return link.retrying && link.connections === 0 ? 'retrying' : 'active';
}

export class Download {
  private links: Link[];
  private readonly meter = new SpeedMeter();
  private readonly connectionsPerNetwork: number;
  private readonly minChunk: number;
  private readonly maxChunk: number;
  private readonly stallTimeoutMs: number;
  private readonly giveUpAfterMs: number;

  /** Aborted when the download finishes, fails or is cancelled. */
  private readonly stop = new AbortController();
  private failure: Error | undefined;
  /** Unassigned byte ranges, lowest offset first. */
  private free: { start: number; end: number }[] = [];
  private readonly inFlight = new Set<Chunk>();
  private readonly workers = new Set<Promise<void>>();
  private whole: { link: Link; dog: Watchdog } | undefined;
  private reference: RemoteFile | undefined;
  private file: FileHandle | undefined;
  private target = '';
  private size: number | undefined;
  private done = 0;
  private rescued = 0;
  private lastProgress = 0;

  constructor(private readonly options: DownloadOptions) {
    this.links = options.networks.map((n) => new Link(n));
    this.connectionsPerNetwork = options.connectionsPerNetwork ?? 4;
    this.minChunk = options.minChunk ?? MB;
    this.maxChunk = options.maxChunk ?? 32 * MB;
    this.stallTimeoutMs = options.stallTimeoutMs ?? 15_000;
    this.giveUpAfterMs = options.giveUpAfterMs ?? 60_000;
    setMaxListeners(0, this.stop.signal);
  }

  /** Runs the download. Resolves with the path of the finished file. */
  async run(): Promise<string> {
    try {
      const remote = await this.findFile();

      await mkdir(this.options.directory, { recursive: true });
      const name = pickFilename(remote.disposition, remote.finalUrl);
      this.target = uniquePath(this.options.directory, name);
      const partPath = `${this.target}.part`;
      this.file = await open(partPath, 'wx');
      this.lastProgress = performance.now();
      const monitor = setInterval(() => this.checkProgress(), 1000);
      try {
        for (const link of this.links) void this.join(link);
        if (remote.ranges && remote.size) await this.downloadChunks(remote.size);
        else await this.downloadWhole();
        this.throwIfFailed();
        await this.file.close();
        // Another program may have created the name while we were downloading.
        if (existsSync(this.target)) this.target = uniquePath(this.options.directory, name);
        await rename(partPath, this.target);
        return this.target;
      } catch (error) {
        await this.file.close().catch(() => {});
        await rm(partPath, { force: true });
        throw error;
      } finally {
        clearInterval(monitor);
      }
    } finally {
      this.stop.abort();
      for (const link of this.links) link.client.close();
    }
  }

  cancel(): void {
    this.abortWith(new Error('cancelled'));
  }

  /**
   * Applies the current adapters, switches and limits while downloading.
   * New adapters join in; missing ones are dropped and their work reassigned.
   */
  updateNetworks(settings: NetworkSetting[]): void {
    const same = (l: Link, n: Network) => l.network.name === n.name && l.network.address === n.address;
    for (const link of this.links) {
      if (!link.removed && !settings.some((n) => same(link, n))) this.remove(link);
    }
    for (const setting of settings) {
      const enabled = setting.enabled ?? true;
      const link = this.links.find((l) => !l.removed && same(l, setting));
      // Switching a failed network off and on again gives it a fresh start.
      if (link && !(link.failed && enabled && !link.enabled)) {
        link.limit = setting.limit ?? 0;
        if (link.enabled && !enabled) this.abortLink(link, 'network switched off');
        link.enabled = enabled;
        continue;
      }
      if (link) this.remove(link);
      const fresh = new Link(setting);
      const old = this.links.findIndex((l) => l.removed && l.network.name === setting.name);
      if (old >= 0) {
        fresh.bytes = this.links[old]!.bytes;
        this.links[old] = fresh;
      } else {
        this.links.push(fresh);
      }
      if (this.file) void this.join(fresh);
    }
  }

  snapshot(): DownloadSnapshot {
    const speed = this.meter.speed;
    return {
      file: path.basename(this.target),
      size: this.size,
      done: this.done,
      speed,
      etaSeconds: this.size !== undefined && speed > 0 ? (this.size - this.done) / speed : undefined,
      rescued: this.rescued,
      webPage: this.reference?.webPage ?? false,
      networks: this.links.map((l) => ({
        name: l.network.name,
        address: l.network.address,
        status: statusOf(l),
        speed: l.meter.speed,
        bytes: l.bytes,
        connections: l.connections,
        error: l.error,
      })),
    };
  }

  // ---- Setup ----

  /** Looks the file up on every network and picks the answer the others must match. */
  private async findFile(): Promise<RemoteFile> {
    const links = this.links.filter((l) => l.enabled);
    const found = new Map<Link, RemoteFile>();
    const probes = links.map(async (link) => {
      link.firstProbe = probe(link.client, this.options.url);
      try {
        found.set(link, await link.firstProbe);
      } catch (error) {
        link.error = (error as Error).message;
        throw error;
      }
    });
    const all = Promise.allSettled(probes);
    const stopped = new Promise<void>((resolve) => {
      this.stop.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    try {
      await Promise.race([Promise.any(probes), stopped]);
    } catch {
      throw this.allFailed();
    }
    // Slow networks get a moment to answer, but must not hold up the start.
    await Promise.race([all, this.sleep(1500)]);
    this.throwIfFailed();

    const answers = links.map((l) => found.get(l)).filter((r) => r !== undefined);
    this.reference = (answers.find((r) => r.ranges) ?? answers[0])!;
    this.size = this.reference.size;
    return this.reference;
  }

  /** Confirms a network sees the same file, then puts it to work. */
  private async join(link: Link): Promise<void> {
    const reference = this.reference!;
    const matches = (r: RemoteFile) =>
      r.ranges === reference.ranges && r.size === reference.size && r.version === reference.version;

    for (let tries = 1; !this.stop.signal.aborted && !link.failed && !link.removed; ) {
      if (!link.enabled) {
        await this.sleep(200);
        continue;
      }
      try {
        const first = link.firstProbe;
        link.firstProbe = undefined;
        link.baseUrl = this.options.url;
        let remote = await (first ?? probe(link.client, link.baseUrl));
        if (!matches(remote)) {
          // A redirect may have picked another mirror for this network, so try the same one.
          link.baseUrl = reference.finalUrl;
          remote = await probe(link.client, link.baseUrl);
          if (!matches(remote)) {
            return this.failLink(link, new Error('server sends a different file on this network'));
          }
        }
        if (link.removed || this.stop.signal.aborted) return;
        link.currentUrl = remote.finalUrl;
        link.ready = true;
        link.retrying = false;
        link.error = undefined;
        if (reference.ranges && reference.size) this.startWorkers(link);
        return;
      } catch (cause) {
        const error = cause as Error;
        link.error = error.message;
        link.retrying = true;
        if (error instanceof HttpStatusError && tries >= 3) return this.failLink(link, error);
        await this.sleep(Math.min(10_000, 500 * 2 ** tries++));
      }
    }
  }

  private failLink(link: Link, error: Error): void {
    link.fail(error);
    this.abortLink(link, error.message);
    const candidates = this.links.filter((l) => l.enabled && !l.removed);
    if (candidates.every((l) => l.failed)) this.abortWith(this.allFailed());
  }

  private remove(link: Link): void {
    link.removed = true;
    this.abortLink(link, 'network disconnected');
    link.client.close();
  }

  private abortLink(link: Link, reason: string): void {
    for (const chunk of this.inFlight) {
      for (const attempt of chunk.attempts) {
        if (attempt.link === link) attempt.dog.abort(new Error(reason));
      }
    }
    if (this.whole?.link === link) this.whole.dog.abort(new Error(reason));
  }

  private checkProgress(): void {
    // Waiting is fine while the user has every network off or unplugged.
    if (!this.links.some((l) => l.enabled && !l.removed)) this.lastProgress = performance.now();
    if (performance.now() - this.lastProgress > this.giveUpAfterMs) {
      this.abortWith(new Error(`no network delivered data for ${this.giveUpAfterMs / 1000}s`));
    }
  }

  // ---- Chunked download ----

  private async downloadChunks(size: number): Promise<void> {
    this.free = [{ start: 0, end: size }];
    if (!this.stop.signal.aborted) {
      await new Promise<void>((resolve) => {
        this.stop.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    // Every write must be finished before the file is closed.
    await Promise.all(this.workers);
  }

  private startWorkers(link: Link): void {
    for (let i = 0; i < this.connectionsPerNetwork; i++) {
      const worker = this.worker(link).catch((error: Error) => this.abortWith(error));
      this.workers.add(worker);
      void worker.then(() => this.workers.delete(worker));
    }
  }

  /** One connection slot. Faster networks come back for work more often. */
  private async worker(link: Link): Promise<void> {
    let failures = 0;
    while (!this.stop.signal.aborted && !link.failed && !link.removed) {
      if (!link.enabled) {
        await this.sleep(200);
        continue;
      }
      const chunk = this.takeChunk(link) ?? this.findSlowChunk(link);
      if (!chunk) {
        await this.sleep(200);
        continue;
      }
      const before = link.bytes;
      try {
        await this.fetchChunk(link, chunk);
        failures = 0;
        link.retrying = false;
      } catch (cause) {
        if (this.stop.signal.aborted) return;
        if (chunk.done >= chunk.end) continue; // lost the race: the chunk is finished anyway
        if (cause instanceof FatalError) return this.abortWith(cause);
        if (!link.enabled || link.removed) continue; // not the network's fault

        const error = cause instanceof Error ? cause : new Error(String(cause));
        failures = link.bytes > before ? 1 : failures + 1;
        link.error = error.message;
        link.retrying = true;

        let wait = Math.min(10_000, 250 * 2 ** failures);
        if (error instanceof HttpStatusError) {
          if ([401, 403, 404, 410].includes(error.status)) {
            // Redirected links expire, so go back to the original one.
            link.currentUrl = link.baseUrl;
            if (failures >= 3) this.failLink(link, error);
          }
          wait = Math.max(wait, Math.min(30_000, error.retryAfterMs ?? 0));
        }
        if (!link.failed) await this.sleep(wait);
      }
    }
  }

  /** Reserves the next piece, sized so that it takes this network about 4 seconds. */
  private takeChunk(link: Link): Chunk | undefined {
    const range = this.free[0];
    if (!range) return undefined;

    const freeBytes = this.free.reduce((sum, r) => sum + r.end - r.start, 0);
    const workers = this.links.filter((l) => l.active).length * this.connectionsPerNetwork;
    // Pieces shrink towards the end so all networks finish at about the same time.
    const fairShare = Math.ceil(freeBytes / (workers * 2));
    const wanted = Math.min(link.connectionSpeed * 4, this.maxChunk, fairShare);
    const length = Math.min(range.end - range.start, Math.floor(Math.max(wanted, this.minChunk)));

    const chunk: Chunk = { done: range.start, end: range.start + length, attempts: new Set() };
    range.start += length;
    if (range.start >= range.end) this.free.shift();
    this.inFlight.add(chunk);
    return chunk;
  }

  /** With nothing left to hand out, finds the chunk this network could finish much sooner. */
  private findSlowChunk(link: Link): Chunk | undefined {
    if (link.connectionSpeed <= 0) return undefined;
    let best: Chunk | undefined;
    let bestSaving = 0;
    for (const chunk of this.inFlight) {
      const [attempt] = chunk.attempts;
      if (!attempt || chunk.attempts.size > 1) continue;
      if (performance.now() - attempt.startedAt < 1000) continue;
      const left = chunk.end - chunk.done;
      const currentEta = left / Math.max(attempt.meter.speed, 1);
      const ourEta = left / link.connectionSpeed + 0.3;
      if (currentEta > ourEta * 1.5 && currentEta - ourEta > bestSaving) {
        best = chunk;
        bestSaving = currentEta - ourEta;
      }
    }
    if (best) this.rescued++;
    return best;
  }

  /** Downloads what is left of a chunk. Several attempts may race on one chunk. */
  private async fetchChunk(link: Link, chunk: Chunk): Promise<void> {
    const attempt: Attempt = {
      link,
      pos: chunk.done,
      dog: new Watchdog(this.stallTimeoutMs),
      meter: new SpeedMeter(),
      startedAt: performance.now(),
    };
    const { dog } = attempt;
    const from = attempt.pos;
    chunk.attempts.add(attempt);
    link.connections++;
    try {
      const { res, finalUrl } = await link.client.get(link.currentUrl, `bytes=${from}-${chunk.end - 1}`, dog.signal);
      const range = parseContentRange(res.headers['content-range']);
      const valid =
        res.statusCode === 206 &&
        range?.start === from &&
        range.end === chunk.end - 1 &&
        range.total === this.size &&
        versionOf(res.headers) === this.reference?.version;
      if (!valid) {
        res.on('error', () => {});
        res.destroy();
        throw res.statusCode === 206 || res.statusCode === 200
          ? new Error('server sent a different range or file version')
          : statusError(res);
      }
      link.currentUrl = finalUrl;

      for await (const data of res as AsyncIterable<Buffer>) {
        dog.touch();
        if (attempt.pos + data.length > chunk.end) throw new Error('server sent too much data');
        await link.throttle(data.length, dog.signal);
        dog.touch();
        await this.write(data, attempt.pos);
        attempt.pos += data.length;
        attempt.meter.add(data.length);
        link.bytes += data.length;
        link.meter.add(data.length);
        link.retrying = false;
        link.error = undefined;
        if (attempt.pos > chunk.done) {
          // Only new bytes count, so racing attempts never inflate progress.
          this.addProgress(attempt.pos - chunk.done);
          chunk.done = attempt.pos;
        }
      }
      if (chunk.done < chunk.end) throw new Error('connection closed early');
    } catch (error) {
      throw error instanceof FatalError ? error : dog.explain(error);
    } finally {
      dog.stop();
      link.connections--;
      chunk.attempts.delete(attempt);
      this.updateConnectionSpeed(attempt, from);
      this.settle(chunk);
    }
  }

  /** After an attempt ends: stop the losers, or put unfinished bytes back. */
  private settle(chunk: Chunk): void {
    if (chunk.done >= chunk.end) {
      for (const other of chunk.attempts) other.dog.abort(new Error('chunk finished elsewhere'));
      this.inFlight.delete(chunk);
      if (this.done === this.size) this.stop.abort();
    } else if (chunk.attempts.size === 0) {
      this.inFlight.delete(chunk);
      this.free.push({ start: chunk.done, end: chunk.end });
      this.free.sort((a, b) => a.start - b.start);
    }
  }

  private updateConnectionSpeed(attempt: Attempt, from: number): void {
    const bytes = attempt.pos - from;
    const seconds = (performance.now() - attempt.startedAt) / 1000;
    if (bytes < 64 * 1024 || seconds <= 0) return;
    const speed = bytes / seconds;
    const { link } = attempt;
    link.connectionSpeed = link.connectionSpeed ? link.connectionSpeed * 0.6 + speed * 0.4 : speed;
  }

  // ---- Fallback for servers without Range support ----

  /** One plain connection. A failure means starting over, on another network if possible. */
  private async downloadWhole(): Promise<void> {
    const tries = new Map<Link, number>();
    for (;;) {
      this.throwIfFailed();
      const link = this.links
        .filter((l) => l.active)
        .sort((a, b) => (tries.get(a) ?? 0) - (tries.get(b) ?? 0))[0];
      if (!link) {
        await this.sleep(200);
        continue;
      }
      const dog = new Watchdog(this.stallTimeoutMs);
      this.whole = { link, dog };
      this.done = 0;
      link.connections = 1;
      try {
        await this.file!.truncate(0);
        const { res } = await link.client.get(link.baseUrl, undefined, dog.signal);
        if (res.statusCode !== 200) {
          res.on('error', () => {});
          res.destroy();
          throw statusError(res);
        }
        const length = res.headers['content-length'];
        this.size = length === undefined ? undefined : Number(length);
        for await (const data of res as AsyncIterable<Buffer>) {
          dog.touch();
          await link.throttle(data.length, dog.signal);
          dog.touch();
          await this.write(data, this.done);
          link.bytes += data.length;
          link.meter.add(data.length);
          this.addProgress(data.length);
        }
        if (this.size !== undefined && this.done !== this.size) throw new Error('connection closed early');
        this.size = this.done;
        return;
      } catch (cause) {
        this.throwIfFailed();
        if (cause instanceof FatalError) throw cause;
        if (!link.enabled || link.removed) continue;
        const error = dog.explain(cause);
        const count = (tries.get(link) ?? 0) + 1;
        tries.set(link, count);
        link.error = error.message;
        if (count >= 3) this.failLink(link, error);
        else await this.sleep(500 * count);
      } finally {
        dog.stop();
        link.connections = 0;
        this.whole = undefined;
      }
    }
  }

  // ---- Helpers ----

  private async write(data: Buffer, position: number): Promise<void> {
    try {
      let offset = 0;
      while (offset < data.length) {
        const { bytesWritten } = await this.file!.write(data, offset, data.length - offset, position + offset);
        offset += bytesWritten;
      }
    } catch (error) {
      throw new FatalError(`cannot write to disk: ${(error as Error).message}`);
    }
  }

  private addProgress(bytes: number): void {
    this.done += bytes;
    this.meter.add(bytes);
    this.lastProgress = performance.now();
  }

  private abortWith(error: Error): void {
    this.failure ??= error;
    this.stop.abort();
    for (const chunk of this.inFlight) {
      for (const attempt of chunk.attempts) attempt.dog.abort(error);
    }
    this.whole?.dog.abort(error);
  }

  private throwIfFailed(): void {
    if (this.failure) throw this.failure;
  }

  private allFailed(): Error {
    const reasons = this.links.filter((l) => l.enabled && !l.removed).map((l) => `${l.network.name}: ${l.error ?? 'unknown error'}`);
    return new Error(`no network could download the file (${reasons.join('; ')})`);
  }

  private async sleep(ms: number): Promise<void> {
    await delay(ms, undefined, { signal: this.stop.signal }).catch(() => {});
  }
}
