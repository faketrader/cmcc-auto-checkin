import { CheckinConfig } from '../core/config';
import { asNumber, formatGeneral } from '../core/format';
import type { HttpClient } from '../core/http';
import type { JsonObject, OperationResult } from '../core/types';
import type { ServiceContext } from './context';
import { apiHeaders, exchangeSession, notify } from './cmcc';

export const GOLD_API = 'https://wx.10086.cn/qwhdhub/api/mark/task';
export const GOLD_LIST_URL = `${GOLD_API}/getExchangeList`;
export const GOLD_STOCK_URL = `${GOLD_API}/checkStock`;
export const GOLD_EXCHANGE_URL = `${GOLD_API}/exchange`;
export const GOLD_TIERS = ['5元话费券', '2元话费券', '1.5元话费券', '1元话费券'] as const;
export const MIN_STOCK = 100;
export const MAX_ROUNDS = 8;

export async function goldApiPost(
  client: HttpClient,
  referer: string,
  url: string,
  payload: JsonObject,
): Promise<JsonObject> {
  const response = await client.post(url, {
    json: payload,
    headers: apiHeaders(referer),
    timeoutMs: 10000,
  });
  response.raiseForStatus();
  return response.json<JsonObject>();
}

export async function fetchGoldState(
  client: HttpClient,
  referer: string,
): Promise<{ balance: number; data: JsonObject; prizes: JsonObject[] }> {
  const response = await goldApiPost(client, referer, GOLD_LIST_URL, { channel: 'app' });
  const data = response.data || {};
  const prizes: JsonObject[] = Array.isArray(data.prizes) ? data.prizes : [];
  return { balance: asNumber(data.currentFee || 0), data, prizes };
}

export function pickGoldTarget(
  prizes: JsonObject[],
  balance: number,
): JsonObject | undefined {
  const byName: Record<string, JsonObject> = {};
  for (const prize of prizes) {
    if (prize.name) byName[String(prize.name)] = prize;
  }
  for (const name of GOLD_TIERS) {
    const prize = byName[name];
    if (!prize || prize.status !== 'WITHOUT') continue;
    if (asNumber(prize.stock || 0) <= MIN_STOCK) continue;
    if (asNumber(prize.cost || 0) > balance) continue;
    return prize;
  }
  return undefined;
}

export interface GoldOptions {
  dryRun?: boolean;
  notifyResult?: boolean;
}

export class GoldService {
  constructor(private readonly ctx: ServiceContext) {}

  async run(cfg: CheckinConfig, options: GoldOptions = {}): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_gold');
    const dryRun = Boolean(options.dryRun);
    const notifyResult = options.notifyResult !== false;
    let exchanged;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        exchanged = await exchangeSession(this.ctx, cfg);
        break;
      } catch (error) {
        if (attempt === 2) throw error;
        log.warn('会话建立失败，重试一次');
      }
    }
    const client = exchanged!.client;
    const referer = exchanged!.referer;
    let { balance, data, prizes } = await fetchGoldState(client, referer);
    const lines = [
      `[余额] AI豆 ${formatGeneral(balance)}（累计 ${formatGeneral(asNumber(data.totalFee || 0))}，` +
        `已兑 ${formatGeneral(asNumber(data.exchangeFee || 0))}）`,
    ];
    for (const name of GOLD_TIERS) {
      const prize = prizes.find((item) => item.name === name);
      if (!prize) continue;
      const stock = Math.trunc(asNumber(prize.stock || 0));
      let state =
        prize.status === 'WITHOUT'
          ? '可兑'
          : prize.status === 'USED'
            ? '已兑过'
            : prize.status || '?';
      if (prize.status === 'WITHOUT' && stock <= MIN_STOCK) state = '已抢光';
      lines.push(`[档位] ${name} ${Math.trunc(asNumber(prize.cost))}豆 库存 ${stock}（${state}）`);
    }

    const exchangedNames: string[] = [];
    const failedNames: string[] = [];
    for (let round = 0; round < MAX_ROUNDS; round++) {
      ({ balance, prizes } = await fetchGoldState(client, referer));
      const target = pickGoldTarget(prizes, balance);
      if (!target) break;
      if (dryRun) {
        lines.push(
          `[dry-run] 将兑换 ${target.name}（${Math.trunc(asNumber(target.cost))} 豆）`,
        );
        break;
      }
      const stockResponse = await goldApiPost(client, referer, GOLD_STOCK_URL, {
        prizeId: target.id,
      });
      const left = stockResponse.data?.stock;
      if (typeof left !== 'number' || left <= MIN_STOCK) {
        log.info(`${target.name} 库存不足（${left}），看下一档`);
        target.status = 'SOLDOUT';
        continue;
      }
      const response = await goldApiPost(client, referer, GOLD_EXCHANGE_URL, {
        prizeId: target.id,
      });
      const code = response.code;
      const errorCode = response.data;
      if (code === 'SUCCESS') {
        exchangedNames.push(String(target.name));
        lines.push(`[兑换] ${target.name} 成功，去 App「我的奖品」核销`);
        await this.ctx.runtime.sleep(1000);
        continue;
      }
      const numericError = Number(errorCode);
      const reason =
        numericError === 1
          ? '内部员工不在兑换范围'
          : numericError === 2 || numericError === 3
            ? '今日已抢光'
            : `未知错误码 ${errorCode}`;
      lines.push(`[兑换] ${target.name} 失败：${reason}`);
      failedNames.push(String(target.name));
      if (numericError === 1) break;
    }
    if (!exchangedNames.length && !failedNames.length && !dryRun) {
      lines.push('[兑换] 本次无可兑档位（AI豆不足/已兑过/已抢光）');
    }
    const summary = lines.join('\n');
    log.info(summary);
    if (notifyResult && !dryRun && (exchangedNames.length || failedNames.length)) {
      await notify(this.ctx, cfg, 'AI豆兑换通知', `${summary}\n手机尾号 ${cfg.tail()}`);
    }
    return {
      rc: 0,
      summary,
      lines,
      data: { exchanged: exchangedNames, failed: failedNames, balance },
    };
  }
}
