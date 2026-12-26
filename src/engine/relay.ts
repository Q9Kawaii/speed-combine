import dns from 'node:dns';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { NetworkSetting } from './download.js';
import { SpeedMeter } from './speed-meter.js';

const CONNECT_TIMEOUT = 6000;
/** A site keeps one network until it has this many connections open at once. */
const STICKY_CONNECTIONS = 3;

/**
 * Hosts that must not go through the relay. Windows blocks Store apps from
 * reaching a relay on the same PC, so the Store connects directly.
 */
const DIRECT_DOMAINS = [
  'microsoft.com',
  'windows.com',
  'windowsupdate.com',
  'live.com',
  'msftconnecttest.com',
  'msftncsi.com',
];

/** The same rules in the form Windows uses for its fixed proxy setting. */
export const BYPASS_LIST = [
  '<local>',
  'localhost',
  '127.*',
  '10.*',
  '192.168.*',
  '169.254.*',
  ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*`),
  ...DIRECT_DOMAINS.map((d) => `*.${d}`),
].join(';');

function pacScript(port: number): string {
  return `function FindProxyForURL(url, host) {
  host = host.toLowerCase();
  if (isPlainHostName(host) || host.indexOf(':') >= 0) return 'DIRECT';
  if (/^(127|10|169\\.254|192\\.168|172\\.(1[6-9]|2[0-9]|3[01]))\\.[0-9.]+$/.test(host)) return 'DIRECT';
  var direct = ${JSON.stringify(DIRECT_DOMAINS)};
  for (var i = 0; i < direct.length; i++) {
    if (host === direct[i] || dnsDomainIs(host, '.' + direct[i])) return 'DIRECT';
  }
  return 'PROXY 127.0.0.1:${port}; DIRECT';
}
`;
}

function isPrivate(ip: string): boolean {
  return /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(ip);
}

/** "cdn.shop.example.co.uk" and "example.co.uk" count as the same site. */
export function siteOf(host: string): string {
  if (net.isIP(host)) return host;
  const parts = host.toLowerCase().split('.');
  const take = parts.length > 2 && parts.at(-1)!.length === 2 && parts.at(-2)!.length <= 3 ? 3 : 2;
  return parts.slice(-take).join('.');
}

/** One network the relay can send connections through. */
class Path {
  readonly meter = new SpeedMeter();
  readonly agent = new http.Agent({ keepAlive: true, timeout: 30_000 });
  readonly sockets = new Set<{ destroy(): unknown }>();
  bytes = 0;
  /** Best speed seen lately; decides how many connections this network gets. */
  capacity = 0;
  /** Requests and tunnels in use now. */
  active = 0;
  /** Not used before this time, after failing where another network worked. */
  restUntil = 0;
  private nextSendAt = 0;

  constructor(public network: NetworkSetting) {}

  get resting(): boolean {
    return performance.now() < this.restUntil;
  }

  /** Counts bytes and returns how long to pause to respect the limit. */
  count(bytes: number): number {
    this.bytes += bytes;
    this.meter.add(bytes);
    const limit = this.network.limit ?? 0;
    if (limit <= 0) return 0;
    const now = performance.now();
    this.nextSendAt = Math.max(this.nextSendAt, now - 100) + (bytes / limit) * 1000;
    return this.nextSendAt - now;
  }

  close(): void {
    this.agent.destroy();
    for (const socket of this.sockets) socket.destroy();
  }
}

export interface RelaySnapshot {
  connections: number;
  /** Steam game files came through within the last few seconds. */
  steam: boolean;
  networks: { name: string; speed: number; bytes: number; connections: number; resting: boolean }[];
}

/**
 * A proxy on this PC. Windows points apps at it, and every connection an app
 * opens is sent out through one of the networks, balanced by speed.
 */
export class Relay {
  private paths: Path[] = [];
  private readonly server = http.createServer((req, res) => void this.forward(req, res));
  private readonly clients = new Set<Duplex>();
  private readonly sites = new Map<string, { path: Path; open: number }>();
  private readonly dnsCache = new Map<string, { at: number; address: Promise<string> }>();
  private timer: NodeJS.Timeout | undefined;
  private steamAt = -Infinity;

  constructor(networks: NetworkSetting[]) {
    this.updateNetworks(networks);
    this.server.on('connect', (req, socket, head) => void this.tunnel(req, socket, head));
    this.server.on('connection', (socket) => {
      this.clients.add(socket);
      socket.on('close', () => this.clients.delete(socket));
    });
    this.server.on('clientError', (_error, socket) => socket.destroy());
    this.server.requestTimeout = 0; // long uploads are fine
  }

  /** Listens on this PC only. Resolves with the port. */
  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.timer = setInterval(() => {
      for (const p of this.paths) p.capacity = Math.max(p.meter.speed, p.capacity * 0.99);
    }, 1000);
    return (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    for (const path of this.paths) path.close();
    for (const client of this.clients) client.destroy();
    await closed;
  }

  updateNetworks(settings: NetworkSetting[]): void {
    const wanted = settings.filter((n) => n.enabled ?? true);
    this.paths = this.paths.filter((path) => {
      const now = wanted.find((n) => n.name === path.network.name && n.address === path.network.address);
      if (now) path.network = now;
      else path.close(); // apps reconnect by themselves, on another network
      return !!now;
    });
    for (const n of wanted) {
      if (!this.paths.some((p) => p.network.name === n.name)) this.paths.push(new Path(n));
    }
  }

  snapshot(): RelaySnapshot {
    return {
      connections: this.paths.reduce((sum, p) => sum + p.active, 0),
      steam: performance.now() - this.steamAt < 5000,
      networks: this.paths.map((p) => ({
        name: p.network.name,
        speed: p.meter.speed,
        bytes: p.bytes,
        connections: p.active,
        resting: p.resting,
      })),
    };
  }

  // ---- Choosing a network ----

  /** Networks to try, best first. */
  private order(site: string | undefined): Path[] {
    const best = Math.max(...this.paths.map((p) => p.capacity), 1);
    const load = (p: Path) => {
      // An unmeasured network is assumed fast, so that it gets measured.
      const weight = p.capacity ? Math.max(p.capacity / best, 0.1) : 1;
      return (p.active + 1) / weight + (p.resting ? 1000 : 0);
    };
    const paths = this.paths.toSorted((a, b) => load(a) - load(b));
    // Logins can break when a site sees the address change, so ordinary
    // browsing stays on one network. Heavy use of a site is spread out.
    const entry = site === undefined ? undefined : this.sites.get(site);
    if (entry && entry.open < STICKY_CONNECTIONS && paths.includes(entry.path) && !entry.path.resting) {
      return [entry.path, ...paths.filter((p) => p !== entry.path)];
    }
    return paths;
  }

  /** Marks a network as bad only if the same place worked through another one. */
  private restFailed(failed: Path[]): void {
    for (const path of failed) path.restUntil = performance.now() + 10_000;
  }

  private resolve(host: string): Promise<string> {
    if (net.isIP(host)) return Promise.resolve(host);
    const cached = this.dnsCache.get(host);
    if (cached && performance.now() - cached.at < 60_000) return cached.address;
    const address = dns.promises.lookup(host, { family: 4 }).then((r) => r.address);
    if (this.dnsCache.size > 2000) this.dnsCache.clear();
    this.dnsCache.set(host, { at: performance.now(), address });
    address.catch(() => this.dnsCache.delete(host));
    return address;
  }

  /** Printers, routers and the like, which only one network can reach. */
  private isLocal(address: string): boolean {
    // Tests use loopback addresses as networks.
    if (address.startsWith('127.') && this.paths.some((p) => p.network.address.startsWith('127.'))) return false;
    return isPrivate(address);
  }

  private noteHost(host: string): void {
    if (/(^|\.)(steamcontent\.com|steampipe\.[\w.]+|steamstatic\.com)$/i.test(host)) this.steamAt = performance.now();
  }

  // ---- Encrypted traffic: apps ask for a tunnel ----

  private async tunnel(req: http.IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    client.on('error', () => client.destroy());
    const target = URL.parse(`http://${req.url}`);
    if (!target?.hostname) return void client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    const host = target.hostname.replace(/^\[|\]$/g, '');
    // URL drops ":80" because it is the default for http.
    const port = Number(target.port || 80);
    const site = siteOf(host);

    let opened: { socket: net.Socket; path?: Path };
    try {
      opened = await this.open(host, port, site);
    } catch {
      return void client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    }
    const { socket, path } = opened;
    if (client.destroyed || (path && !this.paths.includes(path))) {
      socket.destroy();
      client.destroy();
      return;
    }

    const entry = this.sites.get(site) ?? { path: path!, open: 0 };
    if (path) {
      if (entry.open === 0) entry.path = path;
      entry.open++;
      this.sites.set(site, entry);
      if (this.sites.size > 2000) {
        for (const [key, value] of this.sites) if (value.open === 0) this.sites.delete(key);
      }
      path.active++;
      path.sockets.add(socket);
    }
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      client.destroy();
      if (!path) return;
      path.active--;
      path.sockets.delete(socket);
      entry.open--;
    });
    client.on('close', () => socket.destroy());

    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) socket.write(head);
    client.pipe(socket);
    this.copy(socket, client, path, host);
  }

  /** Opens a connection, moving on to the next network if one does not work. */
  private async open(host: string, port: number, site: string): Promise<{ socket: net.Socket; path?: Path }> {
    let address: string | undefined;
    try {
      address = await this.resolve(host);
    } catch {
      // Possibly IPv6 only. Windows can still pick a route itself.
    }
    if (!address || net.isIPv6(address) || this.isLocal(address)) {
      return { socket: await connect({ host: address ?? host, port }) };
    }
    const failed: Path[] = [];
    let last: unknown = new Error('no network');
    for (const path of this.order(site)) {
      try {
        const socket = await connect({ host: address, port, localAddress: path.network.address });
        this.restFailed(failed);
        return { socket, path };
      } catch (error) {
        failed.push(path);
        last = error;
      }
    }
    throw last;
  }

  // ---- Plain http: each request can take a different network ----

  private async forward(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.on('error', () => {});
    if (req.url === '/proxy.pac') {
      const { port } = this.server.address() as AddressInfo;
      res.writeHead(200, { 'content-type': 'application/x-ns-proxy-autoconfig', 'cache-control': 'no-store' });
      return void res.end(pacScript(port));
    }
    const url = URL.parse(req.url ?? '');
    if (url?.protocol !== 'http:') return void res.writeHead(404).end();

    const headers = { ...req.headers };
    for (const name of String(req.headers.connection ?? '').split(',')) delete headers[name.trim().toLowerCase()];
    for (const name of ['connection', 'proxy-connection', 'proxy-authorization', 'keep-alive', 'te', 'upgrade']) {
      delete headers[name];
    }

    let address: string;
    try {
      address = await this.resolve(url.hostname);
    } catch {
      return void res.writeHead(502).end();
    }
    // Only requests without a body can safely be repeated on another network.
    const repeatable = req.method === 'GET' || req.method === 'HEAD';
    const paths = this.order(undefined);
    const failed: Path[] = [];
    for (const path of repeatable ? paths : paths.slice(0, 1)) {
      const outcome = await this.send(path, url, address, req, res, headers);
      if (outcome === 'done') return this.restFailed(failed);
      failed.push(path);
    }
    if (!res.headersSent) res.writeHead(502).end();
  }

  /** Resolves 'failed' only if nothing was sent back to the app yet. */
  private send(
    path: Path,
    url: URL,
    address: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    headers: http.IncomingHttpHeaders,
  ): Promise<'done' | 'failed'> {
    return new Promise((resolve) => {
      path.active++;
      let finished = false;
      const finish = (outcome: 'done' | 'failed') => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        path.active--;
        resolve(outcome);
      };
      const upstream = http.request({
        agent: path.agent,
        localAddress: this.isLocal(address) ? undefined : path.network.address,
        host: address,
        port: url.port || 80,
        method: req.method,
        path: url.pathname + url.search,
        headers,
        setHost: false,
      });
      const timer = setTimeout(() => upstream.destroy(new Error('timeout')), CONNECT_TIMEOUT);
      upstream.on('socket', (socket) => {
        if (!socket.connecting) clearTimeout(timer);
        else socket.once('connect', () => clearTimeout(timer));
      });
      upstream.on('error', () => {
        if (res.headersSent) res.destroy();
        finish(res.headersSent || res.destroyed ? 'done' : 'failed');
      });
      upstream.on('response', (reply) => {
        const back = { ...reply.headers };
        delete back.connection;
        delete back['keep-alive'];
        delete back['transfer-encoding'];
        res.writeHead(reply.statusCode ?? 502, reply.statusMessage, back);
        path.sockets.add(reply);
        reply.on('error', () => res.destroy());
        reply.on('close', () => {
          path.sockets.delete(reply);
          if (!reply.complete) res.destroy();
          finish('done');
        });
        this.copy(reply, res, path, url.hostname);
      });
      res.on('close', () => {
        if (!res.writableFinished) upstream.destroy();
      });
      if (req.method === 'GET' || req.method === 'HEAD') upstream.end();
      else req.pipe(upstream);
    });
  }

  /** Copies data to the app while measuring it and applying the speed limit. */
  private copy(from: NodeJS.ReadableStream, to: NodeJS.WritableStream, path: Path | undefined, host: string): void {
    from.on('data', (data: Buffer) => {
      if (path) this.noteHost(host);
      const wait = path?.count(data.length) ?? 0;
      const flowing = to.write(data);
      if (flowing && wait <= 0) return;
      from.pause();
      const resume = () => (wait > 0 ? setTimeout(() => from.resume(), wait) : from.resume());
      if (flowing) resume();
      else to.once('drain', resume);
    });
    from.on('end', () => to.end());
  }
}

function connect(options: net.TcpNetConnectOpts): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(options);
    const timer = setTimeout(() => socket.destroy(new Error('timeout')), CONNECT_TIMEOUT);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.off('error', reject);
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 60_000);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}
