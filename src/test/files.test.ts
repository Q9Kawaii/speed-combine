import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { pickFilename } from '../engine/filename.js';
import { assertComplete, env, FAST, MB, SLOW, start } from './fixture.js';

test('falls back to one connection without Range support', async () => {
  env.ranges = false;
  await assertComplete(await start().run());
});

test('downloads an empty file', async () => {
  env.ranges = false;
  env.content = Buffer.alloc(0);
  await assertComplete(await start().run());
});

test('follows redirects and does not overwrite existing files', async () => {
  const first = await start({}, '/redirect').run();
  const second = await start({}, '/redirect').run();
  assert.equal(path.basename(first), 'file.bin');
  assert.equal(path.basename(second), 'file (1).bin');
});

for (const mode of ['chunked', 'whole'] as const) {
  test(`cancel stops quickly and removes the partial file (${mode})`, async () => {
    env.ranges = mode === 'chunked';
    const d = start();
    setTimeout(() => d.cancel(), 400);
    await assert.rejects(d.run(), /cancelled/);
    assert.deepEqual(await readdir(env.dir), []);
  });
}

test('gives up when every network is dead', async () => {
  env.rules[FAST] = env.rules[SLOW] = { speed: 4 * MB, cut: (n) => n > MB };
  await assert.rejects(start({ giveUpAfterMs: 2000 }).run(), /no network delivered data/);
  assert.deepEqual(await readdir(env.dir), []);
});

test('file names from servers are made safe', () => {
  const url = 'https://x.test/a/my%20file.zip?t=1';
  assert.equal(pickFilename(undefined, url), 'my file.zip');
  assert.equal(pickFilename('attachment; filename="..\\..\\evil.exe"', url), 'evil.exe');
  assert.equal(pickFilename("attachment; filename=a.txt; filename*=UTF-8''%E2%82%AC.txt", url), '€.txt');
  assert.equal(pickFilename('attachment; filename="con.txt"', url), '_con.txt');
  assert.equal(pickFilename('attachment; filename=".."', url), 'download');
});
