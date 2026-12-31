import type { CheckinConfig } from '../core/config';
import { PermissionDeniedError, errorMessage } from '../core/errors';
import type { HttpClient } from '../core/http';
import { formatCnCompactDate } from '../core/time';
import { isRecord, type JsonObject, type OperationResult } from '../core/types';
import { activityId, activityList, activityResponse } from './activity-response';
import type { ServiceContext } from './context';
import {
  API_MARK,
  apiHeaders,
  doMark,
  exchangeSession,
  notify,
  parsePrize,
  queryMarkStatus,
  summarizeSign,
} from './cmcc';
import { ExtraService } from './extra';
import { WedService } from './wed';
import { SeedService } from './seed';
import { GoldService } from './gold';

export interface SignRunOptions {
  dryRun?: boolean;
  claim?: boolean;
  tasks?: boolean;
  games?: boolean;
  wed?: boolean;
  seed?: boolean;
  gold?: boolean;
  delaySeconds?: number;
}

function accumulated(status: JsonObject): string | number | undefined {
  const value = isRecord(status.userinfo) ? status.userinfo.accumulateTimes : undefined;
  return typeof value === 'number' || typeof value === 'string' ? value : undefined;
}

function taskName(task: JsonObject, names: Map<string, string>): string {
  const tid = task.id ?? '?';
  const bits: string[] = [];
  if (task.taskType === 'accumulate' && task.num) bits.push(`累计${task.num}签`);
  const name = names.get(String(tid));
  if (name) bits.push(name);
  return `任务${tid}${bits.length ? `（${bits.join('·')}）` : ''}`;
}

export class SignService {
  private readonly log;

  constructor(private readonly ctx: ServiceContext) {
    this.log = ctx.logger.child('cmcc_sign');
  }

  private async claimAwards(
    client: HttpClient,
    referer: string,
    statusData: JsonObject,
  ): Promise<{ lines: string[]; failed: boolean }> {
    const names = new Map<string, string>();
    const chances = activityList(statusData.taskAwardChance ?? [], '签到奖励');
    const pools = [
      chances,
      statusData.accumulateTaskInfo || [],
      statusData.myTaskInfo || [],
    ];
    for (const pool of pools) {
      for (const task of activityList(pool, '签到奖励')) {
        const tid = task.id;
        if (tid == null || names.has(String(tid))) continue;
        const name = (isRecord(task.prize) && task.prize.name) || task.lotteryText || task.prizeAlertText;
        if (name) names.set(String(tid), String(name));
      }
    }
    const lines: string[] = [];
    const seen = new Set<string>();
    let failed = false;
    for (const task of chances) {
      const tid = activityId(task.id, '签到奖励');
      if (seen.has(tid)) continue;
      seen.add(tid);
      const response = await client.post(
        `${API_MARK}/mark31/taskAward/${encodeURIComponent(tid)}`,
        { json: {}, headers: apiHeaders(referer), timeoutMs: 30000 },
      );
      const resp = activityResponse(response, '领取签到奖励');
      const data = isRecord(resp.data) ? resp.data : {};
      if (resp.code === 'SUCCESS' && data.prizeName) {
        const value = data.prizeValue;
        const unit = data.prizeCategory === 'FLOW' ? 'MB' : data.prizeCategory === 'FEE' ? '元' : '';
        const amount = value ? `${value}${unit}` : '';
        lines.push(
          `${taskName(task, names)} 领到: ${data.prizeName}${amount ? `（${amount}）` : ''}`,
        );
      } else {
        const statusText = resp.status || resp.code || '?';
        const rejected = resp.code !== 'SUCCESS' && resp.status !== 'PRIZE_NO_STOCK';
        if (rejected) failed = true;
        lines.push(`${taskName(task, names)}${rejected ? ' 领取失败' : ''}: ${statusText} ${resp.msg || ''}`);
      }
      await this.ctx.runtime.sleep((1 + Math.random()) * 1000);
    }
    return { lines, failed };
  }

  async run(cfg: CheckinConfig, options: SignRunOptions = {}): Promise<OperationResult<{
    signed_today: boolean; accumulate_times: number | string; dry_run: boolean;
  }>> {
    const dryRun = Boolean(options.dryRun);
    const claim = options.claim !== false;
    const delaySeconds = options.delaySeconds ?? 0;
    if (delaySeconds > 0) {
      const wait = Math.random() * delaySeconds;
      this.log.info(`随机延迟 ${Math.round(wait)} 秒后开始...`);
      await this.ctx.runtime.sleep(wait * 1000);
    }

    const today = formatCnCompactDate(this.ctx.runtime.now());
    let client: HttpClient | undefined;
    let referer = '';
    let statusData: JsonObject = {};
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const exchanged = await exchangeSession(this.ctx, cfg);
        client = exchanged.client;
        referer = exchanged.referer;
        statusData = await queryMarkStatus(client, referer);
        break;
      } catch (error) {
        if (!(error instanceof PermissionDeniedError) || this.ctx.loginDead.message || attempt === 2) throw error;
        this.log.warn(`会话异常(${errorMessage(error)})，重建后重试`);
      }
    }
    if (!client) throw new Error('会话建立失败');

    let acc = accumulated(statusData) ?? '?';
    const marks = activityList(statusData.markstatus, '签到状态');
    let signedToday = marks.some(
      (entry) => String(entry.date) === today && String(entry.status) === '1',
    );
    this.log.info(`当前累计签到 ${acc} 天，今日${signedToday ? '已签' : '未签'}`);

    const lines: string[] = [];
    if (signedToday) {
      lines.push(`今日已签到（累计 ${acc} 天），无需操作`);
    } else if (dryRun) {
      lines.push(`[dry-run] 今日未签，累计 ${acc} 天`);
    } else {
      const result = await doMark(client, referer, today);
      const code = result.code;
      const msg = result.msg || '';
      const status = result.status || '';
      this.log.info(`domark 响应: code=${code} status=${status} msg=${msg}`);
      if (code === 'SUCCESS' || String(msg).includes('已签') || status === 'HAVE_MARKED') {
        signedToday = true;
        const prize = parsePrize(result);
        try {
          const newData = await queryMarkStatus(client, referer);
          acc = accumulated(newData) ?? acc;
        } catch (error) {
          acc = '?';
          this.log.warn(`签到后累计天数刷新失败: ${errorMessage(error)}`);
        }
        if (status === 'HAVE_MARKED') {
          lines.push(`今日已签到过（服务端幂等），累计 ${acc} 天`);
        } else {
          lines.push(`签到成功！累计 ${acc} 天`);
          if (prize) lines.push(`获得奖品: ${prize}`);
          else if (status === 'PRIZE_NO_CONFIG') {
            lines.push('今日无单日奖品（累计/连签奖励见下方领奖结果）');
          }
        }
      } else {
        const detail = `签到失败: ${code} / ${status} / ${msg}`;
        await notify(this.ctx, cfg, '移动签到失败', `${detail}\n手机尾号 ${cfg.tail()}`);
        this.log.error(detail);
        return { rc: 1, summary: detail, lines: [detail] };
      }
    }

    let failed = false;
    if (claim) {
      try {
        const latest = await queryMarkStatus(client, referer);
        const chances = activityList(latest.taskAwardChance ?? [], '可领取签到奖励');
        if (dryRun) {
          for (const task of chances) {
            lines.push(
              `[领奖] [dry-run] 发现可领未领奖励: 任务${task.id}（累计${task.num}签，正式运行将自动领取）`,
            );
          }
          if (!chances.length) lines.push('[领奖] 当前无可领取的累计/连签奖励');
        } else if (!chances.length) {
          this.log.info('[领奖] 当前无可领取的累计/连签奖励');
        } else {
          const awards = await this.claimAwards(client, referer, latest);
          if (awards.failed) failed = true;
          for (const line of awards.lines) {
            this.log.info(`[领奖] ${line}`);
            lines.push(`[领奖] ${line}`);
          }
        }
      } catch (error) {
        failed = true;
        lines.push(`[领奖] 尝试失败: ${errorMessage(error)}`);
      }
    }

    if (options.tasks || options.games) {
      const extra = new ExtraService(this.ctx);
      if (options.tasks) {
        try {
          const line = await extra.runMarkTasks(client, referer, cfg, dryRun);
          this.log.info(`[AI豆任务] ${line}`);
          lines.push(`[AI豆任务] ${line}`);
        } catch (error) {
          failed = true;
          lines.push(`[AI豆任务] 失败: ${errorMessage(error)}`);
        }
      }
      if (options.games) {
        try {
          const games = await extra.runGames(cfg, dryRun);
          if (games.rc !== 0) failed = true;
          for (const line of games.lines) {
            this.log.info(`[拓展活动] ${line}`);
            lines.push(`[拓展] ${line}`);
          }
        } catch (error) {
          failed = true;
          lines.push(`[拓展活动] 失败: ${errorMessage(error)}`);
        }
      }
    }

    if (options.wed) {
      try {
        const result = await new WedService(this.ctx).run(cfg, dryRun);
        if (result.rc !== 0) failed = true;
        for (const line of result.lines) {
          this.log.info(`[周三拼图] ${line}`);
          lines.push(`[拼图] ${line}`);
        }
      } catch (error) {
        failed = true;
        lines.push(`[拼图] 失败: ${errorMessage(error)}`);
      }
    }

    if (options.seed) {
      try {
        const result = await new SeedService(this.ctx).run(cfg, {
          dryRun,
          notifyResult: false,
        });
        for (const line of result.summary.split(/\r?\n/)) lines.push(`[AI豆苗] ${line}`);
        if (result.rc !== 0) failed = true;
      } catch (error) {
        failed = true;
        lines.push(`[AI豆苗] 失败: ${errorMessage(error)}`);
      }
    }

    if (options.gold) {
      try {
        const result = await new GoldService(this.ctx).run(cfg, {
          dryRun,
          notifyResult: false,
        });
        if (result.rc !== 0) failed = true;
        for (const line of result.summary.split(/\r?\n/)) lines.push(`[AI豆兑换] ${line}`);
      } catch (error) {
        failed = true;
        lines.push(`[AI豆兑换] 失败: ${errorMessage(error)}`);
      }
    }

    const summary = lines.join('\n');
    this.log.info(summary);
    if (!dryRun) {
      await notify(this.ctx, cfg, '移动签到通知', `${summarizeSign(lines)}\n手机尾号 ${cfg.tail()}`);
    }
    return {
      rc: failed ? 1 : 0,
      summary,
      lines,
      data: {
        signed_today: signedToday,
        accumulate_times: acc,
        dry_run: dryRun,
      },
    };
  }
}
