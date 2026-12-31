import { CheckinConfig } from '../core/config';
import { errorMessage, NetworkError } from '../core/errors';
import { asNumber } from '../core/format';
import type { HttpClient, HttpResponse } from '../core/http';
import type { JsonObject, OperationResult } from '../core/types';
import { appendQuery } from '../core/url';
import type { ServiceContext } from './context';
import { BASE, apiHeaders, exchangeSession, notify } from './cmcc';

export const QWHD_BASE = `${BASE}/qwhdhub`;
export const RATE_ENTRY =
  `${BASE}/qwhdhub/assess/1024071116` +
  '?A_C_CODE=mbQ0p2z44K&channelId=P00000054182&yx=1182211444';

export async function rateRequest(
  client: HttpClient,
  referer: string,
  method: string,
  path: string,
  params?: Record<string, unknown>,
): Promise<JsonObject> {
  let response: HttpResponse | undefined;
  try {
    if (method === 'GET') {
      response = await client.get(appendQuery(`${QWHD_BASE}${path}`, params), {
        headers: apiHeaders(referer),
        timeoutMs: 30000,
      });
    } else {
      response = await client.post(`${QWHD_BASE}${path}`, {
        json: params || {},
        headers: apiHeaders(referer),
        timeoutMs: 30000,
      });
    }
    return response.json<JsonObject>();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('响应非 JSON')) {
      return { code: `HTTP_${response?.statusCode || 0}`, msg: '响应非 JSON' };
    }
    if (error instanceof NetworkError) return { code: 'NETWORK_ERROR', msg: error.message };
    return { code: 'NETWORK_ERROR', msg: errorMessage(error) };
  }
}

export interface RateOptions {
  dryRun?: boolean;
  exchangeId?: string | null;
}

export class RateService {
  constructor(private readonly ctx: ServiceContext) {}

  async run(cfg: CheckinConfig, options: RateOptions = {}): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_rate');
    const dryRun = Boolean(options.dryRun);
    const exchangeId = options.exchangeId || null;
    const exchanged = await exchangeSession(this.ctx, cfg.withActUrl(RATE_ENTRY));
    const { client, referer } = exchanged;
    const lines: string[] = [];
    let failed = false;

    const status = (await rateRequest(client, referer, 'GET', '/assess/markStatus')).data || {};
    if (status.chance) {
      if (dryRun) {
        lines.push('[dry-run] 本周可评价，将评 10 分得 10 评价币');
      } else {
        const response = await rateRequest(client, referer, 'GET', '/assess/assess', {
          score: 10,
          time: Math.floor(this.ctx.runtime.now() * 1000),
        });
        if (response.code === 'SUCCESS') {
          lines.push('满分评价成功，+10 评价币');
        } else {
          lines.push(`评价失败: ${response.code} ${response.msg || ''}`);
          failed = true;
        }
      }
    } else {
      lines.push(`本周已评过（上次 ${status.score ?? '?'} 分），无需操作`);
    }

    const account = (await rateRequest(client, referer, 'POST', '/account/query')).data || {};
    lines.push(
      `评价币余额 ${account.balance ?? '?'}（累计获得 ${account.income ?? '?'}，累计消费 ${account.outcome ?? '?'}）`,
    );

    const info = (await rateRequest(client, referer, 'GET', '/activity/info')).data || {};
    const prizes: JsonObject[] = Array.isArray(info.prizes) ? info.prizes : [];
    const prizeMeta: Record<string, JsonObject> = {};
    for (const prize of prizes) prizeMeta[String(prize.id)] = prize;
    const prizeStatus =
      (await rateRequest(client, referer, 'GET', '/assess/prizeStatus')).data || {};
    const statusMap: Record<string, JsonObject> = prizeStatus.prizeStatusHashMap || {};
    const statusKeys = new Set(Object.keys(statusMap));
    const remainLabel =
      prizeStatus.convertType === 'mon' ? '月剩余兑换次数' : '剩余兑换次数';

    const tierText = (pid: string, value: JsonObject): string => {
      const meta = prizeMeta[String(pid)] || {};
      return (
        `${meta.name ?? pid}(${meta.exchangePrice ?? '?'}币,` +
        `${value.stockStatus ? '有货' : '无货'}/${value.chanceStatus ? '有资格' : '无资格'})`
      );
    };
    const tiers = Object.keys(statusMap)
      .sort(
        (a, b) =>
          asNumber(prizeMeta[a]?.exchangePrice || 0) -
          asNumber(prizeMeta[b]?.exchangePrice || 0),
      )
      .map((pid) => tierText(pid, statusMap[pid] as JsonObject))
      .join('、');
    lines.push(`${remainLabel}: ${prizeStatus.remain ?? '?'} 次；档位: ${tiers || '无'}`);

    if (exchangeId) {
      let meta: JsonObject | undefined;
      if (exchangeId === 'auto') {
        const candidates = prizes.filter((prize) => statusKeys.has(String(prize.id)));
        meta =
          candidates.find((prize) => String(prize.name || '').trim() === '2元话费券') ||
          candidates.find((prize) => String(prize.name || '').includes('话费'));
        if (!meta) {
          lines.push('兑换: 档位列表中未找到话费券，跳过（可指定 prizeId）');
          failed = true;
        }
      } else {
        meta = prizeMeta[exchangeId];
        if (!meta || !statusKeys.has(exchangeId)) {
          lines.push(`兑换 ${exchangeId}: 不在当前档位列表中，已取消`);
          failed = true;
          meta = undefined;
        }
      }
      if (meta) {
        const name = String(meta.name || exchangeId);
        const price = asNumber(meta.exchangePrice || 0);
        const balance = account.balance;
        if (typeof balance === 'number' && price && balance < price) {
          lines.push(`兑换 ${name}: 余额 ${balance} 币不足（需 ${price}），先攒币，本次跳过`);
        } else if (dryRun) {
          lines.push(`[dry-run] 将兑换 ${name}（${price} 币，prizeId=${meta.id}）`);
        } else {
          const response = await rateRequest(client, referer, 'GET', '/assess/redeem', {
            prizeId: meta.id,
            time: Math.floor(this.ctx.runtime.now() * 1000),
          });
          if (response.code === 'SUCCESS') {
            lines.push(`兑换成功: ${name}，券 48 小时内到账，请到 App「我的奖品」查看`);
          } else {
            lines.push(`兑换失败: ${response.code} ${response.msg || ''}`);
            failed = true;
          }
        }
      }
    }

    const summary = lines.join('\n');
    log.info(summary);
    await notify(this.ctx, cfg, '移动评价有礼', `${summary}\n手机尾号 ${cfg.tail()}`);
    return {
      rc: failed ? 1 : 0,
      summary,
      lines,
      data: { evaluated: Boolean(status.chance), balance: account.balance ?? null },
    };
  }
}
