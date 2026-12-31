import { UsageError } from './errors';
import { parseUrl } from './url';

const LOCAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'metadata.google.internal',
  'instance-data',
]);

function parseIpv4Octets(host: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((part) => part < 0 || part > 255)) return null;
  return octets;
}

function isGlobalIpv4(host: string): boolean {
  const octets = parseIpv4Octets(host);
  if (!octets) return false;
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

function looksLikeIpv4(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

function parseIpv6Hextets(host: string): number[] | null {
  let normalized = host.toLowerCase().split('%')[0] || '';
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!octets) return null;
    const high = ((octets[0] || 0) << 8) | (octets[1] || 0);
    const low = ((octets[2] || 0) << 8) | (octets[3] || 0);
    normalized = `${normalized.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`;
  }
  const compressed = normalized.indexOf('::');
  let parts: string[];
  if (compressed >= 0) {
    if (compressed !== normalized.lastIndexOf('::')) return null;
    const left = normalized.slice(0, compressed);
    const right = normalized.slice(compressed + 2);
    const leftParts = left ? left.split(':') : [];
    const rightParts = right ? right.split(':') : [];
    const missing = 8 - leftParts.length - rightParts.length;
    if (missing < 1) return null;
    parts = [...leftParts, ...Array.from({ length: missing }, () => '0'), ...rightParts];
  } else {
    parts = normalized.split(':');
    if (parts.length !== 8) return null;
  }
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups.length === 8 ? groups : null;
}

function isGlobalIpv6(host: string): boolean {
  const groups = parseIpv6Hextets(host);
  if (!groups) return false;
  const [first, second, third, fourth, fifth, sixth, seventh, eighth] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (first === 0 && second === 0 && third === 0 && fourth === 0 && fifth === 0 && sixth === 0xffff) {
    const mapped = `${seventh >> 8}.${seventh & 255}.${eighth >> 8}.${eighth & 255}`;
    return isGlobalIpv4(mapped);
  }
  // Only global-unicast space can be public. Everything outside 2000::/3 is
  // loopback, IPv4-compatible, discard-only, private, link-local, multicast or reserved.
  if ((first & 0xe000) !== 0x2000) return false;
  if (first === 0x2001) {
    if (second <= 0x01ff) {
      const anycast = second === 1 && third === 0 && fourth === 0 && fifth === 0 &&
        sixth === 0 && seventh === 0 && (eighth === 1 || eighth === 2);
      const orchid = second >= 0x20 && second <= 0x3f;
      const exception = anycast || second === 3 || (second === 4 && third === 0x112) || orchid;
      if (!exception) return false;
    }
    if (second === 0x0db8) return false;
  }
  if (first === 0x2002) return false;
  if (first === 0x3fff && second <= 0x0fff) return false;
  return true;
}

export function assertSafeUrl(
  url: string,
  allowedHosts?: ReadonlySet<string> | readonly string[],
  optionName = '',
): void {
  let parsed;
  try {
    parsed = parseUrl(url);
  } catch {
    throw new UsageError(`${optionName ? `${optionName} ` : ''}URL 格式不合法: ${url}`);
  }
  if (parsed.scheme !== 'https') {
    throw new UsageError(`${optionName ? `${optionName} ` : ''}仅允许 https 协议: ${url}`);
  }
  const host = parsed.hostname;
  if (!host) throw new UsageError(`${optionName ? `${optionName} ` : ''}URL 缺少主机名: ${url}`);
  if (LOCAL_HOSTNAMES.has(host)) {
    throw new UsageError(`拒绝访问内网主机名: ${host}`);
  }
  if (allowedHosts !== undefined) {
    const allowed = Array.from(allowedHosts);
    if (!allowed.includes(host)) {
      throw new UsageError(`主机 ${JSON.stringify(host)} 不在白名单 ${JSON.stringify(allowed)} 内`);
    }
  }
  if (looksLikeIpv4(host)) {
    if (host.split('.').some((part) => part.length > 1 && part.startsWith('0'))) {
      throw new UsageError(`拒绝访问非规范 IP 地址: ${host}`);
    }
    if (!isGlobalIpv4(host)) throw new UsageError(`拒绝访问非公网地址: ${host}`);
    return;
  }
  // URL 解析器会把十进制整数、十六进制或缩写形式规范化为 IPv4。这里直接
  // 拒绝这些非标准写法，避免校验用的是字面主机名、实际连接却指向 127.0.0.1。
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*$/i.test(host) || /^[0-9.]+$/.test(host)) {
    throw new UsageError(`拒绝访问非规范 IP 地址: ${host}`);
  }
  if (host.includes(':')) {
    if (!isGlobalIpv6(host)) throw new UsageError(`拒绝访问非公网地址: ${host}`);
  }
}
