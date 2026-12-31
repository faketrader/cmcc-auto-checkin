import { CheckinConfig } from '../core/config';
import { errorMessage } from '../core/errors';
import { asInt, asNumber } from '../core/format';
import { HttpClient } from '../core/http';
import { cnDateParts } from '../core/time';
import type { JsonObject } from '../core/types';
import { appendQuery } from '../core/url';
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
  signed?: (data: JsonObject) => boolean;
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
    signed: (data) => Boolean(data.signed) || String(data.message || '').includes('已签到'),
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
    signed: (data) => data.todaySignFlag === '1',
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

function isNonEmptyObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && Object.keys(value as object).length > 0;
}

export async function apiCall(
  client: HttpClient,
  referer: string,
  method: string,
  path: string,
  body?: JsonObject,
): Promise<JsonObject> {
  try {
    const response =
      method === 'GET'
        ? await client.get(`${BASE}${path}`, {
            headers: apiHeaders(referer),
            timeoutMs: 30000,
          })
        : await client.post(`${BASE}${path}`, {
            json: body || {},
            headers: apiHeaders(referer),
            timeoutMs: 30000,
          });
    try {
      return response.json<JsonObject>();
    } catch {
      return { code: `HTTP_${response.statusCode}`, msg: '响应非 JSON' };
    }
  } catch (error) {
    return { code: 'NETWORK_ERROR', msg: errorMessage(error) };
  }
}

export async function runDiyTasks(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  component: string,
  dryRun: boolean,
): Promise<string> {
  const response = await apiCall(client, referer, 'GET', `/qwhdhub/diyTask/list/${component}`);
  const tasks = Array.isArray(response.data) ? (response.data as JsonObject[]) : [];
  if (!tasks.length && response.code !== 'SUCCESS') {
    return `任务清单获取失败: ${response.code} ${response.msg || ''}`;
  }
  const todo = tasks.filter((task) => task.taskStage === 'UNDO');
  if (dryRun || !todo.length) return `代币任务 ${tasks.length} 个，待办 ${todo.length} 个`;
  let done = 0;
  for (const task of todo) {
    const tid = task.taskId;
    if (!tid) continue;
    await apiCall(client, referer, 'POST', `/qwhdhub/diyTask/finish/${tid}`, {});
    const check = await apiCall(client, referer, 'GET', `/qwhdhub/diyTask/list/${component}`);
    const current = (Array.isArray(check.data) ? (check.data as JsonObject[]) : []).find(
      (item) => item.taskId === tid,
    );
    if (!current || current.taskStage === 'DONE') done++;
    await ctx.runtime.sleep((1 + Math.random() * 1.5) * 1000);
  }
  return `代币任务 ${todo.length} 个待办，完成 ${done} 个`;
}

export async function runLottery(
  ctx: ServiceContext,
  client: HttpClient,
  referer: string,
  cfg: ActDefinition['lottery'] & {},
  dryRun: boolean,
): Promise<string> {
  const remain = await apiCall(
    client,
    referer,
    'POST',
    `/qwhdhub/diyLottery/period/remain/${cfg.component}`,
    {},
  );
  if (remain.code !== 'SUCCESS') {
    return `抽奖[${cfg.label}] 余额查询失败: ${remain.code} ${remain.msg || ''}`;
  }
  const data = remain.data || {};
  const wallet = asNumber(data[cfg.wallet_key] || 0);
  const limit = cfg.count_key ? data[cfg.count_key] : undefined;
  let count = Math.floor(wallet / cfg.cost);
  if (limit !== undefined && limit !== null) count = Math.min(count, asInt(limit));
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
    const candidate =
      response.code === 'SUCCESS' && Array.isArray(response.data)
        ? response.data[0]
        : undefined;
    // The Python implementation used truthiness here: `{}` and `[]` mean
    // "no prize", while JavaScript objects/arrays are always truthy. Normalize
    // those empty containers before deciding whether to stop on a miss.
    const won =
      candidate &&
      (typeof candidate !== 'object' || Object.keys(candidate as object).length > 0)
        ? candidate
        : undefined;
    if (won) {
      results.push(String(won.prizeName || '?'));
    } else if (response.code === 'SUCCESS' || response.code === 'NOT_WON') {
      results.push(`未中奖${cfg.stop_on_miss ? '(即停)' : ''}`);
      if (cfg.stop_on_miss) break;
    } else {
      results.push(`失败(${response.code} ${response.msg || ''})`);
      break;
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
  try {
    const { client, ref } = await openTaskSession(ctx, cfg, cache);
    const getToken = async (): Promise<{ token: string; data: JsonObject }> => {
      const info = await apiCall(
        client,
        ref,
        'POST',
        '/hlwyxhdhub/api/open/_pub/task/getOneTaskInfo',
        { jtToken },
      );
      const data = info.data || {};
      return { token: String(data.cToken || ''), data };
    };
    let current = await getToken();
    if (!current.token) return false;
    let finish = await apiCall(
      client,
      ref,
      'POST',
      '/hlwyxhdhub/api/open/_pub/task/openFinish',
      { cToken: current.token },
    );
    if (finish.code === 'SUCCESS') return true;
    current = await getToken();
    if (!current.token) return false;
    await ctx.runtime.sleep((asInt(current.data.scanTime || scan) + 1) * 1000);
    finish = await apiCall(
      client,
      ref,
      'POST',
      '/hlwyxhdhub/api/open/_pub/task/openFinish',
      { cToken: current.token },
    );
    return finish.code === 'SUCCESS';
  } catch (error) {
    ctx.logger.child('cmcc_sign').debug(`开放平台握手失败: ${errorMessage(error)}`);
    return false;
  }
}

export async function openFinishTask(
  ctx: ServiceContext,
  cfg: CheckinConfig,
  task: JsonObject,
  cache: OpenSessionCache = {},
): Promise<boolean> {
  const jumpUrl = String(task.jumpUrl || '');
  const match = /taskToken=([^&]+)/.exec(jumpUrl);
  if (!match) return false;
  return openHandshake(ctx, cfg, cache, match[1] as string);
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
  const tasks = Array.isArray(taskList.data?.tasks) ? (taskList.data.tasks as JsonObject[]) : [];
  const external = tasks.filter(
    (task) => task.status === 0 && task.taskClasifiName === '外部合作区',
  );
  const todo = tasks.filter(
    (task) => task.status === 0 && task.taskClasifiName !== '外部合作区',
  );
  if (dryRun || !todo.length) {
    return `AI豆任务 ${tasks.length} 个，待办 ${todo.length} 个（另有外部合作区 ${external.length} 个不做）`;
  }

  const openCache: OpenSessionCache = {};
  let got = 0;
  let skipped = 0;

  for (const task of tasks.filter((item) => item.status === 1)) {
    const tid = String(task.taskId || '');
    const award = await apiCall(client, referer, 'POST', '/qwhdhub/api/mark/task/getTaskAward', {
      taskId: tid,
    });
    if (award.code === 'SUCCESS') {
      log.info(`[AI豆] 补领 ${task.taskName || tid} +${award.data?.awardNum ?? ''}`);
      got++;
    }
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
    return response.json<JsonObject>();
  };

  for (const task of todo) {
    const tid = String(task.taskId || '');
    if (!tid) continue;
    const jumpUrl = String(task.jumpUrl || '');
    const info = await apiCall(client, referer, 'POST', '/qwhdhub/api/mark/task/taskInfo', {
      taskId: tid,
    });
    const detail = info.data || {};
    const taskType = String(detail.taskType || '');
    const scan = asInt(detail.scanTime || 0);
    const taskToken = String(detail.taskToken || '');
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
        } catch {
          // Dynamic jump pages are best-effort and may reject non-whitelisted hosts.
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
      const award = await apiCall(client, referer, 'POST', '/qwhdhub/api/mark/task/getTaskAward', {
        taskId: tid,
      });
      const amount = award.code === 'SUCCESS' ? award.data?.awardNum : '?';
      log.info(`[AI豆] ${task.taskName || tid} +${amount}`);
      got++;
    } else {
      skipped++;
    }
    await ctx.runtime.sleep((0.2 + Math.random() * 0.4) * 1000);
  }
  const cost = ctx.runtime.now() - begun;
  return (
    `AI豆任务 ${todo.length} 个待办，完成 ${got} 个，跳过 ${skipped} 个` +
    `（第三方 App/真实操作类），外部合作区 ${external.length} 个未计入，耗时 ${Math.trunc(cost)}s`
  );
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
    ydrz = String(response.json<JsonObject>().data || '');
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
    const resp = response.json<JsonObject>();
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
  let response;
  try {
    response = await client.get(appendQuery(`${CMLIVE_BASE}${path}`, params), {
      headers: cmliveHeaders(referer, jwt),
      timeoutMs: 30000,
    });
    return response.json<JsonObject>();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('响应非 JSON')) {
      return { rtnCode: `HTTP_${response?.statusCode || 0}`, rtnMsg: '响应非 JSON' };
    }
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
  const raw = response.data?.remain;
  return raw === undefined || raw === null ? undefined : asNumber(raw);
}

export function videoTasks(data: JsonObject): JsonObject[] {
  const todo = (Array.isArray(data.undoTodayTaskList) ? data.undoTodayTaskList : []).filter(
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
      if (target.startsWith(BASE)) {
        await client.get(target, {
          headers: apiHeaders(referer),
          timeoutMs: 30000,
          allowRedirects: false,
        });
      } else {
        assertSafeUrl(target, ['wx.10086.cn']);
        await client.get(target, {
          headers: apiHeaders(referer),
          timeoutMs: 30000,
          allowRedirects: false,
        });
      }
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
  const obj = info.object || {};
  const detail = obj.data || {};
  if (info.rtnCode !== '0' || obj.code !== 'SUCCESS' || !isNonEmptyObject(detail)) {
    return {
      ok: false,
      message: `${name} 领取失败: ${info.rtnCode} ${obj.msg || info.rtnMsg || ''}`,
    };
  }
  const status = String(detail.status || '');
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
  const fobj = fin.object || {};
  if (fin.rtnCode !== '0' || !isNonEmptyObject(fobj.data)) {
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
  if (response.code !== 'SUCCESS') {
    return `视频任务清单获取失败: ${response.code} ${response.msg || ''}`;
  }
  let tasks = videoTasks(response.data || {});
  if (!tasks.length) return '视频任务今日已完成（或已到上限）';
  if (dryRun) {
    const names = tasks.map((task) => task.name || '看精彩视频').join('、');
    return `视频任务待办 ${tasks.length} 个：${names}（正式运行自动完成）`;
  }
  const opened = await openCmliveSession(ctx, client, referer, cfg.network_policy || undefined);
  if (!opened) return '视频任务失败：视频站登录未成功';
  const before = await videoRemain(client, referer);
  const results: string[] = [];
  let okCount = 0;
  for (let round = 0; round < 5; round++) {
    response = await apiCall(
      client,
      referer,
      'GET',
      '/qwhdhub/api/diyVideoDayRedesign/task/queryDiyVideoTask',
    );
    if (response.code !== 'SUCCESS') {
      results.push(`清单刷新失败: ${response.msg || ''}`);
      break;
    }
    tasks = videoTasks(response.data || {});
    if (!tasks.length) break;
    const outcome = await completeVideoTask(
      ctx,
      client,
      referer,
      tasks[0] as JsonObject,
      opened.client,
      opened.jwt,
    );
    results.push(`${outcome.ok ? '✓ ' : '✗ '}${outcome.message}`);
    if (!outcome.ok) break;
    okCount++;
    await ctx.runtime.sleep(1000);
  }
  const after = await videoRemain(client, referer);
  const gain =
    before !== undefined && after !== undefined && after > before ? `（+${after - before} 次）` : '';
  const detail = results.length ? results.join('；') : '今日已完成（或已到上限）';
  return okCount > 1
    ? `视频任务完成 ${okCount} 次：${detail}${gain}`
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

  async runGames(cfg: CheckinConfig, dryRun: boolean): Promise<string[]> {
    const log = this.ctx.logger.child('cmcc_sign');
    const lines: string[] = [];
    for (const key of Object.keys(ACTS)) {
      const act = ACTS[key] as ActDefinition;
      const exchanged = await exchangeSession(this.ctx, cfg.withActUrl(act.entry));
      const client = exchanged.client;
      const referer = exchanged.referer;
      log.info(`[${act.name}] 会话建立成功`);
      if (act.sign && act.signed) {
        const sign = act.sign;
        const status = await apiCall(
          client,
          referer,
          sign.queryMethod,
          sign.queryPath,
          sign.queryMethod === 'POST' ? {} : undefined,
        );
        const data = status.data || {};
        if (act.signed(data)) {
          lines.push(`${act.name}: 今日已打卡`);
        } else if (dryRun) {
          lines.push(`${act.name}: [dry-run] 今日未打卡`);
        } else {
          const result = await apiCall(
            client,
            referer,
            sign.doMethod,
            sign.doPath,
            sign.doBody || {},
          );
          const ok = result.code === 'SUCCESS' || String(result.msg || '').includes('已签');
          lines.push(`${act.name}: 打卡${ok ? '成功' : `失败 ${result.msg || ''}`}`);
        }
      }
      if (act.taskComponent) {
        lines.push(
          `${act.name} ${await runDiyTasks(this.ctx, client, referer, act.taskComponent, dryRun)}`,
        );
      }
      if (act.video_day) {
        lines.push(`${act.name} ${await runVideoDay(this.ctx, client, referer, cfg, dryRun)}`);
      }
      if (act.lottery) {
        lines.push(
          `${act.name} ${await runLottery(this.ctx, client, referer, act.lottery, dryRun)}`,
        );
      }
      await this.ctx.runtime.sleep((1.5 + Math.random() * 2.5) * 1000);
    }
    return lines;
  }
}
