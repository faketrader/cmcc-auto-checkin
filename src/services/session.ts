import type { HttpResponse } from '../core/http';
import { HttpClient } from '../core/http';
import type { CheckinConfig } from '../core/config';
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  base64DecodeBytes,
  base64EncodeBytes,
  decodeEncryptedJson,
  decodeUtf8,
  encodeUtf8,
  md5Hex,
  randomInt,
  uuidV4,
} from '../core/crypto';
import { AppError, errorMessage, safeMessage, UsageError } from '../core/errors';
import { formatFixed } from '../core/format';
import type { Logger } from '../core/logger';
import { StateRepository, isPhone, type MemoryStore } from '../core/state';
import { isRecord, type JsonObject, type Runtime } from '../core/types';
import { formatCnDateTime } from '../core/time';
import { parseUrl } from '../core/url';
import { isLoginPath, LOGIN_HOST, parseProfile, REFRESH_PATH, type SessionProfile } from './profile';

export { REFRESH_PATH };

export const SALT = 'Leadeon/SecurityOrganization';
export const REQ_KEY = encodeUtf8('tVkdaRWRY0ZkV1Vr');
export const REQ_IV = encodeUtf8('VjFSQ1ZtVkQxRTlQ');
export const RESP_KEY = encodeUtf8('RYV0hCV1lV25KYVJ');
export const TOK_KEY = encodeUtf8('bAIgvwAuA4tbDr9d');
export const TOK_IV = encodeUtf8('9791027341711819');
export const SESSION_UA = 'ChinaMobile/12.5.5 (iPhone; iOS 26.7.1; Scale/3.00)';


export const DEAD_CODES: Record<string, [string, string]> = {
  '410000': ['会话空闲超时', '请重新冷启动抓包后用 --har 导入'],
  '233031': ['登录请求过于频繁（同号短时间多次续期，稍后重试）', '稍后重试即可'],
  '210000': ['会话已失效', '请重新冷启动抓包后用 --har 导入'],
  '420000': [
    '该号码已在其他设备登录，服务端拒绝再签发会话',
    '在该号码当前手机上打开中国移动 App 退出登录后重试；若换过手机，用当前手机的抓包重新导入 profile（模板里的设备指纹须与在用手机一致）',
  ],
  '214100': [
    '请求疑似存在风险，需完成验证',
    '完成 App 内人机验证后隔几小时再试；脚本已自动静默，期间不要再手动重跑',
  ],
  '214103': [
    '账号近期登录过于频繁（行为风控）',
    '立刻停掉所有定时任务，在 App 内完成人脸识别解封，至少隔一天再试',
  ],
  '213245': [
    '该手机号码的一键登录已过期',
    '在 App 内重新登录一次，然后清掉本地静默再运行',
  ],
};

export const MINT_TTL = 8 * 3600;
export const MINT_MIN_INTERVAL = 600;
export const RISK_SILENCE: Record<string, number> = {
  '233031': 600,
  '214100': 2 * 3600,
  '214103': 24 * 3600,
  '213245': 2 * 3600,
};
export const DEAD_BACKOFF_AFTER = 3;
export const DEAD_BACKOFF = 6 * 3600;

export function encryptBody(plain: string): string {
  return base64EncodeBytes(aesCbcEncrypt(REQ_KEY, REQ_IV, encodeUtf8(plain)));
}

export function decryptResponse(raw: string | Uint8Array): JsonObject | null {
  return decodeEncryptedJson(raw, RESP_KEY, REQ_IV);
}

export function jsessionidOf(cookie: string): string {
  const match = /(?:^|[;,]\s*)JSESSIONID=([^;,\s]+)/.exec(cookie);
  if (!match?.[1]) throw new Error('Cookie 里没有 JSESSIONID');
  return match[1];
}

export interface SignedHeaders extends Record<string, string> {
  'x-qen': string;
  Accept: string;
  xs: string;
  'x-sign': string;
  'x-nonce': string;
  'x-token': string;
  'Accept-Encoding': string;
  'Content-Type': string;
  'x-time': string;
  'User-Agent': string;
  Cookie: string;
}

export function buildSessionHeaders(
  url: string,
  plain: string,
  cookie: string,
  xk: string,
  nowSeconds = Date.now() / 1000,
  nonceValue?: number,
): SignedHeaders {
  const jsid = jsessionidOf(cookie);
  const ts = String(Math.floor(nowSeconds * 1000));
  const nonce = String(nonceValue ?? randomInt(10_000_000, 99_999_999));
  const path = parseUrl(url).pathAndQuery;
  const token = base64EncodeBytes(
    aesCbcEncrypt(TOK_KEY, TOK_IV, encodeUtf8(`${xk}_${path}_${ts}_${nonce}`)),
  );
  return {
    'x-qen': '14',
    Accept: '*/*',
    xs: md5Hex(`${url}_${plain}_${SALT}`),
    'x-sign': md5Hex(`${token}_${ts}_${nonce}_${jsid}`),
    'x-nonce': nonce,
    'x-token': token,
    'Accept-Encoding': 'deflate',
    'Content-Type': 'application/Json',
    'x-time': ts,
    'User-Agent': SESSION_UA,
    Cookie: cookie,
  };
}

type RefreshResult = {
  ok: true;
  retCode: '000000';
  cookie: string;
  validityTerm?: number;
  province?: string;
  city?: string;
} | {
  ok: false;
  reason: string;
  retCode?: string;
  retDesc?: string;
  dead?: boolean;
};

interface RefreshOptions {
  timeout?: number;
  force?: boolean;
  policy?: string;
}

export class SessionService {
  readonly store: StateRepository;
  private lastErrorState: { retCode?: string; retDesc?: string } = {};
  private readonly volatileMint = new Map<string, JsonObject>();

  constructor(
    readonly runtime: Runtime,
    readonly logger: Logger,
    store?: StateRepository,
  ) {
    this.store = store || new StateRepository(runtime.store);
  }

  now(): number {
    return this.runtime.now();
  }

  lastErrorHint(): string {
    const code = String(this.lastErrorState.retCode || '');
    const desc = String(this.lastErrorState.retDesc || '');
    if (Object.prototype.hasOwnProperty.call(RISK_SILENCE, code)) return `autoLogin 风控（${code} ${desc}），已暂停重试`;
    return desc ? `autoLogin 失败：${desc}` : '';
  }

  loadProfileFromHar(harValue: unknown, expectedPhone?: string): SessionProfile {
    if (expectedPhone && !isPhone(expectedPhone) && !/^\d{4}$/.test(expectedPhone)) {
      throw new UsageError('请使用完整手机号或四位尾号');
    }
    let har: unknown = harValue;
    if (typeof harValue === 'string') {
      try {
        har = JSON.parse(harValue);
      } catch {
        throw new UsageError('HAR 不是合法 JSON');
      }
    }
    if (!isRecord(har) || !isRecord(har.log) || !Array.isArray(har.log.entries)) {
      throw new UsageError('HAR 缺少 log.entries');
    }
    const preferred = new Map<string, SessionProfile>();
    const fallback = new Map<string, SessionProfile>();
    let hasBody = false;
    for (const entry of har.log.entries) {
      if (!isRecord(entry) || !isRecord(entry.request)) continue;
      const request = entry.request;
      const text = isRecord(request.postData) ? request.postData.text : undefined;
      if (typeof text !== 'string' || !text) continue;
      hasBody = true;
      if (typeof request.url !== 'string' || !Array.isArray(request.headers)) continue;
      const headers = new Map<string, string>();
      for (const header of request.headers) {
        if (isRecord(header) && typeof header.name === 'string' && typeof header.value === 'string') {
          headers.set(header.name.toLowerCase(), header.value);
        }
      }
      if (!headers.get('x-token')) continue;
      try {
        const url = parseUrl(request.url);
        if (url.scheme !== 'https' || (url.port && url.port !== '443') ||
            ![LOGIN_HOST, 'clientaccess.10086.cn'].includes(url.hostname)) continue;
        const login = isLoginPath(url.pathname);
        if (login && url.hostname !== LOGIN_HOST) continue;
        const plain = decodeUtf8(aesCbcDecrypt(REQ_KEY, REQ_IV, base64DecodeBytes(text)));
        const template: unknown = JSON.parse(plain);
        let cookie = headers.get('cookie') || '';
        if (!cookie && Array.isArray(request.cookies)) {
          cookie = request.cookies.filter(isRecord)
            .filter((c) => typeof c.name === 'string' && typeof c.value === 'string')
            .map((c) => `${c.name}=${c.value}`).join('; ');
        }
        const profile = parseProfile({
          url: login ? request.url : undefined,
          template, cookie, captured_at: entry.startedDateTime,
        });
        if (expectedPhone && !profile.phone.endsWith(expectedPhone)) continue;
        (login ? preferred : fallback).set(profile.phone, profile);
      } catch {
        // A HAR commonly includes unrelated bodies and incomplete requests.
      }
    }
    const candidates = preferred.size ? preferred : fallback;
    if (candidates.size > 1) throw new UsageError('HAR 含多个账号，请指定手机号或已绑定的账号');
    const [selected] = candidates.values();
    if (selected) return selected;
    if (!hasBody) throw new UsageError('HAR 只有 CONNECT 隧道，缺少请求体');
    throw new UsageError('HAR 未找到与账号匹配的有效移动登录请求');
  }

  loadProfile(phoneHint = ''): SessionProfile {
    if (phoneHint && !/^\d{4}$/.test(phoneHint) && !isPhone(phoneHint)) {
      throw new UsageError('请使用完整手机号或四位尾号');
    }
    const available = this.store.profiles(phoneHint);
    if (!available[0]) throw new UsageError('没有 profile，先用 /session/import 导入抓包 HAR');
    if (available.length > 1) {
      throw new AppError('存在多个 profile，请指定无重复的手机尾号或完整手机号', 'AMBIGUOUS_PHONE', 409);
    }
    return parseProfile(available[0]);
  }

  saveProfile(profile: unknown): string {
    return this.store.saveProfile(parseProfile(profile));
  }

  profileForConfig(cfg: CheckinConfig): SessionProfile | undefined {
    this.store.bindPhone(cfg.phone);
    const existing = cfg.phone ? this.store.profile(cfg.tail()) : undefined;
    if (existing) return parseProfile(existing);
    if (!Object.keys(cfg.session_template).length) return undefined;
    return parseProfile({ template: cfg.session_template, phone: cfg.phone });
  }

  mintState(phone: string): JsonObject {
    if (!isPhone(phone)) throw new UsageError('读取登录状态需要完整手机号');
    this.store.bindPhone(phone);
    return this.volatileMint.get(phone) ?? this.store.mint(phone.slice(-4));
  }

  saveMint(phone: string, fields: JsonObject): JsonObject {
    const tail = phone.slice(-4);
    const state = { ...this.mintState(phone), ...fields };
    try {
      this.store.saveMint(tail, state);
      this.volatileMint.delete(phone);
    } catch (error) {
      this.volatileMint.set(phone, state);
      this.logger.warn(`现签状态写入失败（继续使用当前会话）: ${errorMessage(error)}`);
    }
    return state;
  }

  reusableCookie(phone: string, nowValue?: number): string | undefined {
    const now = nowValue ?? this.now();
    const state = this.mintState(phone);
    if (Number(state.blocked_until || 0) > now) return undefined;
    const cookie = String(state.cookie || '');
    const ts = Number(state.ts || 0);
    if (cookie && now - ts >= 0 && now - ts < MINT_TTL) return cookie;
    return undefined;
  }

  mintBlockedReason(phone: string, nowValue?: number): string {
    const now = nowValue ?? this.now();
    const state = this.mintState(phone);
    const until = Number(state.blocked_until || 0);
    if (until > now) {
      const code = String(state.blocked_code || '');
      return `风控静默中（${code}，${formatFixed((until - now) / 3600, 1)} 小时后解禁）`;
    }
    const ts = Number(state.ts || 0);
    if (now - ts >= 0 && now - ts < MINT_MIN_INTERVAL) {
      return `距上次现签不足 ${Math.floor(MINT_MIN_INTERVAL / 60)} 分钟`;
    }
    return '';
  }

  dropMintedCookie(phone: string, cookie?: string): void {
    const state = this.mintState(phone);
    const current = String(state.cookie || '');
    if (current && (cookie === undefined || current === cookie)) {
      this.saveMint(phone, { cookie: '' });
    }
  }

  invalidateMinted(phone: string, rejectedCookie?: string): void {
    const state = this.mintState(phone);
    if (rejectedCookie !== undefined && state.cookie !== rejectedCookie) return;
    const streak = Number(state.dead_streak || 0) + 1;
    if (streak >= DEAD_BACKOFF_AFTER) {
      const now = this.now();
      this.saveMint(phone, {
        cookie: '',
        ts: now,
        dead_streak: streak,
        blocked_until: now + DEAD_BACKOFF,
        blocked_code: 'session-dead',
      });
      this.logger.error(
        `会话连续 ${streak} 次被判失效，暂停现签 ${formatFixed(DEAD_BACKOFF / 3600, 0)} 小时（避免把封控拖长）`,
      );
      return;
    }
    this.saveMint(phone, { cookie: '', dead_streak: streak });
  }

  recordMintOk(phone: string, cookie: string): void {
    this.saveMint(phone, {
      cookie,
      ts: this.now(),
      blocked_until: 0,
      blocked_code: '',
    });
  }

  noteSessionOk(phone: string): void {
    if (Number(this.mintState(phone).dead_streak || 0)) {
      this.saveMint(phone, { dead_streak: 0 });
    }
  }

  riskBlockedUntil(phone: string): number {
    return Number(this.mintState(phone).blocked_until || 0);
  }

  recordRisk(phone: string, code: string): void {
    const silence = RISK_SILENCE[code];
    if (typeof silence !== 'number' || !silence) return;
    const now = this.now();
    this.saveMint(phone, {
      cookie: '',
      ts: now,
      blocked_until: now + silence,
      blocked_code: code,
    });
    this.logger.error(
      `命中 ${code}：${formatFixed(silence / 3600, 1)} 小时内不再自动登录（继续重试只会延长封控）`,
    );
  }

  async mintCookie(input: JsonObject, timeout = 25, policy?: string): Promise<string | undefined> {
    const profile = parseProfile(input);
    const cached = this.reusableCookie(profile.phone);
    if (cached) {
      this.lastErrorState = {};
      return cached;
    }
    const result = await this.renew(profile, { timeout, policy }, false);
    if (!result.ok) {
      this.logger.warn(result.reason);
      return undefined;
    }
    return result.cookie;
  }

  async refresh(input: JsonObject, options: RefreshOptions = {}): Promise<RefreshResult> {
    const profile = parseProfile(input);
    const result = await this.renew(profile, options, true);
    if (result.ok) {
      profile.cookie = result.cookie;
      profile.validity_term = result.validityTerm;
      profile.saved_at = this.now();
      this.saveProfile(profile);
      Object.assign(input, profile);
    }
    return result;
  }

  private async renew(
    profile: SessionProfile,
    { timeout = 25, policy, force = false }: RefreshOptions,
    reuseProfileCookie: boolean,
  ): Promise<RefreshResult> {
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout * 1000 > 0x7fffffff) {
      throw new UsageError('timeout 应为有效的正整数秒数');
    }
    const { url, phone, template, xk } = profile;
    const fail = (reason: string, code?: string, desc?: string): RefreshResult => {
      this.lastErrorState = { retCode: code, retDesc: desc || reason };
      return { ok: false, reason, retCode: code, retDesc: desc,
        dead: code ? Object.prototype.hasOwnProperty.call(DEAD_CODES, code) : false };
    };
    const blocked = this.mintBlockedReason(phone);
    if (blocked && !force) return fail(`跳过现签：${blocked}`);

    const plain = JSON.stringify(template);
    const cookie = reuseProfileCookie && /(?:^|[;,]\s*)JSESSIONID=[^;,\s]+/.test(profile.cookie)
      ? profile.cookie : `JSESSIONID=${uuidV4()}; UID=placeholder`;
    const headers = buildSessionHeaders(url, plain, cookie, xk, this.now());
    const client = new HttpClient(this.runtime, { policy });
    // Record the attempt without extending the lifetime of an older cookie.
    this.saveMint(phone, { cookie: '', ts: this.now() });
    let response: HttpResponse;
    try {
      response = await client.post(url, {
        headers, body: encryptBody(plain), timeoutMs: timeout * 1000, allowRedirects: false,
      });
    } catch (error) {
      return fail(`网络异常: ${errorMessage(error)}`);
    }
    if (response.statusCode !== 200) return fail(`会话网关返回 HTTP ${response.statusCode}`);
    const resp = decryptResponse(response.body);
    if (!resp) return fail('会话响应无法解密');
    const code = String(resp.retCode ?? '');
    if (code !== '000000') {
      this.recordRisk(phone, code);
      const desc = typeof resp.retDesc === 'string' ? safeMessage(resp.retDesc) : '';
      return fail(`现签会话失败: ${code} ${desc}`.trim(), code, desc);
    }
    const newCookie = client.cookies.headerFor(url, this.now() * 1000);
    if (!/(?:^|;\s*)JSESSIONID=[^;,\s]+/.test(newCookie)) return fail('未取得有效的会话 Cookie');
    const body = isRecord(resp.rspBody) ? resp.rspBody : {};
    const validity = Number(body.validityTerm);
    this.recordMintOk(phone, newCookie);
    this.lastErrorState = {};
    return {
      ok: true,
      retCode: '000000',
      validityTerm: Number.isFinite(validity) && validity > 0 ? validity : undefined,
      cookie: newCookie,
      province: typeof body.provinceName === 'string' ? body.provinceName : undefined,
      city: typeof body.cityName === 'string' ? body.cityName : undefined,
    };
  }

  describe(profile: JsonObject): string {
    const seconds = Number(profile.validity_term) / 1000;
    if (!(seconds > 0 && seconds < 8.64e12)) return '有效期未知（尚未续期过）';
    const left = (seconds - this.now()) / 86400;
    return `会话有效期至 ${formatCnDateTime(seconds).slice(0, 16)}（剩 ${formatFixed(left, 1)} 天）`;
  }

  selfTest(store?: MemoryStore): string {
    const url = `https://client.app.coc.10086.cn${REFRESH_PATH}`;
    const real =
      '{"tel":"15100000000","sv":"26.7.1","nt":"3","packageName":"cn.10086.app",' +
      '"prov":"270","t":"0123456789abcdef0123456789abcdef","sn":"iPhone15,2",' +
      '"imei":"0123456789ABCDEF0123456789ABCDEF","city":"027",' +
      '"ctid":"0123456789ABCDEF0123456789ABCDEFA","appKey":"00000160","sp":"1179x2556",' +
      '"en":"0","componentVersion":"1.0.0","reqBody":{"cellNum":"x"},' +
      '"cid":"","xk":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",' +
      '"xc":"B2000","componentID":"BI2021SI000024",' +
      '"ak":"0123456789ABCDEF0123456789ABCDEF01234567","cv":"12.5.5","sb":"apple",' +
      '"baseFrameVersion":"1.0.0","st":2}';
    const body = encryptBody(real);
    const roundtrip = decodeUtf8(
      aesCbcDecrypt(REQ_KEY, REQ_IV, base64DecodeBytes(body)),
    );
    if (roundtrip !== real) throw new Error('AES 往返失败');
    const cookie = 'JSESSIONID=afd2ca32-2e31-4ac6-a9e6-871519a56ec6; UID=x';
    const headers = buildSessionHeaders(url, real, cookie, '01234567');
    const tokenPlain = decodeUtf8(
      aesCbcDecrypt(TOK_KEY, TOK_IV, base64DecodeBytes(headers['x-token'])),
    );
    if (tokenPlain !== `01234567_${REFRESH_PATH}_${headers['x-time']}_${headers['x-nonce']}`) {
      throw new Error(`x-token 明文布局错误: ${tokenPlain}`);
    }
    if (jsessionidOf(cookie) !== 'afd2ca32-2e31-4ac6-a9e6-871519a56ec6') {
      throw new Error('JSESSIONID 解析失败');
    }
    const expectedSign = md5Hex(
      `${headers['x-token']}_${headers['x-time']}_${headers['x-nonce']}_afd2ca32-2e31-4ac6-a9e6-871519a56ec6`,
    );
    if (headers['x-sign'] !== expectedSign) throw new Error('x-sign 公式错误');

    const rsUrl = 'https://client.app.coc.10086.cn/biz-orange/DN/refreshSession';
    const rsPlain =
      '{"tel":"15100000000","sv":"26.7.1","nt":"3","sn":"iPhone15,2","prov":"270",' +
      '"t":"0123456789abcdef0123456789abcdef","imei":"0123456789ABCDEF0123456789ABCDEF",' +
      '"city":"027","ctid":"0123456789ABCDEF0123456789ABCDEFA","en":"0","sp":"1179x2556",' +
      '"reqBody":{"cellNum":"15100000000"},"cid":"",' +
      '"xk":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",' +
      '"xc":"B2000","ak":"0123456789ABCDEF0123456789ABCDEF01234567","cv":"12.5.5",' +
      '"sb":"apple","st":2}';
    const got = md5Hex(`${rsUrl}_${rsPlain}_${SALT}`);
    if (got !== 'b52a75aa79e6e506222c6199cc8be97c') {
      throw new Error(`xs 向量不一致: ${got}`);
    }
    if (store) this.selfTestThrottle(store);
    return 'self-test OK：AES 往返、x-token 布局、x-sign 公式、xs 向量、现签冷却全部通过';
  }

  private selfTestThrottle(memory: MemoryStore): void {
    const repo = new StateRepository(memory);
    const phone = '13800000000';
    const now = 1_000_000;
    const service = new SessionService(
      { ...this.runtime, store: memory },
      this.logger,
      repo,
    );
    const assert = (condition: unknown, message: string) => {
      if (!condition) throw new Error(message);
    };
    assert(service.reusableCookie(phone, now) === undefined, '初始缓存应为空');
    assert(service.mintBlockedReason(phone, now) === '', '初始不应冷却');
    service.saveMint(phone, { cookie: 'JSESSIONID=a', ts: now - 60 });
    assert(service.reusableCookie(phone, now) === 'JSESSIONID=a', '应复用窗口内会话');
    assert(service.reusableCookie(phone, now + MINT_TTL) === undefined, '过期会话不应复用');
    service.saveMint(phone, { cookie: '', ts: now });
    assert(service.mintBlockedReason(phone, now + 60).includes('不足'), '应处于最短现签冷却');
    assert(service.mintBlockedReason(phone, now + MINT_MIN_INTERVAL + 1) === '', '冷却应结束');
    service.saveMint(phone, {
      cookie: '',
      ts: now,
      blocked_until: now + 3600,
      blocked_code: '214103',
    });
    assert(service.reusableCookie(phone, now + 60) === undefined, '风控期间不应复用');
    assert(service.mintBlockedReason(phone, now + 60).includes('214103'), '应报告风控码');

    const realNow = this.now();
    service.saveMint(phone, { cookie: '', ts: realNow, blocked_until: 0, blocked_code: '' });
    service.recordRisk(phone, '214100');
    const risk = service.mintState(phone);
    assert(risk.blocked_code === '214100', '应记录风控码');
    assert(
      Math.abs(Number(risk.blocked_until) - (realNow + (RISK_SILENCE['214100'] as number))) < 5,
      '风控时长错误',
    );
    assert(service.mintBlockedReason(phone, realNow) !== '', '风控阻塞未生效');

    service.saveMint(phone, {
      cookie: 'JSESSIONID=b',
      ts: realNow,
      blocked_until: 0,
      blocked_code: '',
      dead_streak: 0,
    });
    service.invalidateMinted(phone);
    service.invalidateMinted(phone);
    assert(!service.mintState(phone).blocked_until, '两次失效不应退避');
    service.recordMintOk(phone, 'JSESSIONID=b2');
    assert(Number(service.mintState(phone).dead_streak) === 2, '现签成功不能清零连续失效');
    service.invalidateMinted(phone);
    assert(service.mintState(phone).blocked_code === 'session-dead', '三次失效应退避');
    service.noteSessionOk(phone);
    assert(Number(service.mintState(phone).dead_streak || 0) === 0, '业务成功应清零退避计数');

    service.saveMint(phone, {
      cookie: 'JSESSIONID=d',
      ts: realNow - 30,
      blocked_until: 0,
      blocked_code: '',
      dead_streak: 0,
    });
    service.dropMintedCookie(phone, 'JSESSIONID=other');
    assert(service.reusableCookie(phone) === 'JSESSIONID=d', '不应删除其他进程刚签会话');
    service.dropMintedCookie(phone, 'JSESSIONID=d');
    assert(service.reusableCookie(phone) === undefined, '应清除匹配的失效会话');
    assert(service.mintBlockedReason(phone).includes('不足'), '清理后仍应保留冷却');
  }
}
