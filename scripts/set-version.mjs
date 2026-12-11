// Usage: node scripts/set-version.mjs <manifest.json> <version>
import { readFile, writeFile } from 'node:fs/promises';

const [file, version] = process.argv.slice(2);
if (!file || !/^\d+(\.\d+){0,3}$/.test(version || '')) {
  console.error('Usage: node scripts/set-version.mjs <manifest.json> <version like 1.2.3>');
  process.exit(1);
}
const manifest = JSON.parse(await readFile(file, 'utf8'));
manifest.version = version;
await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`${file}: version ${version}`);
