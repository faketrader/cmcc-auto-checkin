const CN_OFFSET_MS = 8 * 60 * 60 * 1000;

export function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function pad3(value: number): string {
  if (value < 10) return `00${value}`;
  if (value < 100) return `0${value}`;
  return String(value);
}

export function localDateParts(timestampSeconds: number): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
  weekday: number;
} {
  const d = new Date(timestampSeconds * 1000);
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    hour: d.getHours(),
    minute: d.getMinutes(),
    second: d.getSeconds(),
    millisecond: d.getMilliseconds(),
    weekday: d.getDay(),
  };
}

export function cnDateParts(timestampSeconds: number): ReturnType<typeof localDateParts> {
  const d = new Date(timestampSeconds * 1000 + CN_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    millisecond: d.getUTCMilliseconds(),
    weekday: d.getUTCDay(),
  };
}

export function formatLocalDate(timestampSeconds: number): string {
  const p = localDateParts(timestampSeconds);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

export function formatLocalCompactDate(timestampSeconds: number): string {
  const p = localDateParts(timestampSeconds);
  return `${p.year}${pad2(p.month)}${pad2(p.day)}`;
}

export function formatLocalDateTime(timestampSeconds: number, withSeconds = true): string {
  const p = localDateParts(timestampSeconds);
  const base = `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
  return withSeconds ? `${base}:${pad2(p.second)}` : base;
}

export function formatLocalTime(timestampSeconds: number, withMillis = false): string {
  const p = localDateParts(timestampSeconds);
  const base = `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
  return withMillis ? `${base}.${pad3(p.millisecond)}` : base;
}

export function formatLocalDateTimeCompact(timestampSeconds: number): string {
  const p = localDateParts(timestampSeconds);
  return (
    `${p.year}${p.month}${p.day}` +
    `${pad2(p.hour)}${pad2(p.minute)}${pad2(p.second)}${pad3(p.millisecond)}`
  );
}

export function formatCnDate(timestampSeconds: number): string {
  const p = cnDateParts(timestampSeconds);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

export function formatCnTime(timestampSeconds: number, withMillis = false): string {
  const p = cnDateParts(timestampSeconds);
  const base = `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
  return withMillis ? `${base}.${pad3(p.millisecond)}` : base;
}

export function formatCnDateTime(timestampSeconds: number): string {
  const p = cnDateParts(timestampSeconds);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

export function formatCnMonthDayTime(timestampSeconds: number): string {
  const p = cnDateParts(timestampSeconds);
  return `${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

export function formatCnCompactDate(timestampSeconds: number): string {
  const p = cnDateParts(timestampSeconds);
  return `${p.year}${pad2(p.month)}${pad2(p.day)}`;
}

/**
 * Returns milliseconds for a Beijing-time wall clock on the date represented by
 * `baseTimestampSeconds`.
 */
export function cnWallTimeMs(
  baseTimestampSeconds: number,
  hour: number,
  minute: number,
  second: number,
): number {
  const p = cnDateParts(baseTimestampSeconds);
  return Date.UTC(p.year, p.month - 1, p.day, hour, minute, second, 0) - CN_OFFSET_MS;
}

export function cnWeekday(timestampSeconds: number): number {
  const day = cnDateParts(timestampSeconds).weekday;
  return day === 0 ? 7 : day;
}

export function cnWeekdayChinese(timestampSeconds: number): string {
  return '一二三四五六日'[cnDateParts(timestampSeconds).weekday] || '?';
}

export function addCnDaysMs(timestampMs: number, days: number): number {
  return timestampMs + days * 24 * 60 * 60 * 1000;
}
