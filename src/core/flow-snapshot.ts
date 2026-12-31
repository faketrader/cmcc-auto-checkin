import { isRecord } from './types';

export interface FlowAmounts {
  total_mb: number;
  used_mb: number;
  remain_mb: number;
}

export interface FlowPackage extends FlowAmounts {
  id: string;
  name: string;
  expire: string;
}

export interface DrainedPackage extends Pick<FlowPackage, 'id' | 'name' | 'total_mb'> {
  // Early Python snapshots didn't record when the drained plan expired.
  expire?: string;
  at: number;
}

export interface FlowSnapshot {
  updated_at: number;
  ok: boolean;
  error?: string | null;
  phone_tail?: string;
  total: FlowAmounts & { server_remain_mb?: number };
  packages: FlowPackage[];
  expired_last?: FlowPackage | null;
  drained_last?: DrainedPackage;
  avg_daily_mb_7d?: number | null;
}

function isAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function hasAmounts(value: unknown): value is FlowAmounts {
  return isRecord(value) && isAmount(value.total_mb) &&
    isAmount(value.used_mb) && isAmount(value.remain_mb);
}

function isPackage(value: unknown): value is FlowPackage {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string' &&
    typeof value.expire === 'string' && hasAmounts(value);
}

export function isDrainedPackage(value: unknown): value is DrainedPackage {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string' &&
    (value.expire === undefined || typeof value.expire === 'string') &&
    isAmount(value.total_mb) && isAmount(value.at);
}

// Older Scriptable files have no phone_tail. Never reuse a snapshot explicitly
// belonging to a different number, even when it has the expected filename.
export function isFlowSnapshot(value: unknown, tail: string): value is FlowSnapshot {
  return isRecord(value) && (value.phone_tail === undefined || value.phone_tail === tail) &&
    typeof value.ok === 'boolean' && isAmount(value.updated_at) &&
    (value.error == null || typeof value.error === 'string') &&
    hasAmounts(value.total) &&
    (!('server_remain_mb' in value.total) || isAmount(value.total.server_remain_mb)) &&
    Array.isArray(value.packages) && value.packages.every(isPackage) &&
    (value.expired_last == null || isPackage(value.expired_last)) &&
    (value.drained_last === undefined || isDrainedPackage(value.drained_last)) &&
    (value.avg_daily_mb_7d == null || isAmount(value.avg_daily_mb_7d));
}
