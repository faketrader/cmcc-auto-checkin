import { CheckinConfig } from '../core/config';
import { errorMessage } from '../core/errors';
import { cnDateParts } from '../core/time';
import type { JsonObject, OperationResult } from '../core/types';
import { appendQuery } from '../core/url';
import type { ServiceContext } from './context';
import {
  BASE,
  apiHeaders,
  exchangeSession,
  notify,
} from './cmcc';

export const LN_ACT_URL =
  `${BASE}/qwhdhub/goldeneggs/1025093012?A_C_CODE=RLnnD8f2p6`;
export const LN_BACK_URL =
  'https://wx.10086.cn/qwhdhub/goldeneggs/1025093012' +
  '?A_C_CODE=RLnnD8f2p6&channelId=P00000003143#/';

export function liaoningConfig(cfg: CheckinConfig): CheckinConfig {
  const raw: JsonObject = {
    ...cfg.raw_config,
    app_token: cfg.app_token,
    phone: cfg.phone,
    province_code: cfg.raw_config.province_code ?? '240',
    city_code: cfg.raw_config.city_code ?? '0429',
    carrier_operator: cfg.raw_config.carrier_operator ?? '002',
    app_version_code: cfg.raw_config.app_version_code ?? '12.0.3',
    bark_url: cfg.bark_url,
    serverchan_sendkey: cfg.serverchan_sendkey,
    jwt: cfg.jwt,
  };
  return new CheckinConfig(raw, {
    account: cfg.account,
    configPath: cfg.config_path,
    env: {},
    entryUrl: LN_ACT_URL,
  });
}

export async function liaoningTasks(
  ctx: ServiceContext,
  client: Awaited<ReturnType<typeof exchangeSession>>['client'],
  referer: string,
  execute: boolean,
): Promise<string[]> {
  const lines: string[] = [];
  const response = await client.get(
    appendQuery(`${BASE}/qwhdhub/task/list`, { backUrl: LN_BACK_URL }),
    { headers: apiHeaders(referer), timeoutMs: 30000 },
  );
  const taskPayload = response.json<JsonObject>().data;
  const tasks: JsonObject[] = Array.isArray(taskPayload) ? taskPayload : [];
  for (const task of tasks) {
    const name = task.name || task.taskId;
    const stage = task.taskStage;
    const taskType = String(task.type || '');
    const taskUrl = String(task.url || '');
    const add = task.earnOpportunity || 1;
    if (stage === 'DONE') {
      lines.push(`✓ [任务] ${name} 已完成`);
    } else if (stage !== 'UNDO') {
      lines.push(`· [任务] ${name} 今日不可再做`);
    } else if (
      taskType === 'browse' &&
      taskUrl.startsWith('/qwhdhub/task/startBrowse')
    ) {
      if (execute) {
        try {
          await client.get(`${BASE}${taskUrl}`, {
            headers: apiHeaders(referer),
            timeoutMs: 30000,
          });
          let current: JsonObject = {};
          for (const wait of [0, 1, 2, 3]) {
            if (wait) await ctx.runtime.sleep(wait * 1000);
            const check = await client.get(
              appendQuery(`${BASE}/qwhdhub/task/list`, { backUrl: LN_BACK_URL }),
              { headers: apiHeaders(referer), timeoutMs: 30000 },
            );
            const checkPayload = check.json<JsonObject>().data;
            const list: JsonObject[] = Array.isArray(checkPayload) ? checkPayload : [];
            current = list.find((item) => item.taskId === task.taskId) || {};
            if (current.taskStage === 'DONE') break;
          }
          if (current.taskStage === 'DONE') {
            lines.push(`[任务] ${name} 完成（+${add} 抽奖机会）`);
          } else {
            lines.push(`[任务] ${name} 未生效`);
          }
        } catch (error) {
          lines.push(`[任务] ${name} 失败: ${errorMessage(error)}`);
        }
      } else {
        lines.push(`→ [任务] ${name}（+${add} 次，正式运行将自动完成）`);
      }
    } else {
      lines.push(`· [任务] ${name}（${taskType || '未知类型'}）需真实操作，跳过`);
    }
    await ctx.runtime.sleep((0.3 + Math.random() * 0.3) * 1000);
  }
  return lines;
}

export async function liaoningDraw(
  ctx: ServiceContext,
  client: Awaited<ReturnType<typeof exchangeSession>>['client'],
  referer: string,
): Promise<string> {
  const log = ctx.logger.child('liaoning');
  let response = await client.get(`${BASE}/qwhdhub/lottery/lotterySafely`, {
    headers: apiHeaders(referer),
    timeoutMs: 30000,
  });
  let body: JsonObject;
  try {
    body = response.json<JsonObject>();
  } catch {
    return `[抽奖] 响应异常（HTTP ${response.statusCode}）：该活动仅限辽宁移动号码参与`;
  }
  if (body.code === 'DO_TASK') {
    const task = body.data || {};
    const taskType = String(task.type || '');
    const taskUrl = String(task.url || '');
    if (taskType === 'share_view' || taskType.includes('share')) {
      const hour = cnDateParts(ctx.runtime.now()).hour;
      const tip =
        hour < 8 ? '（服务端按 UTC 计天，北京时间 8 点后刷新每日机会）' : '';
      return `[抽奖] 免费机会已用完；剩余任务为邀请类（需真实好友），跳过${tip}`;
    }
    if (taskUrl) {
      log.info(`[任务] DO_TASK ${task.name}（${taskType}），尝试完成`);
      try {
        if (taskType === 'hvb') {
          await client.post(`${BASE}${taskUrl}`, {
            json: {},
            headers: apiHeaders(referer),
            timeoutMs: 30000,
          });
        } else {
          await client.get(`${BASE}${taskUrl}`, {
            headers: apiHeaders(referer),
            timeoutMs: 30000,
          });
        }
        await ctx.runtime.sleep(1000);
        response = await client.get(`${BASE}/qwhdhub/lottery/lotterySafely`, {
          headers: apiHeaders(referer),
          timeoutMs: 30000,
        });
        body = response.json<JsonObject>();
      } catch (error) {
        return `[抽奖] 任务尝试失败: ${errorMessage(error)}`;
      }
    }
  }
  if (body.code !== 'SUCCESS') {
    return `[抽奖] 未完成: ${body.code} ${body.msg || ''}`;
  }
  const detail = body.data || {};
  let prize = String(detail.prizeName || '');
  if (detail.prizeValue) {
    const unit =
      detail.prizeCategory === 'FLOW'
        ? 'MB'
        : detail.prizeCategory === 'FEE'
          ? '元'
          : '';
    prize += `（${detail.prizeValue}${unit}）`;
  }
  if (!prize) return `[抽奖] 未中奖（${body.msg || ''}）`;
  return `[抽奖] 中得 ${prize}`;
}

export interface LiaoningOptions {
  dryRun?: boolean;
}

export class LiaoningService {
  constructor(private readonly ctx: ServiceContext) {}

  async run(cfg: CheckinConfig, options: LiaoningOptions = {}): Promise<OperationResult> {
    const log = this.ctx.logger.child('liaoning');
    const dryRun = Boolean(options.dryRun);
    if (!cfg.phone) {
      const message = '缺少手机号';
      log.error(message);
      return { rc: 1, summary: message, lines: [message] };
    }
    const lnCfg = liaoningConfig(cfg);
    try {
      this.ctx.jwt.seed(lnCfg);
      const exchanged = await exchangeSession(this.ctx, lnCfg, LN_ACT_URL);
      log.info('会话建立成功');
      const taskLines = await liaoningTasks(
        this.ctx,
        exchanged.client,
        exchanged.referer,
        !dryRun,
      );
      const drawLine = dryRun
        ? '[dry-run] 未抽奖'
        : await liaoningDraw(this.ctx, exchanged.client, exchanged.referer);
      const lines = [...taskLines, drawLine];
      const summary = lines.join('\n');
      log.info(summary);
      await notify(this.ctx, lnCfg, '辽宁充值领券', `${summary}\n手机尾号 ${lnCfg.tail()}`);
      return { rc: 0, summary, lines, data: { dry_run: dryRun } };
    } catch (error) {
      const message = `辽宁活动执行失败: ${errorMessage(error)}`;
      log.error(message);
      return { rc: 1, summary: message, lines: [message] };
    }
  }
}
