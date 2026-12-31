import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CheckinConfig } from '../src/core/config';
import { HttpClient } from '../src/core/http';
import { parseQuery, parseUrl } from '../src/core/url';
import { completeVideoTask, runDiyTasks, runVideoDay } from '../src/services/extra';
import { GoldService } from '../src/services/gold';
import { LiaoningService } from '../src/services/liaoning';
import { RateService } from '../src/services/rate';
import { SignService } from '../src/services/sign';
import { MockCloud, createCloudRuntime } from './cloud';
import { createTestContext, MockRuntime, response, type TransportHandler } from './helpers';

function activities(handler: TransportHandler) {
  const cloud = new MockCloud(handler);
  const runtime = createCloudRuntime(cloud, { now: Date.UTC(2026, 11, 31, 2) / 1000 });
  const cfg = new CheckinConfig({ phone: '15100000000', app_token: 'test', quanx_notify: true });
  return { ...createTestContext(runtime), cfg, runtime, cloud };
}

const signed = { markstatus: [{ date: '20261231', status: '1' }] };

test('AI bean rewards pending from an earlier run are claimed once even without new tasks', async () => {
  const { ctx, cfg, cloud } = activities(({ url }) => {
    if (url.endsWith('/markstatus')) return response(200, { code: 'SUCCESS', data: signed });
    if (url.endsWith('/taskList')) {
      const pending = { taskId: 'old', status: 1 };
      return response(200, { code: 'SUCCESS', data: { tasks: [pending, pending] } });
    }
    return response(200, { code: 'SUCCESS', data: { awardNum: 5 } });
  });
  const result = await new SignService(ctx).run(cfg, { tasks: true, claim: false });
  assert.equal(result.rc, 0);
  assert.equal(cloud.businessRequests.filter(req => req.url.endsWith('/getTaskAward')).length, 1);
  assert.match(result.summary, /补领 1 个/);
});

test('a lost openFinish reply must not fall back to a second task submission', async () => {
  const { ctx, cfg, cloud } = activities(({ url }) => {
    if (url.endsWith('/markstatus')) return response(200, { code: 'SUCCESS', data: signed });
    if (url.endsWith('/taskList')) return response(200, { code: 'SUCCESS', data: {
      tasks: [{ taskId: 't', status: '0' }],
    } });
    if (url.endsWith('/taskInfo')) return response(200, {
      code: 'SUCCESS', data: { taskType: 1, taskToken: 'test-task' },
    });
    if (url.endsWith('/getOneTaskInfo')) return response(200, { code: 'SUCCESS', data: { cToken: 'test' } });
    if (url.endsWith('/openFinish')) throw new Error('reply lost');
    return response(200, { code: 'SUCCESS' });
  });
  const result = await new SignService(ctx).run(cfg, { claim: false, tasks: true });
  assert.equal(result.rc, 1);
  assert.ok(cloud.businessRequests[cloud.businessRequests.length - 1]?.url.endsWith('/openFinish'));
});

test('failed AI bean queries, submissions and claims are visible in the combined task result', async () => {
  for (const failAt of ['/taskList', '/taskInfo', '/finishTask', '/getTaskAward']) {
    const { ctx, cfg, cloud } = activities(({ url }) => {
      if (url.endsWith('/markstatus')) return response(200, { code: 'SUCCESS', data: signed });
      if (url.endsWith(failAt)) return response(200, { code: 'FAILED', msg: '已过期' });
      if (url.endsWith('/taskList')) {
        return response(200, { code: 'SUCCESS', data: { tasks: [{ taskId: 'test', status: 0 }] } });
      }
      return response(200, { code: 'SUCCESS', data: { taskType: 1 } });
    });
    const result = await new SignService(ctx).run(cfg, { tasks: true, claim: false });
    assert.equal(result.rc, 1, failAt);
    assert.equal(result.data?.signed_today, true);
    assert.match(result.summary, /失败/);
    assert.doesNotMatch(result.summary, /完成 1 个/);
    assert.equal(cloud.businessRequests[cloud.businessRequests.length - 1]?.url.endsWith(failAt), true);
  }
});

test('sign service rejects duplicate or invalid reward writes and reports failed claims', async () => {
  for (const id of ['7', '..', {}]) {
    const { ctx, cfg, cloud } = activities(({ url }) => {
      if (url.endsWith('/markstatus')) return response(200, {
        code: 'SUCCESS', data: { ...signed, taskAwardChance: [{ id }, { id }] },
      });
      return response(200, { code: 'FAILED', msg: '失效', data: { prizeName: '积分' } });
    });
    const result = await new SignService(ctx).run(cfg);
    assert.equal(result.rc, 1);
    assert.doesNotMatch(result.summary, /领到/);
    const writes = cloud.businessRequests.filter(req => !req.url.endsWith('/markstatus'));
    assert.equal(writes.length, id === '7' ? 1 : 0);
  }
});

test('a failed task-list refresh cannot confirm DIY completion', async () => {
  let list = 0;
  const runtime = new MockRuntime(({ url }) => {
    if (url.includes('/diyTask/finish/')) return response(200, { code: 'SUCCESS' });
    return ++list === 1
      ? response(200, { code: 'SUCCESS', data: [{ taskId: 'one', taskStage: 'UNDO' }] })
      : response(502, 'unavailable');
  });
  const { ctx } = createTestContext(runtime);
  await assert.rejects(runDiyTasks(ctx, new HttpClient(runtime), '', 'list', false), /502/);
});

test('DIY completion requires a refreshed task state and cannot repeat a stale write', async () => {
  const task = { taskId: 'one', taskStage: 'UNDO' };
  const runtime = new MockRuntime(({ url }) => url.includes('/diyTask/finish/')
    ? response(200, { code: 'SUCCESS' })
    : response(200, { code: 'SUCCESS', data: [task, task] }));
  const { ctx } = createTestContext(runtime);
  await assert.rejects(runDiyTasks(ctx, new HttpClient(runtime), '', 'list', false), /未生效/);
  assert.equal(runtime.transport.calls.filter(req => req.url.includes('/diyTask/finish/')).length, 1);
});

test('a stale video task list does not repeat or double count a completed task', async () => {
  const { ctx, cfg, runtime } = activities(({ url }) => {
    if (url.includes('/queryDiyVideoTask')) return response(200, { code: 'SUCCESS', data: {
      undoTodayTaskList: [{ taskId: 't', name: '视频任务', taskStage: 'UNDO', todayRemain: 1, earnOpportunity: 1 }],
    } });
    if (url.includes('/getYDRZToken')) return response(200, { code: 'SUCCESS', data: 'ticket' });
    if (url.endsWith('/cmpassLoginByCmToken')) return response(200, { rtnCode: '0', object: 'jwt' });
    if (url.includes('/period/remain/')) return response(200, { code: 'SUCCESS', data: { remain: 1 } });
    if (url.includes('/getFiveMinuteTaskInfo')) return response(200, {
      rtnCode: '0', object: { code: 'SUCCESS', data: { status: '1', cToken: 'test' } },
    });
    return response(200, { rtnCode: '0', object: { data: true } });
  });
  const result = await runVideoDay(ctx, new HttpClient(runtime), '', cfg, false);
  assert.match(result, /视频任务 完成/);
  assert.equal(runtime.transport.calls.filter(req => req.url.includes('/fiveMinuteTaskFinish')).length, 1);
});

test('a video task cannot send its activity referer to a similar-looking hostname', async () => {
  const runtime = new MockRuntime(() => response(200, {
    rtnCode: '0', object: { code: 'SUCCESS', data: { status: '0' } },
  }));
  const { ctx } = createTestContext(runtime);
  const client = new HttpClient(runtime);
  const result = await completeVideoTask(
    ctx, client, 'https://wx.10086.cn/page', { taskId: 'abc', url: 'https://wx.10086.cn.invalid/' }, client, 'test',
  );
  assert.equal(result.ok, true);
  assert.equal(runtime.transport.calls.some(({ url }) => url.includes('invalid')), false);
});

test('sold-out AI bean coupons fall through to the next tier without duplicate writes on stale lists', async () => {
  const prizes = [
    { id: 'a', name: '5元话费券', cost: 500, stock: 500, status: 'WITHOUT' },
    { id: 'b', name: '2元话费券', cost: 200, stock: 500, status: 'WITHOUT' },
  ];
  const { ctx, cfg, cloud } = activities(({ url, body }) => {
    const id = JSON.parse(body ?? '{}').prizeId;
    if (url.endsWith('/getExchangeList')) return response(200, { code: 'SUCCESS', data: { currentFee: 600, prizes } });
    if (url.endsWith('/checkStock')) return response(200, { code: 'SUCCESS', data: { stock: id === 'a' ? 0 : 500 } });
    return response(200, { code: 'SUCCESS' });
  });
  const result = await new GoldService(ctx).run(cfg);
  assert.equal(result.rc, 0);
  assert.deepEqual(result.data?.exchanged, ['2元话费券']);
  assert.equal(cloud.businessRequests.filter(req => req.url.endsWith('/checkStock')).length, 2);
  assert.equal(cloud.businessRequests.filter(req => req.url.endsWith('/exchange')).length, 1);
});

test('a rejected AI bean exchange is reported once and not retried as a fresh order', async () => {
  const prizes = [{ id: 'a', name: '2元话费券', cost: 200, stock: 500, status: 'WITHOUT' }];
  const { ctx, cfg, cloud } = activities(({ url }) => {
    if (url.endsWith('/getExchangeList')) return response(200, { code: 'SUCCESS', data: { currentFee: 200, prizes } });
    if (url.endsWith('/checkStock')) return response(200, { code: 'SUCCESS', data: { stock: 500 } });
    return response(200, { code: 'FAILED', data: 99 });
  });
  const result = await new GoldService(ctx).run(cfg);
  assert.equal(result.rc, 1);
  assert.deepEqual(result.data?.failed, ['2元话费券']);
  assert.equal(cloud.businessRequests.filter(req => req.url.endsWith('/exchange')).length, 1);
});

test('gold orders cannot exceed the original balance when the server keeps returning stale lists', async () => {
  const prizes = [
    { id: 'big', name: '5元话费券', cost: 500, stock: 500, status: 'WITHOUT' },
    { id: 'small', name: '2元话费券', cost: 200, stock: 500, status: 'WITHOUT' },
  ];
  const { ctx, cfg, cloud } = activities(({ url }) => {
    if (url.endsWith('/getExchangeList')) return response(200, { code: 'SUCCESS', data: { currentFee: 500, prizes } });
    if (url.endsWith('/checkStock')) return response(200, { code: 'SUCCESS', data: { stock: 500 } });
    return response(200, { code: 'SUCCESS' });
  });
  const result = await new GoldService(ctx).run(cfg);
  assert.equal(result.rc, 0);
  assert.deepEqual(result.data?.exchanged, ['5元话费券']);
  assert.equal(cloud.businessRequests.filter(req => req.url.endsWith('/exchange')).length, 1);
});

test('sign service propagates gold failures and sends no notification during preview', async () => {
  for (const dryRun of [true, false]) {
    const { ctx, cfg, cloud, runtime } = activities(({ url }) => {
      if (url.endsWith('/markstatus')) return response(200, { code: 'SUCCESS', data: signed });
      return response(200, { code: 'FAILED', msg: '兑换窗口关闭' });
    });
    const result = await new SignService(ctx).run(cfg, { gold: true, dryRun, claim: false });
    assert.equal(result.rc, 1);
    assert.equal(result.data?.signed_today, true);
    assert.match(result.summary, /兑换窗口关闭/);
    assert.equal(runtime.notifications.length, dryRun ? 0 : 1);
    assert.equal(cloud.businessRequests.length, 2);
  }
});

test('failed rating queries never count as a completed evaluation or authorize redemption', async () => {
  for (const failAt of ['/markStatus', '/account/query', '/activity/info', '/prizeStatus']) {
    const { ctx, cfg, cloud } = activities(({ url }) => {
      if (url.endsWith(failAt)) return response(200, { code: 'FAILED', msg: '限流' });
      return ratePage(url);
    });
    const result = await new RateService(ctx).run(cfg, { exchangeId: 'auto' });
    assert.equal(result.rc, 1, failAt);
    assert.match(result.summary, /限流/);
    assert.equal(result.data?.evaluated, false);
    assert.equal(cloud.businessRequests.some(req => req.url.includes('/redeem?')), false);
  }
});

function ratePage(url: string) {
  if (url.endsWith('/markStatus')) return response(200, { code: 'SUCCESS', data: { chance: false, score: 10 } });
  if (url.endsWith('/account/query')) return response(200, { code: 'SUCCESS', data: { balance: '20' } });
  if (url.endsWith('/activity/info')) return response(200, { code: 'SUCCESS', data: {
    prizes: [{ id: 1, name: '2元话费券', exchangePrice: '20' }],
  } });
  return response(200, { code: 'SUCCESS', data: {
    remain: 1, prizeStatusHashMap: { 1: { stockStatus: true, chanceStatus: true } },
  } });
}

test('rating dry-run reports actual work, and missing balance or eligibility prevents redemption', async () => {
  for (const reason of ['dry', 'balance', 'stock', 'limit', 'ineligible']) {
    const { ctx, cfg, runtime, cloud } = activities(({ url }) => {
      if (url.endsWith('/markStatus')) return response(200, { code: 'SUCCESS', data: { chance: reason === 'dry' } });
      if (url.endsWith('/account/query') && reason === 'balance') {
        return response(200, { code: 'SUCCESS', data: { balance: '10' } });
      }
      if (url.endsWith('/prizeStatus')) return response(200, { code: 'SUCCESS', data: {
        remain: reason === 'limit' ? '0' : 1,
        prizeStatusHashMap: { 1: { stockStatus: reason !== 'stock', chanceStatus: reason !== 'ineligible' } },
      } });
      return ratePage(url);
    });
    const result = await new RateService(ctx).run(cfg, { dryRun: reason === 'dry', exchangeId: 'auto' });
    assert.equal(result.rc, 0, result.summary);
    assert.equal(result.data?.evaluated, false);
    assert.equal(cloud.businessRequests.some(req => req.url.includes('/redeem?') || req.url.includes('/assess?')), false);
    if (reason === 'dry') assert.equal(runtime.notifications.length, 0);
  }
});

test('automatic rating exchange skips unrelated products when the original coupon is gone', async () => {
  const { ctx, cfg, cloud } = activities(({ url }) => {
    if (url.endsWith('/activity/info')) return response(200, { code: 'SUCCESS', data: {
      prizes: [{ id: 1, name: '话费充值加赠', exchangePrice: '10' }, { id: 2, name: '1元话费券', exchangePrice: '10' }],
    } });
    if (url.endsWith('/prizeStatus')) return response(200, { code: 'SUCCESS', data: {
      remain: 2,
      prizeStatusHashMap: { 1: { stockStatus: true, chanceStatus: true }, 2: { stockStatus: true, chanceStatus: true } },
    } });
    return ratePage(url);
  });
  const result = await new RateService(ctx).run(cfg, { exchangeId: 'auto' });
  assert.equal(result.rc, 0);
  const redemption = cloud.businessRequests.find(req => req.url.includes('/redeem?'));
  assert.equal(parseQuery(parseUrl(redemption?.url || '').search).prizeId, '2');
});

test('Liaoning dry-run does not notify, and a failed list stops before drawing', async () => {
  for (const dryRun of [true, false]) {
    const { ctx, cfg, cloud, runtime } = activities(() =>
      response(200, dryRun ? { code: 'SUCCESS', data: [] } : { code: 'FAILED', msg: '失效' }),
    );
    const result = await new LiaoningService(ctx).run(cfg, { dryRun });
    assert.equal(result.rc, dryRun ? 0 : 1);
    assert.equal(cloud.businessRequests.length, 1);
    if (dryRun) assert.equal(runtime.notifications.length, 0);
  }
});

test('Liaoning non-JSON draws fail, invitation tasks stay manual and external task URLs are ignored', async () => {
  for (const outcome of ['html', 'share', 'unsafe']) {
    const { ctx, cfg, cloud } = activities(({ url }) => {
      if (url.includes('/task/list?')) return response(200, { code: 'SUCCESS', data: [] });
      if (outcome === 'html') return response(200, '<html>error</html>');
      return response(200, {
        code: 'DO_TASK', data: { type: outcome === 'share' ? 'share_view' : 'hvb', url: '@invalid.example/push' },
      });
    });
    const result = await new LiaoningService(ctx).run(cfg);
    assert.equal(result.rc, outcome === 'share' ? 0 : 1);
    assert.equal(cloud.businessRequests.length, 2);
  }
});

test('Liaoning retries a draw only after a successful hvb task', async () => {
  for (const accepted of [true, false]) {
    let draws = 0;
    const { ctx, cfg, cloud } = activities(({ url }) => {
      if (url.includes('/task/list?')) return response(200, { code: 'SUCCESS', data: [] });
      if (url.endsWith('/task/hvb')) return response(200, { code: accepted ? 'SUCCESS' : 'FAILED' });
      if (++draws === 1) return response(200, { code: 'DO_TASK', data: {
        name: '浏览', type: 'hvb', url: '/qwhdhub/task/hvb',
      } });
      return response(200, { code: 'NOT_WON' });
    });
    const result = await new LiaoningService(ctx).run(cfg);
    assert.equal(result.rc, accepted ? 0 : 1);
    assert.equal(draws, accepted ? 2 : 1);
    assert.deepEqual(cloud.businessRequests.filter(req => req.url.endsWith('/task/hvb')).map(req => req.method), ['POST']);
  }
});

test('Liaoning rejects unidentified browse tasks and deduplicates repeated task IDs', async () => {
  for (const taskId of [undefined, 'browse']) {
    let visits = 0;
    const { ctx, cfg } = activities(({ url }) => {
      if (url.includes('/task/list?')) {
        const task = { taskId, taskStage: visits ? 'DONE' : 'UNDO', type: 'browse', url: '/qwhdhub/task/startBrowse' };
        return response(200, { code: 'SUCCESS', data: [task, task] });
      }
      if (url.endsWith('/startBrowse')) {
        visits++;
        return response(200, '');
      }
      return response(200, { code: 'NOT_WON' });
    });
    const result = await new LiaoningService(ctx).run(cfg);
    assert.equal(result.rc, taskId ? 0 : 1);
    assert.equal(visits, taskId ? 1 : 0);
  }
});
