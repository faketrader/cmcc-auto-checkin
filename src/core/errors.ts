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
      message || `HTTP ${response.statusCode}`,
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

export function safeMessage(text: string): string {
  return text
    .replace(/(\b(?:authorization|(?:set-)?cookie)\s*:\s*)[^\r\n]+/gi, '$1[已隐藏]')
    .replace(/https?:\/\/[^\s"'<>\u3000，。；]+/gi, '[URL]')
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [已隐藏]')
    .replace(/(["']?\b(?:authorization|cookie|set-cookie|[\w-]*token|jsessionid|uid|ticketid|x-sign|xk|jwt|coc3_ticket|serverchan_sendkey|bark_url|fee_session_cookie|session_template)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[已隐藏]')
    .replace(/(^|\D)1\d{6}(\d{4})(?!\d)/g, '$1*******$2');
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return safeMessage(error.message);
  if (typeof error === 'string') return safeMessage(error);
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return safeMessage(error.message);
  }
  return '未知错误';
}
