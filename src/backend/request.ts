import { decodeUtf8 } from '../core/crypto';
import { AppError, UsageError } from '../core/errors';
import { firstHeader } from '../core/http';
import { isRecord, type HeadersMap, type Runtime } from '../core/types';
import { decodeQueryComponent, parseUrl } from '../core/url';

export const API_PREFIX = '/checkin/v1';

export interface BackendRequest {
  method?: string;
  url?: string;
  path?: string;
  headers?: HeadersMap;
  body?: string;
  bodyBytes?: ArrayBuffer;
}

export type Params = Record<string, unknown>;

function sameToken(left: string, right: string): boolean {
  let difference = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    difference |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return difference === 0;
}

export function authorize(runtime: Runtime, req: BackendRequest): void {
  const header = (name: string) => firstHeader(req.headers, name);
  const expected = runtime.environment.variables?.token;
  if (expected) {
    const bearer = /^Bearer\s+(.+)$/i.exec(header('authorization'))?.[1]?.trim();
    const supplied = header('x-backend-token') || bearer;
    if (!supplied || !sameToken(supplied, expected)) {
      throw new AppError('缺少或无效的 Backend 访问令牌', 'UNAUTHORIZED', 401);
    }
  }
  // A browser can send form POSTs to a local backend even without CORS.
  const origin = header('origin');
  if (header('sec-fetch-site') === 'cross-site' || (origin && !isLocalOrigin(origin, header('host')))) {
    throw new AppError('拒绝跨站请求', 'CROSS_SITE_REQUEST', 403);
  }
}

function isLocalOrigin(origin: string, host: string): boolean {
  try {
    const parsed = parseUrl(origin);
    return ['http', 'https'].includes(parsed.scheme) &&
      ['127.0.0.1', '::1', 'localhost', 'quantumult-x'].includes(parsed.hostname) &&
      parsed.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

function parseFields(text: string): Params {
  const result: Params = Object.create(null);
  for (const pair of text.split('&')) {
    if (!pair) continue;
    const pos = pair.indexOf('=');
    const key = decodeQueryComponent(pos < 0 ? pair : pair.slice(0, pos));
    if (!key || key in result) throw new UsageError('请求中存在空字段或重复参数');
    result[key] = pos < 0 ? '' : decodeQueryComponent(pair.slice(pos + 1));
  }
  return result;
}

function requestText(req: BackendRequest): string {
  if (req.body || !req.bodyBytes?.byteLength) return (req.body ?? '').trim();
  try {
    return decodeUtf8(new Uint8Array(req.bodyBytes)).trim();
  } catch {
    throw new UsageError('请求体应使用 UTF-8 编码');
  }
}

function parseBody(req: BackendRequest, text: string): Params {
  if (!text) return {};
  const type = firstHeader(req.headers, 'content-type').split(';')[0]?.trim().toLowerCase();
  if (type === 'application/x-www-form-urlencoded' && !text.startsWith('{')) {
    return parseFields(text);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new UsageError('请求体不是合法 JSON');
  }
  if (!isRecord(value)) throw new UsageError('请求体必须是 JSON 对象');
  return value;
}

export function parseRequest(req: BackendRequest): { method: string; route: string; params: Params } {
  const urlPath = (req.url || '').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i, '').split('#')[0] || '';
  const path = (req.path || urlPath).split('#')[0] || '/';
  const pathname = (path.split('?')[0] || '/').replace(/\/+$/, '');
  if (!pathname.startsWith(API_PREFIX + '/')) throw notFound();
  const route = pathname.slice(API_PREFIX.length + 1);
  const source = path.includes('?') ? path : urlPath;
  const query = source.includes('?') ? parseFields(source.slice(source.indexOf('?') + 1)) : {};
  const text = requestText(req);
  const body = parseBody(req, text);
  for (const key of Object.keys(body)) {
    if (Object.prototype.hasOwnProperty.call(query, key)) throw new UsageError('URL 与请求体有重复参数');
  }
  // Some QX builds omit method. Never infer a write solely from a path visited
  // in the browser. A body, even {}, makes the request unambiguous.
  const method = req.method?.trim().toUpperCase() || (text ? 'POST' : 'GET');
  const params: Params = Object.assign(Object.create(null), query);
  for (const [key, value] of Object.entries(body)) params[key] = value;
  return { method, route, params };
}

export function notFound(): AppError {
  return new AppError(`未知接口，请使用 ${API_PREFIX}/ 下的路径`, 'NOT_FOUND', 404);
}

export function requireMethod(method: string, ...allowed: string[]): void {
  if (!allowed.includes(method)) throw new AppError('此接口不支持该请求方法', 'METHOD_NOT_ALLOWED', 405);
}

export function onlyFields(params: Params, allowed: readonly string[]): void {
  if (Object.keys(params).some((key) => !allowed.includes(key))) {
    throw new UsageError('请求包含不支持的字段，请核对参数名称');
  }
}

export function option(params: Params, ...names: string[]): unknown {
  const keys = names.filter((key) => params[key] !== undefined);
  if (keys.length > 1) throw new UsageError(`${names.join('/')} 不能同时指定`);
  return keys[0] ? params[keys[0]] : undefined;
}

export function flag(value: unknown, name: string, fallback = false): boolean {
  if (value === undefined) return fallback;
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  throw new UsageError(`${name} 需要布尔值`);
}

export function numeric(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  const n = typeof value === 'string' && /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)
    ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new UsageError(`${name} 需要非负数字`);
  return n;
}

export function requiredText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new UsageError(`请提供有效的 ${name}`);
  return value.trim();
}
