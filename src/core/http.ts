import { HttpStatusError, NetworkError, UsageError, errorMessage } from './errors';
import type {
  HeadersMap,
  Runtime,
  TransportRequest,
  TransportResponse,
} from './types';
import { assertSafeUrl } from './security';
import { parseUrl, resolveUrl, type ParsedUrl } from './url';

const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const INVALID_HEADER_VALUE = /[\u0000-\u0008\u000a-\u001f\u007f]/;

export function headerValues(headers: HeadersMap | undefined, name: string): string[] {
  if (!headers) return [];
  const wanted = name.toLowerCase();
  const values: string[] = [];
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const value = headers[key];
    if (Array.isArray(value)) {
      for (const item of value) values.push(String(item));
    } else if (value !== undefined && value !== null) {
      values.push(String(value));
    }
  }
  return values;
}

export function firstHeader(headers: HeadersMap | undefined, name: string): string {
  return headerValues(headers, name)[0] || '';
}

export function setHeader(
  headers: Record<string, string>,
  name: string,
  value: string,
): Record<string, string> {
  deleteHeader(headers, name);
  headers[name] = value;
  return headers;
}

export function hasHeader(headers: Record<string, string>, name: string): boolean {
  const wanted = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === wanted);
}

export function deleteHeader(headers: Record<string, string>, name: string): void {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) delete headers[key];
  }
}

interface CookieEntry {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  expires: number;
}

function splitSetCookieHeader(value: string): string[] {
  const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const output: string[] = [];
  for (const line of lines) {
    const pieces = line.split(/,(?=\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+=)/);
    for (const piece of pieces) {
      const trimmed = piece.trim();
      if (trimmed) output.push(trimmed);
    }
  }
  return output;
}

function defaultCookiePath(pathname: string): string {
  if (!pathname.startsWith('/')) return '/';
  const slash = pathname.lastIndexOf('/');
  return slash <= 0 ? '/' : pathname.slice(0, slash);
}

function domainMatches(host: string, cookie: CookieEntry): boolean {
  if (host === cookie.domain) return true;
  if (cookie.hostOnly || host.includes(':') || /^[0-9.]+$/.test(host)) return false;
  return host.endsWith(`.${cookie.domain}`);
}

function pathMatches(pathname: string, cookiePath: string): boolean {
  if (pathname === cookiePath) return true;
  if (!pathname.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || pathname[cookiePath.length] === '/';
}

export class CookieJar {
  private entries: CookieEntry[] = [];

  constructor(private readonly nowMs: () => number = Date.now) {}

  private removeMatching(cookie: CookieEntry): void {
    this.entries = this.entries.filter((entry) =>
      entry.name !== cookie.name || entry.domain !== cookie.domain || entry.path !== cookie.path,
    );
  }

  storeFromResponse(url: string, headers: HeadersMap, nowMs = this.nowMs()): void {
    const parsed = parseUrl(url);
    const nowSeconds = nowMs / 1000;
    this.entries = this.entries.filter((entry) => entry.expires > nowSeconds);
    const raw: string[] = [];
    for (const value of headerValues(headers, 'set-cookie')) raw.push(...splitSetCookieHeader(value));
    for (const line of raw) {
      const parts = line.split(';');
      const pair = (parts.shift() || '').trim();
      const equals = pair.indexOf('=');
      if (equals <= 0) continue;
      const name = pair.slice(0, equals).trim();
      const value = pair.slice(equals + 1).trim();
      if (!HTTP_TOKEN.test(name) || INVALID_HEADER_VALUE.test(value)) continue;
      const cookie: CookieEntry = {
        name,
        value,
        domain: parsed.hostname,
        hostOnly: true,
        path: '',
        secure: false,
        expires: Number.POSITIVE_INFINITY,
      };
      for (const rawAttribute of parts) {
        const attribute = rawAttribute.trim();
        if (!attribute) continue;
        const at = attribute.indexOf('=');
        const key = (at >= 0 ? attribute.slice(0, at) : attribute).trim().toLowerCase();
        const attrValue = at >= 0 ? attribute.slice(at + 1).trim() : '';
        if (key === 'domain' && attrValue) {
          cookie.domain = attrValue.toLowerCase().replace(/^\./, '');
          cookie.hostOnly = false;
        } else if (key === 'path') {
          cookie.path = attrValue.startsWith('/') ? attrValue : '';
        } else if (key === 'secure') {
          cookie.secure = true;
        } else if (key === 'max-age' && /^-?\d+$/.test(attrValue)) {
          const seconds = Number(attrValue);
          if (Number.isFinite(seconds)) cookie.expires = nowSeconds + seconds;
        } else if (key === 'expires' && cookie.expires === Number.POSITIVE_INFINITY) {
          const timestamp = Date.parse(attrValue);
          if (Number.isFinite(timestamp)) cookie.expires = Math.floor(timestamp / 1000);
        }
      }
      // Validate scope before deletion as well as insertion. A foreign response
      // must not invalidate another site's existing session.
      if (!domainMatches(parsed.hostname, cookie)) continue;
      if (!cookie.hostOnly && (!cookie.domain.includes('.') ||
        /^(?:co|com|org|gov|net|edu|ac)\.[a-z]{2}$/.test(cookie.domain))) continue;
      if (cookie.secure && parsed.scheme !== 'https') continue;
      if (/^__secure-/i.test(name) && !cookie.secure) continue;
      if (/^__host-/i.test(name) && (!cookie.secure || !cookie.hostOnly || cookie.path !== '/')) continue;
      // __Host- requires an explicit Path=/, even if the default path is /.
      if (!cookie.path) cookie.path = defaultCookiePath(parsed.pathname);
      this.removeMatching(cookie);
      if (cookie.expires > nowSeconds) this.entries.push(cookie);
    }
  }

  private matching(url?: string, nowMs = this.nowMs()): CookieEntry[] {
    const nowSeconds = nowMs / 1000;
    this.entries = this.entries.filter((entry) => entry.expires > nowSeconds);
    if (!url) return this.entries;
    const parsed = parseUrl(url);
    return this.entries
      .filter(
        (entry) =>
          domainMatches(parsed.hostname, entry) &&
          pathMatches(parsed.pathname, entry.path) &&
          (!entry.secure || parsed.scheme === 'https'),
      )
      .sort((a, b) => b.path.length - a.path.length);
  }

  headerFor(url: string, nowMs = this.nowMs()): string {
    return this.matching(url, nowMs)
      .map((entry) => `${entry.name}=${entry.value}`)
      .join('; ');
  }

  get(name: string, url?: string): string | undefined {
    const candidates = this.matching(url);
    if (url) return candidates.find((entry) => entry.name === name)?.value;
    return candidates.slice().reverse().find((entry) => entry.name === name)?.value;
  }

  names(url?: string): string[] {
    return this.matching(url).map((entry) => entry.name);
  }

  set(name: string, value: string, domain: string, path = '/'): void {
    const cookie: CookieEntry = {
      name,
      value,
      domain: domain.toLowerCase().replace(/^\./, ''),
      hostOnly: !domain.startsWith('.'),
      path,
      secure: false,
      expires: Number.POSITIVE_INFINITY,
    };
    this.removeMatching(cookie);
    this.entries.push(cookie);
  }

  snapshot(): CookieEntry[] {
    return this.matching().map((entry) => ({ ...entry }));
  }
}

export class HttpResponse {
  readonly statusCode: number;
  readonly headers: HeadersMap;
  readonly body: string;

  constructor(response: TransportResponse) {
    this.statusCode = response.statusCode;
    this.headers = response.headers || {};
    this.body = response.body === undefined || response.body === null ? '' : String(response.body);
  }

  header(name: string): string {
    return firstHeader(this.headers, name);
  }

  json<T = unknown>(): T {
    try {
      return JSON.parse(this.body.replace(/^\ufeff/, ''));
    } catch {
      throw new NetworkError(`响应非 JSON（HTTP ${this.statusCode}）`);
    }
  }

  raiseForStatus(): this {
    if (this.statusCode >= 400) throw new HttpStatusError(this);
    return this;
  }
}

export type RequestOptions = {
  headers?: Record<string, string>;
  timeoutMs?: number;
  allowRedirects?: boolean;
} & ({ json: unknown; body?: never } | { body?: string; json?: never });

const SAFE_REDIRECT_HEADERS = new Set(['accept', 'accept-language', 'accept-encoding', 'user-agent']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;

function httpsAuthority(url: ParsedUrl): string {
  return url.host.toLowerCase().replace(/:0*443$/, '');
}

export class HttpClient {
  readonly cookies: CookieJar;
  readonly defaults: Record<string, string> = {};
  private readonly policy?: string;

  constructor(
    protected readonly runtime: Runtime,
    options: { headers?: Record<string, string>; policy?: string } = {},
  ) {
    for (const [name, value] of Object.entries(options.headers || {})) {
      setHeader(this.defaults, name, value);
    }
    this.cookies = new CookieJar(() => runtime.now() * 1000);
    this.policy = options.policy;
  }

  get(url: string, options: RequestOptions = {}): Promise<HttpResponse> {
    return this.request('GET', url, options);
  }

  post(url: string, options: RequestOptions = {}): Promise<HttpResponse> {
    return this.request('POST', url, options);
  }

  async request(method: string, url: string, options: RequestOptions = {}): Promise<HttpResponse> {
    let currentMethod = method.toUpperCase();
    let current = assertSafeUrl(url);
    let currentBody = options.json !== undefined ? JSON.stringify(options.json) : options.body;
    let jar = this.cookies;
    const headers = { ...this.defaults };
    for (const [name, value] of Object.entries(options.headers || {})) setHeader(headers, name, value);
    if (options.json !== undefined && !hasHeader(headers, 'content-type')) {
      setHeader(headers, 'Content-Type', 'application/json;charset=UTF-8');
    }

    for (let redirect = 0; ; redirect++) {
      const currentUrl = current.origin + current.pathAndQuery;
      const hopHeaders = { ...headers };
      const cookie = jar.headerFor(currentUrl);
      if (cookie && !hasHeader(hopHeaders, 'cookie')) setHeader(hopHeaders, 'Cookie', cookie);
      for (const [name, value] of Object.entries(hopHeaders)) {
        if (!HTTP_TOKEN.test(name) || INVALID_HEADER_VALUE.test(value)) {
          throw new UsageError('HTTP 请求头格式不合法');
        }
      }
      const transportRequest: TransportRequest = {
        url: currentUrl,
        method: currentMethod,
        headers: hopHeaders,
        body: currentBody,
        timeoutMs: options.timeoutMs ?? 30000,
        followRedirects: false,
        policy: this.policy,
      };
      let response: TransportResponse;
      try {
        response = await this.runtime.transport.request(transportRequest);
      } catch (error) {
        throw new NetworkError(errorMessage(error).slice(0, 160) || '网络请求失败');
      }
      if (!Number.isInteger(response.statusCode) || response.statusCode < 100 || response.statusCode > 599) {
        throw new NetworkError('无效的 HTTP 响应状态');
      }
      const httpResponse = new HttpResponse(response);
      jar.storeFromResponse(currentUrl, httpResponse.headers);
      const location = httpResponse.header('location').trim();
      const status = httpResponse.statusCode;
      if (options.allowRedirects === false || !location || !REDIRECT_STATUSES.has(status)) {
        return httpResponse;
      }
      if (redirect >= MAX_REDIRECTS) throw new NetworkError('重定向次数过多');
      const next = assertSafeUrl(resolveUrl(currentUrl, location));
      if (status !== 307 && status !== 308) {
        if (currentMethod !== 'HEAD' && (status !== 301 || currentMethod === 'POST')) {
          currentMethod = 'GET';
        }
        currentBody = undefined;
        for (const name of ['content-type', 'content-length', 'content-encoding', 'transfer-encoding']) {
          deleteHeader(headers, name);
        }
      }
      if (httpsAuthority(current) !== httpsAuthority(next)) {
        if (currentBody !== undefined || (currentMethod !== 'GET' && currentMethod !== 'HEAD')) {
          throw new NetworkError('拒绝跨站转发带有正文或写操作的请求');
        }
        // Start a separate session for cross-site visits. A later redirect
        // back to the original site must not restore stripped credentials.
        jar = new CookieJar(() => this.runtime.now() * 1000);
        for (const name of Object.keys(headers)) {
          if (!SAFE_REDIRECT_HEADERS.has(name.toLowerCase())) delete headers[name];
        }
      }
      // As in requests, explicit cookies apply only to the initial request.
      // The next hop is populated from the updated jar, including deletions.
      deleteHeader(headers, 'cookie');
      current = next;
    }
  }
}
