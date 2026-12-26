import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { SystemProxy } from '../main/system-proxy.js';

// Works on a throwaway registry key, never on the real connection settings.
const ROOT = 'HKCU\\Software\\SpeedCombineTest';
const KEY = `${ROOT}\\Internet Settings`;
const ONCE = `${ROOT}\\RunOnce`;
const windows = process.platform === 'win32';
const dir = mkdtempSync(path.join(tmpdir(), 'proxy-test-'));
const reg = (...args: string[]) => execFileSync('reg.exe', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const all = () => reg('query', ROOT, '/s').trim();

before(() => {
  if (!windows) return;
  reg('add', KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '0', '/f');
  reg('add', KEY, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', 'old.proxy:1', '/f');
  reg('add', ONCE, '/f');
});
after(() => {
  if (windows) reg('delete', ROOT, '/f');
  rmSync(dir, { recursive: true, force: true });
});

test('turns on, detects conflicts, and restores exactly', { skip: !windows }, () => {
  const original = all();
  const p = new SystemProxy(path.join(dir, 'a.json'), KEY, ONCE);
  assert.equal(p.conflict(), undefined);
  p.enable(5555);
  assert.match(all(), /ProxyServer\s+REG_SZ\s+127\.0\.0\.1:5555/);
  assert.match(all(), /AutoConfigURL\s+REG_SZ\s+http:\/\/127\.0\.0\.1:5555\/proxy\.pac/);
  assert.match(all(), /ProxyEnable\s+REG_DWORD\s+0x1/);
  assert.match(all(), /SpeedCombineRestore/);
  assert.match(p.conflict()!, /Another program/);
  p.restore();
  assert.equal(all(), original);
  p.restore();
  assert.equal(all(), original);
});

test('restores by itself when the app is killed', { skip: !windows }, async () => {
  const original = all();
  const backup = path.join(dir, "it's b.json");
  const code = `import { SystemProxy } from ${JSON.stringify(new URL('../main/system-proxy.js', import.meta.url).href)};
    new SystemProxy(${JSON.stringify(backup)}, ${JSON.stringify(KEY)}, ${JSON.stringify(ONCE)}).enable(6666);
    console.log('on'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => child.stdout.once('data', r));
  assert.match(all(), /:6666/);
  await sleep(1500);
  child.kill('SIGKILL');
  for (let i = 0; i < 100 && existsSync(backup); i++) await sleep(100);
  await sleep(300);
  assert.equal(all(), original);
});
