import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { constants as cryptoConstants } from 'node:crypto';
import zlib from 'node:zlib';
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

export function defaultStateDirectory(): string {
  let entry = path.resolve(process.argv[1] || path.join(process.cwd(), 'dist/cli.js'));
  try {
    entry = fs.realpathSync(entry);
  } catch {
    // A virtual argv path can be used before any file exists.
  }
  const directory = path.dirname(entry);
  return path.basename(directory) === 'dist' ? path.dirname(directory) : process.cwd();
}

function scriptableDirectory(): string {
  return (
    process.env.CMCC_ICLOUD_DIR ||
    path.join(
      os.homedir(),
      'Library',
      'Mobile Documents',
      'iCloud~dk~simonbs~Scriptable',
      'Documents',
    )
  );
}

export class NodeFileStore implements PersistentStore {
  private readonly genericFile: string;
  private generic: Record<string, string>;
  private readonly root: string;
  private readonly iCloud: string;

  constructor(
    root = process.env.CMCC_STATE_DIR || defaultStateDirectory(),
    iCloud = scriptableDirectory(),
  ) {
    this.root = path.resolve(root);
    this.iCloud = path.resolve(iCloud);
    fs.mkdirSync(this.root, { recursive: true });
    this.genericFile = path.join(this.root, GENERIC_STATE_FILE);
    this.generic = this.loadGeneric();
  }

  private loadGeneric(): Record<string, string> {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.genericFile, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private saveGeneric(): void {
    const temp = `${this.genericFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.generic), { mode: 0o600 });
    fs.renameSync(temp, this.genericFile);
  }

  private mappedPath(key: string): { file?: string; generic?: boolean; direct?: boolean } {
    let match = /^profile:([A-Za-z0-9_-]+)$/.exec(key);
    if (match) return { file: path.join(this.root, `.cmcc_session_${match[1]}.json`) };
    match = /^jwt:([A-Za-z0-9_-]+)$/.exec(key);
    if (match) return { file: path.join(this.root, `.cmcc_jwt_cache_${match[1]}.json`) };
    match = /^mint:([A-Za-z0-9_-]+)$/.exec(key);
    if (match) return { file: path.join(this.root, `.cmcc_mint_${match[1]}.json`) };
    match = /^seed-state:([A-Za-z0-9_-]+)$/.exec(key);
    if (match) return { file: path.join(this.root, `.cmcc_seed_state_${match[1]}.json`) };
    match = /^flow-state:([A-Za-z0-9_-]+)$/.exec(key);
    if (match) return { file: path.join(this.root, `.cmcc_flow_state_${match[1]}.json`) };
    match = /^flow-latest:([A-Za-z0-9_-]+)$/.exec(key);
    if (match) return { file: path.join(this.iCloud, `flow_${match[1]}.json`), direct: true };
    match = /^flow-snapshot:([A-Za-z0-9_-]+):(\d+)$/.exec(key);
    if (match) {
      return { file: path.join(this.iCloud, `flow_${match[1]}_${match[2]}.json`), direct: true };
    }
    return { generic: true };
  }

  private scanProfileTails(): string[] {
    try {
      return fs
        .readdirSync(this.root)
        .map((name) => /^\.cmcc_session_([A-Za-z0-9_-]+)\.json$/.exec(name)?.[1])
        .filter((value): value is string => Boolean(value))
        .sort();
    } catch {
      return [];
    }
  }

  private flowSnapshotTimestamps(tail: string): number[] {
    const values = new Set<number>();
    try {
      const stored = JSON.parse(this.generic[`flow-snapshot-index:${tail}`] || '[]');
      if (Array.isArray(stored)) {
        for (const value of stored) {
          const timestamp = Number(value);
          if (Number.isSafeInteger(timestamp) && timestamp > 0) values.add(timestamp);
        }
      }
    } catch {
      // Corrupt state is rebuilt from the snapshot filenames below.
    }
    try {
      const prefix = `flow_${tail}_`;
      for (const name of fs.readdirSync(this.iCloud)) {
        if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
        const raw = name.slice(prefix.length, -'.json'.length);
        if (!/^\d+$/.test(raw)) continue;
        const timestamp = Number(raw);
        if (Number.isSafeInteger(timestamp) && timestamp > 0) values.add(timestamp);
      }
    } catch {
      // A missing iCloud directory simply has no legacy snapshots to index.
    }
    return Array.from(values).sort((a, b) => a - b);
  }

  get(key: string): string | undefined {
    if (key === 'profile-index') return JSON.stringify(this.scanProfileTails());
    const snapshotIndex = /^flow-snapshot-index:([A-Za-z0-9_-]+)$/.exec(key);
    if (snapshotIndex) return JSON.stringify(this.flowSnapshotTimestamps(snapshotIndex[1] as string));
    const mapped = this.mappedPath(key);
    if (mapped.generic) return this.generic[key];
    try {
      return fs.readFileSync(mapped.file as string, 'utf8');
    } catch {
      return undefined;
    }
  }

  set(key: string, value: string): void {
    if (key === 'profile-index') return;
    const mapped = this.mappedPath(key);
    if (mapped.generic) {
      this.generic[key] = value;
      this.saveGeneric();
      return;
    }
    const file = mapped.file as string;
    if (mapped.direct) {
      fs.writeFileSync(file, value, 'utf8');
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, value, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, file);
  }

  remove(key: string): void {
    const mapped = this.mappedPath(key);
    if (mapped.generic) {
      delete this.generic[key];
      this.saveGeneric();
      return;
    }
    try {
      fs.unlinkSync(mapped.file as string);
    } catch {
      // Missing keys are already removed.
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
  if (value === 'br' && typeof zlib.brotliDecompressSync === 'function') {
    return zlib.brotliDecompressSync(buffer);
  }
  return buffer;
}

export function usesLegacyTls(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === '10086.cn' || host.endsWith('.10086.cn')) return true;
  return host === new URL(CMLIVE_BASE).hostname.toLowerCase();
}

class NodeTransport implements Transport {
  request(request: TransportRequest): Promise<TransportResponse> {
    return new Promise((resolve, reject) => {
      let target: URL;
      try {
        target = new URL(request.url);
      } catch (error) {
        reject(new Error(`URL 不合法: ${errorMessage(error)}`));
        return;
      }
      const isHttps = target.protocol === 'https:';
      if (!isHttps && target.protocol !== 'http:') {
        reject(new Error(`不支持的协议: ${target.protocol}`));
        return;
      }
      const headers: Record<string, string> = { ...request.headers };
      const body = request.body === undefined ? undefined : Buffer.from(request.body, 'utf8');
      if (
        body &&
        !Object.keys(headers).some((key) => key.toLowerCase() === 'content-length')
      ) {
        headers['Content-Length'] = String(body.length);
      }
      const options: https.RequestOptions = {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: request.method,
        headers,
        rejectUnauthorized: true,
      };
      if (isHttps) {
        if (usesLegacyTls(target.hostname)) {
          options.ciphers = 'DEFAULT@SECLEVEL=1';
          options.secureOptions =
            (options.secureOptions || 0) | cryptoConstants.SSL_OP_LEGACY_SERVER_CONNECT;
        }
      }
      const client = isHttps ? https : http;
      const req = client.request(options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            const raw = Buffer.concat(chunks);
            const encoding = String(res.headers['content-encoding'] || '');
            const decoded = decodeBody(raw, encoding);
            const headersOut: HeadersMap = {};
            for (let i = 0; i < res.rawHeaders.length; i += 2) {
              const name = res.rawHeaders[i] as string;
              const value = res.rawHeaders[i + 1] as string;
              const key = name.toLowerCase();
              const existing = headersOut[key];
              if (existing === undefined) headersOut[key] = [value];
              else if (Array.isArray(existing)) existing.push(value);
              else headersOut[key] = [existing, value];
            }
            resolve({
              statusCode: res.statusCode || 0,
              headers: headersOut,
              body: decoded.toString('utf8'),
            });
          } catch (error) {
            reject(error);
          }
        });
      });
      req.setTimeout(request.timeoutMs || 30000, () => {
        req.destroy(new Error(`请求超时（${request.timeoutMs || 30000}ms）`));
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }
}

export interface NodeRuntime extends Runtime {
  readonly fileStore: NodeFileStore;
}

export function createNodeRuntime(options: { root?: string; env?: Record<string, string | undefined> } = {}): NodeRuntime {
  const fileStore = new NodeFileStore(options.root);
  return {
    kind: 'node',
    version: getRuntimeVersion(),
    store: fileStore,
    fileStore,
    transport: new NodeTransport(),
    environment: {
      executor: 'cli',
      version: process.version,
      sourcePath: process.argv[1] || '',
      variables: process.env.CMCC_BACKEND_TOKEN
        ? { token: process.env.CMCC_BACKEND_TOKEN }
        : {},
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
      if (fs.existsSync(directory)) return undefined;
      return (
        `找不到 ${directory}\n` +
        '先在 iPhone 上安装 Scriptable（免费）并打开一次，目录才会出现。'
      );
    },
    syncFlowWidget(state: JsonObject, tail: string): string | undefined {
      const source =
        process.env.CMCC_WIDGET_SOURCE ||
        path.join(
          path.dirname(
            path.resolve(process.argv[1] || path.join(process.cwd(), 'dist/cli.js')),
          ),
          'flow-widget.js',
        );
      if (!fs.existsSync(source)) return undefined;
      const destination = path.join(fileStore.iCloudDirectory(), 'flow.js');
      const sourceText = fs.readFileSync(source, 'utf8');
      const versionMatch = / v(\d+) /.exec(sourceText);
      const wantedVersion = versionMatch ? `v${versionMatch[1]}` : '';
      let phoneVersion = '';
      try {
        const lines = fs
          .readFileSync(
            path.join(fileStore.iCloudDirectory(), `flow_widget_${tail}.log`),
            'utf8',
          )
          .trim()
          .split(/\r?\n/);
        const last = lines[lines.length - 1] || '';
        const match = / (v\d+) /.exec(last);
        phoneVersion = match ? (match[1] as string) : '';
      } catch {
        phoneVersion = '';
      }
      const mtime = fs.statSync(source).mtimeMs;
      const lagging = Boolean(
        tail && wantedVersion && phoneVersion && phoneVersion !== wantedVersion,
      );
      if (state.widget_mtime === mtime && !lagging && fs.existsSync(destination)) {
        return undefined;
      }
      try {
        fs.copyFileSync(source, destination);
        state.widget_mtime = mtime;
        return `已同步 flow.js(${wantedVersion}) → ${destination}`;
      } catch (error) {
        return `同步 flow.js 失败: ${errorMessage(error)}`;
      }
    },
  };
}
