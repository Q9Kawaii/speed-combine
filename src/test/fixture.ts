import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Network } from '../engine/adapters.js';
import { Download, type DownloadOptions } from '../engine/download.js';

// Two loopback addresses stand in for two networks. The server sees which one
// a connection comes from and applies that "network's" speed and faults.
export const FAST = '127.0.0.2';
export const SLOW = '127.0.0.3';
export const KB = 1024;
export const MB = 1024 * KB;

export interface Rule {
  /** Bytes per second for each connection. */
  speed: number;
  etag?: string;
  /** Return true to cut the connection instead of sending more. */
  cut?: (sentByNetwork: number) => boolean;
  /** Return true to go silent while keeping the connection open. */
  stall?: (start: number) => boolean;
}

export const env = {} as {
  dir: string;
  server: http.Server;
  base: string;
  content: Buffer;
  rules: Record<string, Rule>;
  sent: Record<string, number>;
  ranges: boolean;
};

export const network = (name: string, address: string): Network => ({
  name, address, kind: 'other', description: '', usable: true,
});

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.url === '/redirect') {
    res.writeHead(302, { location: '/file.bin' }).end();
    return;
  }
  const ip = req.socket.remoteAddress!;
  const rule = env.rules[ip]!;
  const m = env.ranges ? /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '') : null;
  const start = m ? Number(m[1]) : 0;
  const end = m ? Number(m[2]) + 1 : env.content.length;
  const headers: http.OutgoingHttpHeaders = { 'content-length': end - start, etag: rule.etag ?? '"v1"' };
  if (m) headers['content-range'] = `bytes ${start}-${end - 1}/${env.content.length}`;
  res.writeHead(m ? 206 : 200, headers);

  const step = Math.max(1, Math.floor(rule.speed / 50));
  for (let pos = start; pos < end && !res.destroyed; pos += step) {
    if (rule.cut?.(env.sent[ip] ?? 0)) return void res.destroy();
    if (end - start > 1 && rule.stall?.(start)) {
      res.flushHeaders();
      return;
    }
    const part = env.content.subarray(pos, Math.min(end, pos + step));
    res.write(part);
    env.sent[ip] = (env.sent[ip] ?? 0) + part.length;
    await sleep(20);
  }
  res.end();
}

beforeEach(async () => {
  env.dir = await mkdtemp(path.join(tmpdir(), 'dl-test-'));
  env.content = randomBytes(12 * MB);
  env.rules = { [FAST]: { speed: 4 * MB }, [SLOW]: { speed: 1 * MB } };
  env.sent = {};
  env.ranges = true;
  env.server = http.createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => env.server.listen(0, '127.0.0.1', r));
  env.base = `http://127.0.0.1:${(env.server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  env.server.closeAllConnections();
  env.server.close();
  await rm(env.dir, { recursive: true, force: true });
});

export const start = (extra: Partial<DownloadOptions> = {}, url = '/file.bin') =>
  new Download({
    url: env.base + url,
    directory: env.dir,
    networks: [network('fast', FAST), network('slow', SLOW)],
    connectionsPerNetwork: 2,
    minChunk: 256 * KB,
    ...extra,
  });

export async function assertComplete(file: string): Promise<void> {
  assert.ok(env.content.equals(await readFile(file)), 'file differs from the original');
  assert.deepEqual(await readdir(env.dir), [path.basename(file)], 'leftover files');
}

export const bytesOf = (d: Download, name: string) => d.snapshot().networks.find((n) => n.name === name)!.bytes;
