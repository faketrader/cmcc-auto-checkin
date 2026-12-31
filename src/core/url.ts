import { UsageError } from './errors';

export interface ParsedUrl {
  href: string;
  scheme: string;
  hostname: string;
  port: string;
  host: string;
  origin: string;
  pathname: string;
  search: string;
  hash: string;
  pathAndQuery: string;
}

export function parseUrl(url: string): ParsedUrl {
  if (/[\u0000-\u0020\u007f]/.test(url)) {
    throw new UsageError(`URL 含有非法空白或控制字符: ${url}`);
  }
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(url);
  if (!match) throw new UsageError(`URL 格式不合法: ${url}`);
  const scheme = (match[1] || '').toLowerCase();
  const authority = match[2] || '';
  // WHATWG URL（Node/浏览器）会把 authority 中的反斜杠和百分号编码当作
  // 主机分隔符/转义并重新解释。这里直接拒绝这些歧义写法，确保白名单、
  // 来源比较和真实连接使用同一个主机。
  if (/[\\%]/.test(authority) || /[^\x21-\x7e]/.test(authority)) {
    throw new UsageError(`URL 主机部分包含不支持的字符: ${url}`);
  }
  const at = authority.lastIndexOf('@');
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority;
  let hostname = hostPort;
  let port = '';
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');
    if (close < 0) throw new UsageError(`URL 缺少 Host: ${url}`);
    hostname = hostPort.slice(1, close);
    if (hostPort[close + 1] === ':') port = hostPort.slice(close + 2);
  } else {
    const colon = hostPort.lastIndexOf(':');
    if (colon >= 0 && hostPort.indexOf(':') === colon) {
      hostname = hostPort.slice(0, colon);
      port = hostPort.slice(colon + 1);
    }
  }
  const normalizedHostname = hostname.toLowerCase().replace(/\.$/, '');
  if (
    !normalizedHostname ||
    normalizedHostname.startsWith('.') ||
    normalizedHostname.endsWith('.') ||
    normalizedHostname.includes('..')
  ) {
    throw new UsageError(`URL 主机名格式不合法: ${url}`);
  }
  if (
    normalizedHostname.includes(':')
      ? !/^[0-9a-fA-F:.]+$/.test(normalizedHostname)
      : !/^[a-zA-Z0-9._-]+$/.test(normalizedHostname)
  ) {
    throw new UsageError(`URL 主机名包含不支持的字符: ${url}`);
  }
  const pathname = match[3] || '/';
  const search = match[4] || '';
  const hash = match[5] || '';
  const host = hostPort;
  return {
    href: url,
    scheme,
    hostname: normalizedHostname,
    port,
    host,
    origin: `${scheme}://${host}`,
    pathname,
    search,
    hash,
    pathAndQuery: (pathname || '/') + search,
  };
}

export function encodeQueryComponent(value: unknown): string {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, '+')
    .replace(/%7E/g, '~');
}

export function encodeQuery(params: Record<string, unknown> | undefined): string {
  if (!params) return '';
  const parts: string[] = [];
  for (const key of Object.keys(params)) {
    const value = params[key];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) parts.push(`${encodeQueryComponent(key)}=${encodeQueryComponent(item)}`);
    } else {
      parts.push(`${encodeQueryComponent(key)}=${encodeQueryComponent(value)}`);
    }
  }
  return parts.join('&');
}

export function appendQuery(baseUrl: string, params?: Record<string, unknown>): string {
  const query = encodeQuery(params);
  if (!query) return baseUrl;
  const hashAt = baseUrl.indexOf('#');
  const hash = hashAt >= 0 ? baseUrl.slice(hashAt) : '';
  const plain = hashAt >= 0 ? baseUrl.slice(0, hashAt) : baseUrl;
  return plain + (plain.includes('?') ? '&' : '?') + query + hash;
}

export function parseQuery(queryWithQuestionMark: string): Record<string, string> {
  const result: Record<string, string> = {};
  const text = queryWithQuestionMark.replace(/^\?/, '');
  if (!text) return result;
  for (const pair of text.split('&')) {
    if (!pair) continue;
    const at = pair.indexOf('=');
    const key = decodeQueryComponent(at >= 0 ? pair.slice(0, at) : pair);
    const value = decodeQueryComponent(at >= 0 ? pair.slice(at + 1) : '');
    result[key] = value;
  }
  return result;
}

export function decodeQueryComponent(value: string): string {
  const text = value.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export function resolveUrl(baseUrl: string, reference: string): string {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(reference)) return reference;
  const base = parseUrl(baseUrl);
  if (reference.startsWith('//')) return `${base.scheme}:${reference}`;
  if (reference.startsWith('/')) return `${base.origin}${reference}`;
  if (reference.startsWith('?')) return `${base.origin}${base.pathname}${reference}`;
  if (reference.startsWith('#')) return `${base.origin}${base.pathAndQuery}${reference}`;
  if (!reference) return baseUrl;
  const directory = base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1) || '/';
  const combined = `${directory}${reference}`;
  const segments = combined.split('/');
  const output: string[] = [];
  for (const segment of segments) {
    if (segment === '.' || segment === '') {
      if (segment === '' && output.length === 0) output.push('');
    } else if (segment === '..') {
      if (output.length > 1) output.pop();
    } else {
      output.push(segment);
    }
  }
  return `${base.origin}${output.join('/')}`;
}

export function encodeUrlPathData(text: string): string {
  return encodeURIComponent(text);
}
