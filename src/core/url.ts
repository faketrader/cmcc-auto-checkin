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
    throw new UsageError('URL 含有非法空白或控制字符');
  }
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(url);
  if (!match) throw new UsageError('URL 格式不合法');
  const scheme = (match[1] || '').toLowerCase();
  const authority = match[2] || '';
  // Only accept a host and an optional port. Reject ambiguous authorities and
  // embedded credentials before the native transport can reinterpret them.
  const address = /^(?:\[([0-9a-f:.]+)\]|([a-z0-9._-]+))(?::(\d+))?$/i.exec(authority);
  if (!address || (address[1] && (!address[1].includes(':') || address[1].endsWith('.')))) {
    throw new UsageError('URL 主机部分包含不支持的字符');
  }
  const hostname = (address[1] || address[2] || '').toLowerCase().replace(/\.$/, '');
  if (!hostname || hostname.startsWith('.') || hostname.endsWith('.') || hostname.includes('..')) {
    throw new UsageError('URL 主机名格式不合法');
  }
  const port = address[3] || '';
  if (port && (Number(port) < 1 || Number(port) > 65535)) {
    throw new UsageError('URL 端口超出范围');
  }
  const pathname = normalizePath(match[3] || '/');
  const search = match[4] || '';
  const hash = match[5] || '';
  return {
    href: url,
    scheme,
    hostname,
    port,
    host: authority,
    origin: `${scheme}://${authority}`,
    pathname,
    search,
    hash,
    pathAndQuery: pathname + search,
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

// A script fragment is not a form body. Preserve literal + signs in tokens.
export function scriptVariables(fragment: string): Record<string, string> {
  const variables: Record<string, string> = Object.create(null);
  for (const pair of fragment.split('&')) {
    const at = pair.indexOf('=');
    if (at <= 0) continue;
    const key = decodeURIComponent(pair.slice(0, at));
    const value = decodeURIComponent(pair.slice(at + 1));
    if (value) variables[key] = value;
  }
  return variables;
}

// Normalize only the path. Repeated slashes and complete URLs in a query can
// be significant to the target server.
function normalizePath(pathname: string): string {
  if (pathname.includes('\\')) throw new UsageError('URL 路径含有反斜杠');
  if (!/\.|%2e/i.test(pathname)) return pathname;
  const segments = pathname.slice(1).split('/');
  const output: string[] = [];
  for (const [index, segment] of segments.entries()) {
    const dot = segment.replace(/%2e/gi, '.');
    if (dot === '.' || dot === '..') {
      if (dot === '..') output.pop();
      if (index === segments.length - 1) output.push('');
    } else {
      output.push(segment);
    }
  }
  return '/' + output.join('/');
}

export function resolveUrl(baseUrl: string, reference: string): string {
  const base = parseUrl(baseUrl);
  let absolute: string;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(reference)) absolute = reference;
  else if (reference.startsWith('//')) absolute = `${base.scheme}:${reference}`;
  else if (reference.startsWith('/')) absolute = base.origin + reference;
  else if (reference.startsWith('?')) absolute = base.origin + base.pathname + reference;
  else if (reference.startsWith('#') || !reference) absolute = base.origin + base.pathAndQuery + reference;
  else {
    const directory = base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1);
    absolute = base.origin + directory + reference;
  }
  const target = parseUrl(absolute);
  return target.origin + target.pathAndQuery + target.hash;
}
