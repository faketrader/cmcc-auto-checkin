import { UsageError } from '../core/errors';
import { assertSafeUrl } from '../core/security';
import { isPhone } from '../core/state';
import { isRecord } from '../core/types';

export const REFRESH_PATH = '/biz-orange/LN/uamonekeylogin/autoLogin';
export const LOGIN_HOST = 'client.app.coc.10086.cn';
const DEFAULT_URL = `https://${LOGIN_HOST}${REFRESH_PATH}`;

export type SessionProfile = {
  phone: string;
  url: string;
  xk: string;
  cookie: string;
  template: Record<string, unknown>;
  captured_at?: string;
  validity_term?: number;
  saved_at?: number;
};

export function isLoginPath(path: string): boolean {
  return /^\/biz-orange\/LN\/[a-z0-9_-]+\/autoLogin\/?$/i.test(path);
}

function timestamp(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n < 8.64e15 ? n : undefined;
}

export function parseProfile(input: unknown): SessionProfile {
  if (!isRecord(input) || !isRecord(input.template)) {
    throw new UsageError('profile 必须包含会话模板');
  }
  const template = input.template;
  const phone = String(input.phone || template.tel || '');
  if (!isPhone(phone) || String(template.tel || '') !== phone) {
    throw new UsageError('会话模板缺少合法手机号或与账号不一致');
  }
  const xk = template.xk;
  if (typeof xk !== 'string' || !xk.trim() || (input.xk && input.xk !== xk)) {
    throw new UsageError('会话模板缺少 xk 或与 profile 不一致');
  }
  const url = input.url ?? DEFAULT_URL;
  if (typeof url !== 'string') throw new UsageError('会话地址格式不正确');
  const parsed = assertSafeUrl(url, [LOGIN_HOST]);
  if ((parsed.port && parsed.port !== '443') || parsed.hash || !isLoginPath(parsed.pathname)) {
    throw new UsageError('会话地址必须是移动 App 的登录接口');
  }
  const cookie = input.cookie ?? '';
  if (typeof cookie !== 'string' || /[\r\n\0]/.test(cookie)) throw new UsageError('Cookie 格式不正确');
  return {
    phone, url, template, xk, cookie,
    captured_at: typeof input.captured_at === 'string' ? input.captured_at : undefined,
    saved_at: timestamp(input.saved_at),
    validity_term: timestamp(input.validity_term),
  };
}
