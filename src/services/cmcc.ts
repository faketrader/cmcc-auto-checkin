import { CheckinConfig } from '../core/config';
import { errorMessage, PermissionDeniedError } from '../core/errors';
import { truncateCodePoints } from '../core/format';
import { HttpClient } from '../core/http';
import { Logger } from '../core/logger';
import { assertSafeUrl as securityAssertSafeUrl } from '../core/security';
import type { StateRepository } from '../core/state';
import type { JsonObject, Runtime } from '../core/types';
import { appendQuery, encodeQuery } from '../core/url';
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
    const tail = cfg.tail();
    const data = this.store.jwt(tail);
    if (!data || data.phone !== cfg.phone) return undefined;
    const savedAt = Number(data.saved_at || 0);
    if (this.runtime.now() - savedAt >= 30 * 86400) return undefined;
    const jwt = String(data.jwt || '');
    if (!jwt) return undefined;
    return {
      jwt,
      firstSeen: Number(data.first_seen || savedAt || this.runtime.now()),
    };
  }

  save(cfg: CheckinConfig, jwtValue: string | undefined): void {
    if (!jwtValue) return;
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

function compactJson(value: unknown): string {
  return JSON.stringify(value);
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
  try {
    return response.json<JsonObject>();
  } catch {
    return {};
  }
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
  const cookie = await ctx.session.mintCookie(profile);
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
  const cached = ctx.jwt.load(cfg);
  if (cached) {
    const response = await client.post(loginUrl, {
      json: { ...baseBody, jwtToken: cached.jwt, token: '' },
      timeoutMs: 30000,
    });
    let candidate: JsonObject = {};
    try {
      candidate = response.json<JsonObject>();
    } catch {
      candidate = {};
    }
    if (candidate.code === 'SUCCESS') {
      resp = candidate;
      log.info(
        `jwt 续期成功（未使用 app_token，凭证链已 ${((ctx.runtime.now() - cached.firstSeen) / 86400).toFixed(1)} 天）`,
      );
    } else {
      log.info(`jwt 续期失败(${candidate.msg ?? ''})，回落 appTokenLogin 引导`);
    }
  }

  if (!resp) {
    resp = await appTokenLogin(client, loginUrl, baseBody, cfg.app_token);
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
        ctx.loginDead.message = `${resp.code} ${resp.msg}`;
        const hint = ctx.session.lastErrorHint();
        throw new Error(
          `appTokenLogin 失败: ${resp.code} ${resp.msg} —— ` +
            (hint ? `${hint}；` : '') +
            (hint.includes('风控')
              ? '等待静默期结束后再试，此时重新抓包无用'
              : 'app_token 失效且自动续期未成功，请重新抓包更新凭证'),
        );
      }
    }
  }

  const data = resp.data as JsonObject;
  if (!data || typeof data !== 'object') {
    throw new Error(`appTokenLogin 响应缺少 data: ${compactJson(resp).slice(0, 200)}`);
  }
  ctx.jwt.save(cfg, data.jwt ? String(data.jwt) : undefined);
  assertSafeUrl(String(data.url || ''), ['wx.10086.cn']);
  const page = await client.get(String(data.url), {
    timeoutMs: 30000,
    allowRedirects: false,
  });
  page.raiseForStatus();
  const tokenName = client.cookies.names().find((name) => name.endsWith('SESSION_TOKEN'));
  if (!tokenName) throw new Error('未取得活动会话令牌，会话兑换失败');
  const token = client.cookies.get(tokenName) || '';
  log.info(`活动会话建立成功（${tokenName}=${token.slice(0, 12)}...）`);
  return { client, referer: String(data.url), tokenName };
}

export async function queryMarkStatus(client: HttpClient, referer: string): Promise<JsonObject> {
  const response = await client.post(`${API_MARK}/mark31/markstatus`, {
    json: {},
    headers: apiHeaders(referer),
    timeoutMs: 30000,
  });
  response.raiseForStatus();
  const resp = response.json<JsonObject>();
  if (resp.code !== 'SUCCESS') {
    throw new PermissionDeniedError(`markstatus 失败: ${resp.code} ${resp.msg}`);
  }
  return (resp.data || {}) as JsonObject;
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
  response.raiseForStatus();
  return response.json<JsonObject>();
}

export function parsePrize(markResult: JsonObject): string {
  const prize = markResult?.data?.markPrize;
  if (!prize) return '';
  const parts = [String(prize.name || '')];
  if (prize.prizeValue) {
    parts.push(`${prize.prizeValue}${prize.prizeCategory === 'FLOW' ? 'MB' : '元'}`);
  }
  return parts.filter(Boolean).join(' ');
}

export function summarizeSign(lines: string[]): string {
  if (!lines.length) return '（无输出）';
  const keep = [lines[0] as string];
  for (const line of lines.slice(1)) {
    if (line.includes('领到') || line.includes('领取成功') || line.includes('兑换成功')) {
      keep.push(line);
    }
  }
  for (const line of lines.slice(1)) {
    if (line.includes('失败') || line.includes('执行异常')) keep.push(line);
  }
  return `${keep.join('\n')}\n（完整清单见日志）`;
}

export async function notify(
  ctx: ServiceContext,
  cfg: CheckinConfig,
  title: string,
  detailValue: string,
): Promise<void> {
  const log = ctx.logger.child('notify');
  let detail = detailValue;
  if (cfg.quanx_notify) {
    try {
      ctx.runtime.notify(title, cfg.phone ? `尾号 ${cfg.tail()}` : '', detail);
    } catch (error) {
      log.warn(`[通知] Quantumult X 通知异常: ${errorMessage(error)}`);
    }
  }
  const client = new HttpClient(ctx.runtime, { policy: cfg.network_policy || undefined });
  try {
    if (cfg.serverchan_sendkey) {
      if (!/^[0-9A-Za-z]+$/.test(cfg.serverchan_sendkey)) {
        log.warn('serverchan_sendkey 含非法字符，已跳过通知');
      } else {
        await client.post(`https://sctapi.ftqq.com/${cfg.serverchan_sendkey}.send`, {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: encodeQuery({ title, desp: detail }),
          timeoutMs: 15000,
        });
      }
    }
    if (cfg.bark_url) {
      let validBark = false;
      try {
        assertSafeUrl(cfg.bark_url);
        validBark = true;
      } catch (error) {
        log.warn(`bark_url 校验失败，已跳过通知: ${errorMessage(error)}`);
      }
      if (validBark) {
        try {
          if (Array.from(detail).length > 3800) {
            detail = `${truncateCodePoints(detail, 3800)}\n…（内容过长已截断）`;
          }
          const response = await client.post(cfg.bark_url, {
            json: { title, body: detail },
            timeoutMs: 15000,
          });
          log.info(`[通知] Bark ${response.statusCode}: ${response.body.slice(0, 60)}`);
        } catch (error) {
          log.warn(`[通知] Bark 发送异常: ${errorMessage(error)}`);
        }
      }
    }
  } catch (error) {
    log.warn(`通知发送失败: ${errorMessage(error)}`);
  }
}
