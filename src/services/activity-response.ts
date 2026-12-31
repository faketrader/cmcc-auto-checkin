import { HttpStatusError } from '../core/errors';
import type { HttpResponse } from '../core/http';
import { isRecord, type JsonObject } from '../core/types';

// Validate the shared qwhdhub envelope before a missing field can authorize a write.
export function activityResponse(response: HttpResponse, operation: string): JsonObject {
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new HttpStatusError(response, `${operation}失败（HTTP ${response.statusCode}）`);
  }
  let payload: unknown;
  try {
    payload = response.json<unknown>();
  } catch {
    throw new Error(`${operation}响应非 JSON（HTTP ${response.statusCode}）`);
  }
  if (!isRecord(payload)) throw new Error(`${operation}响应格式异常`);
  return payload;
}

export function isActivityRejection(error: unknown): boolean {
  return error instanceof HttpStatusError &&
    error.response.statusCode >= 400 && error.response.statusCode < 500;
}

export function activityId(value: unknown, operation: string): string {
  const id = typeof value === 'string' ? value.trim() : Number.isSafeInteger(value) ? String(value) : '';
  if (!id || id === '.' || id === '..') throw new Error(`${operation}缺少有效编号`);
  return id;
}

export function ensureActivitySuccess(payload: JsonObject, operation: string): void {
  if (payload.code !== 'SUCCESS') {
    throw new Error(`${operation}失败: ${payload.code ?? '缺少状态码'} ${payload.msg ?? ''}`.trim());
  }
}

export function activityData(payload: JsonObject, operation: string): JsonObject {
  ensureActivitySuccess(payload, operation);
  if (!isRecord(payload.data)) throw new Error(`${operation}响应缺少数据`);
  return payload.data;
}

export function activityList(value: unknown, operation: string): JsonObject[] {
  if (!Array.isArray(value) || !value.every(isRecord)) {
    throw new Error(`${operation}响应列表异常`);
  }
  return value;
}

export function activityFlag(value: unknown): boolean | undefined {
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return undefined;
}
