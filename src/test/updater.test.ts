import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { findUpdate, isNewer, matchesHash } from '../main/updater.js';

const url = 'https://github.com/Q9Kawaii/speed-combine/releases/download/v0.10.0/Speed-Combine-Setup.exe';
const good = { name: 'Speed-Combine-Setup.exe', browser_download_url: url, digest: `sha256:${'a'.repeat(64)}` };

async function check(current: string, release: unknown, status = 200) {
  const server = http.createServer((_req, res) => res.writeHead(status).end(JSON.stringify(release)));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await findUpdate(current, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('compares versions as numbers', () => {
  assert.ok(isNewer('0.10.0', '0.9.9'));
  assert.ok(isNewer('1.0.0', '0.99.99'));
  assert.ok(!isNewer('0.2.0', '0.2.0'));
  assert.ok(!isNewer('0.1.9', '0.2.0'));
});

test('finds a newer release and ignores the current or an older one', async () => {
  const release = { tag_name: 'v0.10.0', assets: [good] };
  assert.deepEqual(await check('0.9.0', release), { version: '0.10.0', url, sha256: 'a'.repeat(64) });
  assert.equal(await check('0.10.0', release), undefined);
  assert.equal(await check('1.0.0', release), undefined);
});

test('refuses installers it cannot trust', async () => {
  for (const asset of [
    { ...good, digest: undefined },
    { ...good, browser_download_url: 'https://evil.test/Speed-Combine-Setup.exe' },
    { ...good, name: 'other.exe' },
  ]) {
    await assert.rejects(check('0.1.0', { tag_name: 'v0.10.0', assets: [asset] }), /can be checked/);
  }
  await assert.rejects(check('0.1.0', {}, 403), /HTTP 403/);
});

test('checks the downloaded file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'update-test-'));
  const file = path.join(dir, 'a.bin');
  await writeFile(file, 'hello');
  assert.ok(await matchesHash(file, createHash('sha256').update('hello').digest('hex')));
  assert.ok(!(await matchesHash(file, 'a'.repeat(64))));
  await rm(dir, { recursive: true });
});
