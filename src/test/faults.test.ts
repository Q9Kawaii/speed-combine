import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertComplete, bytesOf, env, FAST, MB, network, SLOW, start } from './fixture.js';

test('survives a network dying mid-download', async () => {
  env.rules[SLOW] = { speed: 2 * MB, cut: (n) => n > MB };
  const d = start();
  await assertComplete(await d.run());
  assert.ok(bytesOf(d, 'slow') > 0);
});

test('resumes after dropped connections', async () => {
  let drops = 0;
  env.rules[FAST] = { speed: 4 * MB, cut: (n) => n > (drops + 1) * MB && drops++ < 5 };
  const d = start({ networks: [network('fast', FAST)] });
  await assertComplete(await d.run());
  assert.ok(drops >= 5);
});

test('never mixes in a network that sees a different file', async () => {
  env.rules[SLOW] = { speed: MB, etag: '"other"' };
  const d = start();
  await assertComplete(await d.run());
  const slow = d.snapshot().networks[1]!;
  assert.equal(slow.status, 'failed');
  assert.equal(slow.bytes, 0);
});
