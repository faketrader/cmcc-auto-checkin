import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const majorFile = JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf8'));
const major = Number(process.env.VERSION_MAJOR || majorFile.major);
if (!Number.isInteger(major) || major < 0) {
  throw new Error(`invalid major version: ${major}`);
}

const args = process.argv.slice(2);
const dateArg = args.find((arg) => /^\d{8}$/.test(arg));
const now = new Date();
const date = dateArg || [
  now.getUTCFullYear(),
  String(now.getUTCMonth() + 1).padStart(2, '0'),
  String(now.getUTCDate()).padStart(2, '0'),
].join('');

let tags = [];
try {
  tags = execFileSync('git', ['tag', '--list'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).split(/\r?\n/).filter(Boolean);
} catch {
  tags = [];
}

const prefix = `${major}.${date}.`;
const used = tags
  .filter((tag) => tag.startsWith(prefix))
  .map((tag) => Number(tag.slice(prefix.length)))
  .filter((value) => Number.isInteger(value) && value > 0);
const next = Math.max(0, ...used) + 1;
console.log(`${major}.${date}.${next}`);
