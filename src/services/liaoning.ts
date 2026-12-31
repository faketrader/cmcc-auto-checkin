import { CheckinConfig } from '../core/config';
import { errorMessage } from '../core/errors';
import type { HttpClient } from '../core/http';
import { isPhone } from '../core/state';
import { cnDateParts } from '../core/time';
import { isRecord, type AccountConfig, type JsonObject, type OperationResult } from '../core/types';
import { appendQuery, parseUrl } from '../core/url';
import { activityId, activityList, activityResponse, ensureActivitySuccess } from './activity-response';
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
  const raw: AccountConfig = {
    ...cfg.raw_config,
    app_token: cfg.app_token,
    phone: cfg.phone,
    province_code: cfg.raw_config.province_code ?? '240',
    city_code: cfg.raw_config.city_code ?? '0429',
    carrier_operator: cfg.raw_config.carrier_operator ?? '002',
    app_version_code: cfg.raw_config.app_version_code ?? '12.0.3',
    bark_url: cfg.bark_url,
    serverchan_sendkey: cfg.serverchan_sendkey,
    session_template: cfg.session_template,
    network_policy: cfg.network_policy,
    jwt: cfg.jwt,
  };
  return new CheckinConfig(raw, {
    account: cfg.account,
    configPath: cfg.config_path,
    entryUrl: LN_ACT_URL,
  });
}

export async function liaoningTasks(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  execute: boolean,
): Promise<{ lines: string[]; failed: boolean }> {
  const lines: string[] = [];
  let failed = false;
  const fetchTasks = async () => {
    const response = await client.get(
      appendQuery(`${BASE}/qwhdhub/task/list`, { backUrl: LN_BACK_URL }),
      { headers: apiHeaders(referer), timeoutMs: 30000 },
    );
    const payload = activityResponse(response, '辽宁活动任务查询');
    ensureActivitySuccess(payload, '辽宁活动任务查询');
    return activityList(payload.data, '辽宁活动任务');
  };
  const tasks = await fetchTasks();
  const visited = new Set<string>();
  for (const task of tasks) {
    const name = task.name || task.taskId;
    const stage = task.taskStage;
    const taskType = String(task.type || '');
    const taskUrl = String(task.url || '');
    const add = task.earnOpportunity ?? 1;
    if (stage === 'DONE') {
      lines.push(`✓ [任务] ${name} 已完成`);
    } else if (stage !== 'UNDO') {
      lines.push(`· [任务] ${name} 今日不可再做`);
    } else if (
      taskType === 'browse' &&
      /^\/qwhdhub\/task\/startBrowse(?:[/?]|$)/.test(taskUrl)
    ) {
      const tid = activityId(task.taskId, '辽宁活动浏览任务');
      if (visited.has(tid)) continue;
      visited.add(tid);
      if (execute) {
        try {
          const browse = await client.get(`${BASE}${taskUrl}`, {
            headers: apiHeaders(referer),
            timeoutMs: 30000,
          });
          browse.raiseForStatus();
          let current: JsonObject = {};
          for (const wait of [0, 1, 2, 3]) {
            if (wait) await ctx.runtime.sleep(wait * 1000);
            const list = await fetchTasks();
            current = list.find((item) => String(item.taskId) === tid) || {};
            if (current.taskStage === 'DONE') break;
          }
          if (current.taskStage === 'DONE') {
            lines.push(`[任务] ${name} 完成（+${add} 抽奖机会）`);
          } else {
            failed = true;
            lines.push(`[任务] ${name} 未生效`);
          }
        } catch (error) {
          failed = true;
          lines.push(`[任务] ${name} 失败: ${errorMessage(error)}`);
        }
      } else {
        lines.push(`→ [任务] ${name}（+${add} 次，正式运行将自动完成）`);
      }
    } else {
      lines.push(`· [任务] ${name}（${taskType || '未知类型'}）需真实操作，跳过`);
    }
    if (execute) await ctx.runtime.sleep((0.3 + Math.random() * 0.3) * 1000);
  }
  return { lines, failed };
}

export async function liaoningDraw(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
): Promise<string> {
  const log = ctx.logger.child('liaoning');
  const options = { headers: apiHeaders(referer), timeoutMs: 30000 };
  const draw = async () => activityResponse(
    await client.get(`${BASE}/qwhdhub/lottery/lotterySafely`, options), '辽宁活动抽奖',
  );
  let body = await draw();
  if (body.code === 'DO_TASK') {
    if (!isRecord(body.data)) throw new Error('辽宁活动任务信息不完整');
    const task = body.data;
    const taskType = String(task.type || '');
    const taskUrl = String(task.url || '');
    if (taskType === 'share_view' || taskType.includes('share')) {
      const hour = cnDateParts(ctx.runtime.now()).hour;
      const tip =
        hour < 8 ? '（服务端按 UTC 计天，北京时间 8 点后刷新每日机会）' : '';
      return `[抽奖] 免费机会已用完；剩余任务为邀请类（需真实好友），跳过${tip}`;
    }
    if (!['hvb', 'browse'].includes(taskType)) {
      return '[抽奖] 免费机会已用完，其他任务需手动完成';
    }
    if (!taskUrl.startsWith('/qwhdhub/') || !parseUrl(`${BASE}${taskUrl}`).pathname.startsWith('/qwhdhub/')) {
      throw new Error('辽宁活动任务地址无效，已停止抽奖');
    }
    log.info(`[任务] DO_TASK ${task.name}（${taskType}），尝试完成`);
    if (taskType === 'hvb') {
      const result = await client.post(`${BASE}${taskUrl}`, { ...options, json: {} });
      result.raiseForStatus();
      if (result.body.trim()) ensureActivitySuccess(activityResponse(result, '活动任务'), '活动任务');
    } else {
      const result = await client.get(`${BASE}${taskUrl}`, options);
      result.raiseForStatus();
    }
    await ctx.runtime.sleep(1000);
    body = await draw();
  }
  if (body.code === 'NOT_WON') return '[抽奖] 未中奖';
  ensureActivitySuccess(body, '辽宁活动抽奖');
  const detail = isRecord(body.data) ? body.data : {};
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
    if (!isPhone(cfg.phone)) {
      const message = '缺少合法手机号';
      log.error(message);
      return { rc: 1, summary: message, lines: [message] };
    }
    const lnCfg = liaoningConfig(cfg);
    const lines: string[] = [];
    let failed = false;
    try {
      this.ctx.jwt.seed(lnCfg);
      const exchanged = await exchangeSession(this.ctx, lnCfg, LN_ACT_URL);
      log.info('会话建立成功');
      const tasks = await liaoningTasks(
        this.ctx,
        exchanged.client,
        exchanged.referer,
        !dryRun,
      );
      lines.push(...tasks.lines);
      failed = tasks.failed;
      if (dryRun) lines.push('[dry-run] 未抽奖');
      else if (!failed) lines.push(await liaoningDraw(this.ctx, exchanged.client, exchanged.referer));
    } catch (error) {
      failed = true;
      lines.push(`辽宁活动执行失败: ${errorMessage(error)}`);
    }
    const summary = lines.join('\n');
    if (failed) log.error(summary);
    else log.info(summary);
    if (!dryRun) await notify(this.ctx, lnCfg, '辽宁充值领券', `${summary}\n手机尾号 ${lnCfg.tail()}`);
    return { rc: failed ? 1 : 0, summary, lines, data: { dry_run: dryRun } };
  }
}
