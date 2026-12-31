import { CheckinConfig } from '../core/config';
import { sha256Hex, uuidV4 } from '../core/crypto';
import { errorMessage } from '../core/errors';
import { asInt } from '../core/format';
import { HttpClient } from '../core/http';
import type { Logger } from '../core/logger';
import { formatLocalDate } from '../core/time';
import type { JsonObject, OperationResult } from '../core/types';
import type { ServiceContext } from './context';
import { notify } from './cmcc';

export const SEED_BASE = 'https://dev.coc.10086.cn/coc3/coc3-market-activity';
export const SEED_LOGIN_URL = 'https://dev.coc.10086.cn/coc3/gr/login/ssoRights/userLoginV2';
export const SEED_PAGE_URL =
  'https://dev.coc.10086.cn/coc3/canvas/rightsmarket-h5-canvas/online/2026dmycj?pageRecorded=true';
export const SEED_PAGE_KEY = '2026dmycj';
export const SEED_ACTIVITY_ID = 17692;
export const SEED_TASK_LIST_ID = 55;
export const SEED_SIGN_TASK_ID = 3115;
export const SEED_DEFAULT_CHANNEL = 'P00000011939';
export const SEED_DEFAULT_WTAC = 'P00000008211_';
export const SEED_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148/wkwebview ' +
  'leadeon/12.5.2/CMCCIT';
export const SEED_SKIP_REASONS: Record<number, string> = {
  3: '需真实办理/订购',
  6: '需真实好友助力',
};

export function fmtAge(secondsValue: number): string {
  const seconds = Math.max(0, Math.trunc(secondsValue));
  if (seconds < 60) return '不到 1 分钟';
  const days = Math.floor(seconds / 86400);
  const remAfterDays = seconds % 86400;
  const hours = Math.floor(remAfterDays / 3600);
  const minutes = Math.floor((remAfterDays % 3600) / 60);
  if (days) return `${days} 天 ${hours} 小时`;
  if (hours) return `${hours} 小时 ${minutes} 分钟`;
  return `${minutes} 分钟`;
}

export function seedTargetKey(task: JsonObject): string {
  const url = String(task.unfinishRedirectUrl || '');
  const match = /\/online\/([^/?#]+)/.exec(url);
  return match ? (match[1] as string) : '';
}

export class SeedAPI {
  readonly client: HttpClient;
  tokenFromTicket = false;

  constructor(
    private readonly ctx: ServiceContext,
    private readonly cfg: CheckinConfig,
    private readonly log: Logger,
  ) {
    this.client = new HttpClient(ctx.runtime, {
      headers: {
        'user-agent': SEED_USER_AGENT,
        accept: 'application/json, text/plain, */*',
        'content-type': 'application/json;charset=utf-8',
        origin: 'https://dev.coc.10086.cn',
        referer: SEED_PAGE_URL,
        'accept-language': 'zh-CN,zh-Hans;q=0.9',
      },
      policy: cfg.network_policy || undefined,
    });
  }

  async refreshByTicketAsync(): Promise<boolean> {
    const ticket = this.cfg.coc3_ticket;
    const body = {
      ticket,
      ticketType: 11,
      businessType: 'RIGHTS_MARKET',
      wxoaType: '',
      m1: '',
      m2: '',
      s1: '',
      s2: '',
      from: '',
      jsid: ticket,
    };
    try {
      const response = await this.client.post(SEED_LOGIN_URL, {
        json: body,
        timeoutMs: 30000,
      });
      const resp = response.json<JsonObject>();
      const token = resp.data?.token;
      if (!token) {
        this.log.warn(
          `coc3_ticket 换 token 未成功（ticket 可能已失效）: ${JSON.stringify(resp).slice(0, 150)}`,
        );
        return false;
      }
      this.client.defaults.phone = String(token);
      this.tokenFromTicket = true;
      this.log.info(
        `coc3_ticket 换新 token 成功（账号 ${resp.data?.mobileMask || '未知'}）`,
      );
      return true;
    } catch (error) {
      this.log.warn(`coc3_ticket 换 token 请求失败: ${errorMessage(error)}`);
      return false;
    }
  }

  async initialize(
    mintTicket: (phone: string) => Promise<string | undefined>,
  ): Promise<void> {
    if (this.cfg.coc3_ticket) {
      this.tokenFromTicket = await this.refreshByTicketAsync();
    }
    if (!this.tokenFromTicket && this.cfg.phone) {
      const ticket = await mintTicket(this.cfg.phone);
      if (ticket) {
        this.cfg.coc3_ticket = ticket;
        this.tokenFromTicket = await this.refreshByTicketAsync();
      }
    }
  }

  async post(path: string, body: JsonObject): Promise<JsonObject> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const response = await this.client.post(`${SEED_BASE}${path}`, {
          json: body,
          timeoutMs: 30000,
        });
        try {
          return response.json<JsonObject>();
        } catch {
          return { resultCode: `HTTP_${response.statusCode}`, msg: '响应非 JSON' };
        }
      } catch (error) {
        lastError = error;
        if (attempt === 1) await this.ctx.runtime.sleep(1000);
      }
    }
    return { resultCode: 'NETWORK_ERROR', msg: errorMessage(lastError) };
  }

  home(): Promise<JsonObject> {
    return this.post('/api/activity/slgCredits/getSlgCreditsHomePage', {
      activityId: SEED_ACTIVITY_ID,
    });
  }

  async authCheck(): Promise<string> {
    const response = await this.post('/api/activity/slgCredits/queryGrowthValue', {
      activityId: SEED_ACTIVITY_ID,
    });
    const message = String(response.msg || '');
    if (response.resultCode === -516 || message.includes('登录')) {
      return message || '登录已失效';
    }
    return '';
  }

  async growth(): Promise<number | undefined> {
    const response = await this.post('/api/activity/slgCredits/queryGrowthValue', {
      activityId: SEED_ACTIVITY_ID,
    });
    if (response.resultCode !== 0) return undefined;
    const value = response.data?.growthValue;
    return value === undefined || value === null ? undefined : asInt(value);
  }

  tasks(): Promise<JsonObject> {
    return this.post('/cmpp-manage/task/getGrowthTaskList', {
      taskListId: SEED_TASK_LIST_ID,
    });
  }

  signInfo(): Promise<JsonObject> {
    return this.post('/cmpp-manage/task/getTaskSignInfo', {
      taskId: SEED_SIGN_TASK_ID,
      needQyCredits: 1,
      needLimit: 0,
    });
  }

  sign(): Promise<JsonObject> {
    const body: JsonObject = {
      taskId: SEED_SIGN_TASK_ID,
      channelCode: this.cfg.coc3_channel || SEED_DEFAULT_CHANNEL,
      needLimit: 0,
    };
    if (this.cfg.coc3_wtac) {
      body.wtAc = this.cfg.coc3_wtac;
      body.wtAcId = uuidV4();
    }
    return this.post('/cmpp-manage/task/accumulateSign', body);
  }

  visit(taskId: number, visitUrl: string): Promise<JsonObject> {
    return this.post('/cmpp-manage/task/visit', {
      channelCode: this.cfg.coc3_channel || SEED_DEFAULT_CHANNEL,
      visitUrl,
      taskId,
    });
  }

  share(taskId: number): Promise<JsonObject> {
    return this.post('/cmpp-manage/task/share', {
      channelCode: this.cfg.coc3_channel || SEED_DEFAULT_CHANNEL,
      visitUrl: SEED_PAGE_KEY,
      taskId,
    });
  }

  claim(recordId: number): Promise<JsonObject> {
    return this.post('/api/activity/slgCredits/getGrowthBubble', {
      activityId: SEED_ACTIVITY_ID,
      creditsRecordId: recordId,
      referer: SEED_PAGE_KEY,
      channelNo: this.cfg.coc3_channel || SEED_DEFAULT_CHANNEL,
    });
  }
}

export async function runSeedSign(
  ctx: ServiceContext,
  cfg: CheckinConfig,
  api: SeedAPI,
  state: JsonObject,
  dryRun: boolean,
): Promise<string> {
  const info = await api.signInfo();
  if (info.resultCode !== 0) {
    return `签到信息获取失败: ${info.resultCode} ${info.msg || ''}`;
  }
  const data = info.data || {};
  const count = asInt(data.accumulateCount || 0);
  const today = formatLocalDate(ctx.runtime.now());
  const lastDate = state.last_sign_date;
  const lastCount = state.last_sign_count;
  if (lastDate === today) return '今日已签到（本地记录），跳过';
  if (lastCount !== undefined && lastCount !== null && count > Number(lastCount)) {
    if (!dryRun) {
      state.last_sign_date = today;
      state.last_sign_count = count;
      ctx.store.saveSeedState(cfg.tail(), state);
    }
    return '今日已签到（签到天数已增加），跳过';
  }
  if (
    (lastCount === undefined || lastCount === null) &&
    count > 0
  ) {
    if (!dryRun) {
      state.last_sign_date = today;
      state.last_sign_count = count;
      ctx.store.saveSeedState(cfg.tail(), state);
    }
    return '检测到已有签到记录，今日不重复签到';
  }
  if (dryRun) return `签到状态：累计 ${count} 天，今日待签到`;
  const response = await api.sign();
  const awards = response.data;
  if (
    response.resultCode === 0 &&
    Array.isArray(awards) &&
    awards.length
  ) {
    const names = awards.map((award: JsonObject) => String(award.awardName || '奖励')).join('、');
    state.last_sign_date = today;
    state.last_sign_count = count + 1;
    ctx.store.saveSeedState(cfg.tail(), state);
    return `签到成功：${names}`;
  }
  const msg = String(response.msg || '');
  const code = response.resultCode;
  if ([500, 502].includes(Number(code)) || msg.includes('已签') || msg.includes('重复')) {
    state.last_sign_date = today;
    state.last_sign_count = count;
    ctx.store.saveSeedState(cfg.tail(), state);
    return `今日已签到（${msg || code}），跳过`;
  }
  return `签到失败: ${code} ${msg}`;
}

export async function doSeedTask(
  api: SeedAPI,
  task: JsonObject,
): Promise<{ response: JsonObject; action: string }> {
  const taskType = task.taskType;
  const taskId = task.taskId;
  if (taskType === 2) {
    return { response: await api.share(taskId), action: 'share' };
  }
  return {
    response: await api.visit(taskId, seedTargetKey(task)),
    action: 'visit',
  };
}

export async function runSeedTasks(
  ctx: ServiceContext,
  api: SeedAPI,
  dryRun: boolean,
): Promise<{ lines: string[]; done: number }> {
  const response = await api.tasks();
  if (response.resultCode !== 0) {
    return {
      lines: [`任务清单获取失败: ${response.resultCode} ${response.msg || ''}`],
      done: 0,
    };
  }
  const tasks: JsonObject[] = Array.isArray(response.data) ? response.data : [];
  const todo = tasks.filter((task) => task.isFinish === 0);
  const lines: string[] = [];
  if (dryRun) {
    for (const task of todo) {
      const title = task.taskMainTitle || `任务${task.taskId}`;
      const taskType = task.taskType;
      if (SEED_SKIP_REASONS[taskType]) {
        lines.push(`· ${title}（${SEED_SKIP_REASONS[taskType]}，跳过）`);
      } else if (taskType === 2) {
        lines.push(`→ ${title}（分享，可自动完成）`);
      } else if (taskType === 1 && seedTargetKey(task)) {
        lines.push(`→ ${title}（浏览/直播，可自动完成）`);
      } else if (seedTargetKey(task)) {
        lines.push(`→ ${title}（领取/关注类，将尝试）`);
      } else {
        lines.push(`· ${title}（缺少目标页，跳过）`);
      }
    }
    if (!todo.length) lines.push('任务已全部完成');
    return { lines, done: 0 };
  }

  let done = 0;
  const accepted = new Set<number>();
  for (const task of todo) {
    const title = task.taskMainTitle || `任务${task.taskId}`;
    const taskType = task.taskType;
    const taskId = task.taskId;
    if (SEED_SKIP_REASONS[taskType]) {
      lines.push(`· ${title}（${SEED_SKIP_REASONS[taskType]}，跳过）`);
      continue;
    }
    if (![1, 2, 4, 5].includes(taskType)) {
      lines.push(`· ${title}（类型 ${taskType}，跳过）`);
      continue;
    }
    if (taskType !== 2 && !seedTargetKey(task)) {
      lines.push(`· ${title}（缺少目标页，跳过）`);
      continue;
    }
    let outcome = await doSeedTask(api, task);
    let data = outcome.response.data;
    if (typeof data === 'string' && data.includes('频繁')) {
      await ctx.runtime.sleep(5000);
      outcome = await doSeedTask(api, task);
      data = outcome.response.data;
    }
    if (outcome.response.resultCode !== 0) {
      lines.push(`✗ ${title}：${outcome.response.msg || outcome.response.resultCode}`);
    } else if (data === undefined || data === null || data === true) {
      lines.push(`✓ ${title} 已上报`);
      accepted.add(taskId);
      done++;
    } else {
      lines.push(`· ${title}：${typeof data === 'string' ? data : JSON.stringify(data)}`);
    }
    await ctx.runtime.sleep((0.8 + Math.random() * 0.7) * 1000);
  }
  if (accepted.size) {
    await ctx.runtime.sleep(2000);
    const check = await api.tasks();
    if (check.resultCode === 0) {
      const still = (Array.isArray(check.data) ? check.data : []).filter(
        (task: JsonObject) => accepted.has(task.taskId) && task.isFinish !== 1,
      );
      if (still.length) lines.push(`· 复查：${still.length} 个任务状态待刷新`);
    }
  }
  if (!lines.length) lines.push('任务已全部完成');
  return { lines, done };
}

export async function claimAllSeed(
  ctx: ServiceContext,
  api: SeedAPI,
  dryRun: boolean,
): Promise<{ lines: string[]; got: number }> {
  const response = await api.home();
  if (response.resultCode !== 0) {
    return {
      lines: [`待领阳光值获取失败: ${response.resultCode} ${response.msg || ''}`],
      got: 0,
    };
  }
  const records: JsonObject[] = Array.isArray(response.data?.unreceivedCreditsVOList)
    ? response.data.unreceivedCreditsVOList
    : [];
  if (!records.length) return { lines: ['待领阳光值：无'], got: 0 };
  const total = records.reduce((sum, record) => sum + asInt(record.showNum || 0), 0);
  if (dryRun) {
    const names = records
      .map((record) => `${record.showName}+${record.showNum}`)
      .join('、');
    return {
      lines: [`待领阳光值 ${records.length} 条（共 ${total}）：${names}`],
      got: 0,
    };
  }
  const lines: string[] = [];
  let got = 0;
  for (const record of records) {
    const result = await api.claim(record.recordId);
    const name = record.showName || '阳光值';
    const amount = asInt(record.showNum || 0);
    if (result.resultCode === 0) {
      lines.push(`✓ 领取 ${name} +${amount}`);
      got += amount;
    } else {
      lines.push(`✗ 领取 ${name} 失败: ${result.msg || result.resultCode}`);
    }
    await ctx.runtime.sleep(500);
  }
  return { lines, got };
}

export interface SeedOptions {
  dryRun?: boolean;
  noSign?: boolean;
  noClaim?: boolean;
  notifyResult?: boolean;
}

export class SeedService {
  constructor(private readonly ctx: ServiceContext) {}

  private async mintTicket(phone: string): Promise<string | undefined> {
    try {
      const profile = this.ctx.session.loadProfile(phone.slice(-4));
      const cookie = await this.ctx.session.mintCookie(profile);
      if (cookie) this.ctx.logger.child('cmcc_seed').info('已用 autoLogin 现签 coc3_ticket（无需抓包）');
      return cookie;
    } catch {
      return undefined;
    }
  }

  async run(cfg: CheckinConfig, options: SeedOptions = {}): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_seed');
    const dryRun = Boolean(options.dryRun);
    const noSign = Boolean(options.noSign);
    const noClaim = Boolean(options.noClaim);
    const notifyResult = options.notifyResult !== false;
    if (!cfg.coc3_ticket && cfg.phone) {
      cfg.coc3_ticket = (await this.mintTicket(cfg.phone)) || '';
    }
    if (!cfg.coc3_ticket) {
      const message = '未配置 coc3_ticket 且现签失败，跳过 AI豆苗养成记';
      log.info(message);
      return { rc: 0, summary: message, lines: [message] };
    }

    const state = this.ctx.store.seedState(cfg.tail());
    const api = new SeedAPI(this.ctx, cfg, log);
    await api.initialize((phone) => this.mintTicket(phone));
    const tracked = this.trackToken(cfg, state, !dryRun);
    const age = tracked.age;
    const authError = await api.authCheck();
    if (authError) {
      const message =
        `coc3_ticket 已失效（${authError}），已服役 ${fmtAge(age)}。` +
        '重新抓包：Proxyman 过滤 cache_server/api/cache，任选一条请求复制 Cookie 头整串，更新 coc3_ticket';
      log.warn(message);
      if (notifyResult) {
        await notify(this.ctx, cfg, 'AI豆苗养成记', `${message}\n手机尾号 ${cfg.tail()}`);
      }
      return { rc: 1, summary: message, lines: [message] };
    }
    if (!dryRun) {
      state.coc3_phone_last_ok = this.ctx.runtime.now();
      this.ctx.store.saveSeedState(cfg.tail(), state);
    }
    const tokenLine = `coc3_ticket 已服役 ${fmtAge(age)}（token 每次现签）`;
    log.info(`[凭证] ${tokenLine}`);
    const growthBefore = await api.growth();
    const signLine = noSign ? '跳过签到' : await runSeedSign(this.ctx, cfg, api, state, dryRun);
    const taskResult = await runSeedTasks(this.ctx, api, dryRun);
    const claimResult = noClaim
      ? { lines: ['跳过领取'], got: 0 }
      : await claimAllSeed(this.ctx, api, dryRun);
    const growthAfter = await api.growth();
    const lagged =
      !dryRun &&
      Boolean(claimResult.got) &&
      growthBefore !== undefined &&
      growthAfter !== undefined &&
      growthAfter < growthBefore + claimResult.got;
    const summary = [
      `[凭证] ${tokenLine}`,
      `[签到] ${signLine}`,
      ...taskResult.lines,
      ...claimResult.lines,
      `[阳光值] ${growthBefore ?? '?'} → ${growthAfter ?? '?'}` +
        (claimResult.got ? `（本次领取 +${claimResult.got}）` : '') +
        (lagged ? '（入账延迟，请以活动页余额为准）' : ''),
    ].join('\n');
    log.info(summary);
    if (notifyResult && !dryRun) {
      await notify(this.ctx, cfg, 'AI豆苗养成记', `${summary}\n手机尾号 ${cfg.tail()}`);
    }
    return {
      rc: 0,
      summary,
      lines: summary.split('\n'),
      data: {
        growth_before: growthBefore ?? null,
        growth_after: growthAfter ?? null,
        task_done: taskResult.done,
        claimed: claimResult.got,
      },
    };
  }

  async checkAuth(cfg: CheckinConfig): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_seed');
    if (!cfg.coc3_ticket) {
      const message = '未配置 coc3_ticket';
      log.info(message);
      return { rc: 1, summary: message, lines: [message] };
    }
    const state = this.ctx.store.seedState(cfg.tail());
    const api = new SeedAPI(this.ctx, cfg, log);
    await api.initialize((phone) => this.mintTicket(phone));
    const tracked = this.trackToken(cfg, state, true);
    if (!api.tokenFromTicket) {
      const message = `coc3_ticket 已失效（换签失败），已服役 ${fmtAge(tracked.age)}`;
      log.warn(message);
      return { rc: 1, summary: message, lines: [message] };
    }
    const validLine =
      `coc3_ticket 有效，已服役 ${fmtAge(tracked.age)}` +
      (tracked.isNew ? '（首次使用，从现在开始计时）' : '');
    log.info(validLine);
    const error = await api.authCheck();
    if (error) {
      const message = `活动接口探测失败: ${error}`;
      log.warn(message);
      return { rc: 1, summary: `${validLine}\n${message}`, lines: [validLine, message] };
    }
    const growth = await api.growth();
    const line = `活动接口探测通过，当前阳光值 ${growth ?? '?'}`;
    log.info(line);
    return {
      rc: 0,
      summary: `${validLine}\n${line}`,
      lines: [validLine, line],
      data: { growth: growth ?? null },
    };
  }

  private trackToken(
    cfg: CheckinConfig,
    state: JsonObject,
    persist: boolean,
  ): { age: number; isNew: boolean } {
    const now = this.ctx.runtime.now();
    const fingerprint = sha256Hex(cfg.coc3_ticket);
    if (state.coc3_phone_hash !== fingerprint) {
      state.coc3_phone_hash = fingerprint;
      state.coc3_phone_first_seen = now;
      state.coc3_phone_last_ok = null;
      if (persist) this.ctx.store.saveSeedState(cfg.tail(), state);
      return { age: 0, isNew: true };
    }
    const first = Number(state.coc3_phone_first_seen || now);
    return { age: Math.max(0, now - first), isNew: false };
  }
}
