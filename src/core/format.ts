export function asString(value: unknown): string {
  return value === undefined || value === null ? '' : String(value);
}

export function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function asInt(value: unknown, fallback = 0): number {
  return Math.trunc(asNumber(value, fallback));
}

export function asBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

export function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function formatFixed(value: number, digits: number): string {
  return roundTo(value, digits).toFixed(digits);
}

export function formatGeneral(value: number, precision = 6): string {
  if (!Number.isFinite(value)) return String(value);
  if (value === 0) return '0';
  const absolute = Math.abs(value);
  if (absolute >= 1e6 || absolute < 1e-4) {
    return value.toExponential(Math.max(0, precision - 1)).replace(/(\.\d*?)0+e/, '$1e').replace(/\.e/, 'e');
  }
  const rounded = Number(value.toPrecision(precision));
  return String(rounded);
}

export function truncateCodePoints(text: string, maxLength: number): string {
  const chars = Array.from(text);
  return chars.length <= maxLength ? text : chars.slice(0, maxLength).join('');
}

export function quoteForLog(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function compactJson(value: unknown): string {
  return JSON.stringify(value);
}

export function sleepSeconds(seconds: number): number {
  return Math.max(0, Math.round(seconds * 1000));
}
