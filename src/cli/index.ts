import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { parseArgs, styleText } from 'node:util';
import { listNetworks, type Network } from '../engine/adapters.js';
import { Download, type DownloadSnapshot } from '../engine/download.js';
import { BoundClient, Watchdog } from '../engine/http.js';

const HELP = `
Usage (run "npm run build" first):

  node dist/cli/index.js networks [--check]
      List network adapters. --check asks Cloudflare (1.1.1.1) for each
      network's public IP, which proves they are separate connections.

  node dist/cli/index.js get "<url>" [options]
      -o, --out <folder>       where to save (default: ./downloads)
      -n, --networks <names>   comma-separated adapter names (default: all usable)
      -c, --connections <n>    connections per network, 1-16 (default: 4)
      --sha256 <hash>          verify the finished file
`;

const MB = 1024 * 1024;

const formatSize = (bytes: number) =>
  bytes >= 1024 * MB ? `${(bytes / MB / 1024).toFixed(2)} GB` : `${(bytes / MB).toFixed(1)} MB`;
const formatSpeed = (bps: number) => `${(bps / MB).toFixed(2)} MB/s (${((bps * 8) / 1e6).toFixed(0)} Mbps)`;

function formatTime(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return '--';
  const s = Math.ceil(seconds);
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

async function publicIp(network: Network): Promise<string> {
  const client = new BoundClient(network.address);
  const dog = new Watchdog(8000);
  try {
    const { res } = await client.get('https://1.1.1.1/cdn-cgi/trace', undefined, dog.signal);
    let body = '';
    for await (const part of res) body += String(part);
    return /^ip=(.+)$/m.exec(body)?.[1] ?? 'online, public IP unknown';
  } catch (error) {
    return `no internet (${dog.explain(error).message})`;
  } finally {
    dog.stop();
    client.close();
  }
}

async function showNetworks(check: boolean): Promise<void> {
  const networks = await listNetworks();
  if (networks.length === 0) console.log('No connected networks found.');
  const ips = check ? await Promise.all(networks.map((n) => (n.usable ? publicIp(n) : undefined))) : [];
  networks.forEach((n, i) => {
    const mark = n.usable ? styleText('green', 'use ') : styleText('yellow', 'skip');
    console.log(`${mark} ${n.name}  [${n.kind}]  ${n.address}${n.reason ? `  (${n.reason})` : ''}`);
    if (n.description) console.log(`       ${n.description}`);
    if (ips[i]) console.log(`       public IP: ${ips[i]}`);
  });
  const usable = networks.filter((n) => n.usable).length;
  if (usable < 2) console.log(`\n${usable} usable network. Connect a second one to combine speeds.`);
}

function selectNetworks(all: Network[], names: string | undefined): Network[] {
  if (!names) return all.filter((n) => n.usable);
  return names.split(',').map((raw) => {
    const name = raw.trim().toLowerCase();
    const match = all.find((n) => n.name.toLowerCase() === name || n.address === name);
    if (!match) {
      throw new Error(`network "${raw.trim()}" is not connected. Connected: ${all.map((n) => n.name).join(', ') || 'none'}`);
    }
    return match;
  }).filter((n, i, list) => list.indexOf(n) === i);
}

function render(s: DownloadSnapshot): string[] {
  const fraction = s.size ? s.done / s.size : 0;
  const filled = Math.floor(fraction * 30);
  const bar = '█'.repeat(filled) + '░'.repeat(30 - filled);
  const width = Math.max(...s.networks.map((n) => n.name.length));
  return [
    `${bar} ${(Math.floor(fraction * 1000) / 10).toFixed(1)}%  ${formatSize(s.done)} / ${s.size ? formatSize(s.size) : '?'}`,
    `Total ${formatSpeed(s.speed)}   ETA ${formatTime(s.etaSeconds)}`,
    ...s.networks.map((n) => {
      const detail =
        n.status === 'active'
          ? `${formatSpeed(n.speed)}  ${formatSize(n.bytes)}  ${n.connections} conn`
          : `${n.status}: ${n.error ?? ''}`;
      return `  ${n.name.padEnd(width)}  ${detail}`;
    }),
  ];
}

/** Redraws the same block of lines in place. */
function liveView(download: Download): () => void {
  const tty = process.stdout.isTTY;
  let height = 0;
  const draw = () => {
    let lines = render(download.snapshot());
    if (tty) {
      // A wrapped line would break the cursor maths.
      lines = lines.map((l) => l.slice(0, (process.stdout.columns || 80) - 1));
      const up = height ? `\x1b[${height}A` : '';
      process.stdout.write(up + lines.map((l) => `\x1b[2K${l}\n`).join(''));
      height = lines.length;
    } else {
      console.log(lines.map((l) => l.trim()).join(' | '));
    }
  };
  const timer = setInterval(draw, tty ? 400 : 2000);
  return () => {
    clearInterval(timer);
    draw();
  };
}

async function get(
  url: string,
  options: { out: string; networks?: string; connections: string; sha256?: string },
): Promise<void> {
  if (!/^https?:$/.test(URL.parse(url)?.protocol ?? '')) throw new Error(`not a valid http(s) URL: ${url}`);
  const connections = Number(options.connections);
  if (!Number.isInteger(connections) || connections < 1 || connections > 16) {
    throw new Error('--connections must be a whole number from 1 to 16');
  }
  const networks = selectNetworks(await listNetworks(), options.networks);
  if (networks.length === 0) throw new Error('no usable network. Run the "networks" command to see why.');
  console.log(`Using: ${networks.map((n) => `${n.name} (${n.address})`).join(' + ')}\n`);

  const download = new Download({ url, directory: options.out, networks, connectionsPerNetwork: connections });
  process.once('SIGINT', () => download.cancel());
  const startedAt = performance.now();
  const stopView = liveView(download);
  let file: string;
  try {
    file = await download.run();
  } finally {
    stopView();
  }

  const seconds = (performance.now() - startedAt) / 1000;
  const { size } = await stat(file);
  const s = download.snapshot();
  const received = s.networks.reduce((sum, n) => sum + n.bytes, 0);
  console.log(`\n${styleText('green', 'Done')} in ${seconds.toFixed(1)}s, average ${formatSpeed(size / seconds)}`);
  for (const n of s.networks) {
    const share = received ? Math.round((n.bytes / received) * 100) : 0;
    console.log(`  ${n.name}: ${formatSize(n.bytes)} (${share}%)`);
  }
  if (s.rescued) console.log(`  Slow chunks restarted near the end: ${s.rescued}`);
  console.log(`Saved to ${file}`);

  if (options.sha256) {
    const hash = createHash('sha256');
    await pipeline(createReadStream(file), hash);
    const actual = hash.digest('hex');
    if (actual !== options.sha256.trim().toLowerCase()) throw new Error(`SHA-256 mismatch, got ${actual}`);
    console.log(styleText('green', 'SHA-256 matches'));
  }
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string', short: 'o', default: 'downloads' },
      networks: { type: 'string', short: 'n' },
      connections: { type: 'string', short: 'c', default: '4' },
      sha256: { type: 'string' },
      check: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [command, url] = positionals;
  if (command === 'networks' && !values.help) await showNetworks(values.check);
  else if (command === 'get' && url && !values.help) await get(url, values);
  else console.log(HELP);
} catch (error) {
  console.error(styleText('red', `Error: ${(error as Error).message}`));
  process.exitCode = 1;
}
