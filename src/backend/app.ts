import { accountName } from '../core/config';
import { AppError, errorMessage } from '../core/errors';
import { Logger, getRuntimeVersion } from '../core/logger';
import type { Runtime } from '../core/types';
import { createContext, type ServiceContext } from '../services/context';
import { configRoute, importSession, readFlow, showSession } from './accounts';
import {
  API_PREFIX, authorize, flag, onlyFields, parseRequest, requiredText, requireMethod, type BackendRequest,
} from './request';
import { dispatch, taskName } from './tasks';

export { API_PREFIX, type BackendRequest } from './request';
export const FIXED_BACKEND_PATH = `^${API_PREFIX}/`;

export interface BackendResponse {
  statusCode: number;
  statusLine: string;
  headers: Record<string, string>;
  body: string;
}

const STATUS_TEXT: Record<number, string> = {
  200: 'OK',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
};

export function responseJson(
  statusCode: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): BackendResponse {
  return {
    statusCode,
    statusLine: `HTTP/1.1 ${statusCode} ${STATUS_TEXT[statusCode] ?? 'Error'}`,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'Close',
      'X-Checkin-Version': getRuntimeVersion(),
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  };
}

async function serve(ctx: ServiceContext, req: BackendRequest): Promise<BackendResponse> {
  const { runtime } = ctx;
  const { method, route, params } = parseRequest(req);
  function reply(data: object, raw = false) {
    return responseJson(200, raw ? data : { version: runtime.version, ok: true, ...data },
      { 'X-Checkin-Version': runtime.version });
  }

  switch (route) {
    case 'health':
      requireMethod(method, 'GET');
      return reply({ runtime: runtime.kind, time: Math.trunc(runtime.now()), accounts: ctx.configs.list().length });
    case 'version':
      requireMethod(method, 'GET');
      return reply({ protocol: 'quantumult-x-http-backend', path: API_PREFIX });
    case 'config':
    case 'accounts':
      requireMethod(method, 'GET', 'POST', 'DELETE');
      if (method !== 'POST') onlyFields(params, ['account']);
      return reply(configRoute(ctx, method, params));
    case 'accounts/delete':
      requireMethod(method, 'POST');
      onlyFields(params, ['account']);
      return reply(configRoute(ctx, 'DELETE', params));
    case 'active':
      requireMethod(method, 'POST');
      onlyFields(params, ['account']);
      return reply({ active: ctx.configs.setActive(accountName(requiredText(params.account, 'account'))) });
    case 'session/import':
      requireMethod(method, 'POST');
      return reply(importSession(ctx, params));
    case 'session/show':
    case 'session/template':
      if (route === 'session/template') requireMethod(method, 'GET');
      else requireMethod(method, 'GET', 'POST');
      onlyFields(params, ['account', 'phone', 'tail', 'config']);
      return reply(showSession(ctx, params, route === 'session/template'));
    case 'flow/latest':
    case 'flow':
      if (route === 'flow/latest') requireMethod(method, 'GET');
      if (method === 'GET') {
        onlyFields(params, ['account', 'tail', 'phone', 'snapshot', 'envelope']);
        const envelope = route === 'flow/latest' || flag(params.envelope, 'envelope');
        return reply(readFlow(ctx, params, envelope), !envelope);
      }
      break;
    case 'run':
      requireMethod(method, 'POST');
      break;
  }
  const name = taskName(route, params);
  if (name === 'self-test') requireMethod(method, 'GET', 'POST');
  else requireMethod(method, 'POST');
  return reply(await dispatch(ctx, name, params));
}

export async function handleBackendRequest(runtime: Runtime, req: BackendRequest): Promise<BackendResponse> {
  const started = Date.now();
  const logger = new Logger(runtime, 'backend');
  try {
    authorize(runtime, req);
    return await serve(createContext(runtime, logger), req);
  } catch (error) {
    const status = error instanceof AppError ? error.statusCode : 500;
    const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
    const message = errorMessage(error);
    if (status >= 500) logger.error(message);
    return responseJson(status, {
      ok: false, version: runtime.version, error: { code, message },
      ...(code === 'FLOW_NOT_FOUND' ? { updated_at: 0 } : {}),
      logs: logger.snapshot(), duration_ms: Date.now() - started,
    }, { 'X-Checkin-Version': runtime.version });
  }
}
