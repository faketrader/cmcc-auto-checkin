import { CheckinConfig } from '../core/config';
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  base64DecodeBytes,
  base64EncodeBytes,
  decodeUtf8,
  encodeUtf8,
} from '../core/crypto';
import { errorMessage } from '../core/errors';
import { HttpClient } from '../core/http';
import { formatLocalDateTimeCompact } from '../core/time';
import type { JsonObject, OperationResult } from '../core/types';
import { appendQuery } from '../core/url';
import type { ServiceContext } from './context';
import { notify } from './cmcc';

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

export function feeAesDecrypt(nestedBase64: string): JsonObject {
  const first = base64DecodeBytes(nestedBase64);
  const secondText = decodeUtf8(first);
  const ciphertext = base64DecodeBytes(secondText);
  const plain = decodeUtf8(aesCbcDecrypt(FEE_KEY, FEE_KEY, ciphertext));
  return JSON.parse(plain) as JsonObject;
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
): Promise<JsonObject> {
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
  const response = await client.get(url, { headers, timeoutMs: 15000 });
  const body = response.json<JsonObject>();
  if (body.retCode !== '000000') {
    throw new Error(
      `接口返回 ${body.retCode}: ${body.retMsg}` +
        (body.retCode === '500003'
          ? '（会话失效，请重新抓 jsessionid-cmcc）'
          : ''),
    );
  }
  return feeAesDecrypt(String(body.data?.outParam || ''));
}

export class FeeService {
  constructor(private readonly ctx: ServiceContext) {}

  async run(cfg: CheckinConfig): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_fee');
    const validation = cfg.validate();
    if (validation) {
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
        `话费余额: ${fee.realBalanceFee ?? '?'} 元`,
        `实时话费: ${fee.realFee ?? '?'} 元`,
      ];
      const summary = lines.join('\n');
      log.info(summary);
      await notify(this.ctx, cfg, '移动话费余额', `${summary}\n手机尾号 ${cfg.tail()}`);
      return {
        rc: 0,
        summary,
        lines,
        data: { real_balance_fee: fee.realBalanceFee, real_fee: fee.realFee },
      };
    } catch (error) {
      const message = `查询失败: ${errorMessage(error)}`;
      log.error(message);
      await notify(
        this.ctx,
        cfg,
        '移动话费查询异常',
        `${errorMessage(error)}\n手机尾号 ${cfg.phone ? cfg.tail() : '????'}`,
      );
      return { rc: 1, summary: message, lines: [message] };
    }
  }
}
