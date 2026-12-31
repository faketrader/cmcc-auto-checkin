import { CheckinConfig } from '../core/config';
import { errorMessage } from '../core/errors';
import { asNumber } from '../core/format';
import type { HttpClient } from '../core/http';
import { isRecord, type JsonObject, type OperationResult } from '../core/types';
import {
  activityTimestampMs,
  cnWallTimeMs,
  cnWeekday,
  cnWeekdayChinese,
  formatCnDateTime,
  sleepCountdown,
  validateSeckillTiming,
  type SeckillTiming,
} from '../core/time';
import { appendQuery } from '../core/url';
import { activityId, activityList, activityResponse, isActivityRejection } from './activity-response';
import type { ServiceContext } from './context';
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

class WedApiError extends Error {
  constructor(path: string, readonly code: string, msg: string) {
    super(`${path} 失败: ${code} ${msg}`.trim());
  }
}

async function wedData(
  client: HttpClient,
  referer: string,
  path: string,
  payload?: JsonObject,
): Promise<unknown> {
  const response = await client.post(`${API_WED}/${path}`, {
    json: payload || {},
    headers: apiHeaders(referer),
    timeoutMs: 30000,
  });
  const resp = activityResponse(response, path);
  if (typeof resp.code !== 'string' && typeof resp.code !== 'number') {
    throw new Error(`${path} 响应缺少有效状态码`);
  }
  if (String(resp.code) !== '0') {
    throw new WedApiError(path, String(resp.code), String(resp.msg ?? ''));
  }
  return resp.data;
}

export async function wedApi(
  client: HttpClient,
  referer: string,
  path: string,
  payload?: JsonObject,
): Promise<JsonObject> {
  const data = await wedData(client, referer, path, payload) ?? {};
  if (!isRecord(data)) throw new Error(`${path} 响应数据格式异常`);
  return data;
}

async function taskList(client: HttpClient, referer: string): Promise<JsonObject[]> {
  const data = await wedData(client, referer, 'taskList');
  return activityList(data ?? [], '周三充值日任务');
}

export function puzzleComplete(pieces: JsonObject | undefined): boolean {
  if (!isRecord(pieces)) return false;
  const counts = Object.values(pieces);
  return counts.length > 0 && counts.every((value) => {
    const text = String(value ?? '');
    return /^\d+$/.test(text) && Number(text) >= 1;
  });
}

type PuzzleState = { pictureList: Record<string, JsonObject> };

export function puzzleLines(state: PuzzleState): string[] {
  const pictures = state.pictureList;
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
  const required = asNumber(task.requireTimes);
  const completed = asNumber(task.completedTimes);
  if (Number.isSafeInteger(required) && required > 0) {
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
    const done = String(task.status) === '2' || left === 0;
    const add = task.addDrawTimes ?? '?';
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
  if (!jump) return false;
  assertSafeUrl(jump, ['wx.10086.cn']);
  const entry = appendQuery(jump, { jtToken });
  let client: HttpClient | undefined;
  let referer = '';
  let lastError: unknown;
  for (const wait of [0, 3]) {
    if (wait) await ctx.runtime.sleep(wait * 1000);
    try {
      const exchanged = await exchangeSession(
        ctx,
        cfg.withActUrl(entry),
      );
      client = exchanged.client;
      referer = exchanged.referer;
      break;
    } catch (error) {
      if (ctx.loginDead.message || isActivityRejection(error)) throw error;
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
    const payload = activityResponse(response, 'getOneTaskInfo');
    if (payload.code != null && payload.code !== 'SUCCESS' && String(payload.code) !== '0') {
      throw new Error('获取周三任务凭证失败');
    }
    const detail = isRecord(payload.data) ? payload.data : {};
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
  if (activityResponse(finish, 'openFinish').code === 'SUCCESS') return true;
  current = await getToken();
  if (!current.token) return false;
  const scanTime = asNumber(current.data.scanTime || 5, Number.NaN);
  if (!Number.isSafeInteger(scanTime) || scanTime < 0 || (scanTime + 1) * 1000 > 0x7fffffff) {
    throw new Error('任务停留时长无效');
  }
  await ctx.runtime.sleep((scanTime + 1) * 1000);
  finish = await client.post(
    'https://wx.10086.cn/hlwyxhdhub/api/open/_pub/task/openFinish',
    { json: { cToken: current.token }, headers: apiHeaders(referer), timeoutMs: 30000 },
  );
  return activityResponse(finish, 'openFinish').code === 'SUCCESS';
}

export async function finishTasks(
  ctx: ServiceContext,
  cfg: CheckinConfig,
  client: HttpClient,
  referer: string,
  tasks: JsonObject[],
  lines: string[],
): Promise<boolean> {
  const log = ctx.logger.child('cmcc_wed');
  let ok = true;
  const todo = tasks.filter(
    (task) =>
      String(task.taskId ?? '').trim() &&
      !Object.prototype.hasOwnProperty.call(MANUAL_SKIP, String(task.taskId || '')) &&
      String(task.status) !== '2' &&
      quotaLeft(task) !== 0,
  );
  if (!todo.length) return true;
  const taskStatus = async (tid: string): Promise<JsonObject> => {
    const list = await taskList(client, referer);
    return list.find((task) => String(task.taskId) === tid) || {};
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
        if (!(error instanceof WedApiError) || error.code !== '160030') throw error;
      }
    }
    if (response === undefined) throw lastError;
    return response;
  };

  const submitted = new Set<string>();
  for (const task of todo) {
    const tid = activityId(task.taskId, '周三充值日任务');
    if (submitted.has(tid)) continue;
    submitted.add(tid);
    const title = task.title || tid;
    const jump = String(task.jumpUrl || '');
    const reportCompletion = (response: JsonObject): void => {
      const add = (isRecord(response.data) ? response.data.addDrawTimes : undefined) ?? response.addDrawTimes;
      lines.push(`[任务] ${title} 代做成功${add ? `，+${add} 次` : ''}`);
    };
    let done = false;
    try {
      reportCompletion(await finishOnce(tid));
      done = true;
    } catch (error) {
      if (isActivityRejection(error)) throw error;
      if (!(error instanceof WedApiError) || error.code === '160030') {
        ok = false;
        lines.push(`[任务] ${title} 上报失败，停止重复提交: ${errorMessage(error)}`);
        continue;
      }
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
        const payload = activityResponse(response, 'getJtToken');
        const jt = payload.code == null || String(payload.code) === '0' || payload.code === 'SUCCESS'
          ? payload.data : undefined;
        if (typeof jt === 'string' && jt) {
          handshakeOk = await openHandshakeWed(ctx, cfg, jump, jt);
          log.info(`[任务] jt 握手${handshakeOk ? '完成' : '未通过'}: ${title}`);
        }
      } catch (error) {
        if (isActivityRejection(error)) throw error;
        ok = false;
        lines.push(`[任务] ${title} jt 握手异常: ${errorMessage(error)}`);
        continue;
      }
      if (handshakeOk) {
        try {
          let current = await taskStatus(tid);
          if (String(current.status) !== '2') {
            await ctx.runtime.sleep(1000);
            current = await taskStatus(tid);
          }
          if (String(current.status) === '2') {
            lines.push(`[任务] ${title} 代做成功（+1 次）`);
            done = true;
          }
        } catch (error) {
          if (isActivityRejection(error)) throw error;
          ok = false;
          lines.push(`[任务] ${title} 状态复查失败: ${errorMessage(error)}`);
          continue;
        }
      }
    }

    if (!done) {
      try {
        if (jump) {
          try {
            assertSafeUrl(jump, ['wx.10086.cn']);
            const visit = await client.get(jump, { timeoutMs: 30000, allowRedirects: false });
            visit.raiseForStatus();
          } catch (error) {
            if (isActivityRejection(error)) throw error;
            // Continue to the final submit attempt.
          }
        }
        reportCompletion(await finishOnce(tid));
        done = true;
      } catch (error) {
        if (isActivityRejection(error)) throw error;
        lines.push(`[任务] ${title} 上报失败: ${errorMessage(error)}`);
      }
    }
    if (!done) {
      ok = false;
      await ctx.runtime.sleep((1 + Math.random()) * 1000);
    }
  }
  return ok;
}

export async function receiveReady(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  state: PuzzleState,
  lines: string[],
): Promise<boolean> {
  const pictures = state.pictureList;
  let ok = true;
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
      resp = activityResponse(response, '领取话费券');
    } catch (error) {
      if (isActivityRejection(error)) throw error;
      ok = false;
      lines.push(`[领取] ${label} 领取失败: ${errorMessage(error)}`);
      continue;
    }
    const msg = String(resp.msg || '');
    if (String(resp.code) === '0') {
      const prizes = activityList(isRecord(resp.data) ? resp.data.actPrizes ?? [] : [], '领取话费券');
      const names = prizes.map((item: JsonObject) => item.prizeName).filter(Boolean).join('、');
      const subtitles = prizes.map((item: JsonObject) => item.subTitle).filter(Boolean).join('、');
      lines.push(
        `[领取] ${label} 领取成功（${names || label}${subtitles ? `，${subtitles}` : ''}）`,
      );
    } else if (msg.includes('已领取')) {
      lines.push(`[领取] ${label} 已领取过`);
    } else {
      ok = false;
      lines.push(`[领取] ${label} 领取失败: ${msg || resp.code}`);
    }
    await ctx.runtime.sleep((1 + Math.random()) * 1000);
  }
  return ok;
}

async function pictureState(client: HttpClient, referer: string) {
  const data = await wedApi(client, referer, 'queryPictureActInfo');
  const drawTimes = asNumber(data.drawTimes, Number.NaN);
  const activeIndex = asNumber(data.activeIndex ?? 1, Number.NaN);
  if (!Number.isSafeInteger(drawTimes) || drawTimes < 0 ||
      !Number.isSafeInteger(activeIndex) || activeIndex < 1) {
    throw new Error('拼图次数或档位格式异常');
  }
  const pictures = data.pictureList ?? {};
  if (!isRecord(pictures)) throw new Error('拼图碎片数据格式异常');
  const pictureList: Record<string, Record<string, unknown>> = {};
  for (const [index, pieces] of Object.entries(pictures)) {
    if (!/^[1-9]\d*$/.test(index) || (pieces != null && !isRecord(pieces))) {
      throw new Error('拼图碎片数据格式异常');
    }
    pictureList[index] = pieces ?? {};
  }
  return { drawTimes, activeIndex, pictureList };
}

export async function drawAll(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  lines: string[],
  maxDraws = 30,
): Promise<boolean> {
  const log = ctx.logger.child('cmcc_wed');
  let ok = true;
  let total = 0;
  let previousTimes = Infinity;
  for (let draw = 0; draw < maxDraws; draw++) {
    const state = await pictureState(client, referer);
    const times = state.drawTimes;
    if (times <= 0) break;
    const active = state.activeIndex;
    const pieces = state.pictureList[String(active)];
    if (puzzleComplete(pieces)) {
      lines.push(`[抽奖] 拼图${active}已集齐但还剩 ${times} 次，暂存不用（解锁机制待观察）`);
      break;
    }
    if (times >= previousTimes) {
      ok = false;
      lines.push('[抽奖] 剩余次数未减少，停止重复抽奖');
      break;
    }
    previousTimes = times;
    const response = await client.post(`${API_WED}/drawPicture`, {
      json: { round: `dp${active}` },
      headers: apiHeaders(referer),
      timeoutMs: 30000,
    });
    const resp = activityResponse(response, '抽拼图');
    if (String(resp.code) !== '0') {
      ok = false;
      lines.push(`[抽奖] 停止: ${resp.code} ${resp.msg || ''}`);
      break;
    }
    const prize = isRecord(resp.data) && isRecord(resp.data.prize) ? resp.data.prize : {};
    total++;
    log.info(`[抽奖] dp${active} 第${total}抽 → ${prize.prizeId}`);
    await ctx.runtime.sleep((1 + Math.random()) * 1000);
  }
  lines.push(`[抽奖] 本次共抽 ${total} 次`);
  return ok;
}

export interface SeckillOptions extends SeckillTiming {
  dryRun?: boolean;
  force?: boolean;
}

export async function serverTime(
  client: HttpClient,
  referer: string,
): Promise<{ nowSeconds: number; info: JsonObject }> {
  const detail = await wedApi(client, referer, 'queryDrawPrizeInfo');
  const currentTime = activityTimestampMs(detail.currentTime);
  if (currentTime === undefined) throw new RangeError('服务器未返回有效的 currentTime 毫秒时间戳');
  return { nowSeconds: currentTime / 1000, info: detail };
}

function scheduledHours(hours: unknown): number[] {
  if (!Array.isArray(hours)) throw new Error('场次列表格式异常');
  const result = new Set<number>();
  for (const value of hours) {
    const hour = asNumber(value, Number.NaN);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error('场次时间超出有效范围');
    result.add(hour);
  }
  return Array.from(result).sort((a, b) => a - b);
}

export async function seckillRun(
  ctx: ServiceContext,
  cfg: CheckinConfig,
  options: SeckillOptions = {},
): Promise<OperationResult> {
  const log = ctx.logger.child('cmcc_wed');
  const at = validateSeckillTiming(options);
  const lead = options.lead ?? 0.4;
  const interval = options.interval ?? 0.35;
  const maxAttempts = options.maxAttempts ?? 120;
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);

  const activityConfig = cfg.withActUrl(WED_ACT_URL);
  let { client, referer } = await exchangeSession(ctx, activityConfig);
  const freshSession = async (): Promise<void> => {
    ({ client, referer } = await exchangeSession(ctx, activityConfig));
  };

  let { nowSeconds: nowServer } = await serverTime(client, referer);
  const offsetSeconds = nowServer - ctx.runtime.now();
  const skewMs = offsetSeconds * 1000;
  const recResponse = await client.get(`${API_WED}/_pub/rec_login`, { timeoutMs: 15000 });
  const schedule = activityResponse(recResponse, '场次查询');
  if (schedule.code != null && String(schedule.code) !== '0' && schedule.code !== 'SUCCESS') {
    throw new Error(`场次查询失败: ${schedule.code} ${schedule.msg ?? ''}`);
  }
  const rec = schedule.data ?? {};
  if (!isRecord(rec)) throw new Error('场次查询响应格式异常');
  const configuredHours = scheduledHours(rec.seckillTime ?? []);
  const hours = configuredHours.length ? configuredHours : [8];
  const sessionNote = configuredHours.length ? '服务端下发' : '服务端未下发，按 App 显示取 08:00';
  const infos = activityList(rec.Seckillnfos ?? [], '秒杀奖品');
  const lines: string[] = [
    `服务器时间 ${formatCnDateTime(nowServer)}，本机时钟偏移 ${skewMs >= 0 ? '+' : ''}${Math.round(skewMs)}ms`,
  ];
  const result = (rc: 0 | 1): OperationResult => ({ rc, lines, summary: lines.join('\n') });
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
    targetSeconds = cnWallTimeMs(nowServer, at.hour, at.minute, at.second) / 1000;
    source = `--at ${options.at}`;
  } else {
    const first = hours.find(
      (hour) => cnWallTimeMs(nowServer, hour, 0, 0) / 1000 >= nowServer,
    );
    if (first === undefined) {
      lines.push('今日场次已全部结束，明日再跑（或 --at 指定场次）');
      return result(0);
    }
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
        `${cnWeekdayChinese(targetSeconds)}，非周三；确认活动改期请传 force=true 强制等待`,
    );
    return result(0);
  }
  const away = Math.trunc(targetSeconds - nowServer);
  lines.push(
    `选定目标：${formatCnDateTime(targetSeconds)}（${source}，周${cnWeekdayChinese(targetSeconds)}），` +
      `距开始 ${away} 秒；提前 ${lead}s 开火，间隔 ${interval}s，预算 ${maxAttempts} 发`,
  );
  for (const line of lines) log.info(line);
  if (dryRun) {
    lines.push('[dry-run] 不发抢购请求');
    return result(0);
  }

  // rec_login can itself take several seconds. Use the skew measured when we
  // read the server clock, not the instant the schedule finished loading.
  let deadlineLocal = targetSeconds - lead - offsetSeconds;
  let refreshed = false;
  let retriedClock = false;
  while (true) {
    const remain = deadlineLocal - ctx.runtime.now();
    if (retriedClock && remain <= 150) throw new Error('未能重新校准服务器时间，已停止等待');
    if (remain <= 0) break;
    if (refreshed && remain > 30) {
      await sleepCountdown(ctx.runtime, Math.min(remain - 30, 20) * 1000);
      continue;
    }
    if (remain > 150) {
      const waitMs = Math.min(30000, Math.ceil((remain - 150) * 1000));
      await sleepCountdown(ctx.runtime, waitMs);
      if (waitMs < 1000 && !retriedClock) continue;
      let current: number;
      try {
        current = (await serverTime(client, referer)).nowSeconds;
      } catch (error) {
        if (error instanceof RangeError || isActivityRejection(error) || retriedClock ||
            deadlineLocal - ctx.runtime.now() <= 150) throw error;
        await freshSession();
        retriedClock = true;
        continue;
      }
      if (current <= nowServer) throw new Error('服务器时间未向前推进，已停止等待');
      retriedClock = false;
      nowServer = current;
      deadlineLocal = ctx.runtime.now() + (targetSeconds - lead - nowServer);
      continue;
    }
    if (!refreshed && remain > 30) {
      await freshSession();
      refreshed = true;
      continue;
    }
    await sleepCountdown(ctx.runtime, Math.min(0.2, remain) * 1000);
  }

  let fired = 0;
  let won = false;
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
      resp = activityResponse(response, '秒杀');
    } catch (error) {
      lines.push(`[秒杀] 请求未取得有效结果，停止重试: ${errorMessage(error)}`);
      break;
    }
    if ((typeof resp.code !== 'string' && typeof resp.code !== 'number') || !String(resp.code).trim()) {
      lines.push('[秒杀] 抢购响应缺少状态码，停止重试');
      break;
    }
    const code = String(resp.code);
    const msg = String(resp.msg || '');
    log.info(`[秒杀] 第${attempt}发: ${code} ${msg}`);
    if (code === SEK_SUCCESS_CODE) {
      const prizes = activityList(isRecord(resp.data) ? resp.data.actPrizes ?? [] : [], '秒杀奖品');
      if (!prizes.length) {
        lines.push('[秒杀] 未返回中奖信息，停止重试');
        break;
      }
      for (const prize of prizes) {
        lines.push(
          `[秒杀] 抢中: ${prize.prizeName || prize.shortName || ''}` +
            `${prize.subTitle ? `（${prize.subTitle}）` : ''}`,
        );
      }
      won = true;
      break;
    }
    const last = `${code} ${msg}`;
    if (SEK_STOP_CODES.has(code)) {
      lines.push(`[秒杀] 停止: ${last}`);
      break;
    }
    if (attempt === maxAttempts) {
      lines.push(`[秒杀] ${maxAttempts} 发打完未中，最后响应: ${last}`);
      break;
    }
    const remain = interval - (ctx.runtime.now() - started);
    if (remain > 0) await ctx.runtime.sleep(remain * 1000);
  }
  lines.push(`[秒杀] 共尝试 ${fired} 发`);
  return result(won ? 0 : 1);
}

export class WedService {
  constructor(private readonly ctx: ServiceContext) {}

  async run(cfg: CheckinConfig, dryRun: boolean): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_wed');
    const exchanged = await exchangeSession(this.ctx, cfg.withActUrl(WED_ACT_URL));
    const { client, referer } = exchanged;
    // This records a visit and may complete the login task.
    if (!dryRun) await wedData(client, referer, 'queryActivityInfo');
    const state = await pictureState(client, referer);
    const tasks = await taskList(client, referer);
    const lines: string[] = [];
    const active = state.activeIndex;
    const tier = TIER_NAMES[`dp${active}`] || `dp${active}`;
    lines.push(`剩余抽奖次数: ${state.drawTimes}，当前拼图: ${tier}（拼图${active}）`);
    lines.push(...puzzleLines(state));
    lines.push(...taskLines(tasks));
    const tasksOk = dryRun || await finishTasks(this.ctx, cfg, client, referer, tasks, lines);
    const drawsOk = dryRun || await drawAll(this.ctx, client, referer, lines);
    const finalState = dryRun ? state : await pictureState(client, referer);
    lines.push(`终态: 剩余 ${finalState.drawTimes} 次`);
    lines.push(...puzzleLines(finalState));
    const pictures = finalState.pictureList;
    let rewardsOk = true;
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
      rewardsOk = await receiveReady(this.ctx, client, referer, finalState, lines);
    }
    if (dryRun) lines.push('[dry-run] 未做任务、未抽奖');
    const summary = lines.join('\n');
    log.info(summary);
    return {
      rc: tasksOk && drawsOk && rewardsOk ? 0 : 1,
      summary, lines, data: { active: finalState.activeIndex, dry_run: dryRun },
    };
  }

  async runSeckill(cfg: CheckinConfig, options: SeckillOptions = {}): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_wed');
    const result = await seckillRun(this.ctx, cfg, options);
    log.info(result.summary);
    return result;
  }
}
