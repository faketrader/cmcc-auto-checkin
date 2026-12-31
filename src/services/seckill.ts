import { CheckinConfig } from '../core/config';
import { errorMessage } from '../core/errors';
import type { HttpClient } from '../core/http';
import {
  cnWallTimeMs,
  formatCnCompactDate,
  formatCnDateTime,
  formatCnMonthDayTime,
  formatCnTime,
} from '../core/time';
import type { JsonObject, OperationResult } from '../core/types';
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
  response.raiseForStatus();
  return response.json<JsonObject>();
}

export async function serverNowMs(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
): Promise<number> {
  const log = ctx.logger.child('cmcc_seckill');
  try {
    const response = await seckillPost(client, referer, SYSTIME_URL);
    const value = response.data?.sysTime;
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    log.warn(`sysTime 响应格式变化: ${JSON.stringify(response).slice(0, 200)}`);
  } catch (error) {
    log.warn(`sysTime 请求失败: ${errorMessage(error)}`);
  }
  try {
    const response = await client.post(SYSTIME_URL, {
      json: {},
      headers: apiHeaders(referer),
      timeoutMs: 10000,
    });
    const date = response.header('date');
    if (date) {
      const parsed = Date.parse(date);
      if (Number.isFinite(parsed)) return parsed;
    }
  } catch (error) {
    log.warn(`Date 响应头兜底失败: ${errorMessage(error)}`);
  }
  throw new Error('无法获取服务器时间（sysTime 与 Date 响应头均不可用）');
}

export async function secConfigZones(
  client: HttpClient,
  referer: string,
): Promise<{ zones: JsonObject[] | undefined; response: JsonObject }> {
  const response = await seckillPost(client, referer, SECCONFIG_URL);
  const data = response.data;
  const skillData = data && typeof data === 'object' ? data.secKillData : undefined;
  const zones = skillData && typeof skillData === 'object' ? skillData.secKillZones : undefined;
  return {
    zones: Array.isArray(zones) ? zones : undefined,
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
    const zone = (zones || []).find((item) => String(item.id) === String(secId));
    if (!zone) return undefined;
    const value = zone.prize?.leaveStock;
    if (value === undefined || value === null || value === '') return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  } catch (error) {
    ctx.logger.child('cmcc_seckill').warn(`库存查询失败: ${errorMessage(error)}`);
    return undefined;
  }
}

export function pickZone(
  zones: JsonObject[],
  nowMs: number,
): { zone?: JsonObject; active: boolean } {
  for (const zone of zones) {
    if (Number(zone.startTime) <= nowMs && nowMs <= Number(zone.endTime)) {
      return { zone, active: true };
    }
  }
  const upcoming = zones
    .filter((zone) => Number(zone.startTime) > nowMs)
    .sort((a, b) => Number(a.startTime) - Number(b.startTime));
  return { zone: upcoming[0], active: false };
}

export async function ensureEligible(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
): Promise<boolean> {
  const log = ctx.logger.child('cmcc_seckill');
  const response = await seckillPost(client, referer, TODAY_MARK_URL);
  if (response.data?.markStatus === 'marked') return true;
  log.info('今日未签到，先补签获取秒杀资格...');
  try {
    const result = await doMark(client, referer, formatCnCompactDate(ctx.runtime.now()));
    log.info(`补签响应: code=${result.code} status=${result.status} msg=${result.msg || ''}`);
  } catch (error) {
    log.warn(`补签请求失败: ${errorMessage(error)}`);
  }
  const again = await seckillPost(client, referer, TODAY_MARK_URL);
  return again.data?.markStatus === 'marked';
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
    await ctx.runtime.sleep(Math.min(remain, KEEPALIVE_INTERVAL) * 1000);
    if (target - ctx.runtime.now() > 60) {
      try {
        await seckillPost(client, referer, TODAY_MARK_URL);
        log.info(`会话心跳 ok，距开抢还有 ${((target - ctx.runtime.now()) / 60).toFixed(1)} 分钟`);
      } catch (error) {
        log.warn(`会话心跳失败: ${errorMessage(error)}`);
      }
    }
  }
}

export async function fireRedeem(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  zone: JsonObject,
  interval: number,
  maxAttempts: number,
  deadlineServerMs: number,
  offsetMs: number,
): Promise<{ response?: JsonObject; reason: string }> {
  const log = ctx.logger.child('cmcc_seckill');
  const payload = {
    secId: String(zone.id),
    prizeId: String(zone.prize?.id || ''),
  };
  log.info(
    `开始抢购: ${zone.prize?.name || ''} (secId=${payload.secId} prizeId=${payload.prizeId})`,
  );
  let lastStockCheck = ctx.runtime.now();
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if ((ctx.runtime.now() + offsetMs / 1000) * 1000 > deadlineServerMs) {
      return { reason: '场次窗口已结束' };
    }
    let response: JsonObject;
    try {
      response = await seckillPost(client, referer, REDEEM_URL, payload);
    } catch (error) {
      log.warn(`第${attempt}发请求异常: ${errorMessage(error)}`);
      await ctx.runtime.sleep(interval * 1000);
      continue;
    }
    const code = response.code;
    const status = response.status;
    const msg = response.msg || '';
    log.info(`第${attempt}发: code=${code} status=${status} msg=${msg}`);
    if (code === 'SUCCESS') return { response, reason: 'SUCCESS' };
    if (status && STOP_STATUSES[String(status)]) {
      return { response, reason: String(status) };
    }
    const now = ctx.runtime.now();
    if (now - lastStockCheck >= 2) {
      lastStockCheck = now;
      const stock = await queryStock(ctx, client, referer, payload.secId);
      log.info(`库存核对: ${stock === undefined ? '未知' : `剩 ${stock}`}`);
      if (stock === 0) return { reason: '库存已抢完（leaveStock=0），停手' };
    }
    await ctx.runtime.sleep((status === 'NOT_TIME_IN' ? 0.05 : interval) * 1000);
  }
  const stock = await queryStock(ctx, client, referer, payload.secId);
  if (stock === 0) return { reason: '库存已抢完（leaveStock=0）' };
  if (stock === undefined) return { reason: `连续 ${maxAttempts} 发未中（库存未知）` };
  return { reason: `连续 ${maxAttempts} 发未中（剩余库存 ${stock}）` };
}

export interface MarkSeckillOptions {
  dryRun?: boolean;
  once?: boolean;
  at?: string | null;
  interval?: number;
  lead?: number;
  maxAttempts?: number;
}

export function parseAtTime(value: string): { hour: number; minute: number; second: number } {
  const match = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new Error(`--at 时间格式不合法: ${value}（应为 HH:MM 或 HH:MM:SS）`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = match[3] === undefined ? 0 : Number(match[3]);
  if (hour > 23 || minute > 59 || second > 59) {
    throw new Error(`--at 时间超出范围: ${value}（小时 00-23，分/秒 00-59）`);
  }
  return { hour, minute, second };
}

export class SeckillService {
  constructor(private readonly ctx: ServiceContext) {}

  async run(cfg: CheckinConfig, options: MarkSeckillOptions = {}): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_seckill');
    const validation = cfg.validate();
    if (validation) {
      log.error(validation);
      return { rc: 1, summary: validation, lines: [validation] };
    }
    try {
      return await this.execute(cfg, options);
    } catch (error) {
      log.error(`执行失败: ${errorMessage(error)}`);
      await notify(
        this.ctx,
        cfg,
        '移动秒杀异常',
        `${errorMessage(error)}\n手机尾号 ${cfg.phone ? cfg.tail() : '????'}`,
      );
      return { rc: 1, summary: `执行失败: ${errorMessage(error)}`, lines: [`执行失败: ${errorMessage(error)}`] };
    }
  }

  private async execute(
    cfg: CheckinConfig,
    options: MarkSeckillOptions,
  ): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_seckill');
    const dryRun = Boolean(options.dryRun);
    const once = Boolean(options.once);
    const at = options.at || null;
    const interval = options.interval ?? 0.35;
    const lead = options.lead ?? 0.4;
    const maxAttempts = options.maxAttempts ?? 6;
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
    const serverMs = await serverNowMs(this.ctx, client, referer);
    const offsetMs = serverMs - this.ctx.runtime.now() * 1000;
    log.info(
      `服务器时间 ${formatCnTime(serverMs / 1000, true)}，本机时钟偏移 ${
        offsetMs >= 0 ? '+' : ''
      }${Math.round(offsetMs)} ms`,
    );
    const configResult = await secConfigZones(client, referer);
    const zones = configResult.zones;
    if (!zones || !zones.length) {
      throw new Error(
        `secConfig 未返回场次或响应异常（活动未配置/已结束/风控）: ${JSON.stringify(configResult.response).slice(0, 200)}`,
      );
    }
    log.info(`共 ${zones.length} 个场次:`);
    for (const zone of zones) {
      const start = Number(zone.startTime) / 1000;
      const end = Number(zone.endTime) / 1000;
      const prize = zone.prize || {};
      const stock = prize.leaveStock;
      const stockText =
        stock === undefined || stock === null
          ? '未知'
          : stock
            ? `剩 ${stock}`
            : '已抢完';
      log.info(
        `  场次${zone.id} ${formatCnDateTime(start)} ~ ${formatCnTime(end)}  ` +
          `${prize.name} (prizeId=${prize.id}, 库存${stockText})`,
      );
    }
    const picked = pickZone(zones, serverMs);
    const zone = picked.zone;
    if (!zone) throw new Error('没有可参与的场次（全部已结束）');
    let startServerMs = Number(zone.startTime);
    const endServerMs = Number(zone.endTime);
    let active = picked.active;
    const startSeconds = startServerMs / 1000;
    log.info(
      `选定场次${zone.id}：${formatCnDateTime(startSeconds)} 开抢（${
        active ? '进行中' : `距开始 ${Math.round((startServerMs - serverMs) / 1000)} 秒`
      }）`,
    );

    if (String(zone.prize?.status) === '1') {
      const detail =
        `${zone.prize?.name}\n场次 ${formatCnMonthDayTime(startSeconds)}，` +
        `今日已抢到，无需重复抢购\n手机尾号 ${cfg.tail()}`;
      log.info('本场已抢到（prize.status=1，前端按钮态「去使用」），无需再抢');
      await notify(this.ctx, cfg, '移动秒杀：今日已抢到', detail);
      return { rc: 0, summary: detail, lines: detail.split('\n') };
    }
    if (zone.prize?.leaveStock === 0) {
      const reason = '选定场次库存已为 0（已被抢完），不发起抢购';
      log.warn(`秒杀未成功: ${reason}`);
      const detail =
        `${reason}\n场次 ${formatCnMonthDayTime(startSeconds)} ${zone.prize?.name || ''}\n` +
        `手机尾号 ${cfg.tail()}`;
      await notify(this.ctx, cfg, '移动秒杀未成功', detail);
      return { rc: 1, summary: detail, lines: detail.split('\n') };
    }

    const eligible = await ensureEligible(this.ctx, client, referer);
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
    if (at) {
      const parsedAt = parseAtTime(at);
      startServerMs = cnWallTimeMs(
        this.ctx.runtime.now(),
        parsedAt.hour,
        parsedAt.minute,
        parsedAt.second,
      );
      active = false;
      log.info(`开抢时刻被 --at 覆盖为 ${formatCnTime(startServerMs / 1000)}`);
    }
    if (once) {
      const response = await seckillPost(client, referer, REDEEM_URL, {
        secId: String(zone.id),
        prizeId: String(zone.prize?.id || ''),
      });
      log.info(`单发响应: ${JSON.stringify(response)}`);
      const ok = response.code === 'SUCCESS';
      if (ok) {
        await notify(
          this.ctx,
          cfg,
          '移动秒杀成功',
          `${zone.prize?.name}\n手机尾号 ${cfg.tail()}`,
        );
      }
      return {
        rc: ok ? 0 : 1,
        summary: ok ? `单发抢购成功: ${zone.prize?.name}` : `单发抢购未成功: ${JSON.stringify(response)}`,
        lines: [`单发响应: ${JSON.stringify(response)}`],
        data: response,
      };
    }
    if (!eligible) {
      const detail = `当日未签到且补签失败，无法参与秒杀\n手机尾号 ${cfg.tail()}`;
      await notify(this.ctx, cfg, '移动秒杀资格缺失', detail);
      return { rc: 1, summary: detail, lines: detail.split('\n') };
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
        `${zone.prize?.name}\n场次 ${formatCnMonthDayTime(startServerMs / 1000)}，` +
        `请去 App「我的奖品」核销\n手机尾号 ${cfg.tail()}`;
      log.info(`秒杀成功！${zone.prize?.name}`);
      await notify(this.ctx, cfg, '移动秒杀成功 🎉', detail);
      return { rc: 0, summary: detail, lines: detail.split('\n'), data: outcome.response };
    }
    if (outcome.response?.status === 'ZONE_TODAY_COMPLETE') {
      const detail =
        `${zone.prize?.name}\n场次 ${formatCnMonthDayTime(startServerMs / 1000)}，` +
        `今日已完成中奖，无需重复抢购\n手机尾号 ${cfg.tail()}`;
      log.info('今日已完成中奖，无需重复抢购');
      await notify(this.ctx, cfg, '移动秒杀：今日已抢到', detail);
      return { rc: 0, summary: detail, lines: detail.split('\n'), data: outcome.response };
    }
    const detail =
      `${outcome.reason}\n场次 ${formatCnMonthDayTime(startServerMs / 1000)} ${zone.prize?.name || ''}\n` +
      `手机尾号 ${cfg.tail()}`;
    log.warn(`秒杀未成功: ${outcome.reason}`);
    await notify(this.ctx, cfg, '移动秒杀未成功', detail);
    return { rc: 1, summary: detail, lines: detail.split('\n'), data: outcome.response };
  }
}
