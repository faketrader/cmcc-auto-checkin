import {
  accountFromConfig,
  accountName,
  CheckinConfig,
  redactConfig,
  runtimeConfig,
} from '../core/config';
import { AppError, errorMessage, UsageError } from '../core/errors';
import { asBool, asInt, asNumber } from '../core/format';
import { Logger, getRuntimeVersion } from '../core/logger';
import type { JsonObject, Runtime, TaskResult } from '../core/types';
import { parseQuery } from '../core/url';
import { createContext, type ServiceContext } from '../services/context';
import { FeeService } from '../services/fee';
import { FlowService } from '../services/flow';
import { GoldService } from '../services/gold';
import { LiaoningService } from '../services/liaoning';
import { RateService } from '../services/rate';
import { SeckillService } from '../services/seckill';
import { SeedService } from '../services/seed';
import { runSelfTests } from '../services/self-test';
import { SignService } from '../services/sign';
import { WedService } from '../services/wed';
import { notify } from '../services/cmcc';

export const API_PREFIX = '/checkin/v1';
export const FIXED_BACKEND_PATH = '^/checkin/v1/';

export interface BackendRequest {
  method?: string;
  url?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface BackendResponse {
  statusCode: number;
  statusLine: string;
  headers: Record<string, string>;
  body: string;
}

const STATUS_LINES: Record<number, string> = {
  200: 'HTTP/1.1 200 OK',
  201: 'HTTP/1.1 201 Created',
  400: 'HTTP/1.1 400 Bad Request',
  401: 'HTTP/1.1 401 Unauthorized',
  404: 'HTTP/1.1 404 Not Found',
  405: 'HTTP/1.1 405 Method Not Allowed',
  500: 'HTTP/1.1 500 Internal Server Error',
};

export function responseJson(
  statusCode: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): BackendResponse {
  const body = JSON.stringify(payload);
  return {
    statusCode,
    statusLine: STATUS_LINES[statusCode] || `HTTP/1.1 ${statusCode} Error`,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'Close',
      'X-Checkin-Version': getRuntimeVersion(),
      ...extraHeaders,
    },
    body,
  };
}

interface ParsedRequest {
  method: string;
  pathname: string;
  query: Record<string, string>;
  body: JsonObject;
}

function parseBody(req: BackendRequest): JsonObject {
  const raw = req.body === undefined || req.body === null ? '' : String(req.body);
  if (!raw.trim()) return {};
  const contentType = Object.keys(req.headers || {})
    .find((key) => key.toLowerCase() === 'content-type');
  const type = contentType ? String((req.headers || {})[contentType]) : '';
  if (type.toLowerCase().includes('application/x-www-form-urlencoded')) {
    return parseQuery(raw);
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new UsageError('请求体必须是 JSON 对象');
    }
    return parsed as JsonObject;
  } catch (error) {
    if (error instanceof UsageError) throw error;
    if (type && !type.toLowerCase().includes('json')) {
      return parseQuery(raw);
    }
    throw new UsageError('请求体不是合法 JSON');
  }
}

function parseBackendRequest(req: BackendRequest): ParsedRequest {
  let rawPath = req.path || '';
  if (!rawPath && req.url) {
    const match = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+(.*)$/.exec(req.url);
    rawPath = match ? match[1] || '/' : req.url;
  }
  rawPath = rawPath || '/';
  const hashAt = rawPath.indexOf('#');
  if (hashAt >= 0) rawPath = rawPath.slice(0, hashAt);
  const question = rawPath.indexOf('?');
  const pathname = question >= 0 ? rawPath.slice(0, question) : rawPath;
  const query = parseQuery(question >= 0 ? rawPath.slice(question) : '');
  let method = String(req.method || '').trim().toUpperCase();
  if (!method) {
    const hasBody = req.body !== undefined && req.body !== null && String(req.body).trim() !== '';
    const defaultGetRoutes = new Set([
      `${API_PREFIX}/health`,
      `${API_PREFIX}/version`,
      `${API_PREFIX}/config`,
      `${API_PREFIX}/accounts`,
      `${API_PREFIX}/flow`,
      `${API_PREFIX}/flow/latest`,
      `${API_PREFIX}/session/show`,
      `${API_PREFIX}/session/template`,
      `${API_PREFIX}/self-test`,
    ]);
    method = hasBody || !defaultGetRoutes.has(pathname) ? 'POST' : 'GET';
  }
  return { method, pathname: pathname.replace(/\/+$/, '') || '/', query, body: parseBody(req) };
}

function requestHeader(req: BackendRequest, name: string): string {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(req.headers || {})) {
    if (key.toLowerCase() === wanted) return String((req.headers || {})[key] || '');
  }
  return '';
}

function constantTimeEqual(left: string, right: string): boolean {
  const max = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < max; index++) {
    difference |=
      (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function isAuthorized(runtime: Runtime, req: BackendRequest): boolean {
  const expected = runtime.environment.variables?.token || '';
  if (!expected) return true;
  const explicit = requestHeader(req, 'x-backend-token');
  const authorization = requestHeader(req, 'authorization');
  const bearer = authorization.toLowerCase().startsWith('bearer ')
    ? authorization.slice(7).trim()
    : '';
  const supplied = explicit || bearer;
  return Boolean(supplied) && constantTimeEqual(supplied, expected);
}

function boolValue(body: JsonObject, keys: string[], defaultValue = false): boolean {
  for (const key of keys) {
    if (body[key] !== undefined) return asBool(body[key]);
  }
  return defaultValue;
}

function intValue(body: JsonObject, keys: string[], defaultValue: number): number {
  for (const key of keys) {
    if (body[key] !== undefined) return asInt(body[key], defaultValue);
  }
  return defaultValue;
}

function numberValue(body: JsonObject, keys: string[], defaultValue: number): number {
  for (const key of keys) {
    if (body[key] !== undefined) return asNumber(body[key], defaultValue);
  }
  return defaultValue;
}

function stringValue(body: JsonObject, keys: string[]): string {
  for (const key of keys) {
    if (body[key] !== undefined && body[key] !== null && String(body[key]) !== '') {
      return String(body[key]);
    }
  }
  return '';
}

function resolveConfig(
  ctx: ServiceContext,
  input: { account?: unknown; config?: JsonObject },
): { account: string; cfg: CheckinConfig; raw: JsonObject } {
  const resolved = ctx.configs.resolve(input);
  const cfg = runtimeConfig(ctx.runtime, resolved.account, resolved.raw);
  return { account: resolved.account, cfg, raw: resolved.raw };
}

function requireValid(cfg: CheckinConfig): void {
  const problem = cfg.validate();
  if (problem) throw new UsageError(problem);
}

async function dispatchTask(
  ctx: ServiceContext,
  task: string,
  body: JsonObject,
): Promise<TaskResult> {
  const startedMs = Date.now();
  const accountInput = body.account;
  const inlineConfig =
    body.config && typeof body.config === 'object' && !Array.isArray(body.config)
      ? (body.config as JsonObject)
      : undefined;

  if (task === 'self-test') {
    const tested = await runSelfTests(ctx.runtime);
    return {
      ok: true,
      rc: 0,
      task,
      summary: tested.summary,
      lines: [tested.summary],
      data: { version: getRuntimeVersion(), total: tested.total },
      logs: ctx.logger.snapshot(),
      durationMs: Date.now() - startedMs,
    };
  }

  if (task === 'session/refresh' || task === 'refresh') {
    let profile: JsonObject;
    let account =
      body.account !== undefined && body.account !== null && String(body.account).trim() !== ''
        ? accountName(body.account)
        : '';
    if (body.profile && typeof body.profile === 'object') {
      profile = body.profile as JsonObject;
    } else if (body.har || body.har_json) {
      profile = ctx.session.loadProfileFromHar(
        (body.har ?? body.har_json) as string | JsonObject,
      );
      ctx.session.saveProfile(profile);
    } else if (body.tail || body.phone) {
      profile = ctx.session.loadProfile(String(body.tail || body.phone));
    } else {
      const resolved = resolveConfig(ctx, { account: accountInput, config: inlineConfig });
      account = resolved.account;
      const found = ctx.session.profileForConfig(resolved.cfg);
      if (!found) throw new UsageError('没有 profile 或 session_template，请先导入 HAR');
      profile = found;
    }
    const result = await ctx.session.refresh(profile, {
      timeout: intValue(body, ['timeout'], 25),
      force: boolValue(body, ['force']),
      configPath: '',
    });
    let persisted = false;
    if (result.ok && result.cookie) {
      const phone = String(profile.phone || '');
      const targets: Array<{ account: string; raw: JsonObject }> = [];
      if (account) {
        const old = ctx.configs.read(account);
        if (old && phone && String(old.phone || '') === phone) {
          targets.push({ account, raw: old });
        }
      } else if (phone) {
        for (const name of ctx.configs.list()) {
          const old = ctx.configs.read(name);
          if (old && String(old.phone || '') === phone) {
            targets.push({ account: name, raw: old });
          }
        }
      }
      for (const target of targets) {
        ctx.configs.save(target.account, { ...target.raw, app_token: String(result.cookie) });
        persisted = true;
      }
      if (!account && targets[0]) account = targets[0].account;
    }
    const ok = Boolean(result.ok);
    const summary = ok
      ? `${[result.province, result.city].filter(Boolean).join(' ')} ${ctx.session.describe(profile)}`.trim()
      : String(result.reason || `${result.retCode || ''} ${result.retDesc || ''}`).trim();
    return {
      ok,
      rc: ok ? 0 : 1,
      task,
      account: account || undefined,
      summary,
      lines: [summary],
      data: {
        ok,
        retCode: result.retCode,
        retDesc: result.retDesc,
        validityTerm: result.validityTerm,
        province: result.province,
        city: result.city,
        dead: result.dead,
        config_persisted: persisted,
      },
      logs: ctx.logger.snapshot(),
      durationMs: Date.now() - startedMs,
    };
  }

  const resolved = resolveConfig(ctx, { account: accountInput, config: inlineConfig });
  const { account, cfg } = resolved;
  let result;
  if (task === 'sign' || task === 'daily') {
    requireValid(cfg);
    const dailyDefaults = task === 'daily';
    result = await new SignService(ctx).run(cfg, {
      dryRun: boolValue(body, ['dryRun', 'dry_run']),
      claim:
        body.noClaim !== undefined || body.no_claim !== undefined
          ? !boolValue(body, ['noClaim', 'no_claim'])
          : body.claim === undefined
            ? true
            : asBool(body.claim),
      tasks: boolValue(body, ['tasks'], dailyDefaults),
      games: boolValue(body, ['games'], dailyDefaults),
      wed: boolValue(body, ['wed'], dailyDefaults),
      seed: boolValue(body, ['seed'], dailyDefaults),
      gold: boolValue(body, ['gold'], dailyDefaults),
      delaySeconds: numberValue(body, ['delay', 'delaySeconds', 'delay_seconds'], 0),
    });
  } else if (task === 'wed') {
    requireValid(cfg);
    const service = new WedService(ctx);
    const seckill = boolValue(body, ['seckill']);
    try {
      result = seckill
        ? await service.runSeckill(cfg, {
            dryRun: boolValue(body, ['dryRun', 'dry_run']),
            force: boolValue(body, ['force']),
            at: stringValue(body, ['at']) || null,
            lead: numberValue(body, ['lead'], 0.4),
            interval: numberValue(body, ['interval'], 0.35),
            maxAttempts: intValue(body, ['maxAttempts', 'max_attempts'], 120),
          })
        : await service.run(cfg, boolValue(body, ['dryRun', 'dry_run']));
      await notify(
        ctx,
        cfg,
        seckill ? '周三充值日秒杀' : '周三充值日拼图',
        `${result.summary}\n手机尾号 ${cfg.tail()}`,
      );
    } catch (error) {
      await notify(
        ctx,
        cfg,
        '周三充值日异常',
        `${errorMessage(error)}\n手机尾号 ${cfg.tail()}`,
      );
      throw error;
    }
  } else if (task === 'rate') {
    requireValid(cfg);
    const exchangeRaw = body.exchange ?? body.exchangeId ?? body.exchange_id;
    const exchangeId =
      exchangeRaw === undefined || exchangeRaw === null || exchangeRaw === false
        ? null
        : exchangeRaw === true
          ? 'auto'
          : String(exchangeRaw);
    result = await new RateService(ctx).run(cfg, {
      dryRun: boolValue(body, ['dryRun', 'dry_run']),
      exchangeId,
    });
  } else if (task === 'seed') {
    const service = new SeedService(ctx);
    result = boolValue(body, ['checkAuth', 'check_auth'])
      ? await service.checkAuth(cfg)
      : await service.run(cfg, {
          dryRun: boolValue(body, ['dryRun', 'dry_run']),
          noSign: boolValue(body, ['noSign', 'no_sign']),
          noClaim: boolValue(body, ['noClaim', 'no_claim']),
        });
  } else if (task === 'gold') {
    requireValid(cfg);
    result = await new GoldService(ctx).run(cfg, {
      dryRun: boolValue(body, ['dryRun', 'dry_run']),
    });
  } else if (task === 'seckill') {
    requireValid(cfg);
    result = await new SeckillService(ctx).run(cfg, {
      dryRun: boolValue(body, ['dryRun', 'dry_run']),
      once: boolValue(body, ['once']),
      at: stringValue(body, ['at']) || null,
      interval: numberValue(body, ['interval'], 0.35),
      lead: numberValue(body, ['lead'], 0.4),
      maxAttempts: intValue(body, ['maxAttempts', 'max_attempts'], 6),
    });
  } else if (task === 'fee') {
    requireValid(cfg);
    result = await new FeeService(ctx).run(cfg);
  } else if (task === 'flow' || task === 'flow/refresh') {
    result = await new FlowService(ctx).run(cfg, {
      dryRun: boolValue(body, ['dryRun', 'dry_run']),
      force: boolValue(body, ['force']),
    });
  } else if (task === 'liaoning') {
    result = await new LiaoningService(ctx).run(cfg, {
      dryRun: boolValue(body, ['dryRun', 'dry_run']),
    });
  } else {
    throw new UsageError(`未知任务: ${task}`);
  }
  const ok = result.rc === 0;
  return {
    ok,
    rc: result.rc,
    task,
    account,
    summary: result.summary,
    lines: result.lines,
    data: result.data,
    logs: ctx.logger.snapshot(),
    durationMs: Date.now() - startedMs,
  };
}

async function route(
  runtime: Runtime,
  ctx: ServiceContext,
  parsed: ParsedRequest,
): Promise<{ statusCode: number; payload: unknown }> {
  const { method, pathname, query, body } = parsed;
  if (!pathname.startsWith(API_PREFIX)) {
    return {
      statusCode: 404,
      payload: {
        ok: false,
        error: { code: 'NOT_FOUND', message: `请使用 ${API_PREFIX}/ 下的接口` },
      },
    };
  }
  let routePath = pathname.slice(API_PREFIX.length) || '/';
  if (!routePath.startsWith('/')) routePath = `/${routePath}`;
  const params = { ...query, ...body };

  if (routePath === '/health' && method === 'GET') {
    return {
      statusCode: 200,
      payload: {
        ok: true,
        version: runtime.version,
        runtime: runtime.kind,
        time: Math.trunc(runtime.now()),
        accounts: ctx.configs.list().length,
      },
    };
  }
  if (routePath === '/version' && method === 'GET') {
    return {
      statusCode: 200,
      payload: {
        ok: true,
        version: runtime.version,
        protocol: 'quantumult-x-http-backend',
        path: API_PREFIX,
      },
    };
  }
  if ((routePath === '/config' || routePath === '/accounts') && method === 'GET') {
    const accounts = ctx.configs.list();
    const active = ctx.configs.active();
    const requested = query.account || active;
    const raw = requested ? ctx.configs.read(requested) : undefined;
    return {
      statusCode: 200,
      payload: {
        ok: true,
        accounts,
        active: active || null,
        config: raw ? redactConfig(raw) : null,
      },
    };
  }
  if ((routePath === '/config' || routePath === '/accounts') && method === 'POST') {
    const config =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as JsonObject)
        : body;
    const accountInput = body.account || (body.config ? config.account : undefined);
    const account = accountFromConfig(
      config,
      accountInput,
    );
    if (body.set_active === true || ctx.configs.list().length === 0) {
      ctx.configs.save(account, config);
      ctx.configs.setActive(account);
    } else {
      ctx.configs.save(account, config);
    }
    return {
      statusCode: 200,
      payload: {
        ok: true,
        account,
        config: redactConfig(ctx.configs.read(account) || {}),
      },
    };
  }
  if (routePath === '/active' && method === 'POST') {
    const account = ctx.configs.setActive(accountFromConfig({}, body.account));
    return { statusCode: 200, payload: { ok: true, active: account } };
  }
  if ((routePath === '/config' || routePath === '/accounts') && method === 'DELETE') {
    const account = accountFromConfig({}, params.account);
    const existed = ctx.configs.delete(account);
    return { statusCode: 200, payload: { ok: true, account, deleted: existed } };
  }
  if (routePath === '/session/import' && method === 'POST') {
    let profile: JsonObject;
    if (body.profile && typeof body.profile === 'object') {
      profile = body.profile as JsonObject;
    } else {
      const har = body.har ?? body.har_json;
      if (!har && !(body.log && Array.isArray(body.log.entries))) {
        throw new UsageError('请提供 HAR、har 字段或 profile');
      }
      profile = ctx.session.loadProfileFromHar(
        (har || body) as string | JsonObject,
      );
    }
    const tail = ctx.session.saveProfile(profile);
    if (body.account && body.persist_template !== false) {
      ctx.configs.save(accountFromConfig({}, body.account), {
        session_template: profile.template,
      });
    }
    return {
      statusCode: 200,
      payload: {
        ok: true,
        phone_tail: tail,
        template_fields: Object.keys(profile.template || {}).length,
      },
    };
  }
  if (routePath === '/session/show' && (method === 'GET' || method === 'POST')) {
    let profile: JsonObject;
    if (params.tail || params.phone) {
      profile = ctx.session.loadProfile(String(params.tail || params.phone));
    } else {
      const resolved = resolveConfig(ctx, { account: params.account, config: params.config });
      const found = ctx.session.profileForConfig(resolved.cfg);
      if (!found) throw new UsageError('没有 profile 或 session_template');
      profile = found;
    }
    return {
      statusCode: 200,
      payload: {
        ok: true,
        phone_tail: String(profile.phone || '').slice(-4),
        description: ctx.session.describe(profile),
        validity_term: profile.validity_term ?? null,
        saved_at: profile.saved_at ?? null,
        has_cookie: Boolean(profile.cookie),
      },
    };
  }
  if (routePath === '/session/template' && method === 'GET') {
    const profile =
      query.tail || query.phone
        ? ctx.session.loadProfile(String(query.tail || query.phone))
        : ctx.session.loadProfile();
    return {
      statusCode: 200,
      payload: { ok: true, template: profile.template || {} },
    };
  }
  if ((routePath === '/flow' || routePath === '/flow/latest') && method === 'GET') {
    const service = new FlowService(ctx);
    let tail = String(query.tail || query.phone || '');
    if (!tail) {
      try {
        const resolved = resolveConfig(ctx, { account: query.account });
        tail = resolved.cfg.tail();
      } catch {
        tail = '';
      }
    }
    tail = tail.slice(-4);
    const timestamp = query.snapshot ? Number(query.snapshot) : undefined;
    const snapshot =
      timestamp !== undefined && Number.isFinite(timestamp)
        ? service.snapshot(tail, timestamp)
        : service.latest(tail);
    if (!snapshot) {
      return {
        statusCode: 404,
        payload: {
          ok: false,
          error: { code: 'FLOW_NOT_FOUND', message: '尚无流量快照，请先 POST /flow' },
          updated_at: 0,
        },
      };
    }
    if (routePath === '/flow' && query.envelope !== '1') return { statusCode: 200, payload: snapshot };
    return {
      statusCode: 200,
      payload: {
        ok: true,
        phone_tail: tail,
        snapshots: service.listSnapshots(tail),
        snapshot,
      },
    };
  }

  if (method === 'POST') {
    let task = '';
    if (routePath === '/run') task = stringValue(body, ['task', 'action']);
    else if (routePath.startsWith('/run/')) task = routePath.slice('/run/'.length);
    else task = routePath.slice(1);
    if (task) {
      const result = await dispatchTask(ctx, task, body);
      return { statusCode: 200, payload: { version: runtime.version, ...result } };
    }
  }
  if (routePath === '/self-test' && (method === 'GET' || method === 'POST')) {
    return {
      statusCode: 200,
      payload: { version: runtime.version, ...(await dispatchTask(ctx, 'self-test', params)) },
    };
  }
  if (['/health', '/version', '/config', '/accounts', '/session/import', '/run', '/self-test'].includes(routePath)) {
    return {
      statusCode: 405,
      payload: {
        ok: false,
        error: { code: 'METHOD_NOT_ALLOWED', message: `${method} 不支持 ${routePath}` },
      },
    };
  }
  return {
    statusCode: 404,
    payload: {
      ok: false,
      error: { code: 'NOT_FOUND', message: `未知接口: ${routePath}` },
    },
  };
}

export async function handleBackendRequest(
  runtime: Runtime,
  req: BackendRequest,
): Promise<BackendResponse> {
  const startedMs = Date.now();
  const logger = new Logger(runtime, 'backend');
  let parsed: ParsedRequest | undefined;
  try {
    parsed = parseBackendRequest(req);
    if (!isAuthorized(runtime, req)) {
      return responseJson(401, {
        ok: false,
        version: runtime.version,
        error: {
          code: 'UNAUTHORIZED',
          message: '缺少或无效的 Backend 访问令牌',
        },
        duration_ms: Date.now() - startedMs,
      });
    }
    const ctx = createContext(runtime, logger);
    const routed = await route(runtime, ctx, parsed);
    if (
      parsed.method === 'GET' &&
      parsed.pathname === `${API_PREFIX}/flow` &&
      parsed.query.envelope !== '1'
    ) {
      return responseJson(routed.statusCode, routed.payload);
    }
    return responseJson(routed.statusCode, {
      version: runtime.version,
      ...((routed.payload as JsonObject) || {}),
      ...(routed.payload && typeof routed.payload === 'object' && 'ok' in (routed.payload as object)
        ? {}
        : { ok: true }),
    });
  } catch (error) {
    const status =
      error instanceof AppError && error.statusCode >= 400 && error.statusCode < 500
        ? error.statusCode
        : error instanceof UsageError
          ? 400
          : 500;
    const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
    const message = errorMessage(error);
    logger.error(message);
    return responseJson(status, {
      ok: false,
      version: runtime.version,
      error: { code, message },
      logs: logger.snapshot(),
      duration_ms: Date.now() - startedMs,
    });
  }
}
