import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import type { Network } from '../engine/adapters.js';
import { Download, type NetworkSetting } from '../engine/download.js';
import { Relay } from '../engine/relay.js';
import type { AppState, DownloadView } from '../shared/types.js';

interface Item {
  id: number;
  url: string;
  status: DownloadView['status'];
  download?: Download;
  startedAt: number;
  seconds?: number;
  path?: string;
  error?: string;
}

interface Settings {
  folder: string;
  networks: Record<string, { enabled: boolean; limit: number }>;
}

/** The part of SystemProxy used here, so the demo and tests can replace it. */
export interface SystemProxyControl {
  conflict(): string | undefined;
  enable(port: number): void;
  restore(): void;
}

/** The app adds its version and update status. */
export type ManagerState = Omit<AppState, 'version' | 'update'>;

export interface ManagerOptions {
  settingsFile: string;
  defaultFolder: string;
  listNetworks: () => Promise<Network[]>;
  systemProxy: SystemProxyControl;
  onChange: (state: ManagerState) => void;
}

/** Turns engine errors into something anyone can act on. */
export function friendlyError(message: string): string {
  if (/HTTP (404|410)/.test(message)) return 'The file was not found. The link may be wrong or expired.';
  if (/HTTP (401|403)/.test(message)) return 'The website refused this link. It may have expired or need you to sign in.';
  if (/HTTP (429|5\d\d)/.test(message)) return 'The website is busy or having problems. Try again in a few minutes.';
  if (/ENOTFOUND|EAI_AGAIN/.test(message)) return 'The website could not be found. Check the link and your internet connection.';
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL|no data for/.test(message)) {
    return 'Could not reach the website. Check your internet connection and try again.';
  }
  if (/ENOSPC/.test(message)) return 'The disk is full. Free up some space and try again.';
  if (/EACCES|EPERM/.test(message)) return 'Windows does not allow saving in this folder. Choose another folder and try again.';
  return `Something went wrong: ${message}`;
}

/** Owns the download list, the detected networks and the saved settings. */
export class Manager {
  private readonly items: Item[] = [];
  private networks: Network[] = [];
  private readonly colors = new Map<string, number>();
  private settings: Settings;
  private nextId = 1;
  private current: { item: Item; finished: Promise<void> } | undefined;
  private timers: NodeJS.Timeout[] = [];
  private adapters = '';
  private lastScan = 0;
  private scanning = false;
  private closed = false;
  private relay: Relay | undefined;
  private switching = false;

  constructor(private readonly options: ManagerOptions) {
    this.settings = { folder: options.defaultFolder, networks: {} };
    try {
      const saved = JSON.parse(readFileSync(options.settingsFile, 'utf8')) as Partial<Settings>;
      if (typeof saved.folder === 'string') this.settings.folder = saved.folder;
      if (saved.networks && typeof saved.networks === 'object') this.settings.networks = saved.networks;
    } catch {
      // First start, or an unreadable file: defaults are fine.
    }
  }

  async start(): Promise<void> {
    // Undo leftovers in case the app was killed while combining.
    this.options.systemProxy.restore();
    await this.scan();
    this.timers = [
      setInterval(() => void this.watchAdapters(), 2000),
      setInterval(() => (this.current || this.relay) && this.publish(), 500),
    ];
  }

  get busy(): boolean {
    return this.items.some((i) => i.status === 'running' || i.status === 'waiting');
  }

  get folder(): string {
    return this.settings.folder;
  }

  get combining(): boolean {
    return !!this.relay;
  }

  /** Sends every app's connections through all networks, or stops doing so. */
  async setCombine(on: boolean): Promise<string | undefined> {
    if (this.switching || this.closed || on === this.combining) return undefined;
    this.switching = true;
    this.publish();
    try {
      if (on) {
        const conflict = this.options.systemProxy.conflict();
        if (conflict) return conflict;
        const relay = new Relay(this.usable());
        const port = await relay.start();
        try {
          this.options.systemProxy.enable(port);
        } catch (error) {
          this.options.systemProxy.restore();
          await relay.stop();
          throw error;
        }
        this.relay = relay;
      } else {
        const relay = this.relay;
        this.options.systemProxy.restore();
        this.relay = undefined;
        // Apps need a moment to notice; until then the relay keeps them online.
        setTimeout(() => void relay?.stop(), 3000);
      }
      return undefined;
    } catch (error) {
      console.error(error);
      return 'Windows did not allow changing the connection settings. Your internet still works as before.';
    } finally {
      this.switching = false;
      this.publish();
    }
  }

  /** Downloads one file outside the list, over every network. Used for app updates. */
  async fetchFile(url: string, directory: string, onProgress: (fraction: number) => void): Promise<string> {
    const networks = this.usable();
    if (!networks.some((n) => n.enabled)) throw new Error('no internet connection');
    const download = new Download({ url, directory, networks });
    const timer = setInterval(() => {
      const { done, size } = download.snapshot();
      if (size) onProgress(done / size);
    }, 500);
    try {
      return await download.run();
    } finally {
      clearInterval(timer);
    }
  }

  /** Immediate version for when Windows is shutting down. */
  restoreConnection(): void {
    this.options.systemProxy.restore();
  }

  state(): ManagerState {
    const relay = this.relay?.snapshot();
    const live = this.current?.item.download?.snapshot();
    return {
      combine: {
        on: !!relay,
        busy: this.switching,
        connections: relay?.connections ?? 0,
        steam: relay?.steam ?? false,
      },
      folder: this.settings.folder,
      vpn: this.networks.some((n) => n.vpn && !n.usable),
      networks: this.usable().map((n) => {
        const snapshot = live?.networks.find((s) => s.name === n.name);
        const relayed = relay?.networks.find((s) => s.name === n.name);
        return {
          name: n.name,
          kind: n.kind,
          enabled: n.enabled ?? true,
          limit: n.limit ?? 0,
          color: this.colors.get(n.name) ?? 0,
          live: (snapshot || relay) && {
            status: snapshot?.status ?? (relayed?.resting ? 'retrying' : 'active'),
            speed: (snapshot?.speed ?? 0) + (relayed?.speed ?? 0),
            bytes: (snapshot?.bytes ?? 0) + (relayed?.bytes ?? 0),
          },
        };
      }),
      downloads: this.items.map((item) => this.view(item)),
    };
  }

  add(url: string): string | undefined {
    const parsed = URL.parse(url.trim());
    if (!parsed || !/^https?:$/.test(parsed.protocol)) {
      return 'That is not a download link. It should start with http:// or https://';
    }
    this.items.unshift({ id: this.nextId++, url: parsed.href, status: 'waiting', startedAt: 0 });
    this.next();
    this.publish();
    return undefined;
  }

  cancel(id: number): void {
    const item = this.find(id);
    if (item?.status === 'waiting') item.status = 'cancelled';
    else if (item?.status === 'running') {
      item.status = 'cancelled';
      item.download?.cancel();
    }
    this.publish();
  }

  retry(id: number): void {
    const item = this.find(id);
    // A cancelled item can still be cleaning up for a moment.
    if (!item || !['failed', 'cancelled'].includes(item.status) || this.current?.item === item) return;
    item.status = 'waiting';
    item.error = undefined;
    item.download = undefined;
    this.next();
    this.publish();
  }

  /** Takes a finished entry off the list. The file itself stays. */
  remove(id: number): void {
    const index = this.items.findIndex((i) => i.id === id);
    const item = this.items[index];
    if (!item || item.status === 'running' || item.status === 'waiting') return;
    this.items.splice(index, 1);
    this.publish();
  }

  pathOf(id: number): string | undefined {
    return this.find(id)?.path;
  }

  setNetwork(name: string, change: { enabled?: boolean; limit?: number }): void {
    if (!this.networks.some((n) => n.name === name)) return;
    const now = this.settings.networks[name] ?? { enabled: true, limit: 0 };
    this.settings.networks[name] = {
      enabled: typeof change.enabled === 'boolean' ? change.enabled : now.enabled,
      limit:
        typeof change.limit === 'number' && Number.isFinite(change.limit) && change.limit >= 0
          ? change.limit
          : now.limit,
    };
    this.save();
    this.networksChanged();
  }

  setFolder(folder: string): void {
    this.settings.folder = folder;
    this.save();
    this.publish();
  }

  /** Stops everything and waits until partial files are cleaned up. */
  async close(): Promise<void> {
    this.closed = true;
    this.options.systemProxy.restore();
    await this.relay?.stop();
    for (const timer of this.timers) clearInterval(timer);
    this.current?.item.download?.cancel();
    await this.current?.finished;
  }

  // ---- Networks ----

  private usable(): NetworkSetting[] {
    return this.networks
      .filter((n) => n.usable)
      .map((n) => ({ ...n, ...(this.settings.networks[n.name] ?? { enabled: true, limit: 0 }) }));
  }

  /** Reading addresses is cheap; the full scan only runs when it could matter. */
  private async watchAdapters(): Promise<void> {
    const now = JSON.stringify(
      Object.entries(networkInterfaces()).map(([name, list]) => [name, list?.map((a) => a.address)]),
    );
    // A new adapter can get its gateway a moment after its address.
    const waitingForGateway = this.networks.some((n) => !n.usable && n.kind !== 'virtual');
    const due = performance.now() - this.lastScan > (waitingForGateway ? 5000 : 30_000);
    if (now !== this.adapters || due) {
      this.adapters = now;
      await this.scan();
    }
  }

  private async scan(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    this.lastScan = performance.now();
    try {
      this.networks = await this.options.listNetworks();
    } finally {
      this.scanning = false;
    }
    for (const n of this.networks) {
      if (n.usable && !this.colors.has(n.name)) this.colors.set(n.name, this.colors.size);
    }
    this.networksChanged();
  }

  private networksChanged(): void {
    this.relay?.updateNetworks(this.usable());
    this.current?.item.download?.updateNetworks(this.usable());
    this.next();
    this.publish();
  }

  // ---- Queue ----

  /** Runs one download at a time, oldest first, so each gets the full speed. */
  private next(): void {
    if (this.current || this.closed) return;
    const networks = this.usable();
    if (!networks.some((n) => n.enabled)) return;
    const item = this.items.findLast((i) => i.status === 'waiting');
    if (!item) return;

    const download = new Download({
      url: item.url,
      directory: this.settings.folder,
      networks,
      // The app waits for a lost connection to come back; the user can cancel.
      giveUpAfterMs: Infinity,
    });
    item.download = download;
    item.status = 'running';
    item.startedAt = performance.now();
    const finished = this.execute(item, download).then(() => {
      this.current = undefined;
      this.next();
      this.publish();
    });
    this.current = { item, finished };
  }

  private async execute(item: Item, download: Download): Promise<void> {
    try {
      item.path = await download.run();
      item.status = 'done';
      item.seconds = (performance.now() - item.startedAt) / 1000;
    } catch (error) {
      if (item.status === 'cancelled') return;
      item.status = 'failed';
      item.error = friendlyError((error as Error).message);
    }
  }

  private view(item: Item): DownloadView {
    const s = item.download?.snapshot();
    const fallback = decodeName(item.url);
    return {
      id: item.id,
      url: item.url,
      status: item.status,
      file: item.path ? path.basename(item.path) : s?.file || fallback,
      size: s?.size,
      done: s?.done ?? 0,
      speed: item.status === 'running' ? (s?.speed ?? 0) : 0,
      etaSeconds: s?.etaSeconds,
      seconds: item.seconds,
      webPage: s?.webPage ?? false,
      error: item.error,
    };
  }

  private find(id: number): Item | undefined {
    return this.items.find((i) => i.id === id);
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.options.settingsFile), { recursive: true });
      writeFileSync(this.options.settingsFile, JSON.stringify(this.settings, undefined, 2));
    } catch (error) {
      console.error('Could not save settings:', error);
    }
  }

  private publish(): void {
    if (!this.closed) this.options.onChange(this.state());
  }
}

function decodeName(url: string): string {
  const { pathname, hostname } = new URL(url);
  const name = pathname.split('/').pop() || hostname;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}
