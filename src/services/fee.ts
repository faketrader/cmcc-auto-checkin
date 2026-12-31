import type { CheckinConfig } from '../core/config';
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  base64DecodeBytes,
  base64EncodeBytes,
  decodeUtf8,
  encodeUtf8,
} from '../core/crypto';
import { errorMessage, safeMessage } from '../core/errors';
import { HttpClient } from '../core/http';
import { isPhone } from '../core/state';
import { formatLocalDateTimeCompact } from '../core/time';
import { isRecord, type OperationResult } from '../core/types';
import { appendQuery } from '../core/url';
import type { ServiceContext } from './context';
import { notify } from './notifications';

export const FEE_BASE = 'https://touch.10086.cn';
export const FEE_KEY = encodeUtf8('043AOQGK6ykklyZA');
export const FEE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148/wkwebview ' +
  'leadeon/12.5.2/CMCCIT';

export function feeAesEncrypt(text: string): string {
  const first = base64EncodeBytes(aesCbcEncrypt(FEE_KEY, FEE_KEY, encodeUtf8(text)));
  return base64EncodeBytes(encodeUtf8(first));
}

type FeeAmount = number | string;

interface FeeBalance {
  realBalanceFee: FeeAmount;
  realFee: FeeAmount;
}

function isFeeAmount(value: unknown): value is FeeAmount {
  return typeof value === 'number'
    ? Number.isFinite(value)
    : typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value.trim());
}

export function feeAesDecrypt(nestedBase64: string): FeeBalance {
  const first = base64DecodeBytes(nestedBase64);
  const secondText = decodeUtf8(first);
  const ciphertext = base64DecodeBytes(secondText);
  const plain = decodeUtf8(aesCbcDecrypt(FEE_KEY, FEE_KEY, ciphertext));
  const data: unknown = JSON.parse(plain);
  if (!isRecord(data) || !isFeeAmount(data.realBalanceFee) || !isFeeAmount(data.realFee)) {
    throw new Error('话费余额或实时话费字段无效');
  }
  return { realBalanceFee: data.realBalanceFee, realFee: data.realFee };
}

export function feeTime16(nowSeconds = Date.now() / 1000): string {
  return formatLocalDateTimeCompact(nowSeconds);
}

export async function queryFee(
  ctx: ServiceContext,
  phone: string,
  sessionCookie: string,
  provcode = '731',
  policy?: string,
): Promise<FeeBalance> {
  const client = new HttpClient(ctx.runtime, { policy });
  const token = feeAesEncrypt(phone);
  const headers = {
    'user-agent': FEE_UA,
    payphoneno: token + phone.slice(5, 7),
    provcode,
    referer: `${FEE_BASE}/i/reapp/v2.0/pages/recharge/recharge.html`,
    accept: '*/*',
    Cookie: `jsessionid-cmcc=${sessionCookie}`,
  };
  const url = appendQuery(`${FEE_BASE}/i/v1/fee/real/${token}`, {
    time: feeTime16(ctx.runtime.now()),
    channel: '11',
  });
  const response = await client.get(url, { headers, timeoutMs: 15000, allowRedirects: false });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(`话费接口 HTTP ${response.statusCode}`);
  }
  const body = response.json();
  if (!isRecord(body) || (typeof body.retCode !== 'string' && typeof body.retCode !== 'number') ||
      !/^\d{6}$/.test(String(body.retCode))) {
    throw new Error('话费接口响应缺少有效的 retCode');
  }
  const code = String(body.retCode);
  if (code !== '000000') {
    const detail = typeof body.retMsg === 'string'
      ? safeMessage(body.retMsg.split(sessionCookie).join('[已隐藏]')).slice(0, 150)
      : '话费查询失败';
    throw new Error(
      `接口返回 ${code}: ${detail}` +
        (code === '500003'
          ? '（会话失效，请重新抓 jsessionid-cmcc）'
          : ''),
    );
  }
  if (!isRecord(body.data) || typeof body.data.outParam !== 'string' || !body.data.outParam) {
    throw new Error('话费接口响应缺少 outParam');
  }
  try {
    return feeAesDecrypt(body.data.outParam);
  } catch {
    throw new Error('话费响应解密失败或金额字段无效');
  }
}

export class FeeService {
  constructor(private readonly ctx: ServiceContext) {}

  async run(
    cfg: CheckinConfig,
    options: { dryRun?: boolean } = {},
  ): Promise<OperationResult<{ real_balance_fee: FeeAmount; real_fee: FeeAmount }>> {
    const log = this.ctx.logger.child('cmcc_fee');
    if (!isPhone(cfg.phone)) {
      const validation = '缺少合法手机号';
      log.error(validation);
      return { rc: 1, summary: validation, lines: [validation] };
    }
    if (!cfg.fee_session_cookie) {
      const message =
        '配置缺少 fee_session_cookie（手机打开充值页后从代理抓包的 ' +
        'jsessionid-cmcc 值）';
      log.error(message);
      return { rc: 1, summary: message, lines: [message] };
    }
    try {
      const fee = await queryFee(
        this.ctx,
        cfg.phone,
        cfg.fee_session_cookie,
        cfg.fee_prov_code || cfg.province_code || '731',
        cfg.network_policy || undefined,
      );
      const lines = [
        `话费余额: ${fee.realBalanceFee} 元`,
        `实时话费: ${fee.realFee} 元`,
      ];
      const summary = lines.join('\n');
      log.info(summary);
      if (!options.dryRun) {
        await notify(this.ctx, cfg, '移动话费余额', `${summary}\n手机尾号 ${cfg.tail()}`);
      }
      return {
        rc: 0,
        summary,
        lines,
        data: { real_balance_fee: fee.realBalanceFee, real_fee: fee.realFee },
      };
    } catch (error) {
      const message = `查询失败: ${errorMessage(error)}`;
      log.error(message);
      if (!options.dryRun) {
        await notify(this.ctx, cfg, '移动话费查询异常', `${message}\n手机尾号 ${cfg.tail()}`);
      }
      return { rc: 1, summary: message, lines: [message] };
    }
  }
}
