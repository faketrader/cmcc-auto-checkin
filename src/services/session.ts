import type { HttpResponse } from '../core/http';
import { HttpClient as HttpClientImpl, headerValues } from '../core/http';
import { CheckinConfig, type EnvMap } from '../core/config';
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  base64DecodeBytes,
  base64EncodeBytes,
  decodeUtf8,
  encodeUtf8,
  md5Hex,
  randomInt,
  uuidV4,
} from '../core/crypto';
import { errorMessage, UsageError } from '../core/errors';
import { formatFixed } from '../core/format';
import type { Logger } from '../core/logger';
import type { MemoryStore } from '../core/state';
import { StateRepository, phoneTail4 } from '../core/state';
import type { JsonObject, Runtime } from '../core/types';
import { parseUrl } from '../core/url';

export const SALT = 'Leadeon/SecurityOrganization';
export const REQ_KEY = encodeUtf8('tVkdaRWRY0ZkV1Vr');
export const REQ_IV = encodeUtf8('VjFSQ1ZtVkQxRTlQ');
export const RESP_KEY = encodeUtf8('RYV0hCV1lV25KYVJ');
export const TOK_KEY = encodeUtf8('bAIgvwAuA4tbDr9d');
export const TOK_IV = encodeUtf8('9791027341711819');
export const SESSION_UA = 'ChinaMobile/12.5.5 (iPhone; iOS 26.7.1; Scale/3.00)';
export const REFRESH_PATH = '/biz-orange/LN/uamonekeylogin/autoLogin';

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

function strictDecryptRaw(key: Uint8Array, iv: Uint8Array, bytes: Uint8Array): Uint8Array {
  return aesCbcDecrypt(key, iv, bytes);
}

export function encryptBody(plain: string): string {
  return base64EncodeBytes(aesCbcEncrypt(REQ_KEY, REQ_IV, encodeUtf8(plain)));
}

export function decryptResponse(raw: string | Uint8Array): JsonObject | null {
  let text = typeof raw === 'string' ? raw.trim() : decodeUtf8(raw, true).trim();
  for (let round = 0; round < 2; round++) {
    let plain = '';
    try {
      const first = base64DecodeBytes(text);
      const candidates: Uint8Array[] = [first];
      try {
        const innerText = decodeUtf8(first);
        if (innerText && /^[A-Za-z0-9+/=\s]+$/.test(innerText)) {
          candidates.push(base64DecodeBytes(innerText));
        }
      } catch {
        // Single-layer ciphertext is binary, not printable Base64 text.
      }
      for (const encrypted of candidates) {
        try {
          plain = decodeUtf8(strictDecryptRaw(RESP_KEY, REQ_IV, encrypted));
          if (plain.startsWith('{')) {
            return JSON.parse(plain) as JsonObject;
          }
        } catch {
          // Try the next Base64 layer.
        }
      }
    } catch {
      return null;
    }
    if (!plain) return null;
    text = plain;
  }
  return null;
}

export function jsessionidOf(cookie: string): string {
  const match = /JSESSIONID=([^;]+)/.exec(cookie);
  if (!match) throw new Error('Cookie 里没有 JSESSIONID');
  return match[1] as string;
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

function rawCookieHeader(response: HttpResponse): string {
  const values = headerValues(response.headers, 'set-cookie');
  if (!values.length) return '';
  return values.join('; ');
}

export class SessionService {
  readonly store: StateRepository;
  private lastErrorState: JsonObject = {};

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
    if (code in RISK_SILENCE) return `autoLogin 失败（${code} ${desc}），已暂停重试`;
    return desc ? `autoLogin 失败：${desc}` : '';
  }

  lastError(): JsonObject {
    return { ...this.lastErrorState };
  }

  loadProfileFromHar(harValue: string | JsonObject): JsonObject {
    let har: JsonObject;
    try {
      har = typeof harValue === 'string' ? (JSON.parse(harValue) as JsonObject) : harValue;
    } catch {
      throw new UsageError('HAR 不是合法 JSON');
    }
    const entries = har?.log?.entries;
    if (!Array.isArray(entries)) throw new UsageError('HAR 缺少 log.entries');
    const candidates: Array<{ priority: number; profile: JsonObject }> = [];
    for (const entry of entries) {
      const req = entry?.request;
      if (!req) continue;
      const headerMap: Record<string, string> = {};
      for (const h of req.headers || []) {
        if (h && h.name) headerMap[String(h.name).toLowerCase()] = String(h.value || '');
      }
      const body = String(req.postData?.text || '');
      if (!headerMap['x-token'] || !body) continue;
      let template: JsonObject;
      try {
        const plain = decodeUtf8(
          aesCbcDecrypt(REQ_KEY, REQ_IV, base64DecodeBytes(body)),
        );
        template = JSON.parse(plain) as JsonObject;
      } catch {
        continue;
      }
      if (!template.xk) continue;
      const rawUrl = String(req.url || '');
      const isAutoLogin = rawUrl.replace(/\/+$/, '').endsWith('/autoLogin');
      let cookie = headerMap.cookie || '';
      if (!cookie && Array.isArray(req.cookies)) {
        cookie = req.cookies
          .filter((item: JsonObject) => item && item.name)
          .map((item: JsonObject) => `${item.name}=${item.value}`)
          .join('; ');
      }
      candidates.push({
        priority: isAutoLogin ? 0 : 1,
        profile: {
          url: isAutoLogin
            ? rawUrl
            : `https://client.app.coc.10086.cn${REFRESH_PATH}`,
          cookie,
          template,
          xk: template.xk,
          phone: String(template.tel || ''),
          captured_at: entry.startedDateTime,
        },
      });
    }
    if (!candidates.length) {
      const anyBody = entries.some((entry: JsonObject) => Boolean(entry?.request?.postData?.text));
      if (!anyBody) {
        throw new UsageError(
          '该 HAR 只有 CONNECT 隧道（HTTPS 未解密），取不到请求体：抓包工具需对该域名开启 SSL Proxying，并在手机上安装/信任其根证书后重抓',
        );
      }
      throw new UsageError('HAR 里没找到可解的 biz-orange 加密请求（需带 x-token 与 cookie）');
    }
    candidates.sort((a, b) => a.priority - b.priority);
    return candidates[0]?.profile as JsonObject;
  }

  loadProfile(phoneHint = ''): JsonObject {
    const tails = this.store.profileTails();
    let candidates = tails;
    if (phoneHint) {
      const tail = phoneTail4(phoneHint);
      candidates = tails.filter((item) => item === tail || item.endsWith(tail.slice(-4)));
    }
    const available = candidates
      .map((tail) => ({ tail, profile: this.store.profile(tail) }))
      .filter((item) => item.profile) as Array<{ tail: string; profile: JsonObject }>;
    if (!available.length) throw new UsageError('没有 profile，先用 /session/import 导入抓包 HAR');
    if (available.length > 1 && !phoneHint) {
      throw new UsageError(`有多个 profile（${available.map((item) => item.tail).join(', ')}），请指定手机尾号`);
    }
    return available[0]?.profile as JsonObject;
  }

  saveProfile(profile: JsonObject): string {
    return this.store.saveProfile(profile);
  }

  profileForConfig(cfg: CheckinConfig): JsonObject | undefined {
    const tail = phoneTail4(cfg.phone);
    let profile = this.store.profile(tail);
    if (!profile && cfg.session_template && Object.keys(cfg.session_template).length) {
      profile = {
        url: `https://client.app.coc.10086.cn${REFRESH_PATH}`,
        cookie: '',
        template: cfg.session_template,
        xk: cfg.session_template.xk || '',
        phone: cfg.phone,
      };
    }
    return profile;
  }

  mintState(phone: string): JsonObject {
    return this.store.mint(phoneTail4(phone));
  }

  saveMint(phone: string, fields: JsonObject): JsonObject {
    const tail = phoneTail4(phone);
    const state = { ...this.store.mint(tail), ...fields };
    try {
      this.store.saveMint(tail, state);
    } catch (error) {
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

  invalidateMinted(phone: string): void {
    const state = this.mintState(phone);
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
    if (!silence) return;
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

  async mintCookie(profile: JsonObject, timeout = 25): Promise<string | undefined> {
    const phone = String(profile.phone || '');
    const now = this.now();
    const cached = this.reusableCookie(phone, now);
    if (cached) return cached;
    const reason = this.mintBlockedReason(phone, now);
    if (reason) {
      this.logger.info(`跳过现签：${reason}`);
      this.lastErrorState = { retCode: '', retDesc: reason };
      return undefined;
    }

    const url = String(profile.url || `https://client.app.coc.10086.cn${REFRESH_PATH}`);
    const plain = JSON.stringify(profile.template || {});
    const placeholder = `JSESSIONID=${uuidV4()}; UID=placeholder`;
    const headers = buildSessionHeaders(url, plain, placeholder, String(profile.xk || ''));
    const client = new HttpClientImpl(this.runtime);
    this.saveMint(phone, { ts: this.now() });
    let response: HttpResponse;
    try {
      response = await client.post(url, {
        headers,
        body: encryptBody(plain),
        timeoutMs: timeout * 1000,
      });
    } catch (error) {
      const desc = `网络异常: ${errorMessage(error)}`;
      this.lastErrorState = { retCode: '', retDesc: desc };
      this.logger.warn(`现签会话网络异常: ${errorMessage(error)}`);
      return undefined;
    }
    const resp = decryptResponse(response.body);
    if (!resp || String(resp.retCode) !== '000000') {
      const code = String(resp?.retCode || '');
      const desc = String(resp?.retDesc || '');
      this.lastErrorState = { retCode: code, retDesc: desc };
      this.logger.warn(`现签会话失败: ${code} ${desc || response.body.slice(0, 60)}`);
      if (code) this.recordRisk(phone, code);
      return undefined;
    }
    let cookie = client.cookies.headerFor(url, this.now() * 1000);
    if (!cookie) cookie = rawCookieHeader(response);
    this.lastErrorState = {};
    if (cookie) this.recordMintOk(phone, cookie);
    return cookie || undefined;
  }

  async refresh(
    profile: JsonObject,
    options: {
      timeout?: number;
      force?: boolean;
      configPath?: string;
    } = {},
  ): Promise<JsonObject> {
    const timeout = options.timeout ?? 25;
    const force = Boolean(options.force);
    const phone = String(profile.phone || '');
    const reason = force ? '' : this.mintBlockedReason(phone);
    if (reason) {
      return {
        ok: false,
        reason: `跳过现签：${reason}（确需换会话请传 force=true）`,
      };
    }

    const url = String(profile.url || `https://client.app.coc.10086.cn${REFRESH_PATH}`);
    const plain = JSON.stringify(profile.template || {});
    let cookie = String(profile.cookie || '');
    if (!/JSESSIONID=/.test(cookie)) cookie = `JSESSIONID=${uuidV4()}; UID=placeholder`;
    const headers = buildSessionHeaders(url, plain, cookie, String(profile.xk || ''));
    const client = new HttpClientImpl(this.runtime);
    this.saveMint(phone, { ts: this.now() });
    let response: HttpResponse;
    try {
      response = await client.post(url, {
        headers,
        body: encryptBody(plain),
        timeoutMs: timeout * 1000,
      });
    } catch (error) {
      return { ok: false, reason: `网络异常: ${errorMessage(error)}` };
    }
    if (response.statusCode === 403) {
      return {
        ok: false,
        reason: '网关 403：xs/xk/x-qen/cv 校验失败，或出口 IP 被拒',
      };
    }
    const resp = decryptResponse(response.body);
    if (!resp) {
      return {
        ok: false,
        reason: `响应无法解密: ${JSON.stringify(response.body.slice(0, 80))}`,
      };
    }
    const code = String(resp.retCode);
    if (code !== '000000') {
      this.recordRisk(phone, code);
      return {
        ok: false,
        retCode: code,
        retDesc: resp.retDesc || '',
        dead: code in DEAD_CODES,
      };
    }
    const body = (resp.rspBody || {}) as JsonObject;
    const validity = body.validityTerm;
    let newCookie = client.cookies.headerFor(url, this.now() * 1000);
    if (!newCookie) newCookie = rawCookieHeader(response);
    if (newCookie) {
      profile.cookie = newCookie;
      profile.validity_term = validity;
      profile.saved_at = this.now();
      this.saveProfile(profile);
      this.recordMintOk(phone, newCookie);
      this.lastErrorState = {};
    }
    return {
      ok: true,
      retCode: code,
      validityTerm: validity,
      cookie: newCookie,
      province: body.provinceName,
      city: body.cityName,
    };
  }

  describe(profile: JsonObject): string {
    const validity = profile.validity_term;
    if (!validity) return '有效期未知（尚未续期过）';
    const seconds = Math.trunc(Number(validity) / 1000);
    const left = (seconds - this.now()) / 86400;
    let formatted = '';
    if (Number.isFinite(seconds)) {
      const d = new Date(seconds * 1000);
      formatted =
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-` +
        `${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:` +
        `${String(d.getMinutes()).padStart(2, '0')}`;
    }
    return `会话有效期至 ${formatted}（剩 ${formatFixed(left, 1)} 天）`;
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

export interface SessionSummaryOptions {
  env?: EnvMap;
}

export function sessionFromConfig(cfg: CheckinConfig): JsonObject {
  return {
    url: `https://client.app.coc.10086.cn${REFRESH_PATH}`,
    cookie: '',
    template: cfg.session_template || {},
    xk: cfg.session_template?.xk || '',
    phone: cfg.phone,
  };
}
