import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Relay, siteOf } from '../engine/relay.js';
import { env, FAST, MB, network, SLOW } from './fixture.js';

const curl = async (...args: string[]) =>
  (await promisify(execFile)('curl.exe', ['-s', '--noproxy', '', ...args], { encoding: 'buffer', maxBuffer: 64 * MB })).stdout;
const both = () => [network('fast', FAST), network('slow', SLOW)];

async function withRelay(networks: ReturnType<typeof both>, run: (relay: Relay, proxy: string) => Promise<void>) {
  const relay = new Relay(networks);
  const port = await relay.start();
  try {
    await run(relay, `http://127.0.0.1:${port}`);
  } finally {
    await relay.stop();
  }
}

for (const mode of ['tunnel', 'plain'] as const) {
  test(`many connections use both networks at once (${mode})`, async () => {
    env.content = env.content.subarray(0, 2 * MB);
    env.rules[SLOW] = { speed: 4 * MB };
    await withRelay(both(), async (relay, proxy) => {
      const flags = mode === 'tunnel' ? ['-p', '-x', proxy] : ['-x', proxy];
      const files = await Promise.all(Array.from({ length: 8 }, () => curl(...flags, `${env.base}/f.bin`)));
      for (const file of files) assert.ok(env.content.equals(file), 'data changed on the way');
      assert.ok(env.sent[FAST]! >= 4 * MB && env.sent[SLOW]! >= 4 * MB, JSON.stringify(env.sent));
      await sleep(100);
      assert.equal(relay.snapshot().connections, 0);
    });
  });
}

test('a site with few connections stays on one network', async () => {
  env.content = env.content.subarray(0, 1000);
  await withRelay(both(), async (_relay, proxy) => {
    for (let i = 0; i < 6; i++) await curl('-p', '-x', proxy, `${env.base}/f.bin`);
    assert.equal(Object.keys(env.sent).length, 1, JSON.stringify(env.sent));
  });
});

test('skips a network that cannot connect', async () => {
  env.content = env.content.subarray(0, 1000);
  // 192.0.2.1 is reserved for documentation, so binding to it always fails.
  await withRelay([network('broken', '192.0.2.1'), network('fast', FAST)], async (relay, proxy) => {
    for (const flags of [['-p'], []]) {
      for (let i = 0; i < 3; i++) {
        assert.ok(env.content.equals(await curl(...flags, '-x', proxy, `${env.base}/f.bin`)));
      }
    }
    assert.ok(relay.snapshot().networks[0]!.resting);
  });
});

test('switching a network off closes its connections and new ones use the other', async () => {
  await withRelay(both(), async (relay, proxy) => {
    const jobs = Array.from({ length: 4 }, () => curl('-p', '-x', proxy, `${env.base}/f.bin`).then(() => 'ok', () => 'cut'));
    await sleep(500);
    relay.updateNetworks([network('fast', FAST)]);
    assert.deepEqual(relay.snapshot().networks.map((n) => n.name), ['fast']);
    const results = await Promise.all(jobs);
    assert.ok(results.includes('cut') && results.includes('ok'), results.join());
    env.sent = {};
    await curl('-p', '-x', proxy, `${env.base}/f.bin`);
    assert.deepEqual(Object.keys(env.sent), [FAST]);
  });
});

test('applies the speed limit', async () => {
  env.content = env.content.subarray(0, 2 * MB);
  await withRelay([{ ...network('fast', FAST), limit: MB } as never], async (_relay, proxy) => {
    const t = performance.now();
    await curl('-p', '-x', proxy, `${env.base}/f.bin`);
    const seconds = (performance.now() - t) / 1000;
    assert.ok(seconds > 1.5 && seconds < 3, `${seconds}s for 2 MB at 1 MB/s`);
  });
});

test('passes uploads, errors and headers through', async () => {
  const echo = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    res.writeHead(418, { 'x-test': 'yes', 'set-cookie': ['a=1', 'b=2'] });
    res.end(JSON.stringify({ method: req.method, body, host: req.headers.host, proxy: req.headers['proxy-connection'] }));
  });
  await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r));
  const { port } = echo.address() as net.AddressInfo;
  await withRelay(both(), async (_relay, proxy) => {
    const out = (await curl('-i', '-x', proxy, '--data', 'hello', `http://127.0.0.1:${port}/x`)).toString();
    assert.match(out, /418/);
    assert.match(out, /set-cookie: a=1\r\nset-cookie: b=2/i);
    assert.match(out, new RegExp(`"method":"POST","body":"hello","host":"127.0.0.1:${port}"}`));
    // Closed port: a clean error rather than a hang.
    assert.match((await curl('-i', '-x', proxy, 'http://127.0.0.1:9/')).toString(), /502/);
    assert.equal((await curl('-o', '-', '-w', '%{http_code}', `${proxy}/anything`)).toString(), '404');
  });
  echo.closeAllConnections();
  echo.close();
});

test('groups host names into sites', () => {
  assert.equal(siteOf('a.b.example.com'), 'example.com');
  assert.equal(siteOf('www.bank.co.uk'), 'bank.co.uk');
  assert.equal(siteOf('10.1.2.3'), '10.1.2.3');
});
