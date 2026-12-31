import { UsageError } from './errors';
import type { Runtime } from './types';

const CN_OFFSET_MS = 8 * 60 * 60 * 1000;
const MAX_TIMER_SECONDS = 0x7fffffff / 1000;

interface WallTime {
  hour: number;
  minute: number;
  second: number;
}

export interface SeckillTiming {
  at?: string | null;
  interval?: number;
  lead?: number;
  maxAttempts?: number;
}

function validTime(hour: number, minute: number, second: number): boolean {
  return Number.isInteger(hour) && hour >= 0 && hour < 24 &&
    Number.isInteger(minute) && minute >= 0 && minute < 60 &&
    Number.isInteger(second) && second >= 0 && second < 60;
}

export function parseAtTime(value: string): WallTime {
  const match = typeof value === 'string' && /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new UsageError('--at 需要 HH:MM 或 HH:MM:SS 格式的北京时间');
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? 0);
  if (!validTime(hour, minute, second)) throw new UsageError('--at 超出有效时间范围');
  return { hour, minute, second };
}

export function validateSeckillTiming(options: SeckillTiming): WallTime | undefined {
  for (const name of ['interval', 'lead'] as const) {
    const seconds = options[name];
    if (seconds !== undefined && (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_TIMER_SECONDS)) {
      throw new UsageError(`--${name} 需要有效的非负秒数`);
    }
  }
  const attempts = options.maxAttempts;
  if (attempts !== undefined && (!Number.isSafeInteger(attempts) || attempts < 1)) {
    throw new UsageError('--max-attempts 需要正整数');
  }
  return options.at == null ? undefined : parseAtTime(options.at);
}

// Both activity APIs transmit millisecond timestamps. Never guess the unit or
// turn a missing clock into the Unix epoch when planning a wait.
export function activityTimestampMs(value: unknown): number | undefined {
  const ms = typeof value === 'string' && /^\d{13}$/.test(value) ? Number(value) : value;
  return typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 1e12 && ms < 1e13
    ? ms
    : undefined;
}

export async function sleepCountdown(runtime: Runtime, ms: number): Promise<void> {
  const before = runtime.now();
  await runtime.sleep(ms);
  // A short timer may fire within the same millisecond.
  if (runtime.now() === before && ms < 1) await runtime.sleep(1);
  if (!(runtime.now() > before)) throw new Error('本机时间未向前推进，已停止等待');
}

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

export function formatLocalCompactDate(timestampSeconds: number): string {
  const p = localDateParts(timestampSeconds);
  return `${p.year}${pad2(p.month)}${pad2(p.day)}`;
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
  if (!validTime(hour, minute, second)) throw new RangeError('场次时间超出有效范围');
  const p = cnDateParts(baseTimestampSeconds);
  return Date.UTC(p.year, p.month - 1, p.day, hour, minute, second, 0) - CN_OFFSET_MS;
}

export function cnWeekday(timestampSeconds: number): number {
  const day = cnDateParts(timestampSeconds).weekday;
  return day === 0 ? 7 : day;
}

export function cnWeekdayChinese(timestampSeconds: number): string {
  return '一二三四五六日'[cnWeekday(timestampSeconds) - 1] || '?';
}
