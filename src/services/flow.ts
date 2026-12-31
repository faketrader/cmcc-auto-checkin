import type { CheckinConfig } from '../core/config';
import {
  aesCbcEncrypt,
  base64EncodeBytes,
  decodeEncryptedJson,
  encodeUtf8,
  md5Hex,
  randomInt,
} from '../core/crypto';
import { errorMessage } from '../core/errors';
import { asNumber, roundTo } from '../core/format';
import {
  type FlowAmounts,
  type FlowPackage,
  type FlowSnapshot,
  isDrainedPackage,
  isFlowSnapshot,
} from '../core/flow-snapshot';
import { HttpClient } from '../core/http';
import { isPhone } from '../core/state';
import { sendBark } from './notifications';
import { parseProfile } from './profile';
import {
  SALT,
  TOK_IV,
  TOK_KEY,
  jsessionidOf,
} from './session';
import {
  cnDateParts,
  formatCnDate,
  formatCnDateTime,
} from '../core/time';
import { isRecord, type JsonObject, type OperationResult } from '../core/types';
import type { ServiceContext } from './context';

export const FLOW_HOST = 'clientaccess.10086.cn';
export const FLOW_PATH = '/biz-orange/BH/newPlanRemainQry/getNewPlanRemainQry';
export const FLOW_URL = `https://${FLOW_HOST}${FLOW_PATH}`;
export const FLOW_RESP_KEY = encodeUtf8('GS7VelkJl5IT1uwQ');
export const FLOW_UA = 'ChinaMobile/12.5.6 (iPhone; iOS 26.7.1; Scale/3.00)';
export const FLOW_BIZ_FIELDS = [
  'tel',
  'sv',
  'nt',
  'sn',
  'prov',
  't',
  'imei',
  'city',
  'ctid',
  'en',
  'sp',
  'reqBody',
  'cid',
  'xk',
  'xc',
  'ak',
  'cv',
  'sb',
  'st',
] as const;
export const FLOW_UNIT: Record<string, number> = { '03': 1, '04': 1024 };
export const FLOW_NIGHT_START = 0;
export const FLOW_NIGHT_END = 7;
export const FLOW_SESSION_DEAD = new Set(['410000', '210000']);
export const FLOW_SNAPSHOT_KEEP = 24 * 3600;
const LIMITED_RE = /日包|天包|周末|小时|周包|闲时|快餐/;

export function flowCookieOf(setCookie: string): string {
  const keep: string[] = [];
  for (const name of ['JSESSIONID', 'UID', 'ticketID']) {
    const match = new RegExp(`(?:^|[;,]\\s*)${name}=([^;,\\s]+)`).exec(setCookie);
    if (match) keep.push(`${name}=${match[1]}`);
  }
  return keep.join('; ');
}

export function decryptFlowResponse(raw: string): JsonObject {
  const decoded = decodeEncryptedJson(raw, FLOW_RESP_KEY, TOK_IV);
  if (!decoded) throw new Error('流量响应解密或解析失败');
  return decoded;
}

export async function queryFlow(
  ctx: ServiceContext,
  cookieInput: string,
  template: JsonObject,
  timeoutSeconds = 25,
  policy?: string,
): Promise<JsonObject> {
  const cookie = flowCookieOf(cookieInput);
  const jsid = jsessionidOf(cookie);
  const payload: JsonObject = {};
  for (const key of FLOW_BIZ_FIELDS) {
    payload[key] =
      key === 'reqBody'
        ? { cellNum: template.tel }
        : template[key] !== undefined
          ? template[key]
          : '';
  }
  const plain = JSON.stringify(payload);
  const ts = String(Math.floor(ctx.runtime.now() * 1000));
  const nonce = String(randomInt(10_000_000, 99_999_999));
  const token = base64EncodeBytes(
    aesCbcEncrypt(
      TOK_KEY,
      TOK_IV,
      encodeUtf8(`${template.xk}_${FLOW_PATH}_${ts}_${nonce}`),
    ),
  );
  const headers = {
    'x-qen': '2',
    Accept: '*/*',
    xs: md5Hex(`${FLOW_URL}_${plain}_${SALT}`),
    'x-sign': md5Hex(`${token}_${ts}_${nonce}_${jsid}`),
    'x-nonce': nonce,
    'x-token': token,
    'Accept-Encoding': 'deflate',
    'Content-Type': 'application/Json',
    'x-time': ts,
    'User-Agent': FLOW_UA,
    Cookie: cookie,
  };
  const client = new HttpClient(ctx.runtime, { policy });
  const response = await client.post(FLOW_URL, {
    headers,
    body: base64EncodeBytes(aesCbcEncrypt(TOK_KEY, TOK_IV, encodeUtf8(plain))),
    timeoutMs: timeoutSeconds * 1000,
    allowRedirects: false,
  });
  if (response.statusCode !== 200) throw new Error(`HTTP ${response.statusCode}`);
  return decryptFlowResponse(response.body);
}

export async function fetchFlow(
  ctx: ServiceContext,
  profile: JsonObject,
  timeoutSeconds = 25,
  policy?: string,
): Promise<JsonObject> {
  const { phone, template } = parseProfile(profile);
  let err = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const cookie = await ctx.session.mintCookie(profile, timeoutSeconds, policy);
    if (!cookie) {
      const hint = ctx.session.lastErrorHint();
      err =
        err ||
        `现签会话失败${hint ? `（${hint}）` : '（见上方 cmcc_session 日志）'}`;
      break;
    }
    const out = await queryFlow(
      ctx,
      cookie,
      template,
      timeoutSeconds,
      policy,
    );
    const code = String(out.retCode);
    if (code === '000000') return out;
    err = `${code} ${out.retDesc || ''}`.trim();
    if (!FLOW_SESSION_DEAD.has(code)) break;
    ctx.session.invalidateMinted(phone, cookie);
  }
  throw new Error(err || '现签会话失败');
}

export function flowMb(value: unknown, unit: unknown): number {
  const parsed = asNumber(value, Number.NaN);
  const multiplier = FLOW_UNIT[String(unit)];
  if (parsed < 0 || !multiplier || !Number.isFinite(parsed * multiplier)) {
    throw new Error('流量数值或单位无效');
  }
  return parsed * multiplier;
}

export interface FlowEntry extends FlowPackage {
  valid: string;
  expired: boolean;
}

function flowList(out: unknown): Record<string, unknown> {
  const body = isRecord(out) ? out.rspBody : undefined;
  const result = isRecord(body) ? body.newPlanRemainQryRes : undefined;
  const list = isRecord(result) ? result.planRemianFlowListRes : undefined;
  if (!isRecord(list)) throw new Error('流量响应缺少套餐信息');
  return list;
}

function flowRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.length || !value.every(isRecord)) {
    throw new Error('流量套餐明细为空或无效');
  }
  return value;
}

function readEntries(list: Record<string, unknown>): FlowEntry[] {
  const rows: FlowEntry[] = [];
  for (const group of flowRecords(list.planRemianFlowRes)) {
    if (String(group.flowtype) !== '0') continue;
    for (const plan of flowRecords(group.planRemianFlowInfoRes)) {
      const amounts: FlowAmounts = { total_mb: 0, used_mb: 0, remain_mb: 0 };
      for (const flow of flowRecords(plan.flowInfoRes)) {
        amounts.total_mb += flowMb(flow.totalRes, flow.unit);
        amounts.used_mb += flowMb(flow.usedRes, flow.unit);
        amounts.remain_mb += flowMb(flow.remainRes, flow.unit);
      }
      const name = String(plan.planName || '').trim();
      const valid = String(plan.validDate || '').trim();
      const id = [plan.planID, valid].filter(Boolean).join('|') || name;
      if (!id) throw new Error('流量套餐缺少标识');
      rows.push({
        id, name, valid, ...amounts,
        expire: String(plan.expireDate || '').trim().replace('T', ' '),
        expired: String(plan.expireFlag) === '1',
      });
    }
  }
  if (!rows.length) throw new Error('流量响应缺少通用套餐');
  return rows;
}

export function flowEntries(out: unknown): FlowEntry[] {
  return readEntries(flowList(out));
}

function flowPackage(entry: FlowEntry): FlowPackage {
  return {
    id: entry.id,
    name: entry.name,
    total_mb: roundTo(entry.total_mb, 1),
    used_mb: roundTo(entry.used_mb, 1),
    remain_mb: roundTo(entry.remain_mb, 1),
    expire: entry.expire,
  };
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function summarizeFlow(out: unknown, now: number) {
  const list = flowList(out);
  const nowString = formatCnDateTime(now);
  const rows = readEntries(list);
  const live: FlowEntry[] = [];
  const expiredIds = new Set<string>();
  let lastGone: FlowEntry | undefined;
  for (const row of rows) {
    if (row.expired || (row.expire && row.expire < nowString)) {
      expiredIds.add(row.id);
      if (!lastGone || row.expire > lastGone.expire) lastGone = row;
    } else {
      live.push(row);
    }
  }
  live.sort((a, b) => {
    const tier = Number(!LIMITED_RE.test(a.name)) - Number(!LIMITED_RE.test(b.name));
    if (tier) return tier;
    const expire = compareStrings(a.expire || '9999', b.expire || '9999');
    if (expire) return expire;
    const carry = (a.name.includes('结转') ? 0 : 1) - (b.name.includes('结转') ? 0 : 1);
    if (carry) return carry;
    const valid = compareStrings(a.valid, b.valid);
    if (valid) return valid;
    return b.remain_mb - a.remain_mb;
  });
  const snapshot = {
    updated_at: Math.trunc(now),
    ok: true,
    error: null,
    total: {
      total_mb: roundTo(live.reduce((sum, row) => sum + row.total_mb, 0), 1),
      used_mb: roundTo(live.reduce((sum, row) => sum + row.used_mb, 0), 1),
      remain_mb: roundTo(live.reduce((sum, row) => sum + row.remain_mb, 0), 1),
      server_remain_mb: list.limiteRemainNum == null ? 0 : flowMb(list.limiteRemainNum, list.unit),
    },
    packages: live.map(flowPackage),
    expired_last: lastGone ? flowPackage(lastGone) : null,
  } satisfies FlowSnapshot;
  return { snapshot, expiredIds };
}

export function normalizeFlow(out: unknown, now = Date.now() / 1000) {
  return summarizeFlow(out, now).snapshot;
}

interface DailyUsage {
  d: string;
  cum_mb: number;
  used_mb?: number;
}

function isDailyUsage(value: unknown): value is DailyUsage {
  return isRecord(value) && typeof value.d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.d) &&
    Number.isFinite(value.cum_mb) && (value.used_mb === undefined || Number.isFinite(value.used_mb));
}

type PackageBalance = Omit<FlowPackage, 'used_mb'>;
type FlowReport = Pick<FlowSnapshot, 'total' | 'drained_last' | 'avg_daily_mb_7d'> & {
  packages: PackageBalance[];
};

function isPackageBalance(value: unknown): value is PackageBalance {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string' &&
    typeof value.expire === 'string' && Number.isFinite(value.total_mb) && Number.isFinite(value.remain_mb);
}

export async function snapshotAndPush(
  ctx: ServiceContext,
  snap: FlowReport,
  state: JsonObject,
  _tail: string,
  barkUrl: string,
  now: number,
  { policy, expiredIds }: { policy?: string; expiredIds?: ReadonlySet<string> } = {},
): Promise<void> {
  const today = formatCnDate(now);
  const daily: DailyUsage[] = Array.isArray(state.daily)
    ? state.daily.filter(isDailyUsage).filter((item) => item.d < today).slice(-29) : [];
  const entry: DailyUsage = {
    d: today,
    cum_mb: roundTo(snap.total.used_mb, 1),
  };
  const previous = daily.length ? daily[daily.length - 1] : undefined;
  // The carrier resets the counter each month. Don't report a multi-day gap as
  // one day's consumption when a refresh was missed.
  if (previous && previous.d === formatCnDate(now - 86400)) {
    const baseline = previous.d.slice(0, 7) === today.slice(0, 7) ? previous.cum_mb : 0;
    entry.used_mb = roundTo(Math.max(0, entry.cum_mb - baseline), 1);
  }
  const weekStart = formatCnDate(now - 7 * 86400);
  const used = daily.filter((item) => item.d >= weekStart)
    .map((item) => item.used_mb).filter((value) => value !== undefined);
  daily.push(entry);
  state.daily = daily;
  snap.avg_daily_mb_7d = used.length
    ? roundTo(used.reduce((sum, value) => sum + value, 0) / used.length, 1)
    : null;

  const pushes = isRecord(state.pushes) ? state.pushes : {};
  state.pushes = pushes;
  const { remain_mb: remain, total_mb: total } = snap.total;
  if (
    barkUrl && total &&
    (remain < total * 0.1 || remain < 1024) &&
    pushes.low !== today
  ) {
    const sent = await sendBark(
      ctx,
      barkUrl,
      '流量快用完了',
      `剩余 ${Math.round(remain)} MB（${Math.round((remain / total) * 100)}%），共 ${(total / 1024).toFixed(1)} GB`,
      policy,
    );
    if (sent) pushes.low = today;
  }

  const nowString = formatCnDateTime(now);
  const before = new Map<string, PackageBalance>();
  for (const item of Array.isArray(state.packages) ? state.packages : []) {
    if (isPackageBalance(item)) before.set(item.id, item);
  }
  const balances = new Map(snap.packages.map((pkg) => [pkg.id, pkg.remain_mb]));
  let drained = isDrainedPackage(state.drained_last) ? state.drained_last : undefined;
  for (const [pid, old] of before) {
    // expireFlag can invalidate a package before its scheduled expiry date.
    if (old.remain_mb <= 0 || expiredIds?.has(pid)) continue;
    const nowRemain = balances.get(pid);
    if (nowRemain !== undefined && nowRemain > 0) continue;
    const expire = old.expire;
    if (nowRemain === undefined && expire && expire <= nowString) continue;
    const name = old.name || pid;
    const key = `done:${pid}`;
    if (barkUrl && !pushes[key] && await sendBark(ctx, barkUrl, '流量包用完了', name, policy)) {
      pushes[key] = today;
    }
    const candidate = {
      id: pid,
      name,
      total_mb: old.total_mb,
      expire,
      at: Math.trunc(now),
    };
    if (
      !drained ||
      candidate.at > drained.at ||
      (candidate.at === drained.at && candidate.expire >= (drained.expire || ''))
    ) {
      drained = candidate;
      state.drained_last = candidate;
    }
  }
  state.packages = snap.packages;
  if (drained && now - drained.at < 7 * 86400) {
    snap.drained_last = drained;
  }
}

export function flowSnapshotPath(tail: string, nowMs: number): string {
  return `flow-snapshot:${tail}:${nowMs}`;
}

function flowSnapshotIndexKey(tail: string): string {
  return `flow-snapshot-index:${tail}`;
}

export function writeFlowSnapshot(
  ctx: ServiceContext,
  tail: string,
  snap: FlowSnapshot | JsonObject,
  now: number,
): string {
  const nowMs = Math.trunc(now * 1000);
  ctx.store.setJson(flowSnapshotPath(tail, nowMs), snap);
  ctx.store.setJson(`flow-latest:${tail}`, snap);
  const index = ctx.store.getJson<number[]>(flowSnapshotIndexKey(tail), []);
  if (!index.includes(nowMs)) index.push(nowMs);
  ctx.store.setJson(flowSnapshotIndexKey(tail), index);
  return flowSnapshotPath(tail, nowMs);
}

export function pruneFlowSnapshots(ctx: ServiceContext, tail: string, now: number): void {
  const cutoff = Math.trunc(now * 1000) - FLOW_SNAPSHOT_KEEP * 1000;
  const index = ctx.store.getJson<number[]>(flowSnapshotIndexKey(tail), []);
  const keep: number[] = [];
  for (const value of index) {
    if (value < cutoff) ctx.store.remove(flowSnapshotPath(tail, value));
    else keep.push(value);
  }
  ctx.store.setJson(flowSnapshotIndexKey(tail), keep);
}

export interface FlowOptions {
  dryRun?: boolean;
  force?: boolean;
}

export class FlowService {
  constructor(private readonly ctx: ServiceContext) {}

  async run(cfg: CheckinConfig, options: FlowOptions = {}): Promise<OperationResult> {
    const log = this.ctx.logger.child('cmcc_flow');
    const dry = Boolean(options.dryRun);
    const force = Boolean(options.force);
    const phone = cfg.phone;
    if (!isPhone(phone)) {
      const message = '流量查询需要合法手机号';
      log.error(message);
      return { rc: 2, summary: message, lines: [message] };
    }
    this.ctx.store.bindPhone(phone);
    const tail = phone.slice(-4);
    const now = this.ctx.runtime.now();
    const parts = cnDateParts(now);
    if (!force && parts.hour >= FLOW_NIGHT_START && parts.hour < FLOW_NIGHT_END) {
      log.info('夜间时段，跳过');
      return { rc: 0, summary: '夜间时段，跳过', lines: ['夜间时段，跳过'], data: { skipped: 'night' } };
    }
    if (!dry) {
      const storageIssue = this.ctx.runtime.flowStorageIssue?.();
      if (storageIssue) {
        log.error(storageIssue);
        return {
          rc: 3,
          summary: storageIssue,
          lines: storageIssue.split('\n'),
          data: { iCloudAvailable: false },
        };
      }
    }
    const state = this.ctx.store.flowState(tail);
    const blocked = this.ctx.session.riskBlockedUntil(phone);
    if (blocked > now) {
      const message = `风控静默中，跳过（至 ${formatCnDateTime(blocked).slice(5, 16)}）`;
      log.info(message);
      return { rc: 0, summary: message, lines: [message], data: { skipped: 'risk' } };
    }
    if (!dry && this.ctx.runtime.syncFlowWidget) {
      const syncMessage = this.ctx.runtime.syncFlowWidget(state, this.ctx.store.slotForPhone(phone));
      if (syncMessage) {
        if (syncMessage.startsWith('同步')) log.error(syncMessage);
        else log.info(syncMessage);
      }
    }
    let snap: FlowSnapshot;
    let expiredIds: ReadonlySet<string>;
    const policy = cfg.network_policy || undefined;
    try {
      const profile = this.ctx.session.profileForConfig(cfg);
      if (!profile) throw new Error('没有可用的会话模板或 profile');
      if (String(profile.phone) !== phone) throw new Error('会话模板与账号手机号不符');
      const response = await fetchFlow(this.ctx, profile, 25, policy);
      ({ snapshot: snap, expiredIds } = summarizeFlow(response, this.ctx.runtime.now()));
      snap.phone_tail = tail;
      this.ctx.session.noteSessionOk(phone);
    } catch (error) {
      const message = errorMessage(error);
      const last = this.latest(tail);
      const previous = {
        ...(isFlowSnapshot(last, tail) ? last : { updated_at: 0 }),
        phone_tail: tail,
        ok: false,
        error: message,
      };
      const failures = asNumber(state.fail) + 1;
      const summary = dry ? `抓取失败: ${message}` : `抓取失败(${failures}): ${message}`;
      log.error(summary);
      if (!dry) {
        state.fail = failures;
        this.ctx.store.saveFlowState(tail, state);
        if (failures === 3 && cfg.bark_url) {
          await sendBark(this.ctx, cfg.bark_url, '流量刷新连续失败', message, policy);
        }
        const failedAt = this.ctx.runtime.now();
        writeFlowSnapshot(this.ctx, tail, previous, failedAt);
        pruneFlowSnapshots(this.ctx, tail, failedAt);
      }
      return { rc: 1, summary, lines: [summary], data: previous };
    }

    const recovered = Number(state.fail || 0) >= 3;
    state.fail = 0;
    await snapshotAndPush(
      this.ctx,
      snap,
      state,
      tail,
      dry ? '' : cfg.bark_url,
      snap.updated_at,
      { policy, expiredIds },
    );
    snap.error = null;
    if (dry) {
      const summary = JSON.stringify(snap, null, 1);
      log.info(summary);
      return { rc: 0, summary, lines: summary.split('\n'), data: snap };
    }
    this.ctx.store.saveFlowState(tail, state);
    if (recovered && cfg.bark_url) {
      await sendBark(
        this.ctx,
        cfg.bark_url,
        '流量刷新已恢复',
        `剩余 ${Math.round(snap.total.remain_mb)} MB`,
        policy,
      );
    }
    const writtenAt = this.ctx.runtime.now();
    const path = writeFlowSnapshot(this.ctx, tail, snap, writtenAt);
    pruneFlowSnapshots(this.ctx, tail, writtenAt);
    const summary = `OK 剩余 ${Math.round(snap.total.remain_mb)} MB / ${snap.packages.length} 个包 → ${path}`;
    log.info(summary);
    return {
      rc: 0,
      summary,
      lines: [summary],
      data: snap,
    };
  }

  latest(tail: string): JsonObject | undefined {
    return this.ctx.store.getJson<JsonObject | undefined>(`flow-latest:${tail}`, undefined);
  }

  snapshot(tail: string, timestampMs?: number): JsonObject | undefined {
    if (timestampMs === undefined) return this.latest(tail);
    return this.ctx.store.getJson<JsonObject | undefined>(
      flowSnapshotPath(tail, timestampMs),
      undefined,
    );
  }

  listSnapshots(tail: string): number[] {
    return this.ctx.store.getJson<number[]>(flowSnapshotIndexKey(tail), []);
  }
}
