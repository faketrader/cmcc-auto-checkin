import { CheckinConfig } from '../core/config';
import { errorMessage } from '../core/errors';
import { asInt, asNumber } from '../core/format';
import type { HttpClient } from '../core/http';
import type { JsonObject, OperationResult } from '../core/types';
import {
  cnWallTimeMs,
  cnWeekday,
  formatCnDateTime,
} from '../core/time';
import { parseUrl } from '../core/url';
import type { ServiceContext } from './context';
import { parseAtTime } from './seckill';
import { BASE, apiHeaders, assertSafeUrl, exchangeSession } from './cmcc';

export const WED_ACT_URL =
  'https://wx.10086.cn/hlwyxhdhub/act-wedrecharge/1024101716' +
  '?pageId=1849008675699650560&channelId=P00000093619';
export const API_WED = `${BASE}/hlwyxhdhub/api/wedrecharge`;

export const TIER_NAMES: Record<string, string> = {
  dp1: '95折话费券',
  dp2: '9折话费券',
  dp3: '8折话费券',
};
export const PUZZLE_RECEIVE: Record<number, string> = {
  1: 'r6',
  2: 'r5',
  3: 'r4',
};
export const RECEIVE_LABELS: Record<string, string> = {
  r6: '95折话费券',
  r5: '9折话费券',
  r4: '8折话费券',
};
export const MANUAL_SKIP: Record<string, string> = {
  yqyh: '需邀请真实用户登录助力',
  czhf: '需真实充值满10元（涉及消费，不做自动化）',
  llym: '需在 App 内真实浏览签到页（每日1次/月4次，点一下即可）',
  dlhd: '进页自动完成',
};
export const SEK_STOP_CODES = new Set(['160002']);
export const SEK_SUCCESS_CODE = '0';

export async function wedApi(
  client: HttpClient,
  referer: string,
  path: string,
  payload?: JsonObject,
): Promise<JsonObject> {
  const response = await client.post(`${API_WED}/${path}`, {
    json: payload || {},
    headers: apiHeaders(referer),
    timeoutMs: 30000,
  });
  response.raiseForStatus();
  const resp = response.json<JsonObject>();
  if (resp.code !== '0') {
    throw new Error(`${path} 失败: ${resp.code} ${resp.msg || ''}`);
  }
  return (resp.data || {}) as JsonObject;
}

export function puzzleComplete(pieces: JsonObject | undefined): boolean {
  if (!pieces || !Object.keys(pieces).length) return false;
  return Object.keys(pieces).every((key) => {
    const text = String(pieces[key] ?? '');
    return /^\d+$/.test(text) && Number(text) >= 1;
  });
}

export function puzzleLines(state: JsonObject): string[] {
  const pictures = state.pictureList || {};
  const lines: string[] = [];
  for (const index of Object.keys(pictures).sort((a, b) => Number(a) - Number(b))) {
    const pieces = pictures[index] || {};
    const held = Object.keys(pieces)
      .filter((key) => /^\d+$/.test(String(pieces[key])) && Number(pieces[key]) >= 1)
      .map((key) => Number(pieces[key]));
    const have = held.length;
    const total = Object.keys(pieces).length;
    const dup = held.reduce((sum, count) => sum + Math.max(0, count - 1), 0);
    const tier = TIER_NAMES[`dp${index}`] || `dp${index}`;
    let mark = total > 0 && have === total ? ' ✓已集齐' : '';
    if (dup) mark += `（重复抽到x${dup}）`;
    lines.push(`拼图${index}（${tier}）碎片 ${have}/${total}${mark}`);
  }
  return lines;
}

export function quotaLeft(task: JsonObject): number | null {
  const required = task.requireTimes;
  const completed = Number(task.completedTimes || 0);
  if (typeof required === 'number' && required > 0) {
    return Math.max(0, required - completed);
  }
  return null;
}

export function taskLines(tasks: JsonObject[]): string[] {
  const lines: string[] = [];
  const sorted = [...tasks].sort(
    (a, b) => asNumber(a.order ?? 99, 99) - asNumber(b.order ?? 99, 99),
  );
  for (const task of sorted) {
    const tid = String(task.taskId || '');
    const title = task.title || tid;
    const left = quotaLeft(task);
    const done = task.status === 2 || left === 0;
    const add = task.addDrawTimes;
    const quota =
      left !== null
        ? `，月度${task.completedTimes || 0}/${task.requireTimes}`
        : '';
    if (done) {
      lines.push(`✓ ${title}（+${add}次${quota}，${task.buttontxt || '已完成'}）`);
    } else if (Object.prototype.hasOwnProperty.call(MANUAL_SKIP, tid)) {
      lines.push(`· ${title}（+${add}次${quota}，${MANUAL_SKIP[tid]}）`);
    } else {
      lines.push(`→ ${title}（+${add}次${quota}，脚本代做）`);
    }
  }
  return lines;
}

export async function openHandshakeWed(
  ctx: ServiceContext,
  cfg: CheckinConfig,
  jump: string,
  jtToken: string,
): Promise<boolean> {
  const log = ctx.logger.child('cmcc_wed');
  const separator = jump.includes('?') ? '&' : '?';
  let client: HttpClient | undefined;
  let referer = '';
  let lastError: unknown;
  for (const wait of [0, 3]) {
    if (wait) await ctx.runtime.sleep(wait * 1000);
    try {
      const exchanged = await exchangeSession(
        ctx,
        cfg.withActUrl(`${jump}${separator}jtToken=${jtToken}`),
      );
      client = exchanged.client;
      referer = exchanged.referer;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!client) {
    log.warn(`[任务] 目标页会话换票失败: ${errorMessage(lastError)}`);
    return false;
  }
  const getToken = async (): Promise<{ token: string; data: JsonObject }> => {
    const response = await client.post(
      'https://wx.10086.cn/hlwyxhdhub/api/open/_pub/task/getOneTaskInfo',
      { json: { jtToken }, headers: apiHeaders(referer), timeoutMs: 30000 },
    );
    const detail = response.json<JsonObject>().data || {};
    return { token: String(detail.cToken || ''), data: detail };
  };
  let current = await getToken();
  if (!current.token) {
    log.info('[任务] getOneTaskInfo 未取得 cToken');
    return false;
  }
  let finish = await client.post(
    'https://wx.10086.cn/hlwyxhdhub/api/open/_pub/task/openFinish',
    { json: { cToken: current.token }, headers: apiHeaders(referer), timeoutMs: 30000 },
  );
  if (finish.json<JsonObject>().code === 'SUCCESS') return true;
  current = await getToken();
  if (!current.token) return false;
  await ctx.runtime.sleep((asInt(current.data.scanTime || 5) + 1) * 1000);
  finish = await client.post(
    'https://wx.10086.cn/hlwyxhdhub/api/open/_pub/task/openFinish',
    { json: { cToken: current.token }, headers: apiHeaders(referer), timeoutMs: 30000 },
  );
  return finish.json<JsonObject>().code === 'SUCCESS';
}

export async function finishTasks(
  ctx: ServiceContext,
  cfg: CheckinConfig,
  client: HttpClient,
  referer: string,
  tasks: JsonObject[],
  lines: string[],
): Promise<void> {
  const log = ctx.logger.child('cmcc_wed');
  const todo = tasks.filter(
    (task) =>
      !Object.prototype.hasOwnProperty.call(MANUAL_SKIP, String(task.taskId || '')) &&
      task.status !== 2 &&
      quotaLeft(task) !== 0,
  );
  if (!todo.length) return;
  const taskStatus = async (tid: string): Promise<JsonObject> => {
    const list = await wedApi(client, referer, 'taskList');
    return (Array.isArray(list) ? list : []).find((task) => task.taskId === tid) || {};
  };
  const finishOnce = async (tid: string): Promise<JsonObject> => {
    let response: JsonObject | undefined;
    let lastError: unknown;
    for (const wait of [0, 3, 8]) {
      if (wait) await ctx.runtime.sleep(wait * 1000);
      try {
        response = await wedApi(client, referer, 'finishTask', { taskId: tid });
        break;
      } catch (error) {
        lastError = error;
        if (!errorMessage(error).includes('160030')) throw error;
      }
    }
    if (response === undefined) throw lastError;
    return response;
  };

  for (const task of todo) {
    const tid = String(task.taskId || '');
    const title = task.title || tid;
    const jump = String(task.jumpUrl || '');
    let done = false;
    try {
      const response = await finishOnce(tid);
      const add = (response.data as JsonObject | undefined)?.addDrawTimes ?? response.addDrawTimes;
      lines.push(`[任务] ${title} 代做成功${add ? `，+${add} 次` : ''}`);
      done = true;
    } catch (error) {
      log.info(`[任务] ${title} 直接上报未过（${errorMessage(error)}），改走 jt 握手`);
    }

    if (!done) {
      let handshakeOk = false;
      try {
        const response = await client.post(`${API_WED}/getJtToken`, {
          json: { taskId: tid },
          headers: apiHeaders(referer),
          timeoutMs: 30000,
        });
        const jt = response.json<JsonObject>().data;
        if (typeof jt === 'string' && jt) {
          handshakeOk = await openHandshakeWed(ctx, cfg, jump, jt);
          log.info(`[任务] jt 握手${handshakeOk ? '完成' : '未通过'}: ${title}`);
        }
      } catch (error) {
        log.warn(`[任务] ${title} jt 握手异常: ${errorMessage(error)}`);
      }
      if (handshakeOk) {
        try {
          let current = await taskStatus(tid);
          if (current.status !== 2) {
            await ctx.runtime.sleep(1000);
            current = await taskStatus(tid);
          }
          if (current.status === 2) {
            lines.push(`[任务] ${title} 代做成功（+1 次）`);
            done = true;
          }
        } catch {
          // Status refresh is best-effort after a successful handshake.
        }
      }
    }

    if (!done) {
      try {
        if (jump && parseUrl(jump).hostname === 'wx.10086.cn') {
          try {
            assertSafeUrl(jump, ['wx.10086.cn']);
            await client.get(jump, { timeoutMs: 30000 });
          } catch {
            // Continue to the final submit attempt.
          }
        }
        const response = await finishOnce(tid);
        const add = (response.data as JsonObject | undefined)?.addDrawTimes ?? response.addDrawTimes;
        lines.push(`[任务] ${title} 代做成功${add ? `，+${add} 次` : ''}`);
        done = true;
      } catch (error) {
        lines.push(`[任务] ${title} 上报失败: ${errorMessage(error)}`);
      }
    }
    if (!done) await ctx.runtime.sleep((1 + Math.random()) * 1000);
  }
}

export async function receiveReady(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  state: JsonObject,
  lines: string[],
): Promise<void> {
  const pictures = state.pictureList || {};
  const indices = Object.keys(pictures).sort((a, b) => Number(a) - Number(b));
  for (const indexText of indices) {
    if (!puzzleComplete(pictures[indexText] || {})) continue;
    const round = PUZZLE_RECEIVE[Number(indexText)];
    if (!round) continue;
    const label = RECEIVE_LABELS[round] || round;
    const response = await client.post(`${API_WED}/receiveNew`, {
      json: { round },
      headers: apiHeaders(referer),
      timeoutMs: 30000,
    });
    let resp: JsonObject;
    try {
      resp = response.json<JsonObject>();
    } catch {
      lines.push(`[领取] ${label} 领取失败: 响应异常`);
      continue;
    }
    const msg = String(resp.msg || '');
    if (resp.code === '0') {
      const prizes = Array.isArray(resp.data?.actPrizes) ? resp.data.actPrizes : [];
      const names = prizes.map((item: JsonObject) => item.prizeName).filter(Boolean).join('、');
      const subtitles = prizes.map((item: JsonObject) => item.subTitle).filter(Boolean).join('、');
      lines.push(
        `[领取] ${label} 领取成功（${names || label}${subtitles ? `，${subtitles}` : ''}）`,
      );
    } else if (msg.includes('已领取')) {
      lines.push(`[领取] ${label} 已领取过`);
    } else {
      lines.push(`[领取] ${label} 领取失败: ${msg || resp.code}`);
    }
    await ctx.runtime.sleep((1 + Math.random()) * 1000);
  }
}

export async function drawAll(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  lines: string[],
  maxDraws = 30,
): Promise<void> {
  const log = ctx.logger.child('cmcc_wed');
  let total = 0;
  for (let draw = 0; draw < maxDraws; draw++) {
    const state = await wedApi(client, referer, 'queryPictureActInfo');
    const times = asInt(state.drawTimes || 0);
    if (times <= 0) break;
    const active = asInt(state.activeIndex || 1);
    const pieces = state.pictureList?.[String(active)] || {};
    if (puzzleComplete(pieces)) {
      lines.push(`[抽奖] 拼图${active}已集齐但还剩 ${times} 次，暂存不用（解锁机制待观察）`);
      break;
    }
    const response = await client.post(`${API_WED}/drawPicture`, {
      json: { round: `dp${active}` },
      headers: apiHeaders(referer),
      timeoutMs: 30000,
    });
    const resp = response.json<JsonObject>();
    if (resp.code !== '0') {
      lines.push(`[抽奖] 停止: ${resp.code} ${resp.msg || ''}`);
      break;
    }
    const prize = resp.data?.prize || {};
    total++;
    log.info(`[抽奖] dp${active} 第${total}抽 → ${prize.prizeId}`);
    await ctx.runtime.sleep((1 + Math.random()) * 1000);
  }
  lines.push(`[抽奖] 本次共抽 ${total} 次`);
}

export interface SeckillOptions {
  at?: string | null;
  lead?: number;
  interval?: number;
  maxAttempts?: number;
  dryRun?: boolean;
  force?: boolean;
}

export async function serverTime(
  client: HttpClient,
  referer: string,
): Promise<{ nowSeconds: number; info: JsonObject }> {
  const detail = await wedApi(client, referer, 'queryDrawPrizeInfo');
  return { nowSeconds: asNumber(detail.currentTime) / 1000, info: detail };
}

export async function seckillRun(
  ctx: ServiceContext,
  cfg: CheckinConfig,
  options: SeckillOptions = {},
): Promise<string[]> {
  const log = ctx.logger.child('cmcc_wed');
  const at = options.at || '';
  const lead = options.lead ?? 0.4;
  const interval = options.interval ?? 0.35;
  const maxAttempts = options.maxAttempts ?? 120;
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);

  let exchanged = await exchangeSession(ctx, cfg.withActUrl(WED_ACT_URL));
  let client = exchanged.client;
  let referer = exchanged.referer;
  const freshSession = async (): Promise<void> => {
    exchanged = await exchangeSession(ctx, cfg.withActUrl(WED_ACT_URL));
    client = exchanged.client;
    referer = exchanged.referer;
  };

  let { nowSeconds: nowServer } = await serverTime(client, referer);
  const skewMs = (nowServer - ctx.runtime.now()) * 1000;
  let rec: JsonObject = {};
  try {
    const recResponse = await client.get(`${API_WED}/_pub/rec_login`, { timeoutMs: 15000 });
    rec = recResponse.json<JsonObject>().data || {};
  } catch {
    rec = {};
  }
  let hours: number[];
  let sessionNote: string;
  if (Array.isArray(rec.seckillTime) && rec.seckillTime.length) {
    hours = (rec.seckillTime as unknown[]).map((item) => asInt(item));
    sessionNote = '服务端下发';
  } else {
    hours = [8];
    sessionNote = '服务端未下发，按 App 显示取 08:00';
  }
  const infos: JsonObject[] = Array.isArray(rec.Seckillnfos) ? rec.Seckillnfos : [];
  const lines: string[] = [
    `服务器时间 ${formatCnDateTime(nowServer)}，本机时钟偏移 ${skewMs >= 0 ? '+' : ''}${Math.round(skewMs)}ms`,
  ];
  const sessionLines = hours.map((hour) => {
    const ts = cnWallTimeMs(nowServer, hour, 0, 0) / 1000;
    return `  ${String(hour).padStart(2, '0')}:00${ts < nowServer ? '（已过）' : ''}`;
  });
  lines.push(`共 ${hours.length} 个场次（${sessionNote}）:\n${sessionLines.join('\n')}`);
  if (infos.length) {
    lines.push(
      `秒杀奖品: ${infos
        .map(
          (item) =>
            `${item.name || ''}${item.subTitle ? `（${item.subTitle}）` : ''}`,
        )
        .join('；')}`,
    );
  }

  let targetSeconds: number;
  let source: string;
  if (at) {
    const parsedAt = parseAtTime(at);
    targetSeconds =
      cnWallTimeMs(nowServer, parsedAt.hour, parsedAt.minute, parsedAt.second) / 1000;
    source = `--at ${at}`;
  } else {
    const future = hours.filter(
      (hour) => cnWallTimeMs(nowServer, hour, 0, 0) / 1000 >= nowServer,
    );
    if (!future.length) {
      lines.push('今日场次已全部结束，明日再跑（或 --at 指定场次）');
      return lines;
    }
    const first = future[0] as number;
    targetSeconds = cnWallTimeMs(nowServer, first, 0, 0) / 1000;
    source = `场次 ${String(first).padStart(2, '0')}:00`;
  }
  if (targetSeconds < nowServer - 3600) {
    targetSeconds += 86400;
    source += '+1天';
  }
  const targetWeekday = cnWeekday(targetSeconds);
  if (targetWeekday !== 3 && !force) {
    lines.push(
      `目标日 ${formatCnDateTime(targetSeconds).slice(5, 10)} 为周` +
        `${'一二三四五六日'[targetWeekday - 1]}，非周三；确认活动改期请传 force=true 强制等待`,
    );
    return lines;
  }
  const away = Math.trunc(targetSeconds - nowServer);
  lines.push(
    `选定目标：${formatCnDateTime(targetSeconds)}（${source}，周${'一二三四五六日'[targetWeekday - 1]}），` +
      `距开始 ${away} 秒；提前 ${lead}s 开火，间隔 ${interval}s，预算 ${maxAttempts} 发`,
  );
  for (const line of lines) log.info(line);
  if (dryRun) {
    lines.push('[dry-run] 不发抢购请求');
    return lines;
  }

  let deadlineLocal = ctx.runtime.now() + Math.max(0, targetSeconds - lead - nowServer);
  let refreshed = false;
  while (true) {
    const remain = deadlineLocal - ctx.runtime.now();
    if (remain <= 0) break;
    if (refreshed && remain > 30) {
      await ctx.runtime.sleep(Math.min(remain - 30, 20) * 1000);
      continue;
    }
    if (remain > 150) {
      await ctx.runtime.sleep(Math.min(30, remain - 150) * 1000);
      if (!refreshed) {
        try {
          nowServer = (await serverTime(client, referer)).nowSeconds;
          deadlineLocal =
            ctx.runtime.now() + Math.max(0, targetSeconds - lead - nowServer);
        } catch {
          await freshSession();
        }
      }
      continue;
    }
    if (!refreshed && remain > 30) {
      await freshSession();
      refreshed = true;
      continue;
    }
    await ctx.runtime.sleep(Math.min(0.2, remain) * 1000);
  }

  let last = '';
  let fired = 0;
  let finished = false;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    fired = attempt;
    const started = ctx.runtime.now();
    let resp: JsonObject;
    try {
      const response = await client.post(`${API_WED}/drawPrize`, {
        json: {},
        headers: apiHeaders(referer),
        timeoutMs: 10000,
      });
      resp = response.json<JsonObject>();
    } catch (error) {
      resp = { code: 'EXC', msg: errorMessage(error) };
    }
    const code = String(resp.code);
    const msg = String(resp.msg || '');
    log.info(`[秒杀] 第${attempt}发: ${code} ${msg}`);
    if (code === SEK_SUCCESS_CODE) {
      const prizes: JsonObject[] = Array.isArray(resp.data?.actPrizes)
        ? resp.data.actPrizes
        : [];
      for (const prize of prizes) {
        lines.push(
          `[秒杀] 抢中: ${prize.prizeName || prize.shortName || ''}` +
            `${prize.subTitle ? `（${prize.subTitle}）` : ''}`,
        );
      }
      finished = true;
      break;
    }
    last = `${code} ${msg}`;
    if (SEK_STOP_CODES.has(code)) {
      lines.push(`[秒杀] 停止: ${last}`);
      finished = true;
      break;
    }
    const remain = interval - (ctx.runtime.now() - started);
    if (remain > 0) await ctx.runtime.sleep(remain * 1000);
  }
  if (!finished) lines.push(`[秒杀] ${maxAttempts} 发打完未中，最后响应: ${last}`);
  lines.push(`[秒杀] 共尝试 ${fired} 发`);
  return lines;
}

export class WedService {
  constructor(private readonly ctx: ServiceContext) {}

  async run(cfg: CheckinConfig, dryRun: boolean): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_wed');
    const exchanged = await exchangeSession(this.ctx, cfg.withActUrl(WED_ACT_URL));
    const { client, referer } = exchanged;
    await wedApi(client, referer, 'queryActivityInfo');
    const state = await wedApi(client, referer, 'queryPictureActInfo');
    const taskData = await wedApi(client, referer, 'taskList');
    const tasks: JsonObject[] = Array.isArray(taskData) ? taskData : [];
    const lines: string[] = [];
    const active = asInt(state.activeIndex || 1);
    const tier = TIER_NAMES[`dp${active}`] || `dp${active}`;
    lines.push(`剩余抽奖次数: ${state.drawTimes}，当前拼图: ${tier}（拼图${active}）`);
    lines.push(...puzzleLines(state));
    lines.push(...taskLines(tasks));
    if (!dryRun) {
      await finishTasks(this.ctx, cfg, client, referer, tasks, lines);
      await drawAll(this.ctx, client, referer, lines);
    }
    const finalState = await wedApi(client, referer, 'queryPictureActInfo');
    lines.push(`终态: 剩余 ${finalState.drawTimes} 次`);
    lines.push(...puzzleLines(finalState));
    const pictures = finalState.pictureList || {};
    const completed = Object.keys(pictures)
      .filter((index) => puzzleComplete(pictures[index] || {}))
      .sort((a, b) => Number(a) - Number(b));
    if (completed.length && dryRun) {
      const tiers = completed
        .map((index) => {
          const round = PUZZLE_RECEIVE[Number(index)] || '?';
          return `拼图${index}（${RECEIVE_LABELS[round] || '?'}）`;
        })
        .join('、');
      lines.push(`[领取] ${tiers} 已集齐，正式运行将自动领取`);
    } else if (completed.length) {
      await receiveReady(this.ctx, client, referer, finalState, lines);
    }
    if (dryRun) lines.push('[dry-run] 未做任务、未抽奖');
    const summary = lines.join('\n');
    log.info(summary);
    return { rc: 0, summary, lines, data: { active, dry_run: dryRun } };
  }

  async runSeckill(cfg: CheckinConfig, options: SeckillOptions = {}): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_wed');
    const lines = await seckillRun(this.ctx, cfg, options);
    const summary = lines.join('\n');
    log.info(summary);
    return { rc: 0, summary, lines };
  }
}
