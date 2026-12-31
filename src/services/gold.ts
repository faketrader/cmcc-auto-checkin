import type { CheckinConfig } from '../core/config';
import { errorMessage } from '../core/errors';
import { asNumber, formatGeneral } from '../core/format';
import type { HttpClient } from '../core/http';
import { isRecord, type JsonObject, type OperationResult } from '../core/types';
import { activityId, activityList, activityResponse, isActivityRejection } from './activity-response';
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
  return activityResponse(response, 'AI豆兑换');
}

export async function fetchGoldState(
  client: HttpClient,
  referer: string,
): Promise<{ balance: number; data: JsonObject; prizes: JsonObject[] }> {
  const response = await goldApiPost(client, referer, GOLD_LIST_URL, { channel: 'app' });
  // Some list responses contain only data. Never interpret an explicit failure as a zero balance.
  if (response.code !== undefined && response.code !== 'SUCCESS') {
    throw new Error(`兑换列表查询失败: ${response.code} ${response.msg ?? ''}`.trim());
  }
  const data = response.data;
  if (!isRecord(data)) throw new Error('兑换列表缺少数据');
  const balance = asNumber(data.currentFee, Number.NaN);
  if (!Number.isFinite(balance) || balance < 0) throw new Error('AI豆余额异常');
  return { balance, data, prizes: activityList(data.prizes, '兑换') };
}

export function pickGoldTarget(
  prizes: JsonObject[],
  balance: number,
): (JsonObject & { name: string }) | undefined {
  if (!Number.isFinite(balance)) return undefined;
  for (const name of GOLD_TIERS) {
    const prize = prizes.find((item) => item.name === name);
    if (!prize || prize.status !== 'WITHOUT') continue;
    if (asNumber(prize.stock) <= MIN_STOCK) continue;
    const cost = asNumber(prize.cost);
    if (cost <= 0 || cost > balance) continue;
    return { ...prize, name };
  }
  return undefined;
}

export interface GoldOptions {
  dryRun?: boolean;
  notifyResult?: boolean;
}

export class GoldService {
  constructor(private readonly ctx: ServiceContext) {}

  async run(cfg: CheckinConfig, options: GoldOptions = {}): Promise<OperationResult<{
    exchanged: string[]; failed: string[]; balance: number | null;
  }>> {
    const log = this.ctx.logger.child('cmcc_gold');
    const dryRun = Boolean(options.dryRun);
    const notifyResult = options.notifyResult !== false;
    const lines: string[] = [];
    const exchangedNames: string[] = [];
    const failedNames: string[] = [];
    let balance: number | null = null;
    let failed = false;
    try {
      const { client, referer } = await exchangeSession(this.ctx, cfg).catch((error) => {
        if (this.ctx.loginDead.message || isActivityRejection(error)) throw error;
        log.warn('会话建立失败，重试一次');
        return exchangeSession(this.ctx, cfg);
      });
      const initial = await fetchGoldState(client, referer);
      const { data } = initial;
      let { prizes } = initial;
      balance = initial.balance;
      lines.push(
        `[余额] AI豆 ${formatGeneral(balance)}（累计 ${formatGeneral(asNumber(data.totalFee))}，` +
          `已兑 ${formatGeneral(asNumber(data.exchangeFee))}）`,
      );
      for (const name of GOLD_TIERS) {
        const prize = prizes.find((item) => item.name === name);
        if (!prize) continue;
        const stock = Math.trunc(asNumber(prize.stock));
        const state = prize.status === 'WITHOUT'
          ? (stock <= MIN_STOCK ? '已抢光' : '可兑')
          : prize.status === 'USED' ? '已兑过' : prize.status || '?';
        lines.push(`[档位] ${name} ${formatGeneral(asNumber(prize.cost))}豆 库存 ${stock}（${state}）`);
      }

      // A refreshed list can retain stale stock and eligibility after a successful order.
      const attempted = new Set<string>();
      let budget = balance;
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const available = prizes.filter((prize) => !attempted.has(String(prize.id).trim()));
        const target = pickGoldTarget(available, budget);
        if (!target) break;
        const id = target.id;
        const cost = asNumber(target.cost);
        if (dryRun) {
          lines.push(`[dry-run] 将兑换 ${target.name}（${formatGeneral(cost)} 豆）`);
          break;
        }
        attempted.add(activityId(id, target.name));
        const stock = await goldApiPost(client, referer, GOLD_STOCK_URL, { prizeId: id });
        const left = asNumber(isRecord(stock.data) ? stock.data.stock : undefined, Number.NaN);
        if ((stock.code !== undefined && stock.code !== 'SUCCESS') || !Number.isFinite(left)) {
          throw new Error(`${target.name} 库存查询失败: ${stock.msg || stock.code || '数据异常'}`);
        }
        if (left <= MIN_STOCK) {
          log.info(`${target.name} 库存不足（${left}），看下一档`);
          continue;
        }
        const response = await goldApiPost(client, referer, GOLD_EXCHANGE_URL, { prizeId: id });
        if (response.code === 'SUCCESS') {
          exchangedNames.push(target.name);
          lines.push(`[兑换] ${target.name} 成功，去 App「我的奖品」核销`);
          await this.ctx.runtime.sleep(1000);
          const latest = await fetchGoldState(client, referer);
          balance = latest.balance;
          budget = Math.min(budget - cost, balance);
          prizes = latest.prizes;
          continue;
        }
        const errorCode = asNumber(response.data, Number.NaN);
        const soldOut = errorCode === 2 || errorCode === 3;
        const reason = errorCode === 1 ? '内部员工不在兑换范围'
          : soldOut ? '今日已抢光' : response.msg || `未知错误码 ${response.data ?? response.code}`;
        lines.push(`[兑换] ${target.name} 失败：${reason}`);
        failedNames.push(target.name);
        if (!soldOut) {
          failed = true;
          break;
        }
      }
    } catch (error) {
      failed = true;
      lines.push(`[兑换] 失败: ${errorMessage(error)}`);
    }
    if (!failed && !exchangedNames.length && !failedNames.length && !dryRun) {
      lines.push('[兑换] 本次无可兑档位（AI豆不足/已兑过/已抢光）');
    }
    const summary = lines.join('\n');
    log.info(summary);
    if (notifyResult && !dryRun && (failed || exchangedNames.length || failedNames.length)) {
      await notify(this.ctx, cfg, 'AI豆兑换通知', `${summary}\n手机尾号 ${cfg.tail()}`);
    }
    return {
      rc: failed ? 1 : 0,
      summary,
      lines,
      data: { exchanged: exchangedNames, failed: failedNames, balance },
    };
  }
}
