import type { CheckinConfig } from '../core/config';
import { errorMessage } from '../core/errors';
import { asNumber } from '../core/format';
import type { HttpClient } from '../core/http';
import { isRecord, type JsonObject, type OperationResult } from '../core/types';
import { appendQuery } from '../core/url';
import { activityData, activityFlag, activityList, activityResponse } from './activity-response';
import type { ServiceContext } from './context';
import { BASE, apiHeaders, exchangeSession, notify } from './cmcc';

export const QWHD_BASE = `${BASE}/qwhdhub`;
export const RATE_ENTRY =
  `${BASE}/qwhdhub/assess/1024071116` +
  '?A_C_CODE=mbQ0p2z44K&channelId=P00000054182&yx=1182211444';

export async function rateRequest(
  client: HttpClient,
  referer: string,
  method: 'GET' | 'POST',
  path: string,
  params?: Record<string, unknown>,
): Promise<JsonObject> {
  const options = { headers: apiHeaders(referer), timeoutMs: 30000 };
  const url = `${QWHD_BASE}${path}`;
  const response = method === 'GET'
    ? await client.get(appendQuery(url, params), options)
    : await client.post(url, { ...options, json: params ?? {} });
  return activityResponse(response, path);
}

export interface RateOptions {
  dryRun?: boolean;
  exchangeId?: string | null;
}

interface Tier {
  id: string;
  name: string;
  price: number;
  inStock: boolean | undefined;
  eligible: boolean | undefined;
}

function rateTiers(prizes: JsonObject[], statuses: unknown): Tier[] {
  if (!isRecord(statuses)) throw new Error('兑换档位状态异常');
  const tiers = new Map<string, Tier>();
  for (const prize of prizes) {
    if (typeof prize.id !== 'string' && !Number.isSafeInteger(prize.id)) continue;
    const id = String(prize.id).trim();
    const status = statuses[id];
    if (!id || !isRecord(status)) continue;
    tiers.set(id, {
      id,
      name: String(prize.name || id).trim(),
      price: asNumber(prize.exchangePrice, Number.NaN),
      inStock: activityFlag(status.stockStatus),
      eligible: activityFlag(status.chanceStatus),
    });
  }
  return Array.from(tiers.values());
}

function describeTier(tier: Tier): string {
  const stock = tier.inStock === undefined ? '库存未知' : tier.inStock ? '有货' : '无货';
  const eligible = tier.eligible === undefined ? '资格未知' : tier.eligible ? '有资格' : '无资格';
  return `${tier.name}(${Number.isFinite(tier.price) ? tier.price : '?'}币,${stock}/${eligible})`;
}

function selectTier(tiers: Tier[], exchangeId: string): Tier {
  if (exchangeId === 'auto') {
    const tier = tiers.find((item) => item.name === '2元话费券') ??
      tiers.find((item) => item.name.endsWith('话费券'));
    if (!tier) throw new Error('档位列表中未找到话费券，跳过（可指定 prizeId）');
    return tier;
  }
  const tier = tiers.find((item) => item.id === exchangeId);
  if (!tier) throw new Error(`兑换 ${exchangeId}: 不在当前档位列表中，已取消`);
  return tier;
}

export class RateService {
  constructor(private readonly ctx: ServiceContext) {}

  async run(cfg: CheckinConfig, options: RateOptions = {}): Promise<OperationResult<{
    evaluated: boolean; balance: number | null;
  }>> {
    const log = this.ctx.logger.child('cmcc_rate');
    const { dryRun = false, exchangeId } = options;
    const lines: string[] = [];
    let failed = false;
    let evaluated = false;
    let balance: number | null = null;
    try {
      const { client, referer } = await exchangeSession(this.ctx, cfg.withActUrl(RATE_ENTRY));
      const query = async (path: string, name: string, method: 'GET' | 'POST' = 'GET') =>
        activityData(await rateRequest(client, referer, method, path), name);
      const status = await query('/assess/markStatus', '评价机会查询');
      const chance = activityFlag(status.chance);
      if (chance === undefined) throw new Error('评价机会字段异常');
      if (!chance) {
        lines.push(`本周已评过（上次 ${status.score ?? '?'} 分），无需操作`);
      } else if (dryRun) {
        lines.push('[dry-run] 本周可评价，将评 10 分得 10 评价币');
      } else {
        const response = await rateRequest(client, referer, 'GET', '/assess/assess', {
          score: 10,
          time: Math.floor(this.ctx.runtime.now() * 1000),
        });
        if (response.code !== 'SUCCESS') throw new Error(`评价失败: ${response.code} ${response.msg || ''}`);
        evaluated = true;
        lines.push('满分评价成功，+10 评价币');
      }

      const account = await query('/account/query', '评价币余额查询', 'POST');
      const available = asNumber(account.balance, Number.NaN);
      if (!Number.isFinite(available) || available < 0) throw new Error('评价币余额异常');
      balance = available;
      lines.push(`评价币余额 ${balance}（累计获得 ${account.income ?? '?'}，累计消费 ${account.outcome ?? '?'}）`);

      const info = await query('/activity/info', '活动配置查询');
      const prizes = activityList(info.prizes, '兑换档位');
      const statusInfo = await query('/assess/prizeStatus', '兑换资格查询');
      const tiers = rateTiers(prizes, statusInfo.prizeStatusHashMap);
      const remain = asNumber(statusInfo.remain, Number.NaN);
      const label = statusInfo.convertType === 'mon' ? '月剩余兑换次数' : '剩余兑换次数';
      const text = [...tiers].sort((a, b) => a.price - b.price).map(describeTier).join('、');
      lines.push(`${label}: ${Number.isFinite(remain) ? remain : '?'} 次；档位: ${text || '无'}`);

      if (exchangeId) {
        const tier = selectTier(tiers, exchangeId);
        const { name, price, inStock, eligible } = tier;
        if (!Number.isSafeInteger(remain) || remain < 0 || !Number.isFinite(price) || price <= 0 ||
            inStock === undefined || eligible === undefined) {
          throw new Error(`${name} 兑换条件不完整，已取消`);
        }
        if (!remain || !inStock || !eligible) {
          const reason = !remain ? '次数已用完' : !inStock ? '已无库存' : '暂无资格';
          lines.push(`兑换 ${name}: ${reason}，本次跳过`);
        } else if (balance < price) {
          lines.push(`兑换 ${name}: 余额 ${balance} 币不足（需 ${price}），先攒币，本次跳过`);
        } else if (dryRun) {
          lines.push(`[dry-run] 将兑换 ${name}（${price} 币，prizeId=${tier.id}）`);
        } else {
          const response = await rateRequest(client, referer, 'GET', '/assess/redeem', {
            prizeId: tier.id,
            time: Math.floor(this.ctx.runtime.now() * 1000),
          });
          if (response.code !== 'SUCCESS') throw new Error(`兑换失败: ${response.code} ${response.msg || ''}`);
          lines.push(`兑换成功: ${name}，券 48 小时内到账，请到 App「我的奖品」查看`);
        }
      }
    } catch (error) {
      lines.push(`评价有礼执行失败: ${errorMessage(error)}`);
      failed = true;
    }
    const summary = lines.join('\n');
    log.info(summary);
    if (!dryRun) await notify(this.ctx, cfg, '移动评价有礼', `${summary}\n手机尾号 ${cfg.tail()}`);
    return { rc: failed ? 1 : 0, summary, lines, data: { evaluated, balance } };
  }
}
