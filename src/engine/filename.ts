import { existsSync } from 'node:fs';
import path from 'node:path';

/** Picks a safe file name from the server's headers or the URL. */
export function pickFilename(disposition: string | undefined, url: string): string {
  return sanitize(fromDisposition(disposition) ?? fromUrl(url));
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function fromDisposition(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const extended = /filename\*\s*=\s*[\w-]+'[^']*'([^;]+)/i.exec(header);
  if (extended?.[1]) return decode(extended[1].trim());
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(header);
  return (plain?.[1] ?? plain?.[2])?.trim() || undefined;
}

function fromUrl(url: string): string {
  return decode(new URL(url).pathname.split('/').pop() ?? '');
}

function sanitize(name: string): string {
  // Keep only the last path part so a server cannot write outside the folder.
  const base = name.split(/[\\/]/).pop() ?? '';
  let clean = base
    .replace(/[<>:"|?*\u0000-\u001f]/g, '_')
    .slice(-180)
    .replace(/[. ]+$/, '')
    .trimStart();
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean)) clean = `_${clean}`;
  return clean || 'download';
}

/** Adds " (1)", " (2)"... until neither the file nor its .part exists. */
export function uniquePath(dir: string, name: string): string {
  const { name: stem, ext } = path.parse(name);
  for (let i = 0; ; i++) {
    const candidate = path.join(dir, i === 0 ? name : `${stem} (${i})${ext}`);
    if (!existsSync(candidate) && !existsSync(`${candidate}.part`)) return candidate;
  }
}
