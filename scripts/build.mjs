import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = process.env.APP_VERSION || pkg.version;
const outdir = path.join(root, 'dist');

fs.mkdirSync(outdir, { recursive: true });

const shared = {
  bundle: true,
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  charset: 'utf8',
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
};

await build({
  ...shared,
  entryPoints: [path.join(root, 'src/backend/entry.ts')],
  platform: 'browser',
  format: 'iife',
  target: ['es2017'],
  outfile: path.join(outdir, 'quanx-backend.js'),
  banner: {
    js: `/* China Mobile Auto Checkin ${version} | Quantumult X HTTP Backend */`,
  },
});

await build({
  ...shared,
  entryPoints: [path.join(root, 'src/widget/flow-widget.ts')],
  platform: 'browser',
  format: 'iife',
  target: ['es2017'],
  outfile: path.join(outdir, 'flow-widget.js'),
  banner: {
    js: `/* China Mobile Flow Widget ${version} | Scriptable */`,
  },
});

await build({
  ...shared,
  entryPoints: [path.join(root, 'src/cli/entry.ts')],
  platform: 'node',
  format: 'iife',
  target: ['node20'],
  outfile: path.join(outdir, 'cli.js'),
  banner: {
    // A standalone .js may be loaded as CommonJS or ESM by its parent project.
    js: `#!/usr/bin/env node
/* China Mobile Auto Checkin ${version} | Node CLI */
import('node:module').then(({ createRequire }) => {
const require = createRequire(process.argv[1]);`,
  },
  footer: { js: '});' },
});

for (const name of ['quanx-backend.js', 'flow-widget.js', 'cli.js']) {
  const file = path.join(outdir, name);
  const size = fs.statSync(file).size;
  if (size === 0) throw new Error(`${name} is empty`);
  console.log(`${name}: ${size} bytes`);
}
console.log(`built version ${version}`);
