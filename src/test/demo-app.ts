/**
 * The real app with two pretend networks and a throttled local server, for
 * trying the interface without a second connection: npm run demo
 */
import { app } from 'electron';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Network } from '../engine/adapters.js';
import { startApp } from '../main/app.js';

const MB = 1024 * 1024;
const SIZE = 150 * MB;
const SPEED: Record<string, number> = { '127.0.0.2': 9 * MB, '127.0.0.3': 4 * MB };
/** Each pretend network's speed is shared by its open connections, as in real life. */
const open: Record<string, number> = {};

const server = http.createServer(async (req, res) => {
  if (req.url !== '/demo-video.mp4') return void res.writeHead(404).end();
  const ip = req.socket.remoteAddress ?? '';
  const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
  const start = Number(m?.[1] ?? 0);
  const end = m ? Number(m[2]) + 1 : SIZE;
  res.writeHead(m ? 206 : 200, {
    etag: '"demo"',
    'content-length': end - start,
    ...(m && { 'content-range': `bytes ${start}-${end - 1}/${SIZE}` }),
  });
  open[ip] = (open[ip] ?? 0) + 1;
  res.on('close', () => open[ip]!--);
  let step: number;
  for (let pos = start; pos < end && !res.destroyed; pos += step) {
    step = Math.ceil((SPEED[ip] ?? MB) / 20 / open[ip]!);
    res.write(Buffer.alloc(Math.min(step, end - pos)));
    await sleep(50);
  }
  res.end();
});

const pretend = (name: string, address: string, kind: Network['kind']): Network => ({
  name, address, kind, description: '', usable: true,
});

// Never touch the real app's settings or Downloads folder.
const dir = mkdtempSync(path.join(tmpdir(), 'speed-demo-'));
app.setPath('userData', path.join(dir, 'data'));
app.setPath('downloads', dir);

let busy = false;

async function pretendDownload(port: number): Promise<void> {
  while (busy) {
    await new Promise<void>((done) => {
      http
        .get({ host: '127.0.0.1', port, path: 'http://127.0.0.1:8099/demo-video.mp4', headers: { range: `bytes=0-${2 * MB}` } }, (res) => {
          res.resume().on('error', () => {}).on('close', done);
        })
        .on('error', () => setTimeout(done, 200));
    });
  }
}

server.listen(8099, '127.0.0.1', async () => {
  await app.whenReady();
  await startApp({
    // For testing updates: pretend to be an old version and do not install anything.
    version: process.env.DEMO_VERSION ?? 'demo',
    runInstaller: (file) => console.log(`would install ${file}`),
    // Leaves the real Windows settings alone and pretends to be Steam instead.
    systemProxy: {
      conflict: () => undefined,
      restore: () => void (busy = false),
      enable: (port) => {
        busy = true;
        for (let i = 0; i < 12; i++) void pretendDownload(port);
      },
    },
    readClipboard: () => 'http://127.0.0.1:8099/demo-video.mp4',
    listNetworks: async () => [
      pretend('Wi-Fi', '127.0.0.2', 'wifi'),
      pretend('Ethernet 3', '127.0.0.3', 'usb-tether'),
    ],
  });
});
