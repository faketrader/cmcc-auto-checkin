import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { constants as cryptoConstants } from 'node:crypto';
import zlib from 'node:zlib';
import { isRecord } from '../core/types';
import { errorMessage } from '../core/errors';
import { getRuntimeVersion } from '../core/logger';
import { CMLIVE_BASE } from '../services/extra';
import type {
  HeadersMap,
  JsonObject,
  PersistentStore,
  Runtime,
  Transport,
  TransportRequest,
  TransportResponse,
} from '../core/types';

const GENERIC_STATE_FILE = '.cmcc_backend_state.json';

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export function cliEntryPath(): string {
  const entry = path.resolve(process.argv[1] || 'dist/cli.js');
  return fs.existsSync(entry) ? fs.realpathSync(entry) : entry;
}

export function defaultStateDirectory(): string {
  const directory = path.dirname(cliEntryPath());
  return path.basename(directory) === 'dist' ? path.dirname(directory) : directory;
}

function scriptableDirectory(env: NodeJS.ProcessEnv): string {
  return env.CMCC_ICLOUD_DIR || path.join(
    env.HOME || os.homedir(), 'Library', 'Mobile Documents', 'iCloud~dk~simonbs~Scriptable', 'Documents',
  );
}

export function writePrivateFile(file: string, text: string): void {
  // A private directory keeps credentials inaccessible until the atomic rename.
  const tempDir = fs.mkdtempSync(path.join(path.dirname(file), '.cmcc-update-'));
  const temp = path.join(tempDir, 'data');
  try {
    fs.writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function readOptional(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

function directoryEntries(directory: string): string[] {
  try {
    return fs.readdirSync(directory);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  }
}

type FileLocation =
  | { kind: 'index'; directory: string; pattern: RegExp }
  | { kind: 'private' | 'snapshot'; file: string }
  | { kind: 'generic' };

const LEGACY_PREFIXES = new Map([
  ['profile', '.cmcc_session_'],
  ['jwt', '.cmcc_jwt_cache_'],
  ['mint', '.cmcc_mint_'],
  ['seed-state', '.cmcc_seed_state_'],
  ['flow-state', '.cmcc_flow_state_'],
]);

// The owner file also protects recovery. Only one contender can remove the
// dead owner's marker, so a second one cannot release its successor's lock.
function recoverAbandonedLock(lockDir: string): void {
  try {
    const directory = fs.lstatSync(lockDir);
    if (!directory.isDirectory()) throw new Error('本地账号索引锁路径无效');
    const entries = fs.readdirSync(lockDir);
    const [owner] = entries;
    if (!owner) {
      // Owner creation/removal is normally instantaneous.
      if (Date.now() - directory.mtimeMs > 10_000) fs.rmdirSync(lockDir);
      return;
    }
    if (entries.length !== 1 || !/^[1-9]\d*$/.test(owner)) throw new Error('本地账号索引锁内容无效');
    const marker = path.join(lockDir, owner);
    const file = fs.lstatSync(marker);
    if (!file.isFile() || file.size) throw new Error('本地账号索引锁标记无效');
    try {
      process.kill(Number(owner), 0);
      return;
    } catch (error) {
      if (!hasCode(error, 'ESRCH')) return;
    }
    fs.unlinkSync(marker);
    fs.rmdirSync(lockDir);
  } catch (error) {
    if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTEMPTY')) throw error;
  }
}

export class NodeFileStore implements PersistentStore {
  private readonly genericFile: string;
  private readonly root: string;
  private readonly iCloud: string;
  private locked = false;

  constructor(
    root = process.env.CMCC_STATE_DIR || defaultStateDirectory(),
    iCloud = scriptableDirectory(process.env),
  ) {
    this.root = path.resolve(root);
    this.iCloud = path.resolve(iCloud);
    this.genericFile = path.join(this.root, GENERIC_STATE_FILE);
  }

  private loadGeneric(): Record<string, string> {
    const raw = readOptional(this.genericFile);
    if (raw === undefined) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('本地账号索引不是合法 JSON，已停止写入');
    }
    if (!isRecord(parsed)) throw new Error('本地账号索引必须是对象');
    const values: Record<string, string> = Object.create(null);
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') throw new Error('本地账号索引含无效字段');
      values[key] = value;
    }
    return values;
  }

  withLock<T>(_key: string, operation: () => T): T {
    // All generic keys share one JSON file. The callback is synchronous and
    // may call set() when assigning an account slot.
    if (this.locked) return operation();
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const lockDir = this.genericFile + '.lock';
    const owner = path.join(lockDir, String(process.pid));
    const deadline = performance.now() + 3_000;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      try {
        fs.mkdirSync(lockDir, { mode: 0o700 });
        break;
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
        recoverAbandonedLock(lockDir);
        if (performance.now() >= deadline) throw new Error('本地账号索引锁等待超时');
        Atomics.wait(wait, 0, 0, 10);
      }
    }
    try {
      fs.writeFileSync(owner, '', { flag: 'wx', mode: 0o600 });
      this.locked = true;
      return operation();
    } finally {
      const acquired = this.locked;
      this.locked = false;
      if (acquired) fs.unlinkSync(owner);
      fs.rmdirSync(lockDir);
    }
  }

  private updateGeneric(key: string, value?: string): void {
    this.withLock(key, () => {
      const state = this.loadGeneric();
      if (state[key] === value) return;
      if (value === undefined) delete state[key];
      else state[key] = value;
      writePrivateFile(this.genericFile, JSON.stringify(state));
    });
  }

  private mappedPath(key: string): FileLocation {
    if (key === 'profile-index') {
      return { kind: 'index', directory: this.root, pattern: /^\.cmcc_session_(\d{4}(?:_a\d+)?)\.json$/ };
    }
    const [kind, slot, timestamp, extra] = key.split(':');
    if (!kind || !slot || !/^[A-Za-z0-9_-]+$/.test(slot) || extra !== undefined) return { kind: 'generic' };
    if (kind === 'flow-snapshot' && timestamp && /^\d+$/.test(timestamp)) {
      return { kind: 'snapshot', file: path.join(this.iCloud, `flow_${slot}_${timestamp}.json`) };
    }
    if (timestamp !== undefined) return { kind: 'generic' };
    if (kind === 'flow-latest') {
      return { kind: 'snapshot', file: path.join(this.iCloud, `flow_${slot}.json`) };
    }
    if (kind === 'flow-snapshot-index') {
      return { kind: 'index', directory: this.iCloud, pattern: new RegExp(`^flow_${slot}_([1-9][0-9]*)[.]json$`) };
    }
    const prefix = LEGACY_PREFIXES.get(kind);
    return prefix
      ? { kind: 'private', file: path.join(this.root, prefix + slot + '.json') }
      : { kind: 'generic' };
  }

  get(key: string): string | undefined {
    const location = this.mappedPath(key);
    if (location.kind === 'index') {
      // The files are authoritative, including snapshots written by Python.
      const entries = directoryEntries(location.directory).flatMap((name) => {
        const item = location.pattern.exec(name)?.[1];
        return item ? [item] : [];
      });
      return JSON.stringify(key === 'profile-index'
        ? entries.sort()
        : entries.map(Number).filter(Number.isSafeInteger).sort((a, b) => a - b));
    }
    if (location.kind === 'generic') return this.loadGeneric()[key];
    return readOptional(location.file);
  }

  set(key: string, value: string): void {
    const location = this.mappedPath(key);
    if (location.kind === 'index') return;
    if (location.kind === 'generic') return this.updateGeneric(key, value);
    if (location.kind === 'snapshot') {
      // iCloud requires an in-place update to keep the original inode.
      const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = fs.constants;
      const fd = fs.openSync(location.file, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600);
      try {
        fs.fchmodSync(fd, 0o600);
        fs.writeFileSync(fd, value, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return;
    }
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    writePrivateFile(location.file, value);
  }

  remove(key: string): void {
    const location = this.mappedPath(key);
    if (location.kind === 'index') return;
    if (location.kind === 'generic') return this.updateGeneric(key);
    try {
      fs.unlinkSync(location.file);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
  }

  rootDirectory(): string {
    return this.root;
  }

  iCloudDirectory(): string {
    return this.iCloud;
  }
}

function decodeBody(buffer: Buffer, encoding: string): Buffer {
  const value = encoding.toLowerCase().trim();
  if (!value || value === 'identity') return buffer;
  if (value === 'gzip' || value === 'x-gzip') return zlib.gunzipSync(buffer);
  if (value === 'deflate') {
    try {
      return zlib.inflateSync(buffer);
    } catch {
      return zlib.inflateRawSync(buffer);
    }
  }
  if (value === 'br') {
    return zlib.brotliDecompressSync(buffer);
  }
  return buffer;
}

const mobileHosts = new Set([
  'wx.10086.cn', 'touch.10086.cn', 'client.app.coc.10086.cn', 'clientaccess.10086.cn',
  new URL(CMLIVE_BASE).hostname,
]);

export function usesLegacyTls(hostname: string): boolean {
  return mobileHosts.has(hostname.toLowerCase().replace(/\.$/, ''));
}

class NodeTransport implements Transport {
  request(request: TransportRequest): Promise<TransportResponse> {
    return new Promise((resolve, reject) => {
      const target = new URL(request.url);
      const isHttps = target.protocol === 'https:';
      if (!isHttps && target.protocol !== 'http:') {
        throw new Error(`不支持的协议: ${target.protocol}`);
      }
      if (target.username || target.password) throw new Error('URL 不支持内嵌凭证');
      const { timeoutMs } = request;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 0x7fffffff) {
        throw new Error('请求超时时间无效');
      }
      const headers = { ...request.headers };
      const body = request.body === undefined ? undefined : Buffer.from(request.body, 'utf8');
      if (body && !Object.keys(headers).some((key) => key.toLowerCase() === 'content-length')) {
        headers['Content-Length'] = String(body.length);
      }
      const options: https.RequestOptions = {
        method: request.method,
        headers,
        rejectUnauthorized: true,
      };
      if (isHttps && usesLegacyTls(target.hostname)) {
        options.ciphers = 'DEFAULT@SECLEVEL=1';
        if (['client.app.coc.10086.cn', 'clientaccess.10086.cn'].includes(target.hostname)) {
          options.secureOptions = cryptoConstants.SSL_OP_LEGACY_SERVER_CONNECT;
        }
      }
      const client = isHttps ? https : http;
      // Passing the URL lets Node handle IPv6 brackets and escaped paths.
      const req = client.request(target, options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          try {
            if (!res.complete || !res.statusCode) throw new Error('HTTP 响应不完整');
            const raw = Buffer.concat(chunks);
            const encoding = res.headers['content-encoding'] || '';
            const decoded = raw.length === 0 ? raw : decodeBody(raw, encoding);
            const headersOut: HeadersMap = Object.create(null);
            for (const [key, values] of Object.entries(res.headersDistinct)) {
              if (values) headersOut[key] = values;
            }
            resolve({ statusCode: res.statusCode, headers: headersOut, body: decoded.toString('utf8') });
          } catch (error) {
            reject(error);
          }
        });
      });
      // Socket inactivity alone omits DNS and connection establishment.
      const timer = setTimeout(() => req.destroy(new Error(`请求超时（${timeoutMs}ms）`)), timeoutMs);
      req.once('close', () => clearTimeout(timer));
      req.once('error', reject);
      req.end(body);
    });
  }
}

export interface NodeRuntime extends Runtime {
  readonly fileStore: NodeFileStore;
  readonly widgetSource: string;
}

function widgetVersion(source: string): string {
  return / (v\d+) /.exec(source)?.[1] ?? '';
}

function syncWidget(source: string, directory: string, state: JsonObject, tail: string): string | undefined {
  if (!fs.existsSync(source)) return undefined;
  const destination = path.join(directory, 'flow.js');
  try {
    const mtime = fs.statSync(source).mtimeMs;
    const wanted = widgetVersion(fs.readFileSync(source, 'utf8'));
    let reported = '';
    try {
      const log = fs.readFileSync(path.join(directory, `flow_widget_${tail}.log`), 'utf8');
      reported = widgetVersion(log.trim().split(/\r?\n/).pop() ?? '');
    } catch {
      // A delayed iCloud log must not block publishing the widget.
    }
    const lagging = wanted && reported && reported !== wanted;
    if (state.widget_mtime === mtime && !lagging && fs.existsSync(destination)) return undefined;
    fs.copyFileSync(source, destination);
    state.widget_mtime = mtime;
    return `已同步 flow.js(${wanted}) → ${destination}`;
  } catch (error) {
    return `同步 flow.js 失败: ${errorMessage(error)}`;
  }
}

export function createNodeRuntime(options: { root?: string; env?: NodeJS.ProcessEnv } = {}): NodeRuntime {
  const env = options.env ?? process.env;
  const fileStore = new NodeFileStore(
    options.root || env.CMCC_STATE_DIR || defaultStateDirectory(), scriptableDirectory(env),
  );
  const sourcePath = cliEntryPath();
  const widgetSource = path.resolve(env.CMCC_WIDGET_SOURCE || path.join(path.dirname(sourcePath), 'flow-widget.js'));
  return {
    kind: 'node',
    version: getRuntimeVersion(),
    store: fileStore,
    fileStore,
    widgetSource,
    transport: new NodeTransport(),
    environment: {
      executor: 'cli',
      version: process.version,
      sourcePath,
      variables: env.CMCC_BACKEND_TOKEN ? { token: env.CMCC_BACKEND_TOKEN } : {},
    },
    sleep(ms: number): Promise<void> {
      return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
    },
    now(): number {
      return Date.now() / 1000;
    },
    log(message: string): void {
      console.error(String(message));
    },
    notify(): void {
      // Native notifications are supplied through ServerChan/Bark in config.
    },
    flowStorageIssue(): string | undefined {
      const directory = fileStore.iCloudDirectory();
      if (fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) return undefined;
      return (
        `找不到目录 ${directory}\n` +
        '先在 iPhone 上安装 Scriptable（免费）并打开一次，目录才会出现。'
      );
    },
    syncFlowWidget(state, tail) {
      return syncWidget(widgetSource, fileStore.iCloudDirectory(), state, tail);
    },
  };
}
