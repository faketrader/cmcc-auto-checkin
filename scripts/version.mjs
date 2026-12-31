import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { major } = JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf8'));
if (!Number.isSafeInteger(major) || major < 0) throw new Error('version.json 的 major 必须是非负整数');

const args = process.argv.slice(2).filter(arg => arg !== '--next');
const date = args[0] ?? new Date().toISOString().slice(0, 10).replaceAll('-', '');
const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;
const day = new Date(iso);
if (args.length > 1 || !/^\d{8}$/.test(date) || !Number.isFinite(day.getTime()) ||
    day.toISOString().slice(0, 10) !== iso) {
  throw new Error('请提供有效的 UTC 日期，格式为 yyyyMMdd');
}

// Git errors must abort the release. An unreadable tag list is not an empty day.
const prefix = `${major}.${date}.`;
const tags = execFileSync('git', ['tag', '--list', prefix + '*'], {
  cwd: root, encoding: 'utf8',
});
let next = 1;
for (const tag of tags.split(/\r?\n/)) {
  const suffix = tag.slice(prefix.length);
  if (!/^[1-9]\d*$/.test(suffix)) continue;
  next = Math.max(next, Number(suffix) + 1);
}
if (!Number.isSafeInteger(next)) throw new Error('当日版本序号超出安全整数范围');
console.log(prefix + next);
