import { UsageError } from './errors';
import { parseUrl } from './url';

const LOCAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'metadata.google.internal',
  'instance-data',
]);

function isGlobalIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((part) => part < 0 || part > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a >= 224) return false;
  return true;
}

function looksLikeIpv4(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

function isGlobalIpv6(host: string): boolean {
  const normalized = host.toLowerCase().split('%')[0] || '';
  if (normalized === '::1' || normalized === '::') return false;
  if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) {
    return false;
  }
  const first = parseInt(normalized.split(':')[0] || '0', 16);
  return Number.isFinite(first) && first >= 0x2000 && first <= 0x3fff;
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
    if (!isGlobalIpv4(host)) throw new UsageError(`拒绝访问非公网地址: ${host}`);
    return;
  }
  if (host.includes(':')) {
    if (!isGlobalIpv6(host)) throw new UsageError(`拒绝访问非公网地址: ${host}`);
  }
}
