import { CheckinConfig } from '../core/config';
import { errorMessage } from '../core/errors';
import { asNumber } from '../core/format';
import type { HttpClient, HttpResponse } from '../core/http';
import {
  activityTimestampMs,
  cnWallTimeMs,
  formatCnCompactDate,
  formatCnDateTime,
  formatCnMonthDayTime,
  formatCnTime,
  sleepCountdown,
  validateSeckillTiming,
  type SeckillTiming,
} from '../core/time';
import { isRecord, type JsonObject, type OperationResult } from '../core/types';
import { activityId, activityResponse, isActivityRejection } from './activity-response';
import type { ServiceContext } from './context';
import {
  API_MARK,
  apiHeaders,
  doMark,
  exchangeSession,
  notify,
} from './cmcc';

export const SYSTIME_URL = `${API_MARK}/markSeckill/sysTime`;
export const SECCONFIG_URL = `${API_MARK}/markSeckill/secConfig`;
export const TODAY_MARK_URL = `${API_MARK}/markSeckill/todayMarkStatus`;
export const REDEEM_URL = `${API_MARK}/markSeckill/redeem`;
export const KEEPALIVE_INTERVAL = 480;
export { parseAtTime } from '../core/time';

export const STOP_STATUSES: Record<string, string> = {
  PRIZE_NO_STOCK: '券已抢完',
  ZONE_TODAY_COMPLETE: '今日已完成中奖（无需再抢）',
  PRIZE_LIMIT_DAY: '当日中奖次数已用完',
  PRIZE_LIMIT_MONTH: '当月中奖次数已用完',
  PRIZE_RESTRIC_LIMIT: '活动期间中奖次数已达上限',
  WORK_ORDER_RESTRIC_LIMIT: '工单限流（黑名单/风控）',
};

export async function seckillPost(
  client: HttpClient,
  referer: string,
  url: string,
  payload?: JsonObject,
): Promise<JsonObject> {
  const response = await client.post(url, {
    json: payload ?? {},
    headers: apiHeaders(referer),
    timeoutMs: 10000,
  });
  return activityResponse(response, '秒杀接口');
}

export async function serverNowMs(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
): Promise<number> {
  const log = ctx.logger.child('cmcc_seckill');
  for (let attempt = 1; attempt <= 2; attempt++) {
    let response: HttpResponse | undefined;
    let payload: JsonObject | undefined;
    try {
      response = await client.post(SYSTIME_URL, {
        json: {},
        headers: apiHeaders(referer),
        timeoutMs: 10000,
      });
      payload = activityResponse(response, 'sysTime');
    } catch (error) {
      if (isActivityRejection(error)) throw error;
      log.warn(`sysTime 请求失败: ${errorMessage(error)}`);
      if (!response || response.statusCode < 200 || response.statusCode >= 300) continue;
    }
    if (payload?.code != null && payload.code !== 'SUCCESS') {
      throw new Error(`sysTime 校时失败: ${payload.code}`);
    }
    const value = activityTimestampMs(isRecord(payload?.data) ? payload.data.sysTime : undefined)
      ?? activityTimestampMs(Date.parse(response.header('date')));
    if (value !== undefined) return value;
    log.warn('sysTime 和 Date 均未返回有效时间');
  }
  throw new Error('无法获取服务器时间（sysTime 与 Date 响应头均不可用）');
}

interface SeckillZone {
  id: string;
  startTime: number;
  endTime: number;
  prize: { id: string; name: string; status: string; leaveStock?: number };
}

function parseZone(raw: unknown): SeckillZone {
  if (!isRecord(raw) || !isRecord(raw.prize)) throw new Error('秒杀场次缺少奖品信息');
  const startTime = activityTimestampMs(raw.startTime);
  const endTime = activityTimestampMs(raw.endTime);
  if (startTime === undefined || endTime === undefined || endTime < startTime) {
    throw new Error('秒杀场次起止时间无效');
  }
  const stock = asNumber(raw.prize.leaveStock, Number.NaN);
  return {
    id: activityId(raw.id, '秒杀场次'),
    startTime,
    endTime,
    prize: {
      id: activityId(raw.prize.id, '秒杀奖品'),
      name: String(raw.prize.name ?? '奖品'),
      status: String(raw.prize.status ?? ''),
      leaveStock: Number.isFinite(stock) ? stock : undefined,
    },
  };
}

export async function secConfigZones(
  client: HttpClient,
  referer: string,
): Promise<{ zones: SeckillZone[] | undefined; response: JsonObject }> {
  const response = await seckillPost(client, referer, SECCONFIG_URL);
  const data = isRecord(response.data) ? response.data.secKillData : undefined;
  const zones = isRecord(data) ? data.secKillZones : undefined;
  return {
    zones: Array.isArray(zones) && response.code === 'SUCCESS' ? zones.map(parseZone) : undefined,
    response,
  };
}

export async function queryStock(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  secId: string,
): Promise<number | undefined> {
  try {
    const { zones } = await secConfigZones(client, referer);
    return zones?.find((item) => item.id === secId)?.prize.leaveStock;
  } catch (error) {
    if (isActivityRejection(error)) throw error;
    ctx.logger.child('cmcc_seckill').warn(`库存查询失败: ${errorMessage(error)}`);
    return undefined;
  }
}

export function pickZone(
  zones: SeckillZone[],
  nowMs: number,
): { zone?: SeckillZone; active: boolean } {
  let upcoming: SeckillZone | undefined;
  for (const zone of zones) {
    if (zone.startTime <= nowMs && nowMs <= zone.endTime) {
      return { zone, active: true };
    }
    if (zone.startTime > nowMs && (!upcoming || zone.startTime < upcoming.startTime)) upcoming = zone;
  }
  return { zone: upcoming, active: false };
}

export async function ensureEligible(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  dryRun = false,
  offsetMs = 0,
): Promise<boolean> {
  const log = ctx.logger.child('cmcc_seckill');
  const queryEligibility = async () => {
    const response = await seckillPost(client, referer, TODAY_MARK_URL);
    const status = isRecord(response.data) ? response.data.markStatus : undefined;
    if (response.code !== 'SUCCESS' || (status !== 'marked' && status !== 'unmarked')) {
      throw new Error('未取得有效的当日签到状态，停止秒杀');
    }
    return status === 'marked';
  };
  const eligible = await queryEligibility();
  if (eligible || dryRun) return eligible;
  log.info('今日未签到，先补签获取秒杀资格...');
  try {
    const result = await doMark(client, referer, formatCnCompactDate(ctx.runtime.now() + offsetMs / 1000));
    log.info(`补签响应: code=${result.code} status=${result.status} msg=${result.msg || ''}`);
  } catch (error) {
    if (isActivityRejection(error)) throw error;
    log.warn(`补签请求失败: ${errorMessage(error)}`);
  }
  return queryEligibility();
}

export async function waitUntil(
  ctx: ServiceContext,
  target: number,
  client: HttpClient,
  referer: string,
): Promise<void> {
  const log = ctx.logger.child('cmcc_seckill');
  if (!Number.isFinite(target)) throw new Error(`等待目标时间无效: ${target}`);
  while (true) {
    const remain = target - ctx.runtime.now();
    if (remain <= 0) return;
    await sleepCountdown(ctx.runtime, Math.min(remain, KEEPALIVE_INTERVAL) * 1000);
    if (target - ctx.runtime.now() > 60) {
      try {
        await seckillPost(client, referer, TODAY_MARK_URL);
        log.info(`会话心跳 ok，距开抢还有 ${((target - ctx.runtime.now()) / 60).toFixed(1)} 分钟`);
      } catch (error) {
        if (isActivityRejection(error)) throw error;
        log.warn(`会话心跳失败: ${errorMessage(error)}`);
      }
    }
  }
}

export async function fireRedeem(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  zone: SeckillZone,
  interval: number,
  maxAttempts: number,
  deadlineServerMs: number,
  offsetMs: number,
): Promise<{ response?: JsonObject; reason: string }> {
  const log = ctx.logger.child('cmcc_seckill');
  const payload = { secId: zone.id, prizeId: zone.prize.id };
  log.info(
    `开始抢购: ${zone.prize.name} (secId=${payload.secId} prizeId=${payload.prizeId})`,
  );
  let lastStockCheck = ctx.runtime.now();
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (ctx.runtime.now() * 1000 + offsetMs > deadlineServerMs) {
      return { reason: '场次窗口已结束' };
    }
    let response: JsonObject;
    try {
      response = await seckillPost(client, referer, REDEEM_URL, payload);
    } catch (error) {
      // A transport failure may have occurred after the order was accepted.
      return { reason: `请求未取得有效结果，停止重试: ${errorMessage(error)}` };
    }
    const code = response.code;
    if (typeof code !== 'string' || !code) return { reason: '兑换响应缺少状态码，停止重试' };
    const status = response.status;
    const msg = response.msg || '';
    log.info(`第${attempt}发: code=${code} status=${status} msg=${msg}`);
    if (code === 'SUCCESS') return { response, reason: 'SUCCESS' };
    if (typeof status === 'string' && Object.prototype.hasOwnProperty.call(STOP_STATUSES, status)) {
      return { response, reason: String(status) };
    }
    if (attempt === maxAttempts) break;
    const now = ctx.runtime.now();
    if (now - lastStockCheck >= 2) {
      lastStockCheck = now;
      const stock = await queryStock(ctx, client, referer, payload.secId);
      log.info(`库存核对: ${stock === undefined ? '未知' : `剩 ${stock}`}`);
      if (stock !== undefined && stock <= 0) return { reason: '库存已抢完，停手' };
    }
    await ctx.runtime.sleep((status === 'NOT_TIME_IN' ? 0.05 : interval) * 1000);
  }
  const stock = await queryStock(ctx, client, referer, payload.secId);
  if (stock !== undefined && stock <= 0) return { reason: '库存已抢完' };
  if (stock === undefined) return { reason: `连续 ${maxAttempts} 发未中（库存未知）` };
  return { reason: `连续 ${maxAttempts} 发未中（剩余库存 ${stock}）` };
}

export interface MarkSeckillOptions extends SeckillTiming {
  dryRun?: boolean;
  once?: boolean;
}

export class SeckillService {
  constructor(private readonly ctx: ServiceContext) {}

  async run(cfg: CheckinConfig, options: MarkSeckillOptions = {}): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_seckill');
    const at = validateSeckillTiming(options);
    const validation = cfg.validate();
    if (validation) {
      log.error(validation);
      return { rc: 1, summary: validation, lines: [validation] };
    }
    try {
      return await this.execute(cfg, options, at);
    } catch (error) {
      const summary = `执行失败: ${errorMessage(error)}`;
      log.error(summary);
      if (!options.dryRun) await notify(this.ctx, cfg, '移动秒杀异常', `${summary}\n手机尾号 ${cfg.tail()}`);
      return { rc: 1, summary, lines: [summary] };
    }
  }

  private async execute(
    cfg: CheckinConfig,
    options: MarkSeckillOptions,
    at: ReturnType<typeof validateSeckillTiming>,
  ): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_seckill');
    const dryRun = Boolean(options.dryRun);
    const once = Boolean(options.once);
    const interval = options.interval ?? 0.35;
    const lead = options.lead ?? 0.4;
    const maxAttempts = options.maxAttempts ?? 6;
    const { client, referer } = await exchangeSession(this.ctx, cfg).catch(error => {
      if (this.ctx.loginDead.message || isActivityRejection(error)) throw error;
      log.warn('会话建立失败，重试一次');
      return exchangeSession(this.ctx, cfg);
    });
    const serverMs = await serverNowMs(this.ctx, client, referer);
    const offsetMs = serverMs - this.ctx.runtime.now() * 1000;
    log.info(
      `服务器时间 ${formatCnTime(serverMs / 1000, true)}，本机时钟偏移 ${
        offsetMs >= 0 ? '+' : ''
      }${Math.round(offsetMs)} ms`,
    );
    const configResult = await secConfigZones(client, referer);
    const zones = configResult.zones;
    if (!zones) {
      throw new Error(
        `secConfig 未返回场次或响应异常（活动未配置/已结束/风控）: ${configResult.response.code ?? '未知'}`,
      );
    }
    log.info(`共 ${zones.length} 个场次:`);
    for (const zone of zones) {
      const start = zone.startTime / 1000;
      const end = zone.endTime / 1000;
      const prize = zone.prize;
      const stock = prize.leaveStock;
      const stockText = stock === undefined ? '未知' : stock > 0 ? `剩 ${stock}` : '已抢完';
      log.info(
        `  场次${zone.id} ${formatCnDateTime(start)} ~ ${formatCnTime(end)}  ` +
          `${prize.name} (prizeId=${prize.id}, 库存${stockText})`,
      );
    }
    const currentServerMs = this.ctx.runtime.now() * 1000 + offsetMs;
    const picked = pickZone(zones, currentServerMs);
    const zone = picked.zone;
    if (!zone) {
      const summary = zones.length ? '今日场次已全部结束，跳过' : '当前没有秒杀场次，跳过';
      log.info(summary);
      return { rc: 0, summary, lines: [summary], data: { skipped: 'no_active_zone' } };
    }
    let startServerMs = zone.startTime;
    const endServerMs = zone.endTime;
    let active = picked.active;
    const startSeconds = startServerMs / 1000;
    log.info(
      `选定场次${zone.id}：${formatCnDateTime(startSeconds)} 开抢（${
        active ? '进行中' : `距开始 ${Math.round((startServerMs - currentServerMs) / 1000)} 秒`
      }）`,
    );

    if (zone.prize.status === '1') {
      const detail =
        `${zone.prize.name}\n场次 ${formatCnMonthDayTime(startSeconds)}，` +
        `今日已抢到，无需重复抢购\n手机尾号 ${cfg.tail()}`;
      log.info('本场已抢到（prize.status=1，前端按钮态「去使用」），无需再抢');
      if (!dryRun) await notify(this.ctx, cfg, '移动秒杀：今日已抢到', detail);
      return { rc: 0, summary: detail, lines: detail.split('\n') };
    }
    if (zone.prize.leaveStock !== undefined && zone.prize.leaveStock <= 0) {
      const reason = '选定场次库存已为 0（已被抢完），不发起抢购';
      log.warn(`秒杀未成功: ${reason}`);
      const detail =
        `${reason}\n场次 ${formatCnMonthDayTime(startSeconds)} ${zone.prize.name}\n` +
        `手机尾号 ${cfg.tail()}`;
      if (!dryRun) await notify(this.ctx, cfg, '移动秒杀未成功', detail);
      return { rc: 1, summary: detail, lines: detail.split('\n') };
    }

    if (at && !once) {
      startServerMs = cnWallTimeMs(currentServerMs / 1000, at.hour, at.minute, at.second);
      if (startServerMs > endServerMs) throw new Error('--at 超过本场结束时间');
      active = false;
      log.info(`开抢时刻被 --at 覆盖为 ${formatCnTime(startServerMs / 1000)}`);
    }
    const eligible = await ensureEligible(this.ctx, client, referer, dryRun, offsetMs);
    log.info(`秒杀资格（当日签到）: ${eligible ? '已具备' : '未获取！'}`);
    if (dryRun) {
      log.info('[dry-run] 到此为止，不执行抢购');
      return {
        rc: eligible ? 0 : 1,
        summary: eligible ? '秒杀预检通过' : '秒杀资格（当日签到）未获取',
        lines: [eligible ? '秒杀预检通过' : '秒杀资格（当日签到）未获取'],
        data: { eligible, zone_id: zone.id },
      };
    }
    if (!eligible) {
      const detail = `当日未签到且补签失败，无法参与秒杀\n手机尾号 ${cfg.tail()}`;
      await notify(this.ctx, cfg, '移动秒杀资格缺失', detail);
      return { rc: 1, summary: detail, lines: detail.split('\n') };
    }
    if (once) {
      if (this.ctx.runtime.now() * 1000 + offsetMs > endServerMs) throw new Error('场次窗口已结束');
      const response = await seckillPost(client, referer, REDEEM_URL, {
        secId: zone.id,
        prizeId: zone.prize.id,
      });
      const description = `${response.code ?? '未知'} ${response.status ?? ''} ${response.msg ?? ''}`.trim();
      log.info(`单发响应: ${description}`);
      const ok = response.code === 'SUCCESS';
      const alreadyWon = response.status === 'ZONE_TODAY_COMPLETE';
      if (ok) {
        await notify(
          this.ctx,
          cfg,
          '移动秒杀成功',
          `${zone.prize.name}\n手机尾号 ${cfg.tail()}`,
        );
      }
      return {
        rc: ok || alreadyWon ? 0 : 1,
        summary: ok ? `单发抢购成功: ${zone.prize.name}` : alreadyWon ? '今日已完成中奖' : `单发抢购未成功: ${description}`,
        lines: [`单发响应: ${description}`],
        data: response,
      };
    }
    if (!active) {
      await waitUntil(
        this.ctx,
        startServerMs / 1000 - offsetMs / 1000 - lead,
        client,
        referer,
      );
    }
    const outcome = await fireRedeem(
      this.ctx,
      client,
      referer,
      zone,
      interval,
      maxAttempts,
      endServerMs,
      offsetMs,
    );
    if (outcome.reason === 'SUCCESS') {
      const detail =
        `${zone.prize.name}\n场次 ${formatCnMonthDayTime(startServerMs / 1000)}，` +
        `请去 App「我的奖品」核销\n手机尾号 ${cfg.tail()}`;
      log.info(`秒杀成功！${zone.prize.name}`);
      await notify(this.ctx, cfg, '移动秒杀成功 🎉', detail);
      return { rc: 0, summary: detail, lines: detail.split('\n'), data: outcome.response };
    }
    if (outcome.response?.status === 'ZONE_TODAY_COMPLETE') {
      const detail =
        `${zone.prize.name}\n场次 ${formatCnMonthDayTime(startServerMs / 1000)}，` +
        `今日已完成中奖，无需重复抢购\n手机尾号 ${cfg.tail()}`;
      log.info('今日已完成中奖，无需重复抢购');
      await notify(this.ctx, cfg, '移动秒杀：今日已抢到', detail);
      return { rc: 0, summary: detail, lines: detail.split('\n'), data: outcome.response };
    }
    const detail =
      `${outcome.reason}\n场次 ${formatCnMonthDayTime(startServerMs / 1000)} ${zone.prize.name}\n` +
      `手机尾号 ${cfg.tail()}`;
    log.warn(`秒杀未成功: ${outcome.reason}`);
    await notify(this.ctx, cfg, '移动秒杀未成功', detail);
    return { rc: 1, summary: detail, lines: detail.split('\n'), data: outcome.response };
  }
}
