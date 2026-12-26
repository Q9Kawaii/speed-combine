import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BYPASS_LIST } from '../engine/relay.js';

const INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const RUN_ONCE = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';
const NAMES = ['ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL'] as const;

type Saved = Record<(typeof NAMES)[number], { type: string; value: string } | null>;

/** Tells running programs that the settings changed. */
const NOTIFY = `
$w = Add-Type -PassThru -Name W -Namespace N -MemberDefinition '[DllImport("wininet.dll")] public static extern bool InternetSetOption(IntPtr h, int o, IntPtr b, int l);'
[void]$w::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)
[void]$w::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)`;

const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;

/**
 * Points Windows at the relay and puts the old settings back afterwards.
 *
 * If the app dies, apps would be left without internet, so there are three
 * safety nets: a small helper that waits for this process to end, a command
 * Windows runs at the next sign-in, and a check when the app starts.
 */
export class SystemProxy {
  constructor(
    private readonly backupFile: string,
    /** Changed only by tests. */
    private readonly key = INTERNET_SETTINGS,
    private readonly runOnce = RUN_ONCE,
  ) {}

  /** Returns a message if another program already controls these settings. */
  conflict(): string | undefined {
    const now = this.read();
    const manual = now.ProxyEnable && Number(now.ProxyEnable.value) !== 0 && now.ProxyServer?.value;
    if (manual || now.AutoConfigURL?.value) {
      return 'Another program, such as a VPN or office proxy, already controls this PC\'s connection. Turn it off, then try again.';
    }
    return undefined;
  }

  enable(port: number): void {
    mkdirSync(path.dirname(this.backupFile), { recursive: true });
    writeFileSync(this.backupFile, JSON.stringify(this.read()));
    this.startGuard();
    // Runs only if neither this app nor its helper could clean up, e.g. after a power cut.
    reg('add', this.runOnce, '/v', 'SpeedCombineRestore', '/t', 'REG_SZ', '/f', '/d',
      `reg add "${this.key}" /v ProxyEnable /t REG_DWORD /d 0 /f`);
    // Programs that understand the script use it; the rest use the fixed address.
    this.write('ProxyServer', 'REG_SZ', `127.0.0.1:${port}`);
    this.write('ProxyOverride', 'REG_SZ', BYPASS_LIST);
    this.write('AutoConfigURL', 'REG_SZ', `http://127.0.0.1:${port}/proxy.pac`);
    this.write('ProxyEnable', 'REG_DWORD', '1');
    this.notify();
  }

  /** Puts the old settings back. Does nothing if there is nothing to undo. */
  restore(): void {
    if (!existsSync(this.backupFile)) return;
    let saved: Partial<Saved> = {};
    try {
      saved = JSON.parse(readFileSync(this.backupFile, 'utf8')) as Saved;
    } catch {
      // Unreadable backup: removing our values still gives a working connection.
    }
    this.write('ProxyEnable', 'REG_DWORD', String(Number(saved.ProxyEnable?.value ?? 0)));
    for (const name of ['ProxyServer', 'ProxyOverride', 'AutoConfigURL'] as const) {
      const old = saved[name];
      if (old) this.write(name, old.type, old.value);
      else tryReg('delete', this.key, '/v', name, '/f');
    }
    tryReg('delete', this.runOnce, '/v', 'SpeedCombineRestore', '/f');
    rmSync(this.backupFile, { force: true });
    this.notify();
  }

  private read(): Saved {
    const saved = {} as Saved;
    for (const name of NAMES) {
      const line = tryReg('query', this.key, '/v', name);
      const m = line && new RegExp(`^\\s+${name}\\s+(REG_\\w+)\\s*(.*?)\\s*$`, 'm').exec(line);
      saved[name] = m ? { type: m[1]!, value: m[2]! } : null;
    }
    return saved;
  }

  private write(name: string, type: string, value: string): void {
    reg('add', this.key, '/v', name, '/t', type, '/d', value, '/f');
  }

  private notify(): void {
    powershell(NOTIFY);
  }

  /**
   * PowerShell rather than a copy of this app, because installers close every
   * process with the app's name.
   */
  private startGuard(): void {
    const key = quote(`Registry::${this.key.replace(/^HKCU/, 'HKEY_CURRENT_USER')}`);
    const once = quote(`Registry::${this.runOnce.replace(/^HKCU/, 'HKEY_CURRENT_USER')}`);
    const script = `
$file = ${quote(this.backupFile)}
while ((Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $file)) { Start-Sleep 1 }
if (Test-Path -LiteralPath $file) {
  Set-ItemProperty ${key} ProxyEnable 0
  $old = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
  foreach ($n in 'ProxyServer','ProxyOverride','AutoConfigURL') {
    if ($old.$n) { Set-ItemProperty ${key} $n $old.$n.value } else { Remove-ItemProperty ${key} $n -ErrorAction SilentlyContinue }
  }
  Remove-ItemProperty ${once} SpeedCombineRestore -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $file${NOTIFY}
}`;
    const file = `${this.backupFile}.ps1`;
    // The mark at the start makes PowerShell read the file as UTF-8.
    writeFileSync(file, `\ufeff${script}`);
    // Started through cmd so it outlives this process: Windows ends direct
    // children with the app, and PowerShell cannot run without a console.
    const command = `start "" /b powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${file}"`;
    spawn('cmd.exe', ['/d', '/s', '/c', `"${command}"`], {
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    })
      .on('error', () => {})
      .unref();
  }
}

function reg(...args: string[]): string {
  return execFileSync('reg.exe', args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
}

function tryReg(...args: string[]): string | undefined {
  try {
    return reg(...args);
  } catch {
    return undefined; // the value does not exist
  }
}

function powershell(script: string): void {
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, () => {});
}
