import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertComplete, bytesOf, env, FAST, MB, network, SLOW, start } from './fixture.js';

test('switching a network off and on mid-download', async () => {
  const d = start();
  const nets = (on: boolean) => [network('fast', FAST), { ...network('slow', SLOW), enabled: on }];
  const run = d.run();
  await sleep(600);
  d.updateNetworks(nets(false));
  await sleep(300);
  const whileOff = bytesOf(d, 'slow');
  assert.ok(whileOff > 0);
  assert.equal(d.snapshot().networks[1]!.status, 'off');
  await sleep(500);
  assert.equal(bytesOf(d, 'slow'), whileOff);
  d.updateNetworks(nets(true));
  await assertComplete(await run);
  assert.ok(bytesOf(d, 'slow') > whileOff);
});

test('a network plugged in mid-download joins, and unplugging is harmless', async () => {
  env.rules[SLOW] = { speed: 2 * MB };
  const fast = network('fast', FAST);
  const phone = network('phone', SLOW);
  const d = start({ networks: [fast] });
  const run = d.run();
  await sleep(300);
  d.updateNetworks([fast, phone]);
  await sleep(700);
  assert.ok(bytesOf(d, 'phone') > 0);
  d.updateNetworks([fast]);
  assert.equal(d.snapshot().networks[1]!.status, 'offline');
  await assertComplete(await run);
});

test('waits when every network is off, then finishes', async () => {
  const d = start({ giveUpAfterMs: 1000 });
  const fast = network('fast', FAST);
  const run = d.run();
  await sleep(300);
  d.updateNetworks([]);
  await sleep(2500);
  d.updateNetworks([fast]);
  await assertComplete(await run);
});

test('respects a speed limit and lifts it live', async () => {
  const fast = network('fast', FAST);
  const d = start({ networks: [{ ...fast, limit: MB }] });
  const run = d.run();
  await sleep(3000);
  const bytes = bytesOf(d, 'fast');
  assert.ok(bytes > 2 * MB && bytes < 3.5 * MB, `${(bytes / MB).toFixed(2)} MB in 3s at 1 MB/s`);
  d.updateNetworks([fast]);
  await assertComplete(await run);
});
