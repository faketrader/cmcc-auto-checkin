import type { CheckinConfig } from '../core/config';
import { safeMessage } from '../core/errors';
import { truncateCodePoints } from '../core/format';
import { HttpClient } from '../core/http';
import { assertSafeUrl } from '../core/security';
import { isRecord } from '../core/types';
import { encodeQuery } from '../core/url';
import type { ServiceContext } from './context';

async function deliver(
  ctx: ServiceContext,
  name: string,
  url: string,
  headers: Record<string, string>,
  body: string,
  policy?: string,
): Promise<boolean> {
  const log = ctx.logger.child('notify');
  try {
    assertSafeUrl(url);
    const response = await new HttpClient(ctx.runtime, { policy }).post(url, {
      headers, body, timeoutMs: 15000, allowRedirects: false,
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      log.warn(`${name} 通知失败，HTTP ${response.statusCode}`);
      return false;
    }
    if (response.body.trim().startsWith('{')) {
      const result = response.json<unknown>();
      if (isRecord(result) && result.code !== undefined && !['0', '200'].includes(String(result.code))) {
        log.warn(`${name} 拒绝了通知请求`);
        return false;
      }
    }
    return true;
  } catch {
    // Service URLs include the push key. Never echo them or the returned body.
    log.warn(`${name} 通知失败，请检查地址和网络`);
    return false;
  }
}

export function sendBark(
  ctx: ServiceContext, barkUrl: string, title: string, body: string, policy?: string,
): Promise<boolean> {
  if (!barkUrl) return Promise.resolve(false);
  const message = safeMessage(body);
  const clipped = truncateCodePoints(message, 3800);
  return deliver(ctx, 'Bark', barkUrl, { 'Content-Type': 'application/json;charset=UTF-8' },
    JSON.stringify({ title: safeMessage(title), body: clipped === message ? message : `${clipped}\n…（内容过长已截断）` }), policy);
}

export async function notify(
  ctx: ServiceContext, cfg: CheckinConfig, title: string, detail: string,
): Promise<void> {
  title = safeMessage(title);
  detail = safeMessage(detail);
  if (cfg.quanx_notify) {
    try {
      ctx.runtime.notify(title, cfg.phone ? `尾号 ${cfg.tail()}` : '', detail);
    } catch {
      ctx.logger.warn('Quantumult X 通知发送失败');
    }
  }
  const policy = cfg.network_policy || undefined;
  if (cfg.serverchan_sendkey) {
    if (/^[0-9A-Za-z]+$/.test(cfg.serverchan_sendkey)) {
      await deliver(ctx, 'ServerChan', `https://sctapi.ftqq.com/${cfg.serverchan_sendkey}.send`,
        { 'Content-Type': 'application/x-www-form-urlencoded' },
        encodeQuery({ title, desp: detail }), policy);
    } else {
      ctx.logger.warn('serverchan_sendkey 含非法字符，已跳过通知');
    }
  }
  if (cfg.bark_url) await sendBark(ctx, cfg.bark_url, title, detail, policy);
}
