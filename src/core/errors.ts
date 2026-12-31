import type { TransportResponse } from './types';

export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, code = 'APP_ERROR', statusCode = 500) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class UsageError extends AppError {
  constructor(message: string) {
    super(message, 'BAD_REQUEST', 400);
    this.name = 'UsageError';
  }
}

export class NetworkError extends AppError {
  constructor(message: string) {
    super(message, 'NETWORK_ERROR', 502);
    this.name = 'NetworkError';
  }
}

export class HttpStatusError extends AppError {
  readonly response: TransportResponse;

  constructor(response: TransportResponse, message?: string) {
    super(
      message || `HTTP ${response.statusCode}: ${String(response.body || '').slice(0, 200)}`,
      `HTTP_${response.statusCode}`,
      502,
    );
    this.name = 'HttpStatusError';
    this.response = response;
  }
}

export class PermissionDeniedError extends AppError {
  constructor(message: string) {
    super(message, 'PERMISSION_DENIED', 403);
    this.name = 'PermissionDeniedError';
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function errorStack(error: unknown): string {
  if (error instanceof Error) return error.stack || error.message;
  return errorMessage(error);
}
