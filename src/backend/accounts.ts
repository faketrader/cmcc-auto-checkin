import { accountFromConfig, accountName, CheckinConfig, CONFIG_FIELDS, parseAccountConfig, redactConfig } from '../core/config';
import { AppError, UsageError } from '../core/errors';
import { ambiguousPhone, isPhone } from '../core/state';
import { isRecord, type AccountConfig, type OperationResult } from '../core/types';
import type { ServiceContext } from '../services/context';
import { FlowService } from '../services/flow';
import { parseProfile, type SessionProfile } from '../services/profile';
import { flag, numeric, onlyFields, option, requiredText, type Params } from './request';

function accountParam(params: Params): string | undefined {
  return params.account === undefined ? undefined : accountName(requiredText(params.account, 'account'));
}

function readAccount(ctx: ServiceContext, account: string) {
  const raw = ctx.configs.read(account);
  if (!raw) throw new AppError('未找到指定账号', 'ACCOUNT_NOT_FOUND', 404);
  return raw;
}

export function taskConfig(ctx: ServiceContext, params: Params): CheckinConfig {
  const requested = accountParam(params);
  if (isRecord(params.config)) onlyFields(params.config, CONFIG_FIELDS);
  const config = params.config === undefined ? undefined : parseAccountConfig(params.config);
  if (config && !Object.keys(config).length) throw new UsageError('config 没有可用的配置项');
  if (config?.account && requested && config.account !== requested) throw new UsageError('账号名不一致');
  if (requested && !config) readAccount(ctx, requested);
  const { account, raw } = ctx.configs.resolve({ account: requested, config });
  const cfg = new CheckinConfig(raw, { account });
  ctx.store.bindPhone(cfg.phone);
  return cfg;
}

export function configRoute(ctx: ServiceContext, method: string, params: Params) {
  const requested = accountParam(params);
  if (method === 'GET') {
    const active = ctx.configs.active();
    const account = requested || active;
    const raw = account ? readAccount(ctx, account) : undefined;
    return {
      accounts: ctx.configs.list(), active: active || null, config: raw ? redactConfig(raw) : null,
    };
  }
  if (method === 'DELETE') {
    if (!requested) throw new UsageError('删除账号需要指定 account');
    return { account: requested, deleted: ctx.configs.delete(requested) };
  }
  if (params.config !== undefined) {
    onlyFields(params, ['account', 'config', 'set_active']);
    if (isRecord(params.config)) onlyFields(params.config, CONFIG_FIELDS);
  } else {
    onlyFields(params, [...CONFIG_FIELDS, 'set_active']);
  }
  const config = parseAccountConfig(params.config === undefined ? params : params.config);
  if (!Object.keys(config).some((key) => key !== 'account')) throw new UsageError('请提供账号配置');
  if (requested && config.account && requested !== config.account) throw new UsageError('账号名不一致');
  const account = accountFromConfig(config, requested);
  const activate = flag(params.set_active, 'set_active');
  ctx.configs.save(account, config);
  if (activate) ctx.configs.setActive(account);
  return { account, config: redactConfig(readAccount(ctx, account)) };
}

function phoneHint(params: Params): string {
  const hint = option(params, 'phone', 'tail');
  if (hint === undefined) return '';
  const text = typeof hint === 'number' ? String(hint) : requiredText(hint, 'phone / tail');
  if (!isPhone(text) && !/^\d{4}$/.test(text)) throw new UsageError('请指定完整手机号或四位尾号');
  return text;
}

function matchingPhone(params: Params, saved?: AccountConfig): string {
  const hint = phoneHint(params);
  if (saved?.phone && hint && !saved.phone.endsWith(hint)) throw new UsageError('指定手机号与账号不一致');
  return saved?.phone || hint;
}

function resolvePhone(ctx: ServiceContext, hint: string): string {
  if (!hint || isPhone(hint)) return hint;
  const candidates = new Set(ctx.store.phonesForTail(hint));
  for (const name of ctx.configs.list()) {
    const number = ctx.configs.read(name)?.phone;
    if (number?.endsWith(hint)) candidates.add(number);
  }
  if (candidates.size > 1) throw ambiguousPhone();
  const [only] = candidates;
  return only ?? hint;
}

function accountForPhone(ctx: ServiceContext, phone: string): string | undefined {
  const active = ctx.configs.active();
  const names = ctx.configs.list().filter((name) => ctx.configs.read(name)?.phone === phone);
  return names.includes(active) ? active : names.length === 1 ? names[0] : undefined;
}

function profileSource(ctx: ServiceContext, params: Params, expected: string): SessionProfile | undefined {
  const har = option(params, 'har', 'har_json', 'log');
  if (params.profile !== undefined && har !== undefined) throw new UsageError('只需提供 profile 或 HAR');
  let profile: SessionProfile;
  if (params.profile !== undefined) profile = parseProfile(params.profile);
  else if (har !== undefined) profile = ctx.session.loadProfileFromHar(params.log !== undefined ? params : har, expected);
  else return undefined;
  if (expected && !profile.phone.endsWith(expected)) throw new UsageError('会话手机号与账号不一致');
  return profile;
}

export function importSession(ctx: ServiceContext, params: Params) {
  onlyFields(params, ['account', 'phone', 'tail', 'profile', 'har', 'har_json', 'log', 'persist_template']);
  const account = accountParam(params);
  const saved = account ? ctx.configs.read(account) : undefined;
  const persist = flag(params.persist_template, 'persist_template', true);
  const profile = profileSource(ctx, params, matchingPhone(params, saved));
  if (!profile) throw new UsageError('请提供 HAR 或 profile');
  const tail = ctx.session.saveProfile(profile);
  if (account && persist) {
    ctx.configs.save(account, { phone: profile.phone, session_template: profile.template });
  }
  return { phone_tail: tail, template_fields: Object.keys(profile.template).length };
}

function selectProfile(ctx: ServiceContext, params: Params, allowImport: boolean) {
  const configured = params.config === undefined ? undefined : taskConfig(ctx, params);
  let account = configured?.account || accountParam(params);
  const saved = account ? ctx.configs.read(account) : undefined;
  const expected = resolvePhone(ctx, matchingPhone(params, configured ?? saved));
  const source = allowImport ? profileSource(ctx, params, expected) : undefined;
  if (!source && account && !configured && !saved) throw new AppError('未找到指定账号', 'ACCOUNT_NOT_FOUND', 404);
  let profile = source;
  if (!profile && !account) {
    account = expected ? accountForPhone(ctx, expected) : ctx.configs.active() || undefined;
  }
  const raw = saved ?? (account ? ctx.configs.read(account) : undefined);
  const cfg = configured ?? (raw ? new CheckinConfig(raw, { account }) : undefined);
  if (!profile && cfg) {
    profile = ctx.session.profileForConfig(cfg);
    if (!profile) throw new UsageError('当前账号没有会话模板，请先导入 HAR');
  }
  profile ??= ctx.session.loadProfile(expected);
  account ??= accountForPhone(ctx, profile.phone);
  ctx.store.bindPhone(profile.phone);
  return {
    profile, account,
    policy: cfg?.network_policy || (account && ctx.configs.read(account)?.network_policy) || undefined,
  };
}

export function showSession(ctx: ServiceContext, params: Params, exportTemplate: boolean) {
  if (exportTemplate && !ctx.runtime.environment.variables?.token) {
    throw new AppError('导出原始会话模板前请配置 Backend 访问令牌', 'TOKEN_REQUIRED', 403);
  }
  const { profile } = selectProfile(ctx, params, false);
  if (exportTemplate) return { template: profile.template };
  return {
    phone_tail: profile.phone.slice(-4),
    description: ctx.session.describe(profile),
    validity_term: profile.validity_term ?? null,
    saved_at: profile.saved_at ?? null,
    has_cookie: Boolean(profile.cookie),
  };
}

export async function refreshSession(ctx: ServiceContext, params: Params): Promise<OperationResult & { account?: string }> {
  const timeout = numeric(params.timeout, 'timeout', 25);
  const force = flag(params.force, 'force');
  const { profile, account, policy } = selectProfile(ctx, params, true);
  const result = await ctx.session.refresh(profile, { timeout, force, policy });
  if (!result.ok) {
    return {
      account, rc: 1, summary: result.reason, lines: [result.reason],
      data: { ...result, config_persisted: false },
    };
  }
  // Re-read after the network request. An account may have changed or been deleted.
  const current = account && ctx.configs.read(account);
  const persisted = Boolean(current && current.phone === profile.phone);
  if (account && persisted) ctx.configs.save(account, { app_token: result.cookie });
  const summary = [result.province, result.city, ctx.session.describe(profile)].filter(Boolean).join(' ');
  return {
    account, rc: 0, summary, lines: [summary],
    data: {
      ok: true, retCode: result.retCode, validityTerm: result.validityTerm,
      province: result.province, city: result.city, config_persisted: persisted,
    },
  };
}

export function readFlow(ctx: ServiceContext, params: Params, envelope: boolean) {
  const account = accountParam(params) || (phoneHint(params) ? '' : ctx.configs.active());
  const hint = resolvePhone(ctx, matchingPhone(params, account ? readAccount(ctx, account) : undefined));
  if (!hint) throw new UsageError('请指定有手机号的账号或手机尾号');
  const tail = hint.slice(-4);
  if (isPhone(hint)) ctx.store.bindPhone(hint);
  const service = new FlowService(ctx);
  const stamp = params.snapshot === undefined ? undefined : numeric(params.snapshot, 'snapshot', 0);
  if (stamp !== undefined && (!Number.isSafeInteger(stamp) || stamp <= 0)) {
    throw new UsageError('snapshot 必须是毫秒时间戳');
  }
  const snapshot = service.snapshot(tail, stamp);
  if (!snapshot) throw new AppError('尚无流量快照，请先 POST /flow', 'FLOW_NOT_FOUND', 404);
  if (!envelope) return snapshot;
  return { phone_tail: tail, snapshots: service.listSnapshots(tail), snapshot };
}
