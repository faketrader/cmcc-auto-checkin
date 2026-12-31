import { HttpStatusError, NetworkError, errorMessage } from './errors';
import type {
  HeadersMap,
  Runtime,
  TransportRequest,
  TransportResponse,
} from './types';
import { parseUrl, resolveUrl } from './url';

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
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) delete headers[key];
  }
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
  if (cookie.hostOnly) return host === cookie.domain;
  return host === cookie.domain || host.endsWith(`.${cookie.domain}`);
}

function pathMatches(pathname: string, cookiePath: string): boolean {
  if (pathname === cookiePath) return true;
  if (!pathname.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || pathname[cookiePath.length] === '/';
}

export class CookieJar {
  protected entries: CookieEntry[] = [];

  storeFromResponse(url: string, headers: HeadersMap, nowMs = Date.now()): void {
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
      const cookie: CookieEntry = {
        name,
        value,
        domain: parsed.hostname,
        hostOnly: true,
        path: defaultCookiePath(parsed.pathname),
        secure: parsed.scheme === 'https',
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
        } else if (key === 'path' && attrValue.startsWith('/')) {
          cookie.path = attrValue;
        } else if (key === 'secure') {
          cookie.secure = true;
        } else if (key === 'max-age') {
          const seconds = Number(attrValue);
          if (Number.isFinite(seconds)) cookie.expires = nowSeconds + seconds;
        } else if (key === 'expires' && cookie.expires === Number.POSITIVE_INFINITY) {
          const timestamp = Date.parse(attrValue);
          if (Number.isFinite(timestamp)) cookie.expires = Math.floor(timestamp / 1000);
        }
      }
      if (cookie.expires <= nowSeconds) {
        this.entries = this.entries.filter(
          (entry) =>
            !(entry.name === cookie.name && entry.domain === cookie.domain && entry.path === cookie.path),
        );
        continue;
      }
      this.entries = this.entries.filter(
        (entry) =>
          !(entry.name === cookie.name && entry.domain === cookie.domain && entry.path === cookie.path),
      );
      this.entries.push(cookie);
    }
  }

  headerFor(url: string, nowMs = Date.now()): string {
    const parsed = parseUrl(url);
    const nowSeconds = nowMs / 1000;
    return this.entries
      .filter(
        (entry) =>
          entry.expires > nowSeconds &&
          domainMatches(parsed.hostname, entry) &&
          pathMatches(parsed.pathname || '/', entry.path) &&
          (!entry.secure || parsed.scheme === 'https'),
      )
      .sort((a, b) => b.path.length - a.path.length)
      .map((entry) => `${entry.name}=${entry.value}`)
      .join('; ');
  }

  get(name: string): string | undefined {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i]?.name === name) return this.entries[i]?.value;
    }
    return undefined;
  }

  names(): string[] {
    return this.entries.map((entry) => entry.name);
  }

  set(name: string, value: string, domain: string, path = '/'): void {
    this.entries = this.entries.filter(
      (entry) => !(entry.name === name && entry.domain === domain && entry.path === path),
    );
    this.entries.push({
      name,
      value,
      domain: domain.toLowerCase().replace(/^\./, ''),
      hostOnly: !domain.includes('.' ) || domain.startsWith('.') ? false : true,
      path,
      secure: false,
      expires: Number.POSITIVE_INFINITY,
    });
  }

  snapshot(): CookieEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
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

  json<T = any>(): T {
    try {
      return JSON.parse(this.body) as T;
    } catch {
      throw new Error(`响应非 JSON: ${this.body.slice(0, 120)}`);
    }
  }

  raiseForStatus(): this {
    if (this.statusCode >= 400) throw new HttpStatusError({
      statusCode: this.statusCode,
      headers: this.headers,
      body: this.body,
    });
    return this;
  }
}

export interface RequestOptions {
  headers?: Record<string, string>;
  json?: unknown;
  body?: string;
  timeoutMs?: number;
  allowRedirects?: boolean;
}

export class HttpClient {
  readonly cookies = new CookieJar();
  readonly defaults: Record<string, string> = {};
  private policy?: string;

  constructor(
    protected readonly runtime: Runtime,
    options: { headers?: Record<string, string>; policy?: string } = {},
  ) {
    if (options.headers) {
      for (const key of Object.keys(options.headers)) {
        this.defaults[key] = options.headers[key] as string;
      }
    }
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
    let currentUrl = url;
    let currentBody = options.json !== undefined ? JSON.stringify(options.json) : options.body;
    const allowedRedirects = options.allowRedirects !== false;
    const initialOrigin = parseUrl(url).origin;
    const explicitCookie = this.findHeader(options.headers, 'cookie');
    const explicitCookieOrigin = explicitCookie ? initialOrigin : '';

    for (let redirect = 0; redirect <= 10; redirect++) {
      const headers: Record<string, string> = { ...this.defaults };
      if (options.headers) {
        for (const key of Object.keys(options.headers)) {
          setHeader(headers, key, options.headers[key] as string);
        }
      }
      if (parseUrl(currentUrl).origin !== initialOrigin) {
        deleteHeader(headers, 'authorization');
        deleteHeader(headers, 'proxy-authorization');
      }
      if (options.json !== undefined && !hasHeader(headers, 'content-type')) {
        setHeader(headers, 'Content-Type', 'application/json;charset=UTF-8');
      }
      const automaticCookie = this.cookies.headerFor(currentUrl);
      const sameOriginAsInitial =
        explicitCookieOrigin && parseUrl(currentUrl).origin === explicitCookieOrigin;
      if (explicitCookie && !sameOriginAsInitial) deleteHeader(headers, 'cookie');
      if (explicitCookie && sameOriginAsInitial && automaticCookie) {
        setHeader(headers, 'Cookie', `${explicitCookie}; ${automaticCookie}`);
      } else if (explicitCookie && sameOriginAsInitial) {
        setHeader(headers, 'Cookie', explicitCookie);
      } else if (automaticCookie) {
        setHeader(headers, 'Cookie', automaticCookie);
      }
      const transportRequest: TransportRequest = {
        url: currentUrl,
        method: currentMethod,
        headers,
        body: currentBody,
        timeoutMs: options.timeoutMs ?? 30000,
        followRedirects: false,
        policy: this.policy,
      };
      let response: TransportResponse;
      try {
        response = await this.runtime.transport.request(transportRequest);
      } catch (error) {
        throw new NetworkError(errorMessage(error));
      }
      const httpResponse = new HttpResponse(response);
      this.cookies.storeFromResponse(currentUrl, response.headers, this.runtime.now() * 1000);
      const location = httpResponse.header('location');
      if (
        allowedRedirects &&
        location &&
        [301, 302, 303, 307, 308].includes(httpResponse.statusCode)
      ) {
        if (redirect === 10) throw new NetworkError('重定向次数过多');
        currentUrl = resolveUrl(currentUrl, location);
        if (
          [301, 302, 303].includes(httpResponse.statusCode) &&
          currentMethod === 'POST'
        ) {
          currentMethod = 'GET';
          currentBody = undefined;
          if (options.headers) {
            delete options.headers['Content-Type'];
            delete options.headers['content-type'];
          }
        }
        continue;
      }
      return httpResponse;
    }
    throw new NetworkError('重定向次数过多');
  }

  private findHeader(headers: Record<string, string> | undefined, name: string): string {
    if (!headers) return '';
    const wanted = name.toLowerCase();
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === wanted) return headers[key] || '';
    }
    return '';
  }
}
