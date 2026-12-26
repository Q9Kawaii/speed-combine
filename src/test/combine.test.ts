import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Download } from '../engine/download.js';
import { assertComplete, bytesOf, env, FAST, MB, network, SLOW, start } from './fixture.js';

test('combines both networks and gives the faster one more', async () => {
  const d = start();
  await assertComplete(await d.run());
  assert.ok(bytesOf(d, 'slow') > 0);
  assert.ok(bytesOf(d, 'fast') > bytesOf(d, 'slow') * 2);
  assert.equal(d.snapshot().done, env.content.length);
});

test('two networks beat one', async () => {
  env.rules[SLOW] = { speed: 4 * MB };
  const time = async (d: Download) => {
    const t = performance.now();
    await d.run();
    return performance.now() - t;
  };
  const one = await time(start({ networks: [network('fast', FAST)] }));
  const two = await time(start());
  assert.ok(two < one * 0.75, `one network ${one.toFixed(0)}ms, two ${two.toFixed(0)}ms`);
});

test('rescues a chunk stuck on a stalled network', async () => {
  env.rules[SLOW] = { speed: MB, stall: () => true };
  const d = start({ stallTimeoutMs: 60_000 });
  const t = performance.now();
  await assertComplete(await d.run());
  assert.ok(d.snapshot().rescued >= 1);
  assert.ok(performance.now() - t < 15_000);
});
