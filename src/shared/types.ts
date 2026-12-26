import type { NetworkKind } from '../engine/adapters.js';
import type { NetworkSnapshot } from '../engine/download.js';

export interface NetworkView {
  name: string;
  kind: NetworkKind;
  enabled: boolean;
  /** Bytes per second, 0 for no limit. */
  limit: number;
  /** Fixed position in the colour order, so a network never changes colour. */
  color: number;
  /** Present while combining or downloading. */
  live?: Pick<NetworkSnapshot, 'status' | 'speed' | 'bytes'>;
}

export interface DownloadView {
  id: number;
  url: string;
  status: 'waiting' | 'running' | 'done' | 'failed' | 'cancelled';
  file: string;
  size?: number;
  done: number;
  speed: number;
  etaSeconds?: number;
  /** Seconds the finished download took. */
  seconds?: number;
  webPage: boolean;
  error?: string;
}

export interface CombineView {
  on: boolean;
  /** Switching on or off right now. */
  busy: boolean;
  /** Connections other apps have open through the combined networks. */
  connections: number;
  /** Steam game files are coming through right now. */
  steam: boolean;
}

export interface AppState {
  version: string;
  /** Set while an update is being looked for or downloaded. */
  update?: string;
  combine: CombineView;
  networks: NetworkView[];
  downloads: DownloadView[];
  folder: string;
  vpn: boolean;
}

/** What the window can ask the app to do. */
export interface AppApi {
  getState(): Promise<AppState>;
  onState(listener: (state: AppState) => void): () => void;
  /** Resolves with a message to show if combining cannot start. */
  setCombine(on: boolean): Promise<string | undefined>;
  /** Resolves with a message to show if the link cannot be used. */
  add(url: string): Promise<string | undefined>;
  cancel(id: number): Promise<void>;
  retry(id: number): Promise<void>;
  remove(id: number): Promise<void>;
  showInFolder(id: number): Promise<void>;
  setNetwork(name: string, change: { enabled?: boolean; limit?: number }): Promise<void>;
  chooseFolder(): Promise<void>;
  checkForUpdates(): Promise<void>;
  /** The copied link, if the clipboard holds one. */
  clipboardLink(): Promise<string | undefined>;
}
