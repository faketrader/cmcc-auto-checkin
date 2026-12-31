import { CheckinConfig } from '../core/config';
import { errorMessage, NetworkError, PermissionDeniedError, UsageError } from '../core/errors';
import { HttpClient } from '../core/http';
import { Logger } from '../core/logger';
import { assertSafeUrl as securityAssertSafeUrl } from '../core/security';
import { isPhone, type StateRepository } from '../core/state';
import { isRecord, type JsonObject, type Runtime } from '../core/types';
import { appendQuery } from '../core/url';
import { activityResponse } from './activity-response';
import type { ServiceContext } from './context';

export const BASE = 'https://wx.10086.cn';
export const SSO_LOGIN = `${BASE}/qwhdsso/login`;
export const API_MARK = `${BASE}/qwhdhub/api/mark`;
export const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148/wkwebview ' +
  'leadeon/12.5.2/CMCCIT';

export function assertSafeUrl(
  url: string,
  allowedHosts?: ReadonlySet<string> | readonly string[],
): void {
  securityAssertSafeUrl(url, allowedHosts);
}

export function apiHeaders(referer: string): Record<string, string> {
  return {
    accept: '*/*',
    'content-type': 'application/json;charset=UTF-8',
    origin: BASE,
    referer,
    'login-check': '1',
    'x-requested-with': 'XMLHttpRequest',
  };
}

export class JwtCache {
  constructor(
    private readonly runtime: Runtime,
    private readonly logger: Logger,
    private readonly store: StateRepository,
  ) {}

  load(cfg: CheckinConfig): { jwt: string; firstSeen: number } | undefined {
    this.store.bindPhone(cfg.phone);
    const tail = cfg.tail();
    const data = this.store.jwt(tail);
    if (!data || data.phone !== cfg.phone) return undefined;
    const savedAt = Number(data.saved_at || 0);
    const age = this.runtime.now() - savedAt;
    if (!Number.isFinite(age) || age < 0 || age >= 30 * 86400) return undefined;
    const jwt = String(data.jwt || '');
    if (!jwt) return undefined;
    return {
      jwt,
      firstSeen: Number(data.first_seen || savedAt || this.runtime.now()),
    };
  }

  save(cfg: CheckinConfig, jwtValue: string | undefined): void {
    if (!jwtValue) return;
    this.store.bindPhone(cfg.phone);
    const tail = cfg.tail();
    const old = this.store.jwt(tail);
    let firstSeen = this.runtime.now();
    if (old && old.phone === cfg.phone && old.first_seen) firstSeen = Number(old.first_seen);
    try {
      this.store.saveJwt(tail, {
        jwt: jwtValue,
        phone: cfg.phone,
        first_seen: firstSeen,
        saved_at: this.runtime.now(),
      });
    } catch (error) {
      this.logger.warn(`JWT 缓存写入失败（不影响本次登录）: ${errorMessage(error)}`);
    }
  }

  seed(cfg: CheckinConfig): void {
    if (!this.load(cfg) && cfg.jwt) {
      this.save(cfg, cfg.jwt);
      this.logger.info('已用配置的 jwt 播种凭证缓存');
    }
  }
}

export async function appTokenLogin(
  client: HttpClient,
  loginUrl: string,
  baseBody: JsonObject,
  token: string,
): Promise<JsonObject> {
  const response = await client.post(loginUrl, {
    json: { ...baseBody, jwtToken: null, token },
    timeoutMs: 30000,
  });
  response.raiseForStatus();
  const result = response.json<unknown>();
  if (!isRecord(result) || typeof result.code !== 'string' || !result.code.trim()) {
    throw new NetworkError('登录响应缺少状态码');
  }
  // Some gateways put the submitted cookie into the failure message.
  return result.code === 'SUCCESS' ? result : { code: result.code };
}

export async function mintFreshSession(
  ctx: ServiceContext,
  cfg: CheckinConfig,
): Promise<{ cookie?: string; fromCache: boolean }> {
  const profile = ctx.session.profileForConfig(cfg);
  if (!profile) {
    ctx.logger.info('无会话模板（先抓包一次并导入 profile），无法自动续期');
    return { fromCache: false };
  }
  const cached = ctx.session.reusableCookie(cfg.phone);
  const cookie = await ctx.session.mintCookie(profile, 25, cfg.network_policy || undefined);
  return { cookie, fromCache: Boolean(cookie && cached && cookie === cached) };
}

export interface ExchangedSession {
  client: HttpClient;
  referer: string;
  tokenName: string;
}

export async function exchangeSession(
  ctx: ServiceContext,
  cfg: CheckinConfig,
  actUrl?: string,
): Promise<ExchangedSession> {
  const log = ctx.logger.child('cmcc_sign');
  if (!isPhone(cfg.phone)) throw new UsageError('缺少合法手机号');
  const cached = ctx.jwt.load(cfg);
  if (!cached && !cfg.app_token.trim()) throw new UsageError('缺少 app_token 或可用的 JWT');
  if (ctx.loginDead.message) {
    throw new Error(`本轮登录失败过，跳过重复登录：${ctx.loginDead.message}`);
  }
  const client = new HttpClient(ctx.runtime, {
    headers: {
      'user-agent': USER_AGENT,
      'accept-language': 'zh-CN,zh-Hans;q=0.9',
    },
    policy: cfg.network_policy || undefined,
  });

  const ssoUrl = appendQuery(SSO_LOGIN, {
    dlwmh: 'true',
    actUrl: actUrl || cfg.act_url,
  });
  const first = await client.get(ssoUrl, { timeoutMs: 30000 });
  first.raiseForStatus();
  const match = /loginPath\s*=\s*'([^']+)'/.exec(first.body);
  if (!match) throw new Error('登录页未返回 sid，SSO 入口可能已变更');
  const loginUrl = `${BASE}/qwhdsso${match[1]}`;

  const baseBody: JsonObject = {
    provinceCode: cfg.province_code,
    cityCode: cfg.city_code,
    userCheckId: Number(cfg.phone).toString(16),
    carrierOperator: cfg.carrier_operator,
    appVersionCode: cfg.app_version_code,
    took: 120 + Math.floor(Math.random() * (900 - 120 + 1)),
  };

  let resp: JsonObject | undefined;
  if (cached) {
    const response = await client.post(loginUrl, {
      json: { ...baseBody, jwtToken: cached.jwt, token: '' },
      timeoutMs: 30000,
    });
    response.raiseForStatus();
    const candidate = response.json<unknown>();
    if (!isRecord(candidate) || typeof candidate.code !== 'string') throw new NetworkError('JWT 续期响应缺少状态码');
    if (candidate.code === 'SUCCESS') {
      resp = candidate;
      log.info(
        `jwt 续期成功（未使用 app_token，凭证链已 ${((ctx.runtime.now() - cached.firstSeen) / 86400).toFixed(1)} 天）`,
      );
    } else {
      log.info('JWT 续期失败，尝试使用 App 票据');
    }
  }

  if (!resp) {
    resp = cfg.app_token.trim() ? await appTokenLogin(client, loginUrl, baseBody, cfg.app_token)
      : { code: 'FAILED', msg: 'JWT 失效，未配置 app_token' };
    if (resp.code !== 'SUCCESS') {
      const fresh = await mintFreshSession(ctx, cfg);
      if (fresh.cookie) {
        log.info('app_token 会话已过期，用 autoLogin 现签新会话重试');
        resp = await appTokenLogin(client, loginUrl, baseBody, fresh.cookie);
        if (resp.code === 'SUCCESS') {
          cfg.app_token = fresh.cookie;
        } else if (fresh.fromCache) {
          ctx.session.dropMintedCookie(cfg.phone, fresh.cookie);
          const retry = await mintFreshSession(ctx, cfg);
          const retryCookie = retry.cookie || '';
          if (retryCookie) {
            log.info('缓存的现签会话已过期，重新现签后重试');
            resp = await appTokenLogin(client, loginUrl, baseBody, retryCookie);
            if (resp.code === 'SUCCESS') cfg.app_token = retryCookie;
          }
        }
      }
      if (resp.code !== 'SUCCESS') {
        ctx.loginDead.message = '活动登录失败';
        const hint = ctx.session.lastErrorHint();
        throw new PermissionDeniedError(
          'appTokenLogin 失败。' +
            (hint ? `${hint}；` : '') +
            (hint.includes('风控')
              ? '等待静默期结束后再试，此时重新抓包无用'
              : 'app_token 失效且自动续期未成功，请重新抓包更新凭证'),
        );
      }
    }
  }

  const data: unknown = resp.data;
  if (!isRecord(data) || typeof data.url !== 'string') throw new NetworkError('登录响应缺少活动地址');
  assertSafeUrl(data.url, ['wx.10086.cn']);
  const page = await client.get(data.url, {
    timeoutMs: 30000,
    allowRedirects: false,
  });
  page.raiseForStatus();
  const pageUrl = data.url;
  const tokenName = client.cookies.names(pageUrl).find((name) =>
    name.endsWith('SESSION_TOKEN') && Boolean(client.cookies.get(name, pageUrl)),
  );
  if (!tokenName) throw new Error('未取得活动会话令牌，会话兑换失败');
  if (typeof data.jwt === 'string') ctx.jwt.save(cfg, data.jwt);
  log.info('活动会话建立成功');
  return { client, referer: data.url, tokenName };
}

export async function queryMarkStatus(client: HttpClient, referer: string): Promise<JsonObject> {
  const response = await client.post(`${API_MARK}/mark31/markstatus`, {
    json: {},
    headers: apiHeaders(referer),
    timeoutMs: 30000,
  });
  const resp = activityResponse(response, '签到状态查询');
  if (resp.code !== 'SUCCESS') {
    throw new PermissionDeniedError(`markstatus 失败: ${resp.code} ${resp.msg}`);
  }
  if (!isRecord(resp.data) || !Array.isArray(resp.data.markstatus) ||
      !resp.data.markstatus.every((item: unknown) => isRecord(item) && item.date != null && item.status != null)) {
    throw new NetworkError('签到状态数据不完整，已停止签到');
  }
  return resp.data;
}

export async function doMark(
  client: HttpClient,
  referer: string,
  date: string,
): Promise<JsonObject> {
  const response = await client.post(`${API_MARK}/mark31/domark`, {
    json: { date },
    headers: apiHeaders(referer),
    timeoutMs: 30000,
  });
  return activityResponse(response, '签到');
}

export function parsePrize(markResult: JsonObject): string {
  const prize = isRecord(markResult.data) ? markResult.data.markPrize : undefined;
  if (!isRecord(prize)) return '';
  const parts = [String(prize.name || '')];
  if (prize.prizeValue) {
    const unit = prize.prizeCategory === 'FLOW' ? 'MB' : prize.prizeCategory === 'FEE' ? '元' : '';
    parts.push(`${prize.prizeValue}${unit}`);
  }
  return parts.filter(Boolean).join(' ');
}

export function summarizeSign(lines: string[]): string {
  if (!lines.length) return '（无输出）';
  const keep = lines.filter((line, index) =>
    index === 0 || /获得奖品|领到|领取成功|兑换成功|\[兑换\].*成功|失败|执行异常/.test(line),
  );
  return `${keep.join('\n')}\n（完整清单见日志）`;
}

export { notify } from './notifications';
