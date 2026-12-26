import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Network } from '../engine/adapters.js';
import { friendlyError, Manager } from '../main/manager.js';
import { env, FAST, MB, network } from './fixture.js';

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await sleep(50);
  assert.ok(check(), 'timed out');
}

const proxy: { port: number; conflict?: string } = { port: 0 };

function create(networks: () => Network[]) {
  return new Manager({
    settingsFile: path.join(env.dir, 'data', 'settings.json'),
    defaultFolder: env.dir,
    listNetworks: async () => networks(),
    systemProxy: { conflict: () => proxy.conflict, enable: (p) => (proxy.port = p), restore: () => (proxy.port = 0) },
    onChange: () => {},
  });
}

test('runs downloads one after another in the order added', async () => {
  env.content = env.content.subarray(0, 3 * MB);
  const m = create(() => [network('Wi-Fi', FAST)]);
  await m.start();
  assert.match(m.add('not a link')!, /not a download link/);
  assert.match(m.add('file:///C:/x')!, /not a download link/);
  m.add(`${env.base}/first.bin`);
  m.add(`${env.base}/second.bin`);
  const status = () => m.state().downloads.map((d) => d.status);
  assert.deepEqual(status(), ['waiting', 'running']);
  await until(() => status().every((s) => s === 'done'));
  await m.close();
});

test('waits for a network, and cancel then retry works', async () => {
  let networks: Network[] = [];
  const m = create(() => networks);
  await m.start();
  m.add(`${env.base}/file.bin`);
  const item = () => m.state().downloads[0]!;
  assert.equal(item().status, 'waiting');
  networks = [network('Wi-Fi', FAST)];
  await until(() => item().done > 0);
  m.cancel(item().id);
  assert.equal(item().status, 'cancelled');
  await sleep(300);
  m.retry(item().id);
  await until(() => item().status === 'done');
  await m.close();
});

test('remembers settings after a restart', async () => {
  const first = create(() => [network('Wi-Fi', FAST)]);
  await first.start();
  first.setNetwork('Wi-Fi', { enabled: false, limit: MB });
  await first.close();
  const second = create(() => [network('Wi-Fi', FAST)]);
  await second.start();
  assert.equal(second.state().networks[0]!.enabled, false);
  assert.equal(second.state().networks[0]!.limit, MB);
  await second.close();
});

test('combine switches the system over and back', async () => {
  const m = create(() => [network('Wi-Fi', FAST)]);
  await m.start();
  proxy.conflict = 'busy';
  assert.equal(await m.setCombine(true), 'busy');
  assert.equal(m.state().combine.on, false);
  proxy.conflict = undefined;
  assert.equal(await m.setCombine(true), undefined);
  assert.ok(proxy.port > 0 && m.state().combine.on);
  const pac = await (await fetch(`http://127.0.0.1:${proxy.port}/proxy.pac`)).text();
  assert.match(pac, new RegExp(`PROXY 127.0.0.1:${proxy.port}; DIRECT`));
  const find = new Function('isPlainHostName', 'dnsDomainIs', `${pac}; return FindProxyForURL;`)(
    (h: string) => !h.includes('.'), (h: string, d: string) => h.endsWith(d)) as (u: string, h: string) => string;
  assert.equal(find('', 'cache1.steamcontent.com'), `PROXY 127.0.0.1:${proxy.port}; DIRECT`);
  for (const h of ['printer', '192.168.1.1', '172.20.0.1', 'store.microsoft.com']) assert.equal(find('', h), 'DIRECT');
  await m.setCombine(false);
  assert.equal(proxy.port, 0);
  await m.setCombine(true);
  await m.close();
  assert.equal(proxy.port, 0);
});

test('errors are explained in plain words', () => {
  assert.match(friendlyError('no network could download (Wi-Fi: server answered HTTP 404)'), /not found/);
  assert.match(friendlyError('cannot write to disk: ENOSPC: no space left'), /disk is full/);
});
