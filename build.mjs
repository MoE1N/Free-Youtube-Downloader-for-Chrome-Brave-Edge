import * as esbuild from 'esbuild';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const watch = process.argv.includes('--watch');
const outdir = 'dist';

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
await cp('static', outdir, { recursive: true });
await cp('LICENSE', join(outdir, 'LICENSE'));
await writeFile(join(outdir, 'THIRD_PARTY_LICENSES.txt'), await thirdPartyLicenses());

const options = {
  entryPoints: {
    background: 'src/background.js',
    extractor: 'src/extractor.js',
    offscreen: 'src/offscreen.js',
    popup: 'src/popup.js',
    sandbox: 'src/sandbox.js',
  },
  outdir,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome116'],
  conditions: ['browser'],
  minify: !watch,
  sourcemap: watch ? 'inline' : false,
  legalComments: 'none',
  logLevel: 'info',
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log('Watching for changes...');
} else {
  await esbuild.build(options);
}

// The bundle drops license comments, so ship the licenses of bundled packages alongside it.
async function thirdPartyLicenses() {
  const { dependencies = {} } = JSON.parse(await readFile('package.json', 'utf8'));
  const seen = new Set();
  const sections = [];
  const visit = async (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    const dir = join('node_modules', name);
    let pkg;
    try {
      pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    } catch {
      return;
    }
    const file = (await readdir(dir)).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
    const text = file ? await readFile(join(dir, file), 'utf8') : `License: ${pkg.license || 'unknown'}`;
    const source = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url || '';
    sections.push(`${pkg.name} ${pkg.version} (${pkg.license || 'unknown'})${source ? `\n${source}` : ''}\n\n${text.trim()}`);
    for (const dep of Object.keys(pkg.dependencies || {})) await visit(dep);
  };
  for (const name of Object.keys(dependencies)) await visit(name);
  return `${sections.join(`\n\n${'='.repeat(72)}\n\n`)}\n`;
}
