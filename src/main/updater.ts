import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

const REPO = 'Q9Kawaii/speed-combine';
const INSTALLER = 'Speed-Combine-Setup.exe';

export interface Update {
  version: string;
  url: string;
  /** SHA-256 of the installer, published by GitHub with the release. */
  sha256: string;
}

interface Release {
  tag_name?: string;
  assets?: { name?: string; browser_download_url?: string; digest?: string }[];
}

/** True when `a` is a later version than `b`, e.g. 0.10.0 and 0.9.1. */
export function isNewer(a: string, b: string): boolean {
  const parts = (v: string) => v.split('.').map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    const difference = (x[i] ?? 0) - (y[i] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

/** Looks at the latest GitHub release. Resolves with undefined if this version is current. */
export async function findUpdate(
  current: string,
  api = `https://api.github.com/repos/${REPO}/releases/latest`,
): Promise<Update | undefined> {
  const res = await fetch(api, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'speed-combine' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`);
  const release = (await res.json()) as Release;
  const version = /^v?(\d+\.\d+\.\d+)$/.exec(release.tag_name ?? '')?.[1];
  if (!version) throw new Error('the latest release has no usable version number');
  if (!isNewer(version, current)) return undefined;

  const asset = release.assets?.find((a) => a.name === INSTALLER);
  const url = asset?.browser_download_url ?? '';
  const sha256 = /^sha256:([0-9a-f]{64})$/i.exec(asset?.digest ?? '')?.[1]?.toLowerCase();
  // Never run a file that did not come from this project or cannot be checked.
  if (!url.startsWith(`https://github.com/${REPO}/releases/download/`) || !sha256) {
    throw new Error('the latest release has no installer that can be checked');
  }
  return { version, url, sha256 };
}

export async function matchesHash(file: string, sha256: string): Promise<boolean> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex') === sha256;
}
