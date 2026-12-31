import fs from 'node:fs';
import path from 'node:path';
import { parseAccountConfig } from '../core/config';
import { UsageError } from '../core/errors';
import { isRecord, type AccountConfig } from '../core/types';
import { writePrivateFile } from './node-runtime';

function readJsonFile(file: string, optional: boolean): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      if (optional) return {};
      throw new UsageError(`配置文件不存在: ${file}`);
    }
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Node's SyntaxError can contain a fragment of the original credentials.
    throw new UsageError(`配置文件不是合法 JSON: ${file}`);
  }
  if (!isRecord(value)) throw new UsageError('配置文件必须是 JSON 对象');
  return value;
}

export function readConfig(file: string, optional = false): AccountConfig {
  return parseAccountConfig(readJsonFile(path.resolve(file), optional));
}

export function writeConfigToken(file: string, phone: string, cookie: string): void {
  // Replace the target of a config symlink, preserving the link and extra keys.
  const target = fs.realpathSync(file);
  const raw = readJsonFile(target, false);
  if (parseAccountConfig(raw).phone !== phone) {
    throw new UsageError('配置文件手机号与续期账号不一致，已停止回写');
  }
  fs.accessSync(target, fs.constants.W_OK);
  raw.app_token = cookie;
  writePrivateFile(target, JSON.stringify(raw, null, 2) + '\n');
}
