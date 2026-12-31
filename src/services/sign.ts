import { CheckinConfig } from '../core/config';
import { PermissionDeniedError, errorMessage } from '../core/errors';
import type { HttpClient } from '../core/http';
import { formatLocalCompactDate } from '../core/time';
import type { JsonObject, OperationResult } from '../core/types';
import type { ServiceContext } from './context';
import {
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

function taskName(task: JsonObject, names: Record<string, string>): string {
  const tid = task.id || '?';
  const bits: string[] = [];
  if (task.taskType === 'accumulate' && task.num) bits.push(`累计${task.num}签`);
  if (names[tid]) bits.push(names[tid] as string);
  return `任务${tid}${bits.length ? `（${bits.join('·')}）` : ''}`;
}

export class SignService {
  private readonly log;

  constructor(private readonly ctx: ServiceContext) {
    this.log = ctx.logger.child('cmcc_sign');
  }

  async claimTaskAwards(
    client: HttpClient,
    referer: string,
    statusData: JsonObject,
  ): Promise<string[]> {
    return this.claimAwards(client, referer, statusData);
  }

  private async claimAwards(
    client: import('../core/http').HttpClient,
    referer: string,
    statusData: JsonObject,
  ): Promise<string[]> {
    const names: Record<string, string> = {};
    const pools = [
      statusData.taskAwardChance || [],
      statusData.accumulateTaskInfo || [],
      statusData.myTaskInfo || [],
    ];
    for (const pool of pools) {
      for (const task of pool) {
        const tid = task.id;
        if (!tid || names[tid]) continue;
        const name =
          task.prize?.name || task.lotteryText || task.prizeAlertText || '';
        if (name) names[tid] = String(name);
      }
    }
    const results: string[] = [];
    for (const task of statusData.taskAwardChance || []) {
      const tid = task.id;
      if (!tid) continue;
      const response = await client.post(
        `https://wx.10086.cn/qwhdhub/api/mark/mark31/taskAward/${tid}`,
        { json: {}, headers: apiHeaders(referer), timeoutMs: 30000 },
      );
      const resp = response.json<JsonObject>();
      const data = resp.data || {};
      if (data && typeof data === 'object' && data.prizeName) {
        const value = data.prizeValue;
        const unit = data.prizeCategory === 'FLOW' ? 'MB' : data.prizeCategory === 'FEE' ? '元' : '';
        const amount = value ? `${value}${unit}` : '';
        results.push(
          `${taskName(task, names)} 领到: ${data.prizeName}${amount ? `（${amount}）` : ''}`,
        );
      } else {
        const statusText = resp.status || resp.code || '?';
        results.push(`${taskName(task, names)}: ${statusText} ${resp.msg || ''}`);
      }
      await this.ctx.runtime.sleep((1 + Math.random()) * 1000);
    }
    return results;
  }

  async run(cfg: CheckinConfig, options: SignRunOptions = {}): Promise<OperationResult> {
    const dryRun = Boolean(options.dryRun);
    const claim = options.claim !== false;
    const delaySeconds = options.delaySeconds ?? 0;
    if (delaySeconds > 0) {
      const wait = Math.random() * delaySeconds;
      this.log.info(`随机延迟 ${Math.round(wait)} 秒后开始...`);
      await this.ctx.runtime.sleep(wait * 1000);
    }

    const today = formatLocalCompactDate(this.ctx.runtime.now());
    let client: HttpClient | undefined;
    let referer = '';
    let statusData: JsonObject = {};
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const exchanged = await this.exchange(cfg);
        client = exchanged.client;
        referer = exchanged.referer;
        statusData = await queryMarkStatus(client, referer);
        break;
      } catch (error) {
        if (!(error instanceof PermissionDeniedError) || attempt === 2) throw error;
        this.log.warn(`会话异常(${errorMessage(error)})，重建后重试`);
      }
    }
    if (!client) throw new Error('会话建立失败');

    const userinfo = statusData.userinfo || {};
    let acc = userinfo.accumulateTimes ?? '?';
    const signedToday = (statusData.markstatus || []).some(
      (entry: JsonObject) => entry.date === today && entry.status === '1',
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
        const prize = parsePrize(result);
        try {
          const newData = await queryMarkStatus(client, referer);
          acc = newData.userinfo?.accumulateTimes ?? acc;
        } catch {
          // Best-effort refresh only.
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

    if (claim) {
      try {
        const latest = await queryMarkStatus(client, referer);
        const chances = latest.taskAwardChance || [];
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
          for (const line of await this.claimAwards(client, referer, latest)) {
            this.log.info(`[领奖] ${line}`);
            lines.push(`[领奖] ${line}`);
          }
        }
      } catch (error) {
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
          lines.push(`[AI豆任务] 失败: ${errorMessage(error)}`);
        }
      }
      if (options.games) {
        try {
          for (const line of await extra.runGames(cfg, dryRun)) {
            this.log.info(`[拓展活动] ${line}`);
            lines.push(`[拓展] ${line}`);
          }
        } catch (error) {
          lines.push(`[拓展活动] 失败: ${errorMessage(error)}`);
        }
      }
    }

    if (options.wed) {
      try {
        const result = await new WedService(this.ctx).run(cfg, dryRun);
        for (const line of result.lines) {
          this.log.info(`[周三拼图] ${line}`);
          lines.push(`[拼图] ${line}`);
        }
      } catch (error) {
        lines.push(`[拼图] 失败: ${errorMessage(error)}`);
      }
    }

    let seedFailed = false;
    if (options.seed) {
      try {
        const result = await new SeedService(this.ctx).run(cfg, {
          dryRun,
          notifyResult: false,
        });
        for (const line of result.summary.split(/\r?\n/)) lines.push(`[AI豆苗] ${line}`);
        if (result.rc !== 0) {
          seedFailed = true;
          lines.push('[AI豆苗] 执行异常（凭证可能已失效，详见日志）');
        }
      } catch (error) {
        seedFailed = true;
        lines.push(`[AI豆苗] 失败: ${errorMessage(error)}`);
      }
    }

    if (options.gold) {
      try {
        const result = await new GoldService(this.ctx).run(cfg, {
          dryRun,
          notifyResult: false,
        });
        for (const line of result.summary.split(/\r?\n/)) lines.push(`[AI豆兑换] ${line}`);
      } catch (error) {
        lines.push(`[AI豆兑换] 失败: ${errorMessage(error)}`);
      }
    }

    const summary = lines.join('\n');
    this.log.info(summary);
    await notify(
      this.ctx,
      cfg,
      '移动签到通知',
      `${summarizeSign(lines)}\n手机尾号 ${cfg.tail()}`,
    );
    return {
      rc: seedFailed ? 1 : 0,
      summary,
      lines,
      data: {
        signed_today: signedToday,
        accumulate_times: acc,
        dry_run: dryRun,
      },
    };
  }

  private exchange(cfg: CheckinConfig) {
    return exchangeSession(this.ctx, cfg);
  }
}
