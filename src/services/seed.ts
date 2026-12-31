import type { CheckinConfig } from '../core/config';
import { sha256Hex, uuidV4 } from '../core/crypto';
import { errorMessage, safeMessage } from '../core/errors';
import { HttpClient } from '../core/http';
import type { Logger } from '../core/logger';
import { isPhone } from '../core/state';
import { formatCnDate } from '../core/time';
import { isRecord, type OperationResult } from '../core/types';
import type { ServiceContext } from './context';
import { notify } from './notifications';

export const SEED_BASE = 'https://dev.coc.10086.cn/coc3/coc3-market-activity';
export const SEED_LOGIN_URL = 'https://dev.coc.10086.cn/coc3/gr/login/ssoRights/userLoginV2';
export const SEED_PAGE_URL =
  'https://dev.coc.10086.cn/coc3/canvas/rightsmarket-h5-canvas/online/2026dmycj?pageRecorded=true';
export const SEED_PAGE_KEY = '2026dmycj';
export const SEED_ACTIVITY_ID = 17692;
export const SEED_TASK_LIST_ID = 55;
export const SEED_SIGN_TASK_ID = 3115;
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

type Fields = Record<string, unknown>;
type EntryId = string | number;

interface SeedResponse {
  resultCode: number | string;
  msg: string;
  data?: unknown;
}

type TicketResult =
  | { ok: true; ticket: string }
  | { ok: false; message: string; rejected: boolean };

function loginRejected(response: Fields): boolean {
  if (response.resultCode === -516 || response.resultCode === '-516') return true;
  return typeof response.msg === 'string' &&
    /(?:登录|凭证|令牌|会话|ticket|token)(?:状态|信息)?(?:已)?(?:失效|过期|无效|失败)|未登录|重新登录|请先?登录/i.test(response.msg);
}

function nonnegativeInt(value: unknown): number | undefined {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0
    ? number
    : undefined;
}

function isEntryId(value: unknown): value is EntryId {
  return typeof value === 'string'
    ? value.trim().length > 0
    : typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function saveSeedState(ctx: ServiceContext, cfg: CheckinConfig, state: Fields): void {
  if (!cfg.phone) return;
  try {
    ctx.store.saveSeedState(cfg.tail(), state);
  } catch (error) {
    ctx.logger.warn(`豆苗状态写入失败: ${errorMessage(error)}`);
  }
}

export function seedTargetKey(task: Fields): string {
  const url = String(task.unfinishRedirectUrl || '');
  const match = /\/online\/([^/?#]+)/.exec(url);
  return match?.[1] ?? '';
}

class SeedAPI {
  private readonly client: HttpClient;
  private ticket = '';
  private expired = false;

  constructor(
    private readonly ctx: ServiceContext,
    private readonly cfg: CheckinConfig,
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

  async login(ticket: string): Promise<TicketResult> {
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
        allowRedirects: false,
      });
      if (response.statusCode < 200 || response.statusCode >= 300) {
        return { ok: false, message: `豆苗换签接口 HTTP ${response.statusCode}`, rejected: false };
      }
      const resp = response.json<unknown>();
      if (!isRecord(resp)) return { ok: false, message: '豆苗换签响应异常', rejected: false };
      const token = isRecord(resp.data) ? resp.data.token : undefined;
      const code = resp.resultCode;
      const rejected = loginRejected(resp);
      if (rejected || (code != null && code !== 0 && !(typeof code === 'string' && /^0+$/.test(code))) ||
          typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token)) {
        return { ok: false, message: 'coc3_ticket 换签失败，未取得活动令牌', rejected };
      }
      const mask = isRecord(resp.data) ? resp.data.mobileMask : undefined;
      if (this.cfg.phone && typeof mask === 'string' && /^1[\d*]{10}$/.test(mask) &&
          Array.from(mask).some((digit, index) => digit !== '*' && digit !== this.cfg.phone[index])) {
        return { ok: false, message: '豆苗凭证与配置手机号不匹配', rejected: false };
      }
      this.ticket = ticket;
      this.client.defaults.phone = token;
      return { ok: true, ticket };
    } catch {
      return { ok: false, message: '豆苗换签请求失败或响应非 JSON', rejected: false };
    }
  }

  message(value: unknown, fallback = ''): string {
    let text = typeof value === 'string' && value.trim() ? value : fallback;
    for (const key of [this.ticket, this.client.defaults.phone]) {
      if (key) text = text.split(key).join('[已隐藏]');
    }
    return safeMessage(text).slice(0, 150);
  }

  private async post(path: string, body: Fields, readOnly = false): Promise<SeedResponse> {
    const expired = { resultCode: -516, msg: '豆苗登录已失效' };
    if (this.expired) return expired;
    // Only replay reads. A lost reply to a sign, task or claim may hide a committed write.
    const attempts = readOnly ? 2 : 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const response = await this.client.post(`${SEED_BASE}${path}`, {
          json: body,
          timeoutMs: 30000,
          allowRedirects: false,
        });
        if (response.statusCode < 200 || response.statusCode >= 300) {
          return { resultCode: `HTTP_${response.statusCode}`, msg: '网关请求失败' };
        }
        let data: unknown;
        try {
          data = response.json<unknown>();
        } catch {
          return { resultCode: 'INVALID_RESPONSE', msg: '响应非 JSON' };
        }
        if (!isRecord(data)) return { resultCode: 'INVALID_RESPONSE', msg: '响应格式错误' };
        if (loginRejected(data)) {
          this.expired = true;
          return expired;
        }
        const code = typeof data.resultCode === 'string' && /^-?\d+$/.test(data.resultCode)
          ? Number(data.resultCode) : data.resultCode;
        if (typeof code !== 'number' || !Number.isSafeInteger(code)) {
          return { resultCode: 'INVALID_RESPONSE', msg: '响应缺少有效结果码' };
        }
        return {
          resultCode: code,
          msg: this.message(data.msg),
          data: typeof data.data === 'string' ? this.message(data.data) : data.data,
        };
      } catch {
        if (attempt < attempts) await this.ctx.runtime.sleep(1000);
      }
    }
    return { resultCode: 'NETWORK_ERROR', msg: readOnly ? '网络请求失败' : '网络异常，操作结果未知' };
  }

  home(): Promise<SeedResponse> {
    return this.post('/api/activity/slgCredits/getSlgCreditsHomePage', {
      activityId: SEED_ACTIVITY_ID,
    }, true);
  }

  async growth(): Promise<{ ok: true; value: number } | { ok: false; message: string }> {
    const response = await this.post('/api/activity/slgCredits/queryGrowthValue', {
      activityId: SEED_ACTIVITY_ID,
    }, true);
    if (response.resultCode !== 0) {
      return { ok: false, message: `${response.resultCode} ${response.msg}`.trim() };
    }
    const value = isRecord(response.data) ? nonnegativeInt(response.data.growthValue) : undefined;
    return value === undefined
      ? { ok: false, message: '阳光值字段无效' }
      : { ok: true, value };
  }

  tasks(): Promise<SeedResponse> {
    return this.post('/cmpp-manage/task/getGrowthTaskList', {
      taskListId: SEED_TASK_LIST_ID,
    }, true);
  }

  signInfo(): Promise<SeedResponse> {
    return this.post('/cmpp-manage/task/getTaskSignInfo', {
      taskId: SEED_SIGN_TASK_ID,
      needQyCredits: 1,
      needLimit: 0,
    }, true);
  }

  sign(): Promise<SeedResponse> {
    const body: Fields = {
      taskId: SEED_SIGN_TASK_ID,
      channelCode: this.cfg.coc3_channel,
      needLimit: 0,
    };
    if (this.cfg.coc3_wtac) {
      body.wtAc = this.cfg.coc3_wtac;
      body.wtAcId = uuidV4();
    }
    return this.post('/cmpp-manage/task/accumulateSign', body);
  }

  visit(taskId: EntryId, visitUrl: string): Promise<SeedResponse> {
    return this.post('/cmpp-manage/task/visit', {
      channelCode: this.cfg.coc3_channel,
      visitUrl,
      taskId,
    });
  }

  share(taskId: EntryId): Promise<SeedResponse> {
    return this.post('/cmpp-manage/task/share', {
      channelCode: this.cfg.coc3_channel,
      visitUrl: SEED_PAGE_KEY,
      taskId,
    });
  }

  claim(recordId: EntryId): Promise<SeedResponse> {
    return this.post('/api/activity/slgCredits/getGrowthBubble', {
      activityId: SEED_ACTIVITY_ID,
      creditsRecordId: recordId,
      referer: SEED_PAGE_KEY,
      channelNo: this.cfg.coc3_channel,
    });
  }
}

interface SignResult {
  ok: boolean;
  line: string;
}

async function runSeedSign(
  ctx: ServiceContext,
  cfg: CheckinConfig,
  api: SeedAPI,
  state: Fields,
  dryRun: boolean,
): Promise<SignResult> {
  const today = formatCnDate(ctx.runtime.now());
  if (state.last_sign_date === today) return { ok: true, line: '今日已签到（本地记录），跳过' };
  const info = await api.signInfo();
  if (info.resultCode !== 0) {
    return { ok: false, line: `签到信息获取失败: ${info.resultCode} ${info.msg}` };
  }
  const count = isRecord(info.data) ? nonnegativeInt(info.data.accumulateCount) : undefined;
  if (count === undefined) return { ok: false, line: '签到信息获取失败: 累计天数无效' };
  const remember = (signed: number, line: string): SignResult => {
    if (!dryRun) {
      state.last_sign_date = today;
      state.last_sign_count = signed;
      saveSeedState(ctx, cfg, state);
    }
    return { ok: true, line };
  };
  const lastCount = nonnegativeInt(state.last_sign_count);
  if (lastCount !== undefined && count > lastCount) {
    return remember(count, '今日已签到（签到天数已增加），跳过');
  }
  if (lastCount === undefined && count > 0) {
    return remember(count, '检测到已有签到记录，今日不重复签到');
  }
  if (dryRun) return { ok: true, line: `签到状态：累计 ${count} 天，今日待签到` };
  const { resultCode, msg, data } = await api.sign();
  if (resultCode === 0 && Array.isArray(data) && data.length && data.every(isRecord)) {
    const names = data.map(award => api.message(award.awardName, '奖励')).join('、');
    return remember(count + 1, `签到成功：${names}`);
  }
  // 500 and 502 are activity-specific codes on successful HTTP responses.
  if (resultCode === 500 || resultCode === 502 || /已签|重复签到/.test(msg)) {
    return remember(count, `今日已签到（${msg || resultCode}），跳过`);
  }
  return { ok: false, line: `签到失败: ${resultCode} ${msg || '未返回签到结果'}` };
}

type SeedTask = {
  taskId: EntryId;
  taskType: number;
  title: string;
  status: number;
  target: string;
};

function parseTasks(value: unknown): SeedTask[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tasks = new Map<string, SeedTask>();
  for (const item of value) {
    if (!isRecord(item) || !isEntryId(item.taskId)) return undefined;
    const taskType = nonnegativeInt(item.taskType);
    const isFinish = nonnegativeInt(item.isFinish);
    if (taskType === undefined || isFinish === undefined) return undefined;
    const key = String(item.taskId);
    const existing = tasks.get(key);
    if (existing && existing.taskType !== taskType) return undefined;
    if (existing && (existing.status === 1 || isFinish === 0)) continue;
    tasks.set(key, {
      taskId: item.taskId,
      taskType,
      title: typeof item.taskMainTitle === 'string' ? item.taskMainTitle : '',
      status: isFinish,
      target: seedTargetKey(item),
    });
  }
  return Array.from(tasks.values());
}

async function runSeedTasks(
  ctx: ServiceContext,
  api: SeedAPI,
  dryRun: boolean,
): Promise<{ lines: string[]; done: number; ok: boolean }> {
  const response = await api.tasks();
  const tasks = response.resultCode === 0 ? parseTasks(response.data) : undefined;
  if (!tasks) {
    const reason = response.resultCode === 0 ? '任务数据无效' : `${response.resultCode} ${response.msg}`;
    return { lines: [`任务清单获取失败: ${reason}`], done: 0, ok: false };
  }
  const lines: string[] = [];
  const accepted = new Set<string>();
  let done = 0;
  let ok = true;
  for (const { taskId, taskType, title: rawTitle, target, status } of tasks) {
    if (status === 1) continue;
    const title = api.message(rawTitle, `任务${taskId}`);
    if (status !== 0) {
      lines.push(`· ${title}（状态 ${status}，跳过）`);
      continue;
    }
    const skipReason = SEED_SKIP_REASONS[taskType];
    if (skipReason || ![1, 2, 4, 5].includes(taskType)) {
      lines.push(`· ${title}（${skipReason || '类型 ' + taskType}，跳过）`);
      continue;
    }
    if (taskType !== 2 && !target) {
      lines.push(`· ${title}（缺少目标页，跳过）`);
      continue;
    }
    if (dryRun) {
      const action = taskType === 2 ? '分享，可自动完成'
        : taskType === 1 ? '浏览/直播，可自动完成' : '领取/关注类，将尝试';
      lines.push(`→ ${title}（${action}）`);
      continue;
    }
    const submit = () => taskType === 2 ? api.share(taskId) : api.visit(taskId, target);
    let outcome = await submit();
    if (typeof outcome.data === 'string' && outcome.data.includes('频繁')) {
      await ctx.runtime.sleep(5000);
      outcome = await submit();
    }
    if (outcome.resultCode !== 0 || outcome.data === false) {
      lines.push(`✗ ${title}：${outcome.msg || outcome.resultCode || '上报失败'}`);
      ok = false;
      if (outcome.resultCode === -516) return { lines, done, ok };
    } else if (outcome.data == null || outcome.data === true) {
      lines.push(`✓ ${title} 已上报`);
      accepted.add(String(taskId));
    } else {
      lines.push(`· ${title}：${typeof outcome.data === 'string' ? outcome.data : '未确认任务结果'}`);
      if (typeof outcome.data !== 'string' || outcome.data.includes('频繁')) ok = false;
    }
    await ctx.runtime.sleep((0.8 + Math.random() * 0.7) * 1000);
  }
  if (accepted.size) {
    await ctx.runtime.sleep(2000);
    const check = await api.tasks();
    const updated = check.resultCode === 0 ? parseTasks(check.data) : undefined;
    if (!updated) {
      lines.push(`· 任务状态复查失败: ${check.msg || '任务数据无效'}`);
      ok = false;
    } else {
      done = updated.filter(task => accepted.has(String(task.taskId)) && task.status === 1).length;
      const pending = accepted.size - done;
      if (pending) lines.push(`· 复查：${pending} 个任务状态待刷新`);
    }
  }
  if (!lines.length) lines.push('任务已全部完成');
  return { lines, done, ok };
}

interface Credit {
  id: EntryId;
  name: string;
  amount: number;
}

function parseCredits(data: unknown): Credit[] | undefined {
  if (!isRecord(data)) return undefined;
  const entries = data.unreceivedCreditsVOList ?? [];
  if (!Array.isArray(entries)) return undefined;
  const credits = new Map<string, Credit>();
  for (const record of entries) {
    if (!isRecord(record) || !isEntryId(record.recordId)) return undefined;
    const amount = nonnegativeInt(record.showNum);
    if (amount === undefined) return undefined;
    const id = record.recordId;
    credits.set(String(id), { id, name: typeof record.showName === 'string' ? record.showName : '', amount });
  }
  return Array.from(credits.values());
}

async function claimAllSeed(
  ctx: ServiceContext,
  api: SeedAPI,
  dryRun: boolean,
): Promise<{ lines: string[]; got: number; ok: boolean }> {
  const response = await api.home();
  const records = response.resultCode === 0 ? parseCredits(response.data) : undefined;
  if (!records) {
    const reason = response.resultCode === 0 ? '待领记录无效' : `${response.resultCode} ${response.msg}`;
    return { lines: [`待领阳光值获取失败: ${reason}`], got: 0, ok: false };
  }
  if (!records.length) return { lines: ['待领阳光值：无'], got: 0, ok: true };
  if (dryRun) {
    const total = records.reduce((sum, record) => sum + record.amount, 0);
    const names = records.map(record => `${api.message(record.name, '阳光值')}+${record.amount}`).join('、');
    return {
      lines: [`待领阳光值 ${records.length} 条（共 ${total}）：${names}`],
      got: 0,
      ok: true,
    };
  }
  const lines: string[] = [];
  let got = 0;
  let ok = true;
  for (const { id, name: rawName, amount } of records) {
    const name = api.message(rawName, '阳光值');
    const result = await api.claim(id);
    if (result.resultCode === 0 && result.data !== false) {
      lines.push(`✓ 领取 ${name} +${amount}`);
      got += amount;
    } else {
      lines.push(`✗ 领取 ${name} 失败: ${result.msg || result.resultCode || '领取未确认'}`);
      ok = false;
      if (result.resultCode === -516) break;
    }
    await ctx.runtime.sleep(500);
  }
  return { lines, got, ok };
}

export interface SeedOptions {
  dryRun?: boolean;
  noSign?: boolean;
  noClaim?: boolean;
  notifyResult?: boolean;
}

interface SeedResult {
  growth_before: number;
  growth_after: number | null;
  task_done: number;
  claimed: number;
}

function trackToken(state: Fields, ticket: string, now: number): { age: number; isNew: boolean } {
  const fingerprint = sha256Hex(ticket);
  const first = Number(state.coc3_phone_first_seen);
  if (state.coc3_phone_hash !== fingerprint || !Number.isFinite(first) || first <= 0 || first > now) {
    state.coc3_phone_hash = fingerprint;
    state.coc3_phone_first_seen = now;
    return { age: 0, isNew: true };
  }
  return { age: now - first, isNew: false };
}

export class SeedService {
  private readonly log: Logger;

  constructor(private readonly ctx: ServiceContext) {
    this.log = ctx.logger.child('cmcc_seed');
  }

  private async login(api: SeedAPI, cfg: CheckinConfig): Promise<TicketResult | undefined> {
    const first = cfg.coc3_ticket ? await api.login(cfg.coc3_ticket) : undefined;
    if (!cfg.phone || first?.ok || (first && !first.rejected)) return first;
    const profile = this.ctx.session.profileForConfig(cfg);
    if (!profile) return first;
    const ticket = await this.ctx.session.mintCookie(profile, 25, cfg.network_policy || undefined);
    if (!ticket) {
      return { ok: false, message: this.ctx.session.lastErrorHint() || '豆苗现签失败', rejected: false };
    }
    if (ticket === cfg.coc3_ticket && first) return first;
    return api.login(ticket);
  }

  async run(cfg: CheckinConfig, options: SeedOptions = {}): Promise<OperationResult<SeedResult>> {
    const dryRun = Boolean(options.dryRun);
    const shouldNotify = options.notifyResult !== false && !dryRun;
    const failure = async (message: string): Promise<OperationResult<SeedResult>> => {
      this.log.warn(message);
      if (shouldNotify) await notify(this.ctx, cfg, 'AI豆苗养成记', `${message}\n手机尾号 ${cfg.tail()}`);
      return { rc: 1, summary: message, lines: [message] };
    };
    if (cfg.phone && !isPhone(cfg.phone)) return failure('手机号格式不正确');
    this.ctx.store.bindPhone(cfg.phone);
    const api = new SeedAPI(this.ctx, cfg);
    const login = await this.login(api, cfg);
    if (!login) {
      const message = '未配置 coc3_ticket 或会话模板，跳过 AI豆苗养成记';
      this.log.info(message);
      return { rc: 0, summary: message, lines: [message] };
    }
    if (!login.ok) return failure(login.message);
    const initial = await api.growth();
    if (!initial.ok) return failure(`豆苗活动接口探测失败: ${initial.message}`);
    const state = cfg.phone ? this.ctx.store.seedState(cfg.tail()) : {};
    const now = this.ctx.runtime.now();
    const { age } = trackToken(state, login.ticket, now);
    if (!dryRun) {
      state.coc3_phone_last_ok = now;
      saveSeedState(this.ctx, cfg, state);
    }
    const tokenLine = `coc3_ticket 已服役 ${fmtAge(age)}（token 每次现签）`;
    const sign = options.noSign
      ? { ok: true, line: '跳过签到' }
      : await runSeedSign(this.ctx, cfg, api, state, dryRun);
    const tasks = await runSeedTasks(this.ctx, api, dryRun);
    const credits = options.noClaim
      ? { lines: ['跳过领取'], got: 0, ok: true }
      : await claimAllSeed(this.ctx, api, dryRun);
    const final = dryRun ? initial : await api.growth();
    const lagged = final.ok && credits.got > 0 && final.value < initial.value + credits.got;
    const lines = [
      `[凭证] ${tokenLine}`,
      `[签到] ${sign.line}`,
      ...tasks.lines,
      ...credits.lines,
      `[阳光值] ${initial.value} → ${final.ok ? final.value : '?'}` +
        (credits.got ? `（本次领取 +${credits.got}）` : '') +
        (lagged ? '（入账延迟，请以活动页余额为准）' : ''),
    ];
    if (!final.ok) lines.push(`[阳光值] 复查失败: ${final.message}`);
    const summary = lines.join('\n');
    this.log.info(summary);
    if (shouldNotify) await notify(this.ctx, cfg, 'AI豆苗养成记', `${summary}\n手机尾号 ${cfg.tail()}`);
    return {
      rc: sign.ok && tasks.ok && credits.ok && final.ok ? 0 : 1,
      summary,
      lines,
      data: {
        growth_before: initial.value,
        growth_after: final.ok ? final.value : null,
        task_done: tasks.done,
        claimed: credits.got,
      },
    };
  }

  async checkAuth(cfg: CheckinConfig): Promise<OperationResult<{ growth: number }>> {
    const failure = (message: string) => {
      this.log.warn(message);
      return { rc: 1, summary: message, lines: [message] };
    };
    if (!cfg.coc3_ticket) return failure('未配置 coc3_ticket');
    if (cfg.phone && !isPhone(cfg.phone)) return failure('手机号格式不正确');
    this.ctx.store.bindPhone(cfg.phone);
    const api = new SeedAPI(this.ctx, cfg);
    const login = await api.login(cfg.coc3_ticket);
    if (!login.ok) return failure(login.message);
    const growth = await api.growth();
    if (!growth.ok) return failure(`活动接口探测失败: ${growth.message}`);
    const state = cfg.phone ? this.ctx.store.seedState(cfg.tail()) : {};
    const { age, isNew } = trackToken(state, login.ticket, this.ctx.runtime.now());
    const lines = [
      isNew ? 'coc3_ticket 有效' : `coc3_ticket 有效，已服役 ${fmtAge(age)}`,
      `活动接口探测通过，当前阳光值 ${growth.value}`,
    ];
    const summary = lines.join('\n');
    this.log.info(summary);
    return { rc: 0, summary, lines, data: { growth: growth.value } };
  }
}
