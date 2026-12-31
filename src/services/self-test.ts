import {
  aesCbcEncrypt,
  base64EncodeBytes,
  encodeUtf8,
} from '../core/crypto';
import { Logger } from '../core/logger';
import { isDrainedPackage } from '../core/flow-snapshot';
import { MemoryStore } from '../core/state';
import type { JsonObject, Runtime, TransportRequest, TransportResponse } from '../core/types';
import fixture from '../../fixtures/flow_sample.json';
import {
  fetchFlow,
  FlowService,
  FLOW_RESP_KEY,
  normalizeFlow,
  pruneFlowSnapshots,
  snapshotAndPush,
  writeFlowSnapshot,
  flowSnapshotPath,
} from './flow';
import { SessionService } from './session';
import type { ServiceContext } from './context';
import { TOK_IV } from './session';
import { createContext } from './context';
import { formatCnDate } from '../core/time';

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`self-test: ${message}`);
}

function beijingTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number {
  return (Date.UTC(year, month - 1, day, hour, minute, 0, 0) - 8 * 3600 * 1000) / 1000;
}

function quietRuntime(
  base: Runtime,
  store: MemoryStore,
  transport?: (request: TransportRequest) => Promise<TransportResponse>,
): Runtime {
  return {
    kind: 'test',
    version: base.version,
    store,
    transport: { request: transport || (async () => ({ statusCode: 200, headers: {}, body: '' })) },
    environment: {},
    sleep: async () => undefined,
    now: () => Date.now() / 1000,
    log: () => undefined,
    notify: () => undefined,
  };
}

function flowRow(pid: string, name: string, valid: string, expire: string): JsonObject {
  return {
    planID: pid,
    planName: name,
    validDate: valid,
    expireDate: expire,
    expireFlag: 0,
    flowInfoRes: [
      { totalRes: '3072', usedRes: '0', remainRes: '3072', unit: '03' },
    ],
  };
}

function wrapFlow(plans: JsonObject[]): JsonObject {
  return {
    rspBody: {
      newPlanRemainQryRes: {
        planRemianFlowListRes: {
          planRemianFlowRes: [{ flowtype: 0, planRemianFlowInfoRes: plans }],
        },
      },
    },
  };
}

export async function runSelfTests(baseRuntime: Runtime): Promise<{ summary: string; total: JsonObject }> {
  const memory = new MemoryStore();
  const quiet = quietRuntime(baseRuntime, memory);
  const quietLogger = new Logger(quiet, 'self-test');
  const sessionSummary = new SessionService(quiet, quietLogger).selfTest(new MemoryStore());

  const fixtureNow = beijingTime(2026, 11, 20, 22, 42);
  const snap = normalizeFlow(fixture, fixtureNow);
  assert(snap.ok === true, 'fixture ok');
  assert(snap.total.remain_mb > 3900 && snap.total.remain_mb < 4100, 'fixture total');
  assert(
    Math.abs(snap.total.remain_mb - snap.total.server_remain_mb) < 10,
    '我方累加与接口聚合值不符',
  );
  assert(snap.packages.length === 8, 'fixture package count');
  assert(snap.packages[0]?.expire === '2026-11-21 08:06:42', 'fixture 扣缴顺序');
  const rollover = snap.packages.filter((pkg) => String(pkg.id).startsWith('G245489C'));
  assert(
    rollover.length === 2 &&
      rollover.reduce((sum, pkg) => sum + pkg.total_mb, 0) === 22147,
    'fixture rollover',
  );
  assert(snap.packages.every((pkg) => Boolean(pkg.expire)), '每个包都必须有有效期');
  assert(
    snap.expired_last && String(snap.expired_last.expire).startsWith('2026-11-20'),
    'expired_last',
  );
  assert(
    snap.packages.every((pkg) => !String(pkg.name).includes('云盘')),
    '定向流量不该出现',
  );
  assert(
    JSON.stringify(snap.packages.slice(2).map((pkg) => pkg.name)) ===
      JSON.stringify([
        '5元5G7天包(20261118-20261125)',
        '全家享99元套餐(2023版)20GB流量(可共享)（上月结转）',
        '10086流量关怀享3GB1个月(线上)',
        '统一营销流量月包-1GB',
        '统一营销流量月包-3GB',
        '全家享99元套餐(2023版)20GB流量(可共享)',
      ]),
    '扣缴顺序不符',
  );

  const longTerm = wrapFlow([
    flowRow(
      'B',
      '全家享99元套餐20GB流量(可共享)',
      '2026-09-01 00:00:00',
      '2029-09-01 00:00:00',
    ),
    flowRow(
      'A',
      '统一营销流量月包-3GB',
      '2026-11-16 21:20:43',
      '2026-12-01 00:00:00',
    ),
  ]);
  const longOrder = normalizeFlow(longTerm, fixtureNow).packages.map(
    (pkg) => pkg.name,
  );
  assert(
    JSON.stringify(longOrder) ===
      JSON.stringify(['统一营销流量月包-3GB', '全家享99元套餐20GB流量(可共享)']),
    '长期合同顺序错误',
  );

  const limited = wrapFlow([
    flowRow(
      'A',
      '统一营销流量月包-3GB',
      '2026-11-16 21:20:43',
      '2026-12-01 00:00:00',
    ),
    flowRow(
      'B',
      '5元5G7天包(20261125-20261202)',
      '2026-11-25 14:34:05',
      '2026-12-02 00:00:00',
    ),
  ]);
  const limitedOrder = normalizeFlow(
    limited,
    beijingTime(2026, 11, 27, 11, 14),
  ).packages.map((pkg) => pkg.name);
  assert(
    limitedOrder[0] === '5元5G7天包(20261125-20261202)',
    '限时等级优先顺序错误',
  );

  const weekend = wrapFlow([
    flowRow(
      'A',
      '统一营销流量月包-3GB',
      '2026-11-16 21:20:43',
      '2026-12-01 00:00:00',
    ),
    flowRow(
      'B',
      '5元5G7天包(20261125-20261202)',
      '2026-11-25 14:34:05',
      '2026-12-02 00:00:00',
    ),
    flowRow(
      'C',
      '1元10GB周末流量包（全国）(20261128-20261130)',
      '2026-11-28 00:00:00',
      '2026-11-30 00:00:00',
    ),
  ]);
  const weekendOrder = normalizeFlow(
    weekend,
    beijingTime(2026, 11, 29, 19, 54),
  ).packages.map((pkg) => pkg.name);
  assert(
    weekendOrder[0] === '1元10GB周末流量包（全国）(20261128-20261130)' &&
      weekendOrder[1] === '5元5G7天包(20261125-20261202)' &&
      weekendOrder[2] === '统一营销流量月包-3GB',
    '周末包顺序错误',
  );

  const grant = (valid: string, total: number, used: number): JsonObject => ({
    flowtype: 0,
    planRemianFlowInfoRes: [
      {
        planID: 'G305641',
        planName: '统一营销流量日包-100MB',
        validDate: `2026-11-23 ${valid}`,
        expireDate: `2026-11-24 ${valid}`,
        expireFlag: 0,
        flowInfoRes: [
          {
            totalRes: String(total),
            usedRes: String(used),
            remainRes: String(total - used),
            unit: '03',
          },
        ],
      },
    ],
  });
  const twice = {
    rspBody: {
      newPlanRemainQryRes: {
        planRemianFlowListRes: {
          planRemianFlowRes: [
            grant('14:18:42', 100, 100),
            grant('19:15:27', 100, 66),
          ],
        },
      },
    },
  };
  const two = normalizeFlow(twice, beijingTime(2026, 11, 24, 7, 0));
  assert(two.packages.length === 2, '两次日包发放必须分成两行');
  assert(
    JSON.stringify(two.packages.map((pkg) => pkg.total_mb)) === '[100,100]',
    '日包总量错误',
  );
  assert(two.total.remain_mb === 34, '日包余量错误');

  const day = 86400;
  const state: JsonObject = { fail: 0, pushes: {}, daily: [] };
  const transportCalls: string[] = [];
  const pushRuntime = quietRuntime(baseRuntime, new MemoryStore(), async (request) => {
    transportCalls.push(request.url);
    return { statusCode: 200, headers: {}, body: '{}' };
  });
  const pushCtx = createContext(pushRuntime, new Logger(pushRuntime, 'self-test'));
  for (const [index, cumulative] of [1000, 1500, 1800].entries()) {
    await snapshotAndPush(
      pushCtx,
      {
        total: makeTotal(5000, cumulative),
        packages: [],
      },
      state,
      '0000',
      '',
      1795000000 + index * day,
    );
  }
  assert(
    Array.isArray(state.daily) && JSON.stringify(state.daily.map((item: JsonObject) => item.used_mb ?? null)) ===
      '[null,500,300]',
    '每日增量计算错误',
  );

  const pkg = {
    id: 'X',
    name: '日包',
    total_mb: 2048,
    remain_mb: 10,
    expire: '2026-11-23 08:00:00',
  };
  const drain: JsonObject = { fail: 0, pushes: {}, daily: [] };
  await snapshotAndPush(
    pushCtx,
    {
      total: makeTotal(2048, 2038),
      packages: [pkg],
    },
    drain,
    '0000',
    '',
    1795000000,
  );
  assert(!drain.drained_last, '没归零不算用完');
  await snapshotAndPush(
    pushCtx,
    {
      total: makeTotal(2048, 2048),
      packages: [{ ...pkg, remain_mb: 0 }],
    },
    drain,
    '0000',
    '',
    1795000900,
  );
  assert(isDrainedPackage(drain.drained_last) && drain.drained_last.id === 'X' &&
    drain.drained_last.at === 1795000900, '用完记录错误');

  const replayToday = formatCnDate(1795001800);
  const replay: JsonObject = {
    fail: 0,
    pushes: { low: replayToday, 'done:X': replayToday },
    daily: [],
    packages: [pkg],
  };
  const beforeReplay = transportCalls.length;
  await snapshotAndPush(
    pushCtx,
    {
      total: makeTotal(2048, 2048),
      packages: [{ ...pkg, remain_mb: 0 }],
    },
    replay,
    '0000',
    'https://bark.example.test/push',
    1795001800,
  );
  assert(transportCalls.length === beforeReplay, '已推送过的用完事件不应重复通知');

  const dead = {
    id: 'Y',
    name: '周包',
    total_mb: 1024,
    remain_mb: 300,
    expire: '2026-11-18 20:00:00',
  };
  const expired: JsonObject = { fail: 0, pushes: {}, daily: [], packages: [dead] };
  await snapshotAndPush(
    pushCtx,
    { total: makeTotal(2048, 0), packages: [] },
    expired,
    '0000',
    '',
    1795005000,
  );
  assert(!expired.drained_last, '到期作废不是用完');
  const pair: JsonObject = {
    fail: 0,
    pushes: {},
    daily: [],
    packages: [
      { ...pkg, id: 'A', expire: '2026-11-19 08:00:00' },
      { ...pkg, id: 'B', expire: '2026-11-20 08:00:00' },
    ],
  };
  await snapshotAndPush(
    pushCtx,
    { total: makeTotal(2048, 2048), packages: [] },
    pair,
    '0000',
    '',
    1795005000,
  );
  assert(isDrainedPackage(pair.drained_last) && pair.drained_last.id === 'B', '同轮多个包归零应留到期更晚的');

  const retentionRuntime = quietRuntime(baseRuntime, new MemoryStore());
  const retentionCtx = createContext(retentionRuntime, new Logger(retentionRuntime, 'self-test'));
  writeFlowSnapshot(retentionCtx, '0000', { updated_at: 1 }, 100);
  writeFlowSnapshot(retentionCtx, '0000', { updated_at: 2 }, 200);
  assert(flowSnapshotPath('0000', 3000) === 'flow-snapshot:0000:3000', '快照路径错误');
  pruneFlowSnapshots(retentionCtx, '0000', 100 + 86400 + 1);
  assert(
    JSON.stringify(new FlowService(retentionCtx).listSnapshots('0000')) ===
      '[200000]',
    '只清 24h 前的轮转快照',
  );

  const responseQueue: JsonObject[] = [
    { retCode: '410000', retDesc: '会话空闲超时' },
    { retCode: '000000', rspBody: {} },
  ];
  const fetchRuntime = quietRuntime(baseRuntime, new MemoryStore(), async () => {
    const payload = responseQueue.shift() || {};
    const encrypted = base64EncodeBytes(
      aesCbcEncrypt(
        FLOW_RESP_KEY,
        TOK_IV,
        encodeUtf8(JSON.stringify(payload)),
      ),
    );
    return { statusCode: 200, headers: {}, body: encrypted };
  });
  const fetchCtx: ServiceContext = createContext(fetchRuntime, new Logger(fetchRuntime, 'self-test'));
  const invalidations: string[] = [];
  fetchCtx.session.mintCookie = async () => 'JSESSIONID=x';
  fetchCtx.session.invalidateMinted = (phone: string) => invalidations.push(phone);
  fetchCtx.session.noteSessionOk = () => undefined;
  const fetched = await fetchFlow(fetchCtx, {
    phone: '13800000000',
    template: { tel: '13800000000', xk: 'test' },
  });
  assert(fetched.retCode === '000000', 'fetch 未重签重试');
  assert(invalidations.length === 1, 'fetch 应失效缓存一次');

  const summary =
    `${sessionSummary}；流量解析、排序、通知去重、快照轮转全部通过 ${JSON.stringify(snap.total)}`;
  return { summary, total: snap.total };
}

function makeTotal(total: number, used: number) {
  return {
    total_mb: total,
    used_mb: used,
    remain_mb: total - used,
  };
}
