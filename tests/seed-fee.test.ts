import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CheckinConfig } from '../src/core/config';
import { FeeService, feeAesEncrypt } from '../src/services/fee';
import { SeedService, SEED_LOGIN_URL } from '../src/services/seed';
import { createTestContext, MockRuntime, response } from './helpers';

const phone = '15100000000';
const seedConfig = () => new CheckinConfig({ phone, coc3_ticket: 'test-ticket', quanx_notify: true });
const login = () => response(200, { resultCode: 0, data: { token: 'test-token' } });
const growth = () => response(200, { resultCode: 0, data: { growthValue: 0 } });

test('seed does not use an unauthenticated session, leak the ticket, or notify in dry-run', async () => {
  const runtime = new MockRuntime(() =>
    response(200, { resultCode: -516, data: { ticket: 'test-ticket' }, msg: '登录失效' }),
  );
  const { ctx } = createTestContext(runtime);
  const result = await new SeedService(ctx).run(seedConfig(), { dryRun: true });
  assert.equal(result.rc, 1);
  assert.deepEqual(runtime.transport.calls.map(item => item.url), [SEED_LOGIN_URL]);
  assert.doesNotMatch(runtime.logs.join('\n') + result.summary, /test-ticket/);
  assert.equal(runtime.notifications.length, 0);
  assert.equal(runtime.store.data.size, 0);
});

test('seed checks the configured ticket only and rejects failed or invalid balance probes', async () => {
  for (const bad of [
    response(503, { resultCode: 0, data: { growthValue: 10 } }),
    response(200, { resultCode: 33, msg: '活动不可用' }),
    response(200, { resultCode: 'test-ticket', msg: '错误 test-token' }),
    response(200, { resultCode: 0, msg: '登录失效', data: { growthValue: 0 } }),
    response(200, { resultCode: 0, data: { growthValue: 'unknown' } }),
    response(200, 'bad gateway'),
    response(200, 'null'),
  ]) {
    const runtime = new MockRuntime(req => req.url === SEED_LOGIN_URL ? login() : bad);
    const { ctx } = createTestContext(runtime);
    const service = new SeedService(ctx);
    const result = await service.checkAuth(seedConfig());
    assert.equal(result.rc, 1);
    assert.doesNotMatch(result.summary, /探测通过|凭证有效|test-ticket|test-token/);
    assert.equal(runtime.store.data.size, 0);
    const run = await service.run(seedConfig());
    assert.equal(run.rc, 1);
    assert.equal(ctx.store.seedState('0000').coc3_phone_last_ok ?? null, null);
    assert.ok(runtime.transport.calls.every(req =>
      req.url === SEED_LOGIN_URL || req.url.endsWith('/queryGrowthValue')));
  }
});

test('seed credential checks never replace a rejected ticket with another account session', async () => {
  const runtime = new MockRuntime(() => response(200, { resultCode: -516, msg: '登录失败' }));
  const { ctx } = createTestContext(runtime);
  let mints = 0;
  ctx.session.mintCookie = async () => { mints++; return 'replacement'; };
  ctx.session.saveProfile({ phone, template: { tel: phone, xk: 'test' } });
  const cfg = seedConfig();
  const result = await new SeedService(ctx).checkAuth(cfg);
  assert.equal(result.rc, 1);
  assert.equal(mints, 0);
  assert.equal(cfg.coc3_ticket, 'test-ticket');
  assert.equal(runtime.transport.calls.length, 1);
  assert.equal(runtime.store.get('seed-state:0000'), undefined);
});

test('seed refuses login mismatches and gateway failures before requesting any activity', async () => {
  for (const wrongLogin of [
    response(200, { resultCode: 0, data: { token: 'secret', mobileMask: '138****0000' } }),
    response(200, { resultCode: -516, data: { token: 'secret' } }),
    response(302, '', { location: 'https://example.test/redirect' }),
    response(503, { resultCode: 0, data: { token: 'secret' } }),
  ]) {
    const runtime = new MockRuntime(req => req.url === SEED_LOGIN_URL ? wrongLogin : growth());
    const { ctx } = createTestContext(runtime);
    const result = await new SeedService(ctx).run(seedConfig(), { dryRun: true });
    assert.equal(result.rc, 1);
    assert.equal(runtime.transport.calls.length, 1);
    assert.equal(runtime.notifications.length, 0);
  }
});

test('seed does not renew an account when the ticket service returns a broken payload', async () => {
  const runtime = new MockRuntime(() => response(200, {}));
  const { ctx } = createTestContext(runtime);
  const cfg = new CheckinConfig({
    phone,
    coc3_ticket: 'test-ticket',
    session_template: { tel: phone, xk: 'test' },
  });
  let mints = 0;
  ctx.session.mintCookie = async () => { mints++; return 'replacement'; };
  const result = await new SeedService(ctx).run(cfg);
  assert.equal(result.rc, 1);
  assert.equal(mints, 0);
  assert.equal(runtime.transport.calls.length, 1);
});

test('seed falls back once for an expired ticket and only persists the successful session age', async () => {
  const tickets: string[] = [];
  const runtime = new MockRuntime(req => {
    if (req.url === SEED_LOGIN_URL) {
      tickets.push(JSON.parse(req.body ?? '{}').ticket);
      return tickets.length === 1 ? response(200, { resultCode: -516, msg: '登录失效' }) : login();
    }
    if (req.url.endsWith('/queryGrowthValue')) return growth();
    if (req.url.endsWith('/getGrowthTaskList')) return response(200, { resultCode: 0, data: [] });
    throw new Error('unexpected write');
  });
  const { ctx } = createTestContext(runtime);
  const cfg = new CheckinConfig({
    phone,
    coc3_ticket: 'test-ticket',
    session_template: { tel: phone, xk: 'test' },
  });
  ctx.session.mintCookie = async () => 'replacement-ticket';
  const result = await new SeedService(ctx).run(cfg, { noSign: true, noClaim: true });
  assert.equal(result.rc, 0);
  assert.deepEqual(tickets, ['test-ticket', 'replacement-ticket']);
  assert.equal(cfg.coc3_ticket, 'test-ticket');
  assert.equal(ctx.store.seedState('0000').coc3_phone_last_ok, runtime.now());
  assert.doesNotMatch(JSON.stringify([runtime.logs, result, ctx.store.seedState('0000')]), /replacement-ticket|test-ticket/);
});

test('seed recovers after a read timeout, retains a zero balance and keeps failed sign count untouched', async () => {
  let reads = 0;
  const runtime = new MockRuntime(req => {
    if (req.url === SEED_LOGIN_URL) return login();
    if (req.url.endsWith('/queryGrowthValue')) {
      if (++reads === 1) throw new Error('timeout');
      return growth();
    }
    if (req.url.endsWith('/getTaskSignInfo')) return response(200, { resultCode: 0, data: {} });
    if (req.url.endsWith('/getGrowthTaskList')) return response(200, { resultCode: 0, data: [] });
    throw new Error('unexpected write');
  });
  const { ctx } = createTestContext(runtime);
  const service = new SeedService(ctx);
  const checked = await service.checkAuth(seedConfig());
  assert.equal(checked.rc, 0);
  assert.equal(checked.data?.growth, 0);
  assert.equal(reads, 2);
  assert.equal(runtime.store.data.size, 0);
  const result = await service.run(seedConfig(), { noClaim: true });
  assert.equal(result.rc, 1);
  assert.equal(ctx.store.seedState('0000').last_sign_count, undefined);
  assert.equal(runtime.transport.calls.some(req => req.url.endsWith('/accumulateSign')), false);
});

test('seed can use an inline session template without modifying the account or dry-run state', async () => {
  const runtime = new MockRuntime(req => {
    if (req.url === SEED_LOGIN_URL) return login();
    if (req.url.endsWith('/queryGrowthValue')) return growth();
    if (req.url.endsWith('/getGrowthTaskList')) return response(200, { resultCode: 0, data: [] });
    throw new Error('unexpected write');
  });
  const { ctx } = createTestContext(runtime);
  const cfg = new CheckinConfig({
    phone,
    session_template: { tel: phone, xk: 'template' },
    network_policy: 'direct',
  });
  let mints = 0;
  ctx.session.mintCookie = async (profile, _timeout, policy) => {
    assert.equal(profile.phone, phone);
    assert.equal(policy, 'direct');
    mints++;
    return 'fresh-ticket';
  };
  const result = await new SeedService(ctx).run(cfg, { dryRun: true, noSign: true, noClaim: true });
  assert.equal(result.rc, 0, result.summary);
  assert.equal(mints, 1);
  assert.match(result.summary, /阳光值.*0/);
  assert.equal(cfg.coc3_ticket, '');
  assert.equal(runtime.store.data.size, 0);
  assert.equal(runtime.notifications.length, 0);
});

test('seed rejects malformed lists and does not mistake a gateway error for a completed sign', async () => {
  const runtime = new MockRuntime(req => {
    if (req.url === SEED_LOGIN_URL) return login();
    if (req.url.endsWith('/queryGrowthValue')) return growth();
    if (req.url.endsWith('/getTaskSignInfo')) return response(200, { resultCode: 0, data: { accumulateCount: 0 } });
    if (req.url.endsWith('/accumulateSign')) return response(502, { resultCode: 502, msg: '网关异常' });
    return response(200, { resultCode: 0, data: { unreceivedCreditsVOList: 'invalid' } });
  });
  const { ctx } = createTestContext(runtime);
  const result = await new SeedService(ctx).run(seedConfig());
  assert.equal(result.rc, 1);
  assert.match(result.summary, /签到失败/);
  assert.match(result.summary, /任务清单.*失败/);
  assert.match(result.summary, /待领阳光值.*失败/);
  assert.equal(ctx.store.seedState('0000').last_sign_date, undefined);
  assert.equal(runtime.notifications.length, 1);
});

test('seed stops activity requests when the session expires during a task', async () => {
  const runtime = new MockRuntime(req => {
    if (req.url === SEED_LOGIN_URL) return login();
    if (req.url.endsWith('/queryGrowthValue')) return growth();
    if (req.url.endsWith('/getGrowthTaskList')) {
      const data = [1, 2].map(taskId => ({ taskId, taskType: 2, isFinish: 0 }));
      return response(200, { resultCode: 0, data });
    }
    return response(200, { resultCode: -516, msg: '请重新登录' });
  });
  const { ctx } = createTestContext(runtime);
  const result = await new SeedService(ctx).run(seedConfig(), { noSign: true });
  assert.equal(result.rc, 1);
  assert.equal(result.data?.growth_after, null);
  assert.equal(result.data?.task_done, 0);
  assert.equal(runtime.transport.calls.length, 4);
  assert.match(result.summary, /登录已失效/);
});

test('seed does not replay uncertain writes or count duplicate tasks and credits twice', async () => {
  const runtime = new MockRuntime(req => {
    if (req.url === SEED_LOGIN_URL) return login();
    if (req.url.endsWith('/queryGrowthValue')) return growth();
    if (req.url.endsWith('/getGrowthTaskList')) {
      const item = { taskId: 9, taskType: 2, isFinish: 0 };
      return response(200, { resultCode: 0, data: [item, item] });
    }
    if (req.url.endsWith('/getSlgCreditsHomePage')) {
      const item = { recordId: 7, showNum: 10, showName: '奖励' };
      return response(200, { resultCode: 0, data: { unreceivedCreditsVOList: [item, item] } });
    }
    if (req.url.endsWith('/share')) throw new Error('timeout');
    return response(200, { resultCode: 0, data: true });
  });
  const { ctx } = createTestContext(runtime);
  const result = await new SeedService(ctx).run(seedConfig(), { noSign: true, notifyResult: false });
  assert.equal(result.rc, 1);
  assert.equal(runtime.transport.calls.filter(req => req.url.endsWith('/share')).length, 1);
  assert.equal(runtime.transport.calls.filter(req => req.url.endsWith('/getGrowthBubble')).length, 1);
  assert.equal(result.data?.claimed, 10);
  assert.equal(result.data?.task_done, 0);
  assert.equal(runtime.notifications.length, 0);
});

test('seed reports tasks pending confirmation separately from completed tasks', async () => {
  let lists = 0;
  const runtime = new MockRuntime(req => {
    if (req.url === SEED_LOGIN_URL) return login();
    if (req.url.endsWith('/queryGrowthValue')) return growth();
    if (req.url.endsWith('/getGrowthTaskList')) {
      const first = ++lists === 1;
      return response(200, { resultCode: 0, data: [
        { taskId: 9, taskType: 2, isFinish: 0 },
        { taskId: 10, taskType: 2, isFinish: first ? 0 : 2 },
      ] });
    }
    return response(200, { resultCode: 0, data: true });
  });
  const { ctx } = createTestContext(runtime);
  const result = await new SeedService(ctx).run(seedConfig(), { noSign: true, noClaim: true });
  assert.equal(result.rc, 0);
  assert.equal(result.data?.task_done, 0);
  assert.match(result.summary, /2 个任务状态待刷新/);
});

test('fee only needs phone and fee session, accepts zero amounts and suppresses dry-run notifications', async () => {
  const outParam = feeAesEncrypt(JSON.stringify({ realBalanceFee: '0.00', realFee: 0 }));
  const runtime = new MockRuntime(() => response(200, { retCode: '000000', data: { outParam } }));
  const { ctx } = createTestContext(runtime);
  const cfg = new CheckinConfig({ phone, fee_session_cookie: 'session', quanx_notify: true });
  const result = await new FeeService(ctx).run(cfg, { dryRun: true });
  assert.equal(result.rc, 0, result.summary);
  assert.deepEqual(result.data, { real_balance_fee: '0.00', real_fee: 0 });
  assert.equal(runtime.notifications.length, 0);
});

test('fee rejects non-2xx, broken and empty balances without echoing raw sensitive responses', async () => {
  const outParam = feeAesEncrypt(JSON.stringify({ realBalanceFee: '8.00', realFee: '2.00' }));
  for (const bad of [
    response(500, { retCode: '000000', data: { outParam } }),
    response(200, { retCode: '000000', data: { outParam: feeAesEncrypt('{}') } }),
    response(200, { retCode: '000000', data: {} }),
    response(200, 'private-body'),
  ]) {
    const runtime = new MockRuntime(() => bad);
    const { ctx } = createTestContext(runtime);
    const cfg = new CheckinConfig({ phone, app_token: 'app', fee_session_cookie: 'session', quanx_notify: true });
    const result = await new FeeService(ctx).run(cfg);
    assert.equal(result.rc, 1);
    assert.equal(runtime.notifications.length, 1);
    assert.doesNotMatch(JSON.stringify([runtime.logs, runtime.notifications, result]), /private-body/);
  }
});

test('fee preserves the session expiry code without echoing the expired cookie', async () => {
  const runtime = new MockRuntime(() => response(200, { retCode: '500003', retMsg: 'expired test-value' }));
  const { ctx } = createTestContext(runtime);
  const cfg = new CheckinConfig({ phone, fee_session_cookie: 'test-value', quanx_notify: true });
  const result = await new FeeService(ctx).run(cfg, { dryRun: true });
  assert.equal(result.rc, 1);
  assert.match(result.summary, /500003.*会话失效/);
  assert.doesNotMatch(JSON.stringify([runtime.logs, result]), /test-value/);
  assert.equal(runtime.notifications.length, 0);
});
