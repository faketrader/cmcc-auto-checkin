import { UsageError } from './errors';
import { parseUrl, type ParsedUrl } from './url';

const LOCAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'metadata.google.internal',
  'instance-data',
]);

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^(?:0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)) {
    return null;
  }
  return [Number(parts[0]), Number(parts[1]), Number(parts[2]), Number(parts[3])];
}

function isGlobalIpv4(host: string): boolean {
  const octets = parseIpv4Octets(host);
  if (!octets) return false;
  const [a, b, c, d] = octets;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && c === 0) return d === 9 || d === 10;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

type Ipv6Groups = [number, number, number, number, number, number, number, number];

function isCompleteAddress(groups: number[]): groups is Ipv6Groups {
  return groups.length === 8;
}

function parseIpv6Hextets(host: string): Ipv6Groups | null {
  let normalized = host;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!octets) return null;
    const high = (octets[0] << 8) | octets[1];
    const low = (octets[2] << 8) | octets[3];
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
  return isCompleteAddress(groups) ? groups : null;
}

function isGlobalIpv6(host: string): boolean {
  const groups = parseIpv6Hextets(host);
  if (!groups) return false;
  const [first, second, third, fourth, fifth, sixth, seventh, eighth] = groups;
  if (first === 0 && second === 0 && third === 0 && fourth === 0 && fifth === 0 && sixth === 0xffff) {
    const mapped = `${seventh >> 8}.${seventh & 255}.${eighth >> 8}.${eighth & 255}`;
    return isGlobalIpv4(mapped);
  }
  // Limit native IPv6 addresses to global unicast, excluding special-use ranges.
  if ((first & 0xe000) !== 0x2000) return false;
  if (first === 0x2001) {
    if (second <= 0x01ff) {
      const anycast = second === 1 && third === 0 && fourth === 0 && fifth === 0 &&
        sixth === 0 && seventh === 0 && (eighth === 1 || eighth === 2);
      const exception = anycast || second === 3 || (second === 4 && third === 0x112) ||
        (second >= 0x20 && second <= 0x3f);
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
): ParsedUrl {
  const parsed = parseUrl(url);
  if (parsed.scheme !== 'https') {
    throw new UsageError(`${optionName ? `${optionName} ` : ''}仅允许 https 协议`);
  }
  const host = parsed.hostname;
  if (LOCAL_HOSTNAMES.has(host) || /\.(?:localhost|local|internal)$/.test(host) ||
      (!host.includes('.') && !host.includes(':'))) {
    throw new UsageError('拒绝访问内网主机名');
  }
  if (allowedHosts !== undefined &&
      (!Array.from(allowedHosts).includes(host) || (parsed.port && Number(parsed.port) !== 443))) {
    throw new UsageError('URL 主机或端口不在白名单内');
  }
  if (host.includes(':')) {
    if (!isGlobalIpv6(host)) throw new UsageError('拒绝访问非公网地址');
  } else if (/^(?:0x[0-9a-f]*|\d+)(?:\.(?:0x[0-9a-f]*|\d+))*$/i.test(host)) {
    // Restrict numeric hosts to canonical dotted-decimal IPs across transports.
    if (!isGlobalIpv4(host)) throw new UsageError('拒绝访问非公网或非规范 IP 地址');
  }
  return parsed;
}
