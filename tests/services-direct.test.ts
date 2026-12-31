import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  aesCbcEncrypt,
  base64EncodeBytes,
  encodeUtf8,
} from '../src/core/crypto';
import { CheckinConfig } from '../src/core/config';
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
} from '../src/services/flow';
import { SeedService } from '../src/services/seed';
import {
  REQ_IV,
  RESP_KEY,
  REFRESH_PATH,
  SESSION_UA,
} from '../src/services/session';
import { TOK_IV } from '../src/services/session';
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
  });
  const service = new FlowService(ctx);
  const first = await service.run(cfg);
  assert.equal(first.rc, 0);
  assert.equal(first.data.packages.length, 8);
  assert.equal(first.data.total.remain_mb, 3977);
  assert.equal(autoLoginCalls, 1);
  assert.equal(flowCalls, 1);
  assert.equal(service.latest('0000')?.total.remain_mb, 3977);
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
  assert.equal(runtime.transport.calls.length, 0);
});
