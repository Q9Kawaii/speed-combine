// Writes the freshly built installer's size and version into the page.
import { readFileSync, statSync, writeFileSync } from 'node:fs';

const dir = import.meta.dirname;
const megabytes = Math.round(statSync(`${dir}/../release/Speed-Combine-Setup.exe`).size / 1e6);
const { version } = JSON.parse(readFileSync(`${dir}/../package.json`, 'utf8'));
const page = readFileSync(`${dir}/index.html`, 'utf8')
  .replace(/(<span data-size>)[^<]*/g, `$1${megabytes} MB`)
  .replace(/(<span data-version>)[^<]*/g, `$1${version}`);
writeFileSync(`${dir}/index.html`, page);
console.log(`page updated: ${megabytes} MB, version ${version}`);
