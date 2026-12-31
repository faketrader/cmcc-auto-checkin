import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  aesCbcEncrypt,
  base64EncodeBytes,
  encodeUtf8,
} from '../src/core/crypto';
import { CheckinConfig } from '../src/core/config';
import { isFlowSnapshot } from '../src/core/flow-snapshot';
import { HttpClient } from '../src/core/http';
import { parseQuery, parseUrl } from '../src/core/url';
import fixture from '../fixtures/flow_sample.json';
import {
  ExtraService,
  runLottery,
  runMarkTasks,
} from '../src/services/extra';
import { exchangeSession } from '../src/services/cmcc';
import { FeeService } from '../src/services/fee';
import {
  FlowService,
  FLOW_RESP_KEY,
  FLOW_URL,
  flowCookieOf,
  normalizeFlow,
  snapshotAndPush,
} from '../src/services/flow';
import { SeedService } from '../src/services/seed';
import {
  REQ_IV,
  RESP_KEY,
  REFRESH_PATH,
  SESSION_UA,
  TOK_IV,
} from '../src/services/session';
import { createTestContext, header, MockRuntime, response } from './helpers';
import { MockCloud, bearerCookie, createCloudRuntime } from './cloud';

const NOW = Date.UTC(2026, 11, 31, 2, 0, 0) / 1000;

function encrypted(key: Uint8Array, iv: Uint8Array, payload: unknown): string {
  return base64EncodeBytes(
    aesCbcEncrypt(key, iv, encodeUtf8(JSON.stringify(payload))),
  );
}

test('seed service refreshes token, signs, reports tasks and claims credits', async () => {
  let growthCalls = 0;
  let visited = false;
  const runtime = new MockRuntime((request) => {
    const url = parseUrl(request.url);
    if (url.pathname === '/coc3/gr/login/ssoRights/userLoginV2') {
      assert.equal(header(request, 'phone'), '');
      const body = JSON.parse(request.body || '{}');
      assert.equal(body.ticket, 'seed-ticket');
      assert.equal(body.ticketType, 11);
      return response(200, {
        resultCode: 0,
        data: { token: 'seed-phone-token', mobileMask: '151****0000' },
      });
    }
    assert.equal(header(request, 'phone'), 'seed-phone-token');
    if (url.pathname.endsWith('/queryGrowthValue')) {
      growthCalls++;
      return response(200, {
        resultCode: 0,
        data: { growthValue: growthCalls === 1 ? 100 : 110 },
      });
    }
    if (url.pathname.endsWith('/getTaskSignInfo')) {
      return response(200, { resultCode: 0, data: { accumulateCount: 0 } });
    }
    if (url.pathname.endsWith('/accumulateSign')) {
      const body = JSON.parse(request.body || '{}');
      assert.equal(body.taskId, 3115);
      assert.ok(body.wtAcId);
      return response(200, {
        resultCode: 0,
        data: [{ awardName: '10阳光值' }],
      });
    }
    if (url.pathname.endsWith('/getGrowthTaskList')) {
      return response(200, {
        resultCode: 0,
        data: [
          {
            taskId: 88,
            taskType: 1,
            taskMainTitle: '浏览活动',
            isFinish: visited ? 1 : 0,
            unfinishRedirectUrl: 'https://dev.coc.10086.cn/online/ai-page?x=1',
          },
          {
            taskId: 99,
            taskType: 3,
            taskMainTitle: '订购会员',
            isFinish: 0,
          },
        ],
      });
    }
    if (url.pathname.endsWith('/visit')) {
      const body = JSON.parse(request.body || '{}');
      assert.equal(body.visitUrl, 'ai-page');
      visited = true;
      return response(200, { resultCode: 0, data: null });
    }
    if (url.pathname.endsWith('/getSlgCreditsHomePage')) {
      return response(200, {
        resultCode: 0,
        data: {
          unreceivedCreditsVOList: [
            { recordId: 5, showName: '浏览奖励', showNum: 10 },
          ],
        },
      });
    }
    if (url.pathname.endsWith('/getGrowthBubble')) {
      assert.equal(JSON.parse(request.body || '{}').creditsRecordId, 5);
      return response(200, { resultCode: 0, data: true });
    }
    throw new Error(`unexpected ${request.method} ${request.url}`);
  }, { now: NOW });
  const { ctx } = createTestContext(runtime);
  const cfg = new CheckinConfig({
    phone: '15100000000',
    app_token: 'app',
    coc3_ticket: 'seed-ticket',
  });
  const result = await new SeedService(ctx).run(cfg);
  assert.equal(result.rc, 0);
  assert.equal(growthCalls, 2);
  assert.equal(result.data?.task_done, 1);
  assert.match(result.summary, /签到成功：10阳光值/);
  assert.match(result.summary, /浏览活动 已上报/);
  assert.match(result.summary, /订购会员（需真实办理\/订购，跳过）/);
  assert.match(result.summary, /领取 浏览奖励 \+10/);
  assert.match(result.summary, /\[阳光值\] 100 → 110（本次领取 \+10）/);
  const state = JSON.parse(runtime.store.get('seed-state:0000') || '{}');
  assert.equal(state.last_sign_count, 1);
  assert.equal(typeof state.coc3_phone_hash, 'string');
  assert.equal(state.coc3_phone_hash.includes('seed-ticket'), false);
});

test('fee service queries balances using current AES envelope and session cookie', async () => {
  const runtime = new MockRuntime((request) => {
    const url = parseUrl(request.url);
    assert.equal(url.pathname.startsWith('/i/v1/fee/real/'), true);
    assert.equal(parseQuery(url.search).channel, '11');
    assert.match(parseQuery(url.search).time || '', /^\d{8}/);
    assert.equal(header(request, 'provcode'), '240');
    assert.match(header(request, 'cookie'), /^jsessionid-.+=fee-cookie$/);
    assert.match(header(request, 'payphoneno'), /^UG8rZ0lFWEZha3h3cXZxc29jUU1Xdz0900$/);
    return response(200, {
      retCode: '000000',
      data: {
        outParam:
          'MXRjU0VVTFdTU3N3ZXA3Qm8zWFpRWGNUb1NSeStNUFN3ZU1SNFpjYng1M0srRWFVdk9naktuZEplSnBXSHBFUg==',
      },
    });
  }, { now: NOW });
  const { ctx } = createTestContext(runtime);
  const cfg = new CheckinConfig({
    phone: '15100000000',
    app_token: 'app',
    fee_session_cookie: 'fee-cookie',
    fee_prov_code: '240',
  });
  const result = await new FeeService(ctx).run(cfg);
  assert.equal(result.rc, 0, result.summary);
  assert.match(result.summary, /话费余额: 12\.34 元/);
  assert.match(result.summary, /实时话费: 8\.90 元/);
});

test('flow service refreshes, writes rotated snapshots and reuses minted session', async () => {
  const localNow = (Date.UTC(2026, 10, 20, 22, 42, 0, 0) - 8 * 3600 * 1000) / 1000;
  let autoLoginCalls = 0;
  let flowCalls = 0;
  const runtime = new MockRuntime((request) => {
    if (request.url === `https://client.app.coc.10086.cn${REFRESH_PATH}`) {
      autoLoginCalls++;
      assert.equal(request.method, 'POST');
      assert.equal(request.policy, 'direct');
      assert.equal(header(request, 'user-agent'), SESSION_UA);
      assert.match(header(request, 'x-sign'), /^[0-9a-f]{32}$/);
      return response(
        200,
        encrypted(RESP_KEY, REQ_IV, {
          retCode: '000000',
          rspBody: { validityTerm: 1800000000000, provinceName: '湖南' },
        }),
        {
          'set-cookie': [
            'JSESSIONID=flow-session; Path=/; Secure',
            'UID=flow-user; Path=/; Secure',
            'ticketID=ChangSha; Path=/; Secure',
          ],
        },
      );
    }
    if (request.url === FLOW_URL) {
      flowCalls++;
      assert.equal(request.policy, 'direct');
      assert.equal(header(request, 'x-qen'), '2');
      assert.match(header(request, 'cookie'), /JSESSIONID=flow-session/);
      assert.match(header(request, 'x-token'), /^[A-Za-z0-9+/=]+$/);
      return response(
        200,
        encrypted(FLOW_RESP_KEY, TOK_IV, fixture),
      );
    }
    throw new Error(`unexpected ${request.method} ${request.url}`);
  }, { now: localNow });
  const { ctx } = createTestContext(runtime);
  const cfg = new CheckinConfig({
    phone: '15100000000',
    app_token: '',
    session_template: { tel: '15100000000', xk: 'xk-flow', st: 2 },
    network_policy: 'direct',
  });
  const service = new FlowService(ctx);
  const first = await service.run(cfg);
  assert.equal(first.rc, 0);
  assert.ok(isFlowSnapshot(first.data, cfg.tail()));
  assert.equal(first.data.packages.length, 8);
  assert.equal(first.data.total.remain_mb, 3977);
  assert.equal(autoLoginCalls, 1);
  assert.equal(flowCalls, 1);
  const latest = service.latest('0000');
  assert.ok(isFlowSnapshot(latest, cfg.tail()));
  assert.equal(latest.total.remain_mb, 3977);
  assert.deepEqual(service.listSnapshots('0000').length, 1);

  runtime.currentNow += 900;
  const second = await service.run(cfg);
  assert.equal(second.rc, 0);
  assert.equal(autoLoginCalls, 1);
  assert.equal(flowCalls, 2);
  assert.equal(service.listSnapshots('0000').length, 2);
  assert.equal(JSON.parse(runtime.store.get('flow-state:0000') || '{}').fail, 0);
});

test('extra mark tasks completes jump handshake and claims AI bean award', async () => {
  let finishCalls = 0;
  const openToken = ['open', 'token', '1'].join('-');
  const cloud = new MockCloud((request) => {
    const url = parseUrl(request.url);
    bearerCookie(request);
    if (url.pathname.endsWith('/mark/task/taskList')) {
      return response(200, {
        code: 'SUCCESS',
        data: {
          tasks: [
            {
              taskId: 't1',
              taskName: '体验任务',
              status: 0,
              taskClasifiName: '功能体验',
              jumpUrl: `https://wx.10086.cn/jump-target?taskToken=${openToken}`,
            },
            {
              taskId: 'ext',
              taskName: '外部合作',
              status: 0,
              taskClasifiName: '外部合作区',
            },
          ],
        },
      });
    }
    if (url.pathname.endsWith('/mark/task/taskInfo')) {
      return response(200, {
        code: 'SUCCESS',
        data: { taskType: 1, scanTime: 0, taskToken: '' },
      });
    }
    if (url.pathname.endsWith('/mark/task/finishTask')) {
      finishCalls++;
      return response(200, { code: 'FAIL', msg: '需要特殊处理' });
    }
    if (url.pathname === '/jump-target') {
      return response(200, 'visited');
    }
    if (
      url.pathname === '/hlwyxhdhub/api/open/_pub/task/getOneTaskInfo'
    ) {
      assert.equal(JSON.parse(request.body || '{}').jtToken, openToken);
      return response(200, { code: 'SUCCESS', data: { cToken: 'ct-1', scanTime: 0 } });
    }
    if (url.pathname === '/hlwyxhdhub/api/open/_pub/task/openFinish') {
      assert.equal(JSON.parse(request.body || '{}').cToken, 'ct-1');
      return response(200, { code: 'SUCCESS' });
    }
    if (url.pathname.endsWith('/mark/task/getTaskAward')) {
      assert.equal(JSON.parse(request.body || '{}').taskId, 't1');
      return response(200, { code: 'SUCCESS', data: { awardNum: 5 } });
    }
    throw new Error(`unexpected ${request.method} ${request.url}`);
  }, 'app-token');
  const runtime = createCloudRuntime(cloud, { now: NOW });
  const { ctx } = createTestContext(runtime);
  const cfg = new CheckinConfig({
    phone: '15100000000',
    app_token: 'app-token',
  });
  const exchanged = await exchangeSession(ctx, cfg);
  const line = await runMarkTasks(
    ctx,
    exchanged.client,
    exchanged.referer,
    cfg,
    false,
  );
  assert.equal(finishCalls, 2);
  assert.match(line, /AI豆任务 1 个待办，完成 1 个，跳过 0 个/);
  assert.equal(
    cloud.exchanges.some(
      (item) =>
        item.actUrl.includes('/hlwyxhdhub/act-wedrecharge/1024101716') &&
        item.tokenName === 'HLWHD_SESSION_TOKEN',
    ),
    true,
  );
  assert.ok(runtime.logs.some((entry) => entry.includes('体验任务 +5')));
});

test('extra games dry-run covers all three activity definitions', async () => {
  const cloud = new MockCloud((request) => {
    const url = parseUrl(request.url);
    bearerCookie(request);
    if (url.pathname.endsWith('/diySaturdayGame/getClockInStatus')) {
      return response(200, { code: 'SUCCESS', data: { signed: false } });
    }
    if (url.pathname.endsWith('/sign/querySignStatus')) {
      return response(200, { code: 'SUCCESS', data: { todaySignFlag: '0' } });
    }
    if (url.pathname.includes('/diyTask/list/')) {
      return response(200, { code: 'SUCCESS', data: [] });
    }
    if (url.pathname.includes('/diyLottery/period/remain/')) {
      return response(200, {
        code: 'SUCCESS',
        data: { remainGameVal: 0, remain: 0 },
      });
    }
    if (url.pathname.endsWith('/task/queryDiyVideoTask')) {
      return response(200, { code: 'SUCCESS', data: { undoTodayTaskList: [] } });
    }
    throw new Error(`unexpected ${request.method} ${request.url}`);
  }, 'app-token');
  const runtime = createCloudRuntime(cloud, { now: NOW });
  const { ctx } = createTestContext(runtime);
  const cfg = new CheckinConfig({
    phone: '15100000000',
    app_token: 'app-token',
  });
  const { rc, lines } = await new ExtraService(ctx).runGames(cfg, true);
  assert.equal(rc, 0, lines.join('\n'));
  assert.equal(cloud.exchanges.length, 3);
  assert.equal(
    lines.some((line) => line.includes('周六游戏中心: [dry-run] 今日未打卡')),
    true,
    JSON.stringify(lines),
  );
  assert.equal(
    lines.some((line) => line.includes('追剧领福利: [dry-run] 今日未打卡')),
    true,
    JSON.stringify(lines),
  );
  assert.equal(
    lines.some((line) => line.includes('玩游戏抽话费（周任务） 代币任务')),
    true,
    JSON.stringify(lines),
  );
});

test('empty lottery results count as a miss and stop_on_miss halts immediately', async () => {
  let draws = 0;
  const runtime = new MockRuntime((request) => {
    if (request.url.endsWith('/diyLottery/period/remain/comp')) {
      return response(200, {
        code: 'SUCCESS',
        data: { remainGameVal: 30, remain: 3 },
      });
    }
    if (request.url.endsWith('/diyLottery/lotterySafely/comp')) {
      draws++;
      return response(200, { code: 'SUCCESS', data: [{}] });
    }
    throw new Error(`unexpected ${request.method} ${request.url}`);
  }, { now: NOW, autoAdvanceSleep: true });
  const { ctx } = createTestContext(runtime);
  const client = new HttpClient(runtime);
  const summary = await runLottery(
    ctx,
    client,
    'https://wx.10086.cn/referer',
    {
      component: 'comp',
      wallet_key: 'remainGameVal',
      cost: 10,
      count_key: 'remain',
      label: '游戏币',
      stop_on_miss: true,
    },
    false,
  );
  assert.equal(draws, 1);
  assert.match(summary, /已抽 1 次/);
  assert.match(summary, /未中奖\(即停\)/);
});

test('flow run records failure state and failed snapshot when profile is missing', async () => {
  const runtime = new MockRuntime(() => {
    throw new Error('must not access network without a profile');
  }, { now: NOW });
  const { ctx } = createTestContext(runtime);
  const cfg = new CheckinConfig({ phone: '15100000000', app_token: 'app-token' });
  const result = await new FlowService(ctx).run(cfg);
  assert.equal(result.rc, 1);
  assert.match(result.summary, /profile/);
  assert.equal(JSON.parse(runtime.store.get('flow-state:0000') || '{}').fail, 1);
  const latest = JSON.parse(runtime.store.get('flow-latest:0000') || '{}');
  assert.equal(latest.ok, false);
  assert.match(String(latest.error), /profile/);
  assert.equal(latest.updated_at, 0);
  assert.equal(latest.phone_tail, '0000');
  assert.equal(runtime.transport.calls.length, 0);
});

test('flow dry run failure leaves counters, snapshots and notifications untouched', async () => {
  const runtime = new MockRuntime(() => response(200, {}), { now: NOW });
  const { ctx } = createTestContext(runtime);
  const state = { fail: 2, pushes: {}, daily: [] };
  ctx.store.saveFlowState('0000', state);
  const result = await new FlowService(ctx).run(
    new CheckinConfig({ phone: '15100000000', bark_url: 'https://push.example.test/device' }),
    { dryRun: true },
  );
  assert.equal(result.rc, 1);
  assert.deepEqual(ctx.store.flowState('0000'), state);
  assert.equal(runtime.store.get('flow-latest:0000'), undefined);
  assert.equal(runtime.transport.calls.length, 0);
});

test('flow retries using a concurrently renewed session and a dry run leaves flow data alone', async () => {
  const phone = '15100000000';
  const runtime = new MockRuntime((request) => {
    assert.equal(request.url, FLOW_URL);
    if (header(request, 'cookie') === 'JSESSIONID=old') {
      ctx.session.recordMintOk(phone, 'JSESSIONID=new');
      return response(200, encrypted(FLOW_RESP_KEY, TOK_IV, { retCode: '410000' }));
    }
    assert.equal(header(request, 'cookie'), 'JSESSIONID=new');
    return response(200, encrypted(FLOW_RESP_KEY, TOK_IV, fixture));
  }, { now: Date.UTC(2026, 10, 20, 14, 42) / 1000 });
  const { ctx } = createTestContext(runtime);
  ctx.session.recordMintOk(phone, 'JSESSIONID=old');
  const state = { fail: 3, daily: [], pushes: {} };
  ctx.store.saveFlowState('0000', state);
  const result = await new FlowService(ctx).run(new CheckinConfig({
    phone, session_template: { tel: phone, xk: 'flow-xk' },
    bark_url: 'https://push.example.test/device',
  }), { dryRun: true });
  assert.equal(result.rc, 0, result.summary);
  assert.equal(ctx.session.reusableCookie(phone), 'JSESSIONID=new');
  assert.deepEqual(ctx.store.flowState('0000'), state);
  assert.equal(runtime.store.get('flow-latest:0000'), undefined);
  assert.equal(runtime.transport.calls.length, 2);
});

test('an incomplete plan response cannot erase the last good snapshot or send a false alert', async () => {
  const runtime = new MockRuntime(
    () => response(200, encrypted(FLOW_RESP_KEY, TOK_IV, { retCode: '000000', rspBody: {} })),
    { now: NOW },
  );
  const { ctx } = createTestContext(runtime);
  const cfg = new CheckinConfig({
    phone: '15100000000',
    session_template: { tel: '15100000000', xk: 'flow-xk' },
    bark_url: 'https://push.example.test/device',
  });
  ctx.session.mintCookie = async () => 'JSESSIONID=test';
  const previous = {
    updated_at: NOW - 900,
    ok: true,
    phone_tail: '0000',
    total: { total_mb: 1500, used_mb: 250, remain_mb: 1250 },
    packages: [{ id: 'A', name: '月包', total_mb: 1500, used_mb: 250, remain_mb: 1250, expire: '' }],
  };
  ctx.store.setJson('flow-latest:0000', previous);
  ctx.store.saveFlowState('0000', { packages: previous.packages });
  const service = new FlowService(ctx);
  const result = await service.run(cfg);
  assert.equal(result.rc, 1);
  assert.equal(service.latest('0000')?.ok, false);
  assert.equal(service.latest('0000')?.updated_at, previous.updated_at);
  assert.deepEqual(service.latest('0000')?.total, previous.total);
  assert.equal(ctx.store.flowState('0000').drained_last, undefined);
  assert.deepEqual(runtime.transport.calls.map((request) => request.url), [FLOW_URL]);
});

test('flow rejects malformed quantities, preserves zero and reads only exact cookie names', () => {
  const packet = (remainRes: unknown) => ({
    rspBody: { newPlanRemainQryRes: { planRemianFlowListRes: { planRemianFlowRes: [{
      flowtype: '0',
      planRemianFlowInfoRes: [{
        planID: 'X', planName: '月包', expireDate: '2027-01-01 00:00:00',
        flowInfoRes: [{ totalRes: '1', usedRes: '1', remainRes, unit: '04' }],
      }],
    }] } } },
  });
  for (const invalid of [null, '', 'NaN', undefined, -1]) {
    assert.throws(() => normalizeFlow(packet(invalid), NOW), /流量/);
  }
  assert.equal(normalizeFlow(packet(0), NOW).total.total_mb, 1024);
  assert.equal(normalizeFlow(packet(0), NOW).total.remain_mb, 0);
  assert.equal(
    flowCookieOf('XJSESSIONID=other; JSESSIONID=correct; GUID=wrong; UID=user'),
    'JSESSIONID=correct; UID=user',
  );
});

test('Bark flow alerts require public HTTPS and do not forward data across redirects', async () => {
  const runtime = new MockRuntime(() => response(302, '', { Location: 'https://other.example.test' }));
  const { ctx } = createTestContext(runtime);
  const snap = { total: { total_mb: 2000, remain_mb: 100, used_mb: 1900 }, packages: [] };
  for (const url of ['http://push.example.test/device', 'https://127.0.0.1/device']) {
    await snapshotAndPush(ctx, snap, {}, '0000', url, NOW);
  }
  assert.equal(runtime.transport.calls.length, 0);
  const url = 'https://push.example.test/device';
  await snapshotAndPush(ctx, snap, {}, '0000', url, NOW);
  assert.equal(runtime.transport.calls.length, 1);
  const [call] = runtime.transport.calls;
  assert.equal(call?.url, url);
  assert.equal(call?.method, 'POST');
  assert.equal(JSON.parse(call?.body || '{}').title, '流量快用完了');
});

test('flow resets monthly usage, skips missing days and averages only the previous week', async () => {
  const runtime = new MockRuntime(() => response(500));
  const { ctx } = createTestContext(runtime);
  const state = {
    daily: [
      { d: '2026-12-20', cum_mb: 2000, used_mb: 1000 },
      { d: '2026-12-31', cum_mb: 5000, used_mb: 120 },
    ],
  };
  const snap = {
    total: { total_mb: 5000, remain_mb: 4960, used_mb: 40 },
    packages: [], avg_daily_mb_7d: null,
  };
  const first = Date.UTC(2026, 11, 31, 16) / 1000;
  await snapshotAndPush(ctx, snap, state, '0000', '', first);
  assert.equal(state.daily[state.daily.length - 1]?.used_mb, 40);
  assert.equal(snap.avg_daily_mb_7d, 120);
  snap.total.used_mb = 320;
  await snapshotAndPush(ctx, snap, state, '0000', '', first + 2 * 86400);
  assert.equal(state.daily[state.daily.length - 1]?.used_mb, undefined);
  assert.equal(snap.avg_daily_mb_7d, 80);
});

test('flow refresh after a delayed response distinguishes a lapsed package from a spent package', async () => {
  const before = Date.UTC(2026, 11, 31, 15, 59, 58) / 1000;
  const now = before + 4;
  const packet = {
    retCode: '000000',
    rspBody: { newPlanRemainQryRes: { planRemianFlowListRes: { planRemianFlowRes: [{
      flowtype: '0',
      planRemianFlowInfoRes: [
        { planID: 'X', planName: '日包', expireDate: '2027-01-01T00:00:00',
          flowInfoRes: [{ totalRes: 100, usedRes: 0, remainRes: 100, unit: '03' }] },
        { planID: 'Y', planName: '月包', expireDate: '2027-02-01 00:00:00',
          flowInfoRes: [{ totalRes: 1500, usedRes: 0, remainRes: 1500, unit: '03' }] },
        { planID: 'Z', planName: '周末包', expireDate: '2027-01-05 00:00:00', expireFlag: 0,
          flowInfoRes: [{ totalRes: 500, usedRes: 0, remainRes: 500, unit: '03' }] },
      ],
    }] } } },
  };
  const runtime = new MockRuntime(() => {
    runtime.currentNow = now;
    return response(200, encrypted(FLOW_RESP_KEY, TOK_IV, packet));
  }, { now: before });
  const { ctx } = createTestContext(runtime);
  ctx.session.mintCookie = async () => 'JSESSIONID=test';
  const cfg = new CheckinConfig({
    phone: '15100000000',
    session_template: { tel: '15100000000', xk: 'flow-xk' },
    bark_url: 'https://push.example.test/device',
  });
  ctx.store.saveFlowState('0000', { packages: normalizeFlow(packet, before).packages });
  // The carrier can invalidate a plan ahead of its originally scheduled expiry.
  const groups = packet.rspBody.newPlanRemainQryRes.planRemianFlowListRes.planRemianFlowRes;
  for (const plan of groups[0]?.planRemianFlowInfoRes || []) {
    if (plan.planID === 'Z') plan.expireFlag = 1;
  }
  const result = await new FlowService(ctx).run(cfg);
  assert.equal(result.rc, 0);
  assert.ok(isFlowSnapshot(result.data, cfg.tail()));
  assert.equal(result.data.updated_at, now);
  assert.equal(result.data.total.remain_mb, 1500);
  assert.equal(result.data.expired_last?.id, 'Z');
  assert.equal(result.data.drained_last, undefined);
  assert.equal(runtime.transport.calls.length, 1);
});
