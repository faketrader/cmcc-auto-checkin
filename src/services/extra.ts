import type { CheckinConfig } from '../core/config';
import { errorMessage } from '../core/errors';
import { asInt, asNumber } from '../core/format';
import { HttpClient } from '../core/http';
import { cnDateParts } from '../core/time';
import { isRecord, type JsonObject, type OperationResult } from '../core/types';
import { appendQuery } from '../core/url';
import {
  activityData,
  activityFlag,
  activityId,
  activityList,
  activityResponse,
  ensureActivitySuccess,
  isActivityRejection,
} from './activity-response';
import type { ServiceContext } from './context';
import {
  BASE,
  USER_AGENT,
  apiHeaders,
  assertSafeUrl,
  exchangeSession,
} from './cmcc';

export const CMLIVE_BASE = 'https://v.cmcc-cs.cn/cmlive/api';
export const CMLIVE_SOURCE_ID = '017027';
export const VIDEO_REFERER =
  'https://v.cmcc-cs.cn/cmlive/live/feed?id=102518' +
  '&cmliveChannelId=203&belongChannelId=203&secondChannel=spr' +
  '&openSelfResearch=1&tagId=157&jtCode=1';

export interface ActDefinition {
  name: string;
  entry: string;
  sign?: {
    doMethod: 'GET' | 'POST';
    doPath: string;
    doBody?: JsonObject;
    queryMethod: 'GET' | 'POST';
    queryPath: string;
  };
  signed?: (data: JsonObject) => boolean | undefined;
  taskComponent?: string;
  video_day?: boolean;
  lottery?: {
    component: string;
    wallet_key: string;
    cost: number;
    count_key?: string | null;
    weekday?: number;
    start_hour?: number;
    label: string;
    stop_on_miss: boolean;
  };
}

export const ACTS: Record<string, ActDefinition> = {
  saturday: {
    name: '周六游戏中心',
    entry: `${BASE}/qwhdhub/diy-client/1126086939?A_C_CODE=pXMkQhEmZ7&channelId=P00000119581`,
    sign: {
      doMethod: 'POST',
      doPath: '/qwhdhub/api/diySaturdayGame/clockIn',
      doBody: {},
      queryMethod: 'POST',
      queryPath: '/qwhdhub/api/diySaturdayGame/getClockInStatus',
    },
    signed: (data) => String(data.message || '').includes('已签到') || activityFlag(data.signed),
    taskComponent: '50HQAg0-9YaSW4St7MDT',
    lottery: {
      component: '50HQAg0-9YaSW4St7MDT',
      wallet_key: 'remainGameVal',
      cost: 10,
      count_key: 'remain',
      weekday: 6,
      start_hour: 12,
      label: '游戏币',
      stop_on_miss: true,
    },
  },
  video: {
    name: '追剧领福利',
    entry: `${BASE}/qwhdhub/diy-client/1126082530?A_C_CODE=10hep1ZhkL&channelId=P00000119581`,
    sign: {
      doMethod: 'GET',
      doPath: '/qwhdhub/api/diyVideoDayRedesign/sign/doSign',
      queryMethod: 'GET',
      queryPath: '/qwhdhub/api/diyVideoDayRedesign/sign/querySignStatus',
    },
    signed: (data) => activityFlag(data.todaySignFlag),
    taskComponent: '4EC96l0-9btuobajC9Yu',
    video_day: true,
    lottery: {
      component: '4EC96l0-9btuobajC9Yu',
      wallet_key: 'remain',
      cost: 1,
      count_key: null,
      weekday: 7,
      label: '次数',
      stop_on_miss: false,
    },
  },
  game666: {
    name: '玩游戏抽话费（周任务）',
    entry: `${BASE}/qwhdhub/diy-client/1126090514?A_C_CODE=aEvxYYAV3C&channelId=P00000119581`,
    taskComponent: '7M6vIq0-TFMj5T-ZGjks',
  },
};

export const OPEN_TASK_ENTRY =
  `${BASE}/hlwyxhdhub/act-wedrecharge/1024101716` +
  '?pageId=1849008675699650560&channelId=P00000093619';

interface OpenSessionCache {
  client?: HttpClient;
  ref?: string;
}

export async function apiCall(
  client: HttpClient,
  referer: string,
  method: 'GET' | 'POST',
  path: string,
  body?: JsonObject,
): Promise<JsonObject> {
  const options = { headers: apiHeaders(referer), timeoutMs: 30000 };
  const response = method === 'GET'
    ? await client.get(`${BASE}${path}`, options)
    : await client.post(`${BASE}${path}`, { ...options, json: body ?? {} });
  return activityResponse(response, '拓展活动请求');
}

export async function runDiyTasks(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  component: string,
  dryRun: boolean,
): Promise<string> {
  const fetchTasks = async () => {
    const response = await apiCall(client, referer, 'GET', `/qwhdhub/diyTask/list/${component}`);
    ensureActivitySuccess(response, '任务清单获取');
    return activityList(response.data, '代币任务');
  };
  const tasks = await fetchTasks();
  const todo = new Set(tasks.filter((task) => task.taskStage === 'UNDO')
    .map((task) => activityId(task.taskId, '代币任务')));
  if (dryRun || !todo.size) return `代币任务 ${tasks.length} 个，待办 ${todo.size} 个`;
  let done = 0;
  for (const tid of todo) {
    const result = await apiCall(client, referer, 'POST', `/qwhdhub/diyTask/finish/${encodeURIComponent(tid)}`, {});
    const current = (await fetchTasks()).find((item) => String(item.taskId) === tid);
    if (current?.taskStage !== 'DONE') {
      ensureActivitySuccess(result, '完成代币任务');
      if (current) throw new Error('代币任务未生效');
    }
    done++;
    await ctx.runtime.sleep((1 + Math.random() * 1.5) * 1000);
  }
  return `代币任务 ${todo.size} 个待办，完成 ${done} 个`;
}

export async function runLottery(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  cfg: NonNullable<ActDefinition['lottery']>,
  dryRun: boolean,
): Promise<string> {
  const remain = await apiCall(
    client,
    referer,
    'POST',
    `/qwhdhub/diyLottery/period/remain/${cfg.component}`,
    {},
  );
  const data = activityData(remain, `抽奖[${cfg.label}] 余额查询`);
  const wallet = asNumber(data[cfg.wallet_key], Number.NaN);
  if (!Number.isFinite(wallet) || wallet < 0 || !(cfg.cost > 0)) throw new Error('抽奖余额或单次消耗无效');
  const limit = cfg.count_key ? data[cfg.count_key] : undefined;
  let count = Math.floor(wallet / cfg.cost);
  if (limit !== undefined && limit !== null) count = Math.min(count, asNumber(limit, Number.NaN));
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('可抽次数无效');
  const head = `抽奖[${cfg.label}] 余额 ${wallet}（${cfg.cost}/次）→ 可抽 ${count} 次`;
  if (dryRun || count <= 0) return head;

  const parts = cnDateParts(ctx.runtime.now());
  const weekday = parts.weekday === 0 ? 7 : parts.weekday;
  if (
    (cfg.weekday && weekday !== cfg.weekday) ||
    (cfg.start_hour && parts.hour < cfg.start_hour)
  ) {
    const window =
      `${cfg.weekday ? `周${cfg.weekday}` : ''}` +
      (cfg.start_hour ? ` ${cfg.start_hour}:00 起` : '');
    return `${head}；未到窗口（${window.trim()}），本次不消耗`;
  }

  const results: string[] = [];
  for (let i = 0; i < count; i++) {
    const response = await apiCall(
      client,
      referer,
      'GET',
      `/qwhdhub/diyLottery/lotterySafely/${cfg.component}`,
    );
    const won = Array.isArray(response.data) ? response.data[0] : undefined;
    if (response.code === 'SUCCESS' && isRecord(won) && typeof won.prizeName === 'string' && won.prizeName.trim()) {
      results.push(won.prizeName);
    } else if (response.code === 'SUCCESS' || response.code === 'NOT_WON') {
      results.push(`未中奖${cfg.stop_on_miss ? '(即停)' : ''}`);
      if (cfg.stop_on_miss) break;
    } else {
      throw new Error(`${head}，已抽 ${results.length} 次，抽奖失败: ${response.code} ${response.msg ?? ''}`);
    }
    await ctx.runtime.sleep((1.2 + Math.random() * 1.6) * 1000);
  }
  return `${head}，已抽 ${results.length} 次: ${results.join(' / ')}`;
}

export async function openTaskSession(
  ctx: ServiceContext,
  cfg: CheckinConfig,
  cache: OpenSessionCache,
): Promise<{ client: HttpClient; ref: string }> {
  if (cache.client && cache.ref) return { client: cache.client, ref: cache.ref };
  let lastError: unknown;
  for (const wait of [0, 3]) {
    if (wait) await ctx.runtime.sleep(wait * 1000);
    try {
      const exchanged = await exchangeSession(ctx, cfg.withActUrl(OPEN_TASK_ENTRY));
      cache.client = exchanged.client;
      cache.ref = exchanged.referer;
      return { client: exchanged.client, ref: exchanged.referer };
    } catch (error) {
      if (ctx.loginDead.message || isActivityRejection(error)) throw error;
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(errorMessage(lastError));
}

export async function openHandshake(
  ctx: ServiceContext,
  cfg: CheckinConfig,
  cache: OpenSessionCache,
  jtToken: string,
  scan = 0,
): Promise<boolean> {
  const { client, ref } = await openTaskSession(ctx, cfg, cache);
  const getToken = async (): Promise<{ token: string; data: JsonObject }> => {
    const info = await apiCall(
      client,
      ref,
      'POST',
      '/hlwyxhdhub/api/open/_pub/task/getOneTaskInfo',
      { jtToken },
    );
    const data = activityData(info, '开放平台任务查询');
    return { token: typeof data.cToken === 'string' ? data.cToken : '', data };
  };
  for (const delayed of [false, true]) {
    const { token, data } = await getToken();
    if (!token) return false;
    if (delayed) {
      const seconds = asNumber(data.scanTime ?? scan, Number.NaN);
      if (!Number.isSafeInteger(seconds) || seconds < 0 || (seconds + 1) * 1000 > 0x7fffffff) {
        throw new Error('任务停留时长无效');
      }
      await ctx.runtime.sleep((seconds + 1) * 1000);
    }
    const result = await apiCall(client, ref, 'POST', '/hlwyxhdhub/api/open/_pub/task/openFinish',
      { cToken: token });
    if (result.code === 'SUCCESS') return true;
    if (typeof result.code !== 'string' || !result.code) throw new Error('任务上报结果不明，停止重试');
  }
  return false;
}

export async function openFinishTask(
  ctx: ServiceContext,
  cfg: CheckinConfig,
  task: JsonObject,
  cache: OpenSessionCache = {},
): Promise<boolean> {
  const jumpUrl = String(task.jumpUrl || '');
  const match = /taskToken=([^&]+)/.exec(jumpUrl);
  if (!match?.[1]) return false;
  return openHandshake(ctx, cfg, cache, match[1]);
}

export async function runMarkTasks(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  cfg: CheckinConfig,
  dryRun: boolean,
): Promise<string> {
  const log = ctx.logger.child('cmcc_sign');
  const begun = ctx.runtime.now();
  const taskList = await apiCall(client, referer, 'POST', '/qwhdhub/api/mark/task/taskList', {});
  const tasks = activityList(activityData(taskList, 'AI豆任务查询').tasks, 'AI豆任务');
  const pending = new Map<string, JsonObject>();
  const todo = new Map<string, JsonObject>();
  let external = 0;
  for (const task of tasks) {
    const status = String(task.status);
    if (status !== '0' && status !== '1') continue;
    if (task.taskClasifiName === '外部合作区') {
      external++;
      continue;
    }
    const tid = activityId(task.taskId, 'AI豆任务');
    if (status === '1') {
      pending.set(tid, task);
      todo.delete(tid);
    } else if (!pending.has(tid)) {
      todo.set(tid, task);
    }
  }
  if (dryRun || (!todo.size && !pending.size)) {
    return `AI豆任务 ${tasks.length} 个，待办 ${todo.size} 个，待领奖 ${pending.size} 个（另有外部合作区 ${external} 个不做）`;
  }

  const openCache: OpenSessionCache = {};
  const failures: string[] = [];
  const claim = async (tid: string, name: string, retry: boolean): Promise<boolean> => {
    const award = await apiCall(client, referer, 'POST', '/qwhdhub/api/mark/task/getTaskAward', {
      taskId: tid,
    });
    if (award.code !== 'SUCCESS') {
      failures.push(`${name} 领取失败: ${award.code} ${award.msg || ''}`);
      return false;
    }
    const amount = isRecord(award.data) ? award.data.awardNum : undefined;
    log.info(`[AI豆] ${retry ? '补领 ' : ''}${name} ${amount == null ? '领取成功' : '+' + amount}`);
    return true;
  };
  let recovered = 0;
  for (const [tid, task] of pending) {
    if (await claim(tid, String(task.taskName || tid), true)) recovered++;
    await ctx.runtime.sleep((0.2 + Math.random() * 0.3) * 1000);
  }

  const finish = async (
    tid: string,
    taskType: string,
    headerReferer?: string,
  ): Promise<JsonObject> => {
    const response = await client.post(`${BASE}/qwhdhub/api/mark/task/finishTask`, {
      json: { taskId: tid, taskType },
      headers: apiHeaders(headerReferer || referer),
      timeoutMs: 30000,
    });
    return activityResponse(response, 'AI豆任务上报');
  };

  let got = 0;
  let skipped = 0;
  for (const [tid, task] of todo) {
    const jumpUrl = String(task.jumpUrl || '');
    const info = await apiCall(client, referer, 'POST', '/qwhdhub/api/mark/task/taskInfo', {
      taskId: tid,
    });
    const detail = activityData(info, 'AI豆任务详情查询');
    const taskType = String(detail.taskType ?? '');
    const scan = asInt(detail.scanTime || 0);
    const taskToken = String(detail.taskToken || '');
    if (!taskType && !taskToken) throw new Error('AI豆任务详情缺少类型和凭证');
    let done = false;
    if (taskToken) done = await openHandshake(ctx, cfg, openCache, taskToken, scan);
    let response: JsonObject | undefined;
    if (!done) {
      response = await finish(tid, taskType);
      let msg = String(response.msg || '');
      if (response.code !== 'SUCCESS' && msg.includes('公众号')) {
        skipped++;
        await ctx.runtime.sleep((0.2 + Math.random() * 0.3) * 1000);
        continue;
      }
      if (response.code !== 'SUCCESS' && jumpUrl.startsWith('https://')) {
        try {
          assertSafeUrl(jumpUrl);
          await client.get(jumpUrl, { timeoutMs: 15000 });
          response = await finish(tid, taskType, jumpUrl);
          if (response.code !== 'SUCCESS' && scan) {
            await ctx.runtime.sleep((Math.min(scan, 15) + 1) * 1000);
            response = await finish(tid, taskType, jumpUrl);
          }
        } catch (error) {
          log.warn(`[AI豆] 任务跳转失败: ${errorMessage(error)}`);
        }
        msg = String(response.msg || '');
      }
      if (
        response.code !== 'SUCCESS' &&
        (msg.includes('特殊处理') || msg.includes('openFinish'))
      ) {
        done = await openFinishTask(ctx, cfg, task, openCache);
        if (done) response = { code: 'SUCCESS' };
      }
    }
    if (done || response?.code === 'SUCCESS') {
      if (await claim(tid, String(task.taskName || tid), false)) got++;
    } else {
      failures.push(`${task.taskName || tid} 上报失败: ${response?.code ?? '缺少状态码'} ${response?.msg ?? ''}`);
    }
    await ctx.runtime.sleep((0.2 + Math.random() * 0.4) * 1000);
  }
  const cost = ctx.runtime.now() - begun;
  const summary = `AI豆任务 ${todo.size} 个待办，完成 ${got} 个，跳过 ${skipped} 个` +
    `，补领 ${recovered} 个，外部合作区 ${external} 个未计入，耗时 ${Math.trunc(cost)}s`;
  if (failures.length) throw new Error([summary, ...failures].join('；'));
  return summary;
}

export function cmliveHeaders(referer: string, jwt = ''): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json, text/plain, */*',
    origin: 'https://v.cmcc-cs.cn',
    referer,
    'x-requested-with': 'XMLHttpRequest',
  };
  if (jwt) headers.authorization = jwt;
  return headers;
}

export async function openCmliveSession(
  ctx: ServiceContext,
  qwhdClient: HttpClient,
  referer: string,
  policy?: string,
): Promise<{ client: HttpClient; jwt: string } | undefined> {
  const log = ctx.logger.child('cmcc_sign');
  let ydrz = '';
  try {
    const response = await qwhdClient.get(
      appendQuery(`${BASE}/qwhdhub/user/getYDRZToken`, {
        targetSourceId: CMLIVE_SOURCE_ID,
      }),
      { headers: apiHeaders(referer), timeoutMs: 30000 },
    );
    const payload = activityResponse(response, '视频站取票');
    if (payload.code !== undefined) ensureActivitySuccess(payload, '视频站取票');
    ydrz = typeof payload.data === 'string' ? payload.data : '';
  } catch (error) {
    log.warn(`[视频] YDRZ 取票失败: ${errorMessage(error)}`);
    return undefined;
  }
  if (!ydrz) {
    log.warn(`[视频] YDRZ 取票为空（sourceId=${CMLIVE_SOURCE_ID}）`);
    return undefined;
  }
  const client = new HttpClient(ctx.runtime, {
    headers: {
      'user-agent': USER_AGENT,
      'accept-language': 'zh-CN,zh-Hans;q=0.9',
    },
    policy,
  });
  try {
    const response = await client.post(`${CMLIVE_BASE}/user/auth/cmpassLoginByCmToken`, {
      json: { cmpassToken: ydrz },
      headers: cmliveHeaders(VIDEO_REFERER),
      timeoutMs: 30000,
    });
    const resp = activityResponse(response, '视频站登录');
    const jwtValue = typeof resp.object === 'string' ? resp.object : '';
    if (resp.rtnCode !== '0' || !jwtValue) {
      log.warn(`[视频] 视频站登录被拒: ${resp.rtnCode} ${resp.rtnMsg || ''}`);
      return undefined;
    }
    return { client, jwt: jwtValue };
  } catch (error) {
    log.warn(`[视频] 视频站登录失败: ${errorMessage(error)}`);
    return undefined;
  }
}

export async function cmliveGet(
  client: HttpClient,
  jwt: string,
  path: string,
  params: Record<string, unknown>,
  referer: string,
): Promise<JsonObject> {
  try {
    const response = await client.get(appendQuery(`${CMLIVE_BASE}${path}`, params), {
      headers: cmliveHeaders(referer, jwt),
      timeoutMs: 30000,
    });
    return activityResponse(response, '视频任务');
  } catch (error) {
    return { rtnCode: 'NETWORK_ERROR', rtnMsg: errorMessage(error) };
  }
}

export async function videoRemain(
  client: HttpClient,
  referer: string,
  component = '4EC96l0-9btuobajC9Yu',
): Promise<number | undefined> {
  const response = await apiCall(
    client,
    referer,
    'POST',
    `/qwhdhub/diyLottery/period/remain/${component}`,
    {},
  );
  if (response.code !== 'SUCCESS') return undefined;
  const raw = isRecord(response.data) ? response.data.remain : undefined;
  return raw === undefined || raw === null ? undefined : asNumber(raw);
}

export function videoTasks(data: JsonObject): JsonObject[] {
  const todo = activityList(data.undoTodayTaskList ?? [], '视频任务').filter(
    (task: JsonObject) =>
      task.taskStage === 'UNDO' &&
      asInt(task.todayRemain || 0) > 0 &&
      asInt(task.earnOpportunity || 0) > 0,
  );
  let video = todo.filter(
    (task: JsonObject) =>
      `${task.name || ''}${task.description || ''}`.includes('视频') ||
      String(task.url || '').includes('cmlive'),
  );
  if (!video.length && todo.length === 1) video = todo;
  return video;
}

export async function completeVideoTask(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  task: JsonObject,
  cmlive: HttpClient,
  jwt: string,
): Promise<{ ok: boolean; message: string }> {
  const log = ctx.logger.child('cmcc_sign');
  const name = task.name || '看精彩视频';
  let jt = String(task.param || '');
  if (!jt.startsWith('QWHD_') && task.taskId) jt = `QWHD_${task.taskId}`;
  if (!jt) return { ok: false, message: `${name} 缺少 jtToken` };
  const taskUrl = String(task.url || '');
  if (taskUrl) {
    try {
      const target = taskUrl.startsWith('/') ? `${BASE}${taskUrl}` : taskUrl;
      assertSafeUrl(target, ['wx.10086.cn']);
      await client.get(target, {
        headers: apiHeaders(referer),
        timeoutMs: 30000,
        allowRedirects: false,
      });
    } catch (error) {
      log.debug(`[视频] startBrowse 失败（不阻断）: ${errorMessage(error)}`);
    }
  }
  const ref = `${VIDEO_REFERER}&jtToken=${jt}`;
  const info = await cmliveGet(
    cmlive,
    jwt,
    '/advert/lottery/getFiveMinuteTaskInfo',
    { token: jt },
    ref,
  );
  const obj = isRecord(info.object) ? info.object : {};
  const detail = obj.data;
  if (info.rtnCode !== '0' || obj.code !== 'SUCCESS' || !isRecord(detail)) {
    return {
      ok: false,
      message: `${name} 领取失败: ${info.rtnCode} ${obj.msg || info.rtnMsg || ''}`,
    };
  }
  const status = String(detail.status ?? '');
  if (status === '0') {
    return { ok: true, message: `${name} 已完成（${detail.finishDesc || '奖励已发放'}）` };
  }
  if (status !== '1') {
    return { ok: false, message: `${name} 状态异常（status=${status || '空'}）` };
  }
  const ctoken = String(detail.cToken || '');
  if (!ctoken) return { ok: false, message: `${name} 未下发 cToken` };
  const fin = await cmliveGet(
    cmlive,
    jwt,
    '/advert/lottery/fiveMinuteTaskFinish',
    { token: ctoken },
    ref,
  );
  const fobj = isRecord(fin.object) ? fin.object : {};
  const reported = fobj.data;
  if (fin.rtnCode !== '0' || (fobj.code !== undefined && fobj.code !== 'SUCCESS') ||
      !reported || (typeof reported === 'object' && !Object.keys(reported).length)) {
    return {
      ok: false,
      message: `${name} 上报失败: ${fin.rtnCode} ${fobj.msg || fin.rtnMsg || ''}`,
    };
  }
  return { ok: true, message: `${name} 完成` };
}

export async function runVideoDay(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  cfg: CheckinConfig,
  dryRun: boolean,
): Promise<string> {
  let response = await apiCall(
    client,
    referer,
    'GET',
    '/qwhdhub/api/diyVideoDayRedesign/task/queryDiyVideoTask',
  );
  let tasks = videoTasks(activityData(response, '视频任务清单获取'));
  if (!tasks.length) return '视频任务今日已完成（或已到上限）';
  if (dryRun) {
    const names = tasks.map((task) => task.name || '看精彩视频').join('、');
    return `视频任务待办 ${tasks.length} 个：${names}（正式运行自动完成）`;
  }
  const opened = await openCmliveSession(ctx, client, referer, cfg.network_policy || undefined);
  if (!opened) throw new Error('视频任务失败：视频站登录未成功');
  const before = await videoRemain(client, referer);
  const results: string[] = [];
  const completed = new Set<string>();
  const key = (item: JsonObject) => activityId(item.taskId ?? item.param, '视频任务');
  for (let round = 0; round < 5; round++) {
    response = await apiCall(
      client,
      referer,
      'GET',
      '/qwhdhub/api/diyVideoDayRedesign/task/queryDiyVideoTask',
    );
    tasks = videoTasks(activityData(response, '视频任务清单刷新'));
    const task = tasks.find(item => !completed.has(key(item)));
    if (!task) break;
    const outcome = await completeVideoTask(
      ctx,
      client,
      referer,
      task,
      opened.client,
      opened.jwt,
    );
    results.push(`${outcome.ok ? '✓ ' : '✗ '}${outcome.message}`);
    if (!outcome.ok) throw new Error(results.join('；'));
    completed.add(key(task));
    await ctx.runtime.sleep(1000);
  }
  const after = await videoRemain(client, referer);
  const gain =
    before !== undefined && after !== undefined && after > before ? `（+${after - before} 次）` : '';
  const detail = results.length ? results.join('；') : '今日已完成（或已到上限）';
  return completed.size > 1
    ? `视频任务完成 ${completed.size} 次：${detail}${gain}`
    : `视频任务 ${detail}${gain}`;
}

export class ExtraService {
  constructor(private readonly ctx: ServiceContext) {}

  runMarkTasks(
    client: HttpClient,
    referer: string,
    cfg: CheckinConfig,
    dryRun: boolean,
  ): Promise<string> {
    return runMarkTasks(this.ctx, client, referer, cfg, dryRun);
  }

  async runGames(cfg: CheckinConfig, dryRun: boolean): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_sign');
    const lines: string[] = [];
    let failed = false;
    for (const act of Object.values(ACTS)) {
      try {
        const { client, referer } = await exchangeSession(this.ctx, cfg.withActUrl(act.entry));
        log.info(`[${act.name}] 会话建立成功`);
        if (act.sign && act.signed) {
          const sign = act.sign;
          const status = await apiCall(client, referer, sign.queryMethod, sign.queryPath);
          const signed = act.signed(activityData(status, '打卡状态查询'));
          if (signed === undefined) throw new Error('打卡状态不明确，已停止该活动');
          if (signed) {
            lines.push(`${act.name}: 今日已打卡`);
          } else if (dryRun) {
            lines.push(`${act.name}: [dry-run] 今日未打卡`);
          } else {
            const result = await apiCall(client, referer, sign.doMethod, sign.doPath, sign.doBody);
            if (!String(result.msg || '').includes('已签')) ensureActivitySuccess(result, '打卡');
            lines.push(`${act.name}: 打卡成功`);
          }
        }
        if (act.taskComponent) {
          const tasks = await runDiyTasks(this.ctx, client, referer, act.taskComponent, dryRun);
          lines.push(`${act.name} ${tasks}`);
        }
        if (act.video_day) {
          lines.push(`${act.name} ${await runVideoDay(this.ctx, client, referer, cfg, dryRun)}`);
        }
        if (act.lottery) {
          lines.push(`${act.name} ${await runLottery(this.ctx, client, referer, act.lottery, dryRun)}`);
        }
      } catch (error) {
        failed = true;
        lines.push(`${act.name} 失败: ${errorMessage(error)}`);
        if (this.ctx.loginDead.message) break;
      }
      if (!dryRun) await this.ctx.runtime.sleep((1.5 + Math.random() * 2.5) * 1000);
    }
    return { rc: failed ? 1 : 0, summary: lines.join('\n'), lines };
  }
}
