import { CheckinConfig } from '../core/config';
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  base64DecodeBytes,
  base64EncodeBytes,
  decodeUtf8,
  encodeUtf8,
  md5Hex,
  randomInt,
} from '../core/crypto';
import { errorMessage } from '../core/errors';
import { asNumber, roundTo } from '../core/format';
import { HttpClient } from '../core/http';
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
import type { JsonObject, OperationResult } from '../core/types';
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
    const match = new RegExp(`${name}=([^;,\\s]+)`).exec(setCookie);
    if (match) keep.push(`${name}=${match[1]}`);
  }
  return keep.join('; ');
}

export function decryptFlowResponse(raw: string): JsonObject {
  let text = raw.trim();
  for (let round = 0; round < 2; round++) {
    let plain = '';
    try {
      const first = base64DecodeBytes(text);
      const candidates: Uint8Array[] = [first];
      try {
        const inner = decodeUtf8(first);
        if (inner && /^[A-Za-z0-9+/=\s]+$/.test(inner)) {
          candidates.push(base64DecodeBytes(inner));
        }
      } catch {
        // Single-layer ciphertext is binary.
      }
      for (const encrypted of candidates) {
        try {
          plain = decodeUtf8(aesCbcDecrypt(FLOW_RESP_KEY, TOK_IV, encrypted));
          if (plain.startsWith('{')) return JSON.parse(plain) as JsonObject;
        } catch {
          // Try the next layer.
        }
      }
    } catch {
      break;
    }
    if (!plain) break;
    text = plain;
  }
  throw new Error(`响应解不开: ${JSON.stringify(raw.slice(0, 60))}`);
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
  const phone = String(profile.phone || '');
  let err = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const cookie = await ctx.session.mintCookie(profile);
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
      (profile.template || {}) as JsonObject,
      timeoutSeconds,
      policy,
    );
    const code = String(out.retCode);
    if (code === '000000') {
      ctx.session.noteSessionOk(phone);
      return out;
    }
    err = `${code} ${out.retDesc || ''}`.trim();
    if (!FLOW_SESSION_DEAD.has(code)) break;
    ctx.session.invalidateMinted(phone);
  }
  throw new Error(err || '现签会话失败');
}

export function flowMb(value: unknown, unit: unknown): number {
  const parsed = asNumber(value, Number.NaN);
  if (!Number.isFinite(parsed)) return 0;
  return parsed * (FLOW_UNIT[String(unit)] ?? 1);
}

export interface FlowEntry {
  id: string;
  name: string;
  valid: string;
  expire: string;
  expired: boolean;
  total_mb: number;
  used_mb: number;
  remain_mb: number;
}

export function flowEntries(out: JsonObject): FlowEntry[] {
  const result = out.rspBody?.newPlanRemainQryRes || {};
  const rows: FlowEntry[] = [];
  for (const group of result.planRemianFlowListRes?.planRemianFlowRes || []) {
    if (String(group.flowtype) !== '0') continue;
    for (const plan of group.planRemianFlowInfoRes || []) {
      const flows = plan.flowInfoRes || [];
      if (!flows.length) continue;
      rows.push({
        id:
          [plan.planID, plan.validDate].filter(Boolean).join('|') ||
          plan.planName ||
          '',
        name: String(plan.planName || '').trim(),
        valid: String(plan.validDate || '').trim(),
        expire: String(plan.expireDate || '').trim(),
        expired: String(plan.expireFlag) === '1',
        total_mb: flows.reduce(
          (sum: number, flow: JsonObject) => sum + flowMb(flow.totalRes, flow.unit),
          0,
        ),
        used_mb: flows.reduce(
          (sum: number, flow: JsonObject) => sum + flowMb(flow.usedRes, flow.unit),
          0,
        ),
        remain_mb: flows.reduce(
          (sum: number, flow: JsonObject) => sum + flowMb(flow.remainRes, flow.unit),
          0,
        ),
      });
    }
  }
  return rows;
}

function flowPackage(entry: FlowEntry): JsonObject {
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

export function normalizeFlow(out: JsonObject, nowValue?: number): JsonObject {
  const now = nowValue ?? Date.now() / 1000;
  const result = out.rspBody?.newPlanRemainQryRes || {};
  const list = result.planRemianFlowListRes || {};
  const nowString = formatCnDateTime(now);
  const rows = flowEntries(out);
  const gone = rows.filter(
    (row) => row.expired || (row.expire && row.expire < nowString),
  );
  const goneSet = new Set(gone);
  const live = rows.filter((row) => !goneSet.has(row));
  let lastGone: FlowEntry | undefined;
  for (const row of gone) {
    if (!lastGone || row.expire > lastGone.expire) lastGone = row;
  }
  const liveSorted = [...live].sort((a, b) => {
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
  return {
    updated_at: Math.trunc(now),
    ok: true,
    error: null,
    total: {
      total_mb: roundTo(live.reduce((sum, row) => sum + row.total_mb, 0), 1),
      used_mb: roundTo(live.reduce((sum, row) => sum + row.used_mb, 0), 1),
      remain_mb: roundTo(live.reduce((sum, row) => sum + row.remain_mb, 0), 1),
      server_remain_mb: flowMb(list.limiteRemainNum, list.unit),
    },
    packages: liveSorted.map(flowPackage),
    expired_last: lastGone ? flowPackage(lastGone) : null,
  };
}

async function flowNotify(
  ctx: ServiceContext,
  barkUrl: string,
  title: string,
  body: string,
): Promise<void> {
  if (!barkUrl) return;
  try {
    const client = new HttpClient(ctx.runtime);
    const url = `${barkUrl.replace(/\/+$/, '')}/${encodeURIComponent(title)}/${encodeURIComponent(body)}`;
    await client.get(url, { timeoutMs: 10000 });
  } catch {
    // Best-effort Bark delivery, matching the reference widget refresher.
  }
}

export async function snapshotAndPush(
  ctx: ServiceContext,
  snap: JsonObject,
  state: JsonObject,
  _tail: string,
  barkUrl: string,
  now: number,
): Promise<void> {
  const today = formatCnDate(now);
  const daily: JsonObject[] = Array.isArray(state.daily)
    ? state.daily.filter((entry) => entry.d !== today)
    : [];
  const entry: JsonObject = {
    d: today,
    cum_mb: roundTo(snap.total.used_mb, 1),
  };
  const previous = daily.length ? daily[daily.length - 1] : undefined;
  if (previous && Object.prototype.hasOwnProperty.call(previous, 'cum_mb')) {
    entry.used_mb = roundTo(
      Math.max(0, Number(entry.cum_mb) - Number(previous.cum_mb)),
      1,
    );
  }
  daily.push(entry);
  state.daily = daily.slice(-30);
  const used = (state.daily as JsonObject[])
    .filter((item) => item.d !== today && item.used_mb !== undefined)
    .slice(-7)
    .map((item) => Number(item.used_mb));
  snap.avg_daily_mb_7d = used.length
    ? roundTo(used.reduce((sum, value) => sum + value, 0) / used.length, 1)
    : null;

  if (!state.pushes || typeof state.pushes !== 'object') state.pushes = {};
  const pushes = state.pushes as JsonObject;
  const remain = Number(snap.total.remain_mb);
  const total = Number(snap.total.total_mb);
  if (
    total &&
    (remain < total * 0.1 || remain < 1024) &&
    pushes.low !== today
  ) {
    await flowNotify(
      ctx,
      barkUrl,
      '流量快用完了',
      `剩余 ${Math.round(remain)} MB（${Math.round((remain / total) * 100)}%），共 ${(total / 1024).toFixed(1)} GB`,
    );
    pushes.low = today;
  }

  const nowString = formatCnDateTime(now);
  const before = new Map<string, JsonObject>();
  for (const item of Array.isArray(state.packages) ? state.packages : []) {
    before.set(String(item.id), item);
  }
  let drained: JsonObject | undefined =
    state.drained_last && typeof state.drained_last === 'object'
      ? state.drained_last
      : undefined;
  for (const [pid, old] of before) {
    if (Number(old.remain_mb) <= 0) continue;
    const current = (snap.packages as JsonObject[]).find((item) => item.id === pid);
    const nowRemain = current ? Number(current.remain_mb) : undefined;
    if (nowRemain !== undefined && nowRemain > 0) continue;
    const expire = String(old.expire || '');
    if (nowRemain === undefined && expire && expire <= nowString) continue;
    const name = String(old.name || pid);
    const key = `done:${pid}`;
    if (!pushes[key]) {
      await flowNotify(ctx, barkUrl, '流量包用完了', name);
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
      Number(candidate.at) > Number(drained.at) ||
      (Number(candidate.at) === Number(drained.at) &&
        candidate.expire >= String(drained.expire || ''))
    ) {
      drained = candidate;
      state.drained_last = candidate;
    }
  }
  state.packages = snap.packages;
  if (drained && now - Number(drained.at) < 7 * 86400) {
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
  snap: JsonObject,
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
    if (!phone) {
      return { rc: 2, summary: 'config 里没有 phone', lines: ['config 里没有 phone'] };
    }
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
    this.ctx.store.bindPhone(phone);
    const state = this.ctx.store.flowState(tail);
    const blocked = this.ctx.session.riskBlockedUntil(phone);
    if (blocked > now) {
      const message = `风控静默中，跳过（至 ${formatCnDateTime(blocked).slice(5, 16)}）`;
      log.info(message);
      return { rc: 0, summary: message, lines: [message], data: { skipped: 'risk' } };
    }
    if (!dry && this.ctx.runtime.syncFlowWidget) {
      const syncMessage = this.ctx.runtime.syncFlowWidget(state, tail);
      if (syncMessage) {
        if (syncMessage.startsWith('同步')) log.error(syncMessage);
        else log.info(syncMessage);
      }
    }
    let snap: JsonObject;
    try {
      const profile = this.ctx.session.profileForConfig(cfg);
      if (!profile) throw new Error('没有可用的会话模板或 profile');
      snap = normalizeFlow(
        await fetchFlow(this.ctx, profile, 25, cfg.network_policy || undefined),
        now,
      );
      snap.phone_tail = tail;
    } catch (error) {
      state.fail = Number(state.fail || 0) + 1;
      this.ctx.store.saveFlowState(tail, state);
      let previous: JsonObject;
      try {
        previous = this.ctx.store.getJson<JsonObject>(`flow-latest:${tail}`, {});
        previous.ok = false;
        previous.error = errorMessage(error);
      } catch {
        previous = {
          updated_at: 0,
          ok: false,
          error: errorMessage(error),
          phone_tail: tail,
        };
      }
      log.error(`抓取失败(${state.fail}): ${errorMessage(error)}`);
      if (state.fail === 3) {
        await flowNotify(this.ctx, cfg.bark_url, '流量刷新连续失败', errorMessage(error));
      }
      if (!dry) {
        writeFlowSnapshot(this.ctx, tail, previous, now);
        pruneFlowSnapshots(this.ctx, tail, now);
        this.ctx.store.saveFlowState(tail, state);
      }
      return {
        rc: 1,
        summary: `抓取失败(${state.fail}): ${errorMessage(error)}`,
        lines: [`抓取失败(${state.fail}): ${errorMessage(error)}`],
        data: previous,
      };
    }

    const recovered = Number(state.fail || 0) >= 3;
    state.fail = 0;
    await snapshotAndPush(
      this.ctx,
      snap,
      state,
      tail,
      dry ? '' : cfg.bark_url,
      now,
    );
    snap.error = null;
    if (dry) {
      const summary = JSON.stringify(snap, null, 1);
      log.info(summary);
      return { rc: 0, summary, lines: summary.split('\n'), data: snap };
    }
    this.ctx.store.saveFlowState(tail, state);
    if (recovered) {
      await flowNotify(
        this.ctx,
        cfg.bark_url,
        '流量刷新已恢复',
        `剩余 ${Math.round(snap.total.remain_mb)} MB`,
      );
    }
    const path = writeFlowSnapshot(this.ctx, tail, snap, now);
    pruneFlowSnapshots(this.ctx, tail, now);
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
