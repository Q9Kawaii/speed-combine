import { execFile } from 'node:child_process';
import { networkInterfaces } from 'node:os';

export type NetworkKind = 'wifi' | 'ethernet' | 'usb-tether' | 'bluetooth' | 'virtual' | 'other';

export interface Network {
  /** Adapter name as shown by the OS, e.g. "Wi-Fi". */
  name: string;
  /** Local IPv4 address that connections are bound to. */
  address: string;
  kind: NetworkKind;
  description: string;
  /** False for VPN/VM adapters and adapters with no route to the internet. */
  usable: boolean;
  /** Why `usable` is false. */
  reason?: string;
  /** An active VPN. Downloads bound to other adapters go around it. */
  vpn?: boolean;
}

interface WindowsAdapter {
  name: string;
  description: string;
  gateway: boolean;
}

const WINDOWS_QUERY = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$gw = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | ForEach-Object { $_.ifIndex })
ConvertTo-Json -Compress -InputObject @(Get-NetAdapter -ErrorAction SilentlyContinue | ForEach-Object {
  @{ name = $_.Name; description = $_.InterfaceDescription; gateway = ($gw -contains $_.ifIndex) }
})`;

/** Extra detail Node does not expose. Resolves to undefined if the query fails. */
function queryWindowsAdapters(): Promise<Map<string, WindowsAdapter> | undefined> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY],
      { windowsHide: true, timeout: 15_000 },
      (error, stdout) => {
        if (error) return resolve(undefined);
        try {
          const list = JSON.parse(stdout) as WindowsAdapter[];
          resolve(new Map(list.map((a) => [a.name, a])));
        } catch {
          resolve(undefined);
        }
      },
    );
  });
}

export function classify(name: string, description: string): NetworkKind {
  const text = `${name} ${description}`;
  // Android shows up as RNDIS or NCM, iPhone as "Apple Mobile Device Ethernet".
  if (/remote ndis|rndis|usbncm|usb ncm|apple mobile device/i.test(text)) return 'usb-tether';
  if (/virtual|vmware|hyper-v|vethernet|docker|wsl|\btap\b|tap-|\btun\b|wintun|wireguard|vpn|tailscale|zerotier/i.test(text)) {
    return 'virtual';
  }
  if (/bluetooth/i.test(text)) return 'bluetooth';
  if (/wi-?fi|wireless|wlan|802\.11/i.test(text)) return 'wifi';
  if (/ethernet|gbe|\blan\b|realtek|^en|^eth/i.test(text)) return 'ethernet';
  return 'other';
}

/** Lists every connected adapter that has an IPv4 address, usable ones first. */
export async function listNetworks(): Promise<Network[]> {
  const details = process.platform === 'win32' ? await queryWindowsAdapters() : undefined;
  const networks: Network[] = [];

  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    // 169.254.x.x means the adapter never got an address from a router.
    const ip = addresses?.find((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'));
    if (!ip) continue;

    const detail = details?.get(name);
    const description = detail?.description ?? '';
    const kind = classify(name, description);
    let reason: string | undefined;
    if (kind === 'virtual') reason = 'virtual or VPN adapter';
    else if (details && !detail?.gateway) reason = 'no internet gateway';

    const vpn =
      kind === 'virtual' &&
      detail?.gateway === true &&
      /vpn|\btap\b|tap-|\btun\b|wintun|wireguard/i.test(`${name} ${description}`);
    networks.push({ name, address: ip.address, kind, description, usable: !reason, reason, vpn });
  }
  // Some PCs route everything through a virtual switch. Better that than nothing.
  if (!networks.some((n) => n.usable)) {
    for (const n of networks) {
      if (n.kind === 'virtual' && details?.get(n.name)?.gateway) {
        n.usable = true;
        n.reason = undefined;
      }
    }
  }
  return networks.sort((a, b) => Number(b.usable) - Number(a.usable));
}
