import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CheckinConfig } from '../src/core/config';
import { parseQuery, parseUrl } from '../src/core/url';
import { createTestContext, MockRuntime, response } from './helpers';
import { MockCloud, bearerCookie, createCloudRuntime } from './cloud';
import { SignService } from '../src/services/sign';
import { WedService } from '../src/services/wed';
import { RateService } from '../src/services/rate';
import { GoldService } from '../src/services/gold';
import { LiaoningService } from '../src/services/liaoning';
import { parseAtTime, SeckillService, waitUntil } from '../src/services/seckill';

const NOW = Date.UTC(2026, 11, 31, 2, 0, 0) / 1000;

function config(extra: Record<string, any> = {}): CheckinConfig {
  return new CheckinConfig(
    {
      phone: '15100000000',
      app_token: 'app-token',
      ...extra,
    },
    { account: 'test' },
  );
}

test('sign service performs domark, parses prize and claims available awards', async () => {
  let statusCalls = 0;
  let marked = false;
  const requests: string[] = [];
  const cloud = new MockCloud((request) => {
    const url = parseUrl(request.url);
    bearerCookie(request);
    requests.push(`${request.method} ${url.pathname}`);
    if (url.pathname.endsWith('/mark31/markstatus')) {
      statusCalls++;
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: 'SUCCESS',
          data: {
            userinfo: { accumulateTimes: marked ? 11 : 10 },
            markstatus: [
              { date: '20261231', status: marked ? '1' : '0' },
            ],
            taskAwardChance: marked
              ? [{ id: 7, taskType: 'accumulate', num: 10 }]
              : [],
            accumulateTaskInfo: [
              { id: 7, prize: { name: '连签10天流量' } },
            ],
          },
        }),
      };
    }
    if (url.pathname.endsWith('/mark31/domark')) {
      marked = true;
      assert.deepEqual(JSON.parse(request.body || '{}'), { date: '20261231' });
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: 'SUCCESS',
          status: 'SUCCESS',
          msg: '',
          data: {
            markPrize: {
              name: '100MB流量',
              prizeValue: '100',
              prizeCategory: 'FLOW',
            },
          },
        }),
      };
    }
    if (url.pathname.endsWith('/mark31/taskAward/7')) {
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: 'SUCCESS',
          data: {
            prizeName: '100MB流量',
            prizeValue: '100',
            prizeCategory: 'FLOW',
          },
        }),
      };
    }
    throw new Error(`unexpected ${request.method} ${url.pathname}`);
  }, 'app-token');
  const runtime = createCloudRuntime(cloud, { now: NOW });
  const { ctx } = createTestContext(runtime);
  const result = await new SignService(ctx).run(config(), { claim: true });
  assert.equal(result.rc, 0);
  assert.equal(result.data?.signed_today, true);
  assert.equal(result.data?.accumulate_times, 11);
  assert.match(result.summary, /签到成功！累计 11 天/);
  assert.match(result.summary, /获得奖品: 100MB流量 100MB/);
  assert.match(result.summary, /任务7（累计10签·连签10天流量） 领到: 100MB流量（100MB）/);
  assert.equal(statusCalls, 3);
  assert.deepEqual(requests.slice(0, 3), [
    'POST /qwhdhub/api/mark/mark31/markstatus',
    'POST /qwhdhub/api/mark/mark31/domark',
    'POST /qwhdhub/api/mark/mark31/markstatus',
  ]);
});

test('sign service dry-run skips domark and reports claim candidates', async () => {
  let writes = 0;
  const cloud = new MockCloud((request) => {
    const url = parseUrl(request.url);
    if (url.pathname.endsWith('/mark31/markstatus')) {
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: 'SUCCESS',
          data: {
            userinfo: { accumulateTimes: 4 },
            markstatus: [{ date: '20261231', status: '0' }],
            taskAwardChance: [{ id: 3, num: 3 }],
          },
        }),
      };
    }
    writes++;
    throw new Error('write request issued during dry-run');
  });
  const runtime = createCloudRuntime(cloud, { now: NOW });
  const { ctx } = createTestContext(runtime);
  const result = await new SignService(ctx).run(config({ quanx_notify: true }), { dryRun: true });
  assert.equal(result.rc, 0);
  assert.equal(result.data?.signed_today, false);
  assert.equal(runtime.notifications.length, 0);
  assert.equal(writes, 0);
  assert.match(result.summary, /发现可领未领奖励: 任务3/);
});

test('Wednesday service finishes direct tasks and builds final report', async () => {
  let finished = false;
  let pictureCalls = 0;
  let received = false;
  const cloud = new MockCloud((request) => {
    const url = parseUrl(request.url);
    assert.match(bearerCookie(request), /HLWHD_SESSION_TOKEN=/);
    if (url.pathname.endsWith('/queryActivityInfo')) {
      return { statusCode: 200, headers: {}, body: '{"code":"0","data":{}}' };
    }
    if (url.pathname.endsWith('/queryPictureActInfo')) {
      pictureCalls++;
      const drawn = pictureCalls >= 3;
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: '0',
          data: {
            drawTimes: drawn ? 0 : 1,
            activeIndex: 1,
            pictureList: { 1: { a: '1', b: drawn ? '1' : '0' } },
          },
        }),
      };
    }
    if (url.pathname.endsWith('/taskList')) {
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: '0',
          data: [
            {
              taskId: 't1',
              title: '浏览活动',
              status: 0,
              addDrawTimes: 1,
              order: 1,
            },
            {
              taskId: 'yqyh',
              title: '邀请好友',
              status: 0,
              addDrawTimes: 1,
              order: 2,
            },
          ],
        }),
      };
    }
    if (url.pathname.endsWith('/finishTask')) {
      assert.deepEqual(JSON.parse(request.body || '{}'), { taskId: 't1' });
      finished = true;
      return {
        statusCode: 200,
        headers: {},
        body: '{"code":"0","data":{"addDrawTimes":1}}',
      };
    }
    if (url.pathname.endsWith('/drawPicture')) {
      assert.deepEqual(JSON.parse(request.body || '{}'), { round: 'dp1' });
      return {
        statusCode: 200,
        headers: {},
        body: '{"code":"0","data":{"prize":{"prizeId":"piece-b"}}}',
      };
    }
    if (url.pathname.endsWith('/receiveNew')) {
      assert.deepEqual(JSON.parse(request.body || '{}'), { round: 'r6' });
      received = true;
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: '0',
          data: {
            actPrizes: [{ prizeName: '95折话费券', subTitle: '满20元可用' }],
          },
        }),
      };
    }
    throw new Error(`unexpected ${request.method} ${request.url}`);
  }, 'app-token');
  const runtime = createCloudRuntime(cloud, { now: NOW });
  const { ctx } = createTestContext(runtime);
  const result = await new WedService(ctx).run(config(), false);
  assert.equal(result.rc, 0);
  assert.equal(finished, true);
  assert.equal(received, true);
  assert.match(result.summary, /拼图1（95折话费券）碎片 1\/2/);
  assert.match(result.summary, /浏览活动 代做成功，\+1 次/);
  assert.match(result.summary, /yqyh|邀请好友/);
  assert.match(result.summary, /本次共抽 1 次/);
  assert.match(result.summary, /95折话费券 领取成功（95折话费券，满20元可用）/);
});

test('Wednesday seckill dry-run reads server time and session configuration', async () => {
  const wednesdayNow = Date.UTC(2026, 11, 30, 2, 0, 0) / 1000;
  const cloud = new MockCloud((request) => {
    const url = parseUrl(request.url);
    bearerCookie(request);
    if (url.pathname.endsWith('/queryDrawPrizeInfo')) {
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: '0',
          data: { currentTime: wednesdayNow * 1000, rdStatus: 0 },
        }),
      };
    }
    if (url.pathname.endsWith('/_pub/rec_login')) {
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: '0',
          data: {
            seckillTime: [12],
            Seckillnfos: [{ name: '话费券', subTitle: '满10减2' }],
          },
        }),
      };
    }
    throw new Error(`unexpected ${request.url}`);
  }, 'app-token');
  const runtime = createCloudRuntime(cloud, { now: wednesdayNow });
  const { ctx } = createTestContext(runtime);
  const result = await new WedService(ctx).runSeckill(config(), {
    dryRun: true,
  });
  assert.equal(result.rc, 0);
  assert.match(result.summary, /秒杀奖品: 话费券（满10减2）/);
  assert.match(result.summary, /选定目标：2026-12-30 12:00:00/);
  assert.match(result.summary, /\[dry-run\] 不发抢购请求/);
});

test('rate service evaluates, reads balance and redeems selected coupon', async () => {
  let assessed = false;
  let redeemed = false;
  const cloud = new MockCloud((request) => {
    const url = parseUrl(request.url);
    bearerCookie(request);
    if (url.pathname === '/qwhdhub/assess/markStatus') {
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: 'SUCCESS',
          data: { score: assessed ? 10 : 8, chance: !assessed },
        }),
      };
    }
    if (url.pathname === '/qwhdhub/assess/assess') {
      assert.equal(parseQuery(url.search).score, '10');
      assessed = true;
      return { statusCode: 200, headers: {}, body: '{"code":"SUCCESS"}' };
    }
    if (url.pathname === '/qwhdhub/account/query') {
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: 'SUCCESS',
          data: { balance: 40, income: 50, outcome: 10 },
        }),
      };
    }
    if (url.pathname === '/qwhdhub/activity/info') {
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: 'SUCCESS',
          data: {
            prizes: [
              { id: 2, name: '1元话费券', exchangePrice: 10 },
              { id: 1, name: '2元话费券', exchangePrice: 20 },
            ],
          },
        }),
      };
    }
    if (url.pathname === '/qwhdhub/assess/prizeStatus') {
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: 'SUCCESS',
          data: {
            remain: 4,
            convertType: 'mon',
            prizeStatusHashMap: {
              1: { stockStatus: true, chanceStatus: true },
              2: { stockStatus: true, chanceStatus: true },
            },
          },
        }),
      };
    }
    if (url.pathname === '/qwhdhub/assess/redeem') {
      assert.equal(parseQuery(url.search).prizeId, '1');
      redeemed = true;
      return { statusCode: 200, headers: {}, body: '{"code":"SUCCESS"}' };
    }
    throw new Error(`unexpected ${request.method} ${request.url}`);
  }, 'app-token');
  const runtime = createCloudRuntime(cloud, { now: NOW });
  const { ctx } = createTestContext(runtime);
  const result = await new RateService(ctx).run(config(), { exchangeId: 'auto' });
  assert.equal(result.rc, 0);
  assert.equal(assessed, true);
  assert.equal(redeemed, true);
  assert.match(result.summary, /满分评价成功/);
  assert.match(result.summary, /评价币余额 40/);
  assert.match(result.summary, /月剩余兑换次数: 4 次/);
  assert.match(result.summary, /兑换成功: 2元话费券/);
});

test('mark-seckill service checks eligibility and retries redeem until success', async () => {
  let redeemCalls = 0;
  const cloud = new MockCloud((request) => {
    const url = parseUrl(request.url);
    bearerCookie(request);
    if (url.pathname.endsWith('/markSeckill/sysTime')) {
      return response(200, {
        code: 'SUCCESS',
        data: { sysTime: NOW * 1000 },
      });
    }
    if (url.pathname.endsWith('/markSeckill/secConfig')) {
      return response(200, {
        code: 'SUCCESS',
        data: {
          secKillData: {
            secKillZones: [
              {
                id: 'zone-1',
                startTime: (NOW - 1) * 1000,
                endTime: (NOW + 60) * 1000,
                prize: {
                  id: 'prize-1',
                  name: '5元话费加赠券',
                  leaveStock: 9,
                  status: '0',
                },
              },
            ],
          },
        },
      });
    }
    if (url.pathname.endsWith('/markSeckill/todayMarkStatus')) {
      return response(200, {
        code: 'SUCCESS',
        data: { markStatus: 'marked' },
      });
    }
    if (url.pathname.endsWith('/markSeckill/redeem')) {
      redeemCalls++;
      assert.deepEqual(JSON.parse(request.body || '{}'), {
        secId: 'zone-1',
        prizeId: 'prize-1',
      });
      if (redeemCalls === 1) {
        return response(200, {
          code: 'FAILED',
          status: 'NOT_TIME_IN',
          msg: '活动还未开始',
        });
      }
      return response(200, {
        code: 'SUCCESS',
        data: { actPrizes: [{ prizeName: '5元话费加赠券' }] },
      });
    }
    throw new Error(`unexpected ${request.url}`);
  }, 'app-token');
  const runtime = createCloudRuntime(cloud, { now: NOW });
  const { ctx } = createTestContext(runtime);
  const result = await new SeckillService(ctx).run(config({ quanx_notify: true }), {
    interval: 0,
    maxAttempts: 3,
  });
  assert.equal(result.rc, 0, result.summary);
  assert.equal(redeemCalls, 2);
  assert.match(result.summary, /5元话费加赠券/);
  assert.equal(runtime.notifications[0]?.[0], '移动秒杀成功 🎉');
});

test('gold service exchanges top available coupon once and covers empty conclusion', async () => {
  let listCalls = 0;
  let exchanges = 0;
  const cloud = new MockCloud((request) => {
    const url = parseUrl(request.url);
    bearerCookie(request);
    if (url.pathname.endsWith('/getExchangeList')) {
      listCalls++;
      const used = listCalls > 2;
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: 'SUCCESS',
          data: {
            currentFee: used ? 700 : 900,
            totalFee: 900,
            exchangeFee: used ? 200 : 0,
            prizes: [
              {
                id: 'p5',
                name: '5元话费券',
                status: used ? 'USED' : 'WITHOUT',
                stock: 500,
                cost: 500,
              },
              {
                id: 'p2',
                name: '2元话费券',
                status: 'USED',
                stock: 500,
                cost: 200,
              },
            ],
          },
        }),
      };
    }
    if (url.pathname.endsWith('/checkStock')) {
      return {
        statusCode: 200,
        headers: {},
        body: '{"code":"SUCCESS","data":{"stock":500}}',
      };
    }
    if (url.pathname.endsWith('/exchange')) {
      assert.deepEqual(JSON.parse(request.body || '{}'), { prizeId: 'p5' });
      exchanges++;
      return {
        statusCode: 200,
        headers: {},
        body: '{"code":"SUCCESS","data":null}',
      };
    }
    throw new Error(`unexpected ${request.url}`);
  }, 'app-token');
  const runtime = createCloudRuntime(cloud, { now: NOW });
  const { ctx } = createTestContext(runtime);
  const result = await new GoldService(ctx).run(config(), {});
  assert.equal(result.rc, 0);
  assert.equal(exchanges, 1);
  assert.deepEqual(result.data?.exchanged, ['5元话费券']);
  assert.match(result.summary, /5元话费券 成功/);
});

test('Liaoning service seeds JWT, completes browse task and draws prize', async () => {
  let started = false;
  let listCalls = 0;
  let tokenLoginBody: any;
  const cloud = new MockCloud((request) => {
    const url = parseUrl(request.url);
    bearerCookie(request);
    if (url.pathname === '/qwhdhub/task/list') {
      listCalls++;
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: 'SUCCESS',
          data: [
            {
              taskId: 'browse1',
              name: '浏览活动',
              taskStage: started ? 'DONE' : 'UNDO',
              type: 'browse',
              url: '/qwhdhub/task/startBrowse?task=1',
              earnOpportunity: 1,
            },
            {
              taskId: 'invite1',
              name: '邀请好友',
              taskStage: 'UNDO',
              type: 'share_view',
              url: '',
            },
          ],
        }),
      };
    }
    if (url.pathname === '/qwhdhub/task/startBrowse') {
      started = true;
      return response(302, '', { Location: '/browse-target' });
    }
    if (url.pathname === '/browse-target') {
      return { statusCode: 200, headers: {}, body: 'ok' };
    }
    if (url.pathname === '/qwhdhub/lottery/lotterySafely') {
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          code: 'SUCCESS',
          data: { prizeName: '2元话费券', prizeValue: '2', prizeCategory: 'FEE' },
        }),
      };
    }
    throw new Error(`unexpected ${request.method} ${request.url}`);
  });
  const originalHandle = cloud.handle.bind(cloud);
  cloud.handle = async (request) => {
    if (request.url.includes('/appTokenLogin')) {
      tokenLoginBody = JSON.parse(request.body || '{}');
    }
    return originalHandle(request);
  };
  const runtime = createCloudRuntime(cloud, { now: NOW });
  const { ctx } = createTestContext(runtime);
  const result = await new LiaoningService(ctx).run(
    config({
      app_token: '',
      jwt: 'seeded-jwt',
      province_code: undefined,
      city_code: undefined,
      app_version_code: undefined,
    }),
  );
  assert.equal(result.rc, 0);
  assert.equal(tokenLoginBody.jwtToken, 'seeded-jwt');
  assert.equal(listCalls, 2);
  assert.match(result.summary, /浏览活动 完成（\+1 抽奖机会）/);
  assert.match(result.summary, /邀请好友.*需真实操作/);
  assert.match(result.summary, /中得 2元话费券（2元）/);
});

test('seckill rejects malformed --at values and non-finite wait targets', async () => {
  assert.deepEqual(parseAtTime('09:05'), { hour: 9, minute: 5, second: 0 });
  assert.deepEqual(parseAtTime('23:59:58'), { hour: 23, minute: 59, second: 58 });
  for (const invalid of ['banana', '25:00', '12:99', '12:30:99', '12:30:45:00', '']) {
    assert.throws(() => parseAtTime(invalid), /--at/, `expected rejection: ${invalid}`);
  }
  const runtime = new MockRuntime(() => response(200, {}));
  const { ctx } = createTestContext(runtime);
  await assert.rejects(
    () => waitUntil(ctx, Number.NaN, null as never, ''),
    /等待目标时间无效/,
  );
  assert.equal(runtime.transport.calls.length, 0);
});
