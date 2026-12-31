import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CheckinConfig } from '../src/core/config';
import { UsageError } from '../src/core/errors';
import { cnWeekdayChinese } from '../src/core/time';
import type { TransportRequest } from '../src/core/types';
import {
  REDEEM_URL, SECCONFIG_URL, SYSTIME_URL, TODAY_MARK_URL, SeckillService,
} from '../src/services/seckill';
import { API_WED, WedService } from '../src/services/wed';
import { MockCloud, createCloudRuntime } from './cloud';
import { createTestContext, response, type TransportHandler } from './helpers';

const wednesday = Date.UTC(2026, 11, 30, 0) / 1000; // 北京时间周三 08:00
const cfg = new CheckinConfig({ phone: '15100000000', app_token: 'app-token', quanx_notify: true });

function activity(handler: TransportHandler, now = wednesday) {
  const cloud = new MockCloud(handler);
  const runtime = createCloudRuntime(cloud, { now });
  runtime.autoAdvanceSleep = true;
  const { ctx } = createTestContext(runtime);
  return {
    runtime, cloud,
    mark: new SeckillService(ctx),
    wed: new WedService(ctx),
    urls: () => cloud.businessRequests.map(request => request.url),
  };
}

function markSession(
  handler: TransportHandler,
  zone: Record<string, unknown> = {},
  serverMs = wednesday * 1000,
) {
  return activity(request => {
    if (request.url === SYSTIME_URL) return response(200, { code: 'SUCCESS', data: { sysTime: serverMs } });
    if (request.url === SECCONFIG_URL) {
      const current = {
        id: 'zone', startTime: serverMs - 1000, endTime: serverMs + 60000,
        prize: { id: 'coupon', name: '话费券', leaveStock: 2 }, ...zone,
      };
      return response(200, { code: 'SUCCESS', data: { secKillData: { secKillZones: [current] } } });
    }
    return handler(request);
  });
}

const unsigned = () => response(200, { code: 'SUCCESS', data: { markStatus: 'unmarked' } });

test('mark dry-run never claims eligibility, redeems or notifies', async () => {
  const run = markSession(unsigned);
  const result = await run.mark.run(cfg, { dryRun: true, once: true });
  assert.equal(result.rc, 1);
  assert.deepEqual(run.urls(), [SYSTIME_URL, SECCONFIG_URL, TODAY_MARK_URL]);
  assert.deepEqual(run.runtime.notifications, []);
});

test('failed eligibility and unavailable stock never trigger a redemption', async () => {
  const unavailable = markSession(() => response(200, { code: 'FAILED', data: null }));
  assert.equal((await unavailable.mark.run(cfg, { once: true })).rc, 1);
  assert.deepEqual(unavailable.urls(), [SYSTIME_URL, SECCONFIG_URL, TODAY_MARK_URL]);
  const failed = markSession(unsigned);
  assert.equal((await failed.mark.run(cfg, { once: true })).rc, 1);
  assert.equal(failed.urls().includes(REDEEM_URL), false);
  const empty = markSession(unsigned, { prize: { id: 'coupon', leaveStock: '0' } });
  assert.equal((await empty.mark.run(cfg, { dryRun: true })).rc, 1);
  assert.deepEqual(empty.urls(), [SYSTIME_URL, SECCONFIG_URL]);
  assert.deepEqual(empty.runtime.notifications, []);
});

test('mark once uses the server date for a missing mark and keeps reward data out of logs', async () => {
  const serverMs = (wednesday - 9 * 3600) * 1000;
  let marked = false;
  let markPayload = '';
  const run = markSession(request => {
    if (request.url === TODAY_MARK_URL) {
      return response(200, { code: 'SUCCESS', data: { markStatus: marked ? 'marked' : 'unmarked' } });
    }
    if (request.url === REDEEM_URL) return response(200, { code: 'SUCCESS', data: { secret: 'test-prize-code' } });
    markPayload = request.body ?? '';
    marked = true;
    return response(200, { code: 'SUCCESS' });
  }, {}, serverMs);
  const result = await run.mark.run(cfg, { once: true });
  assert.equal(result.rc, 0);
  assert.match(markPayload, /20261229/);
  assert.doesNotMatch([result.summary, ...result.lines, ...run.runtime.logs].join('\n'), /test-prize-code/);
});

test('bad timing options fail before login, notification or waiting', async () => {
  for (const options of [
    { at: '23:60' }, { lead: -1 }, { interval: Number.NaN },
    { interval: -0.1 }, { maxAttempts: 1.5 }, { maxAttempts: 0 },
  ]) {
    const run = activity(unsigned);
    await assert.rejects(() => run.mark.run(cfg, { ...options, dryRun: true }), UsageError);
    await assert.rejects(() => run.wed.runSeckill(cfg, { ...options, dryRun: true }), UsageError);
    assert.equal(run.runtime.transport.calls.length, 0);
    assert.deepEqual(run.runtime.notifications, []);
  }
});

test('invalid server clocks and broken zones cannot trigger a write', async () => {
  for (const invalid of [null, wednesday, 0, 'not a timestamp']) {
    const run = activity(() => response(200, { code: '0', data: { currentTime: invalid } }));
    await assert.rejects(() => run.wed.runSeckill(cfg, { dryRun: true }), /currentTime/);
    assert.deepEqual(run.urls(), [`${API_WED}/queryDrawPrizeInfo`]);
  }
  for (const zone of [{ endTime: 'invalid' }, { endTime: 0 }, { prize: {} }]) {
    const run = markSession(unsigned, zone);
    assert.equal((await run.mark.run(cfg, { once: true })).rc, 1);
    assert.deepEqual(run.urls(), [SYSTIME_URL, SECCONFIG_URL]);
  }
});

test('mark clock uses the original response date and stops on an explicit refusal', async () => {
  for (const code of ['SUCCESS', 'FAILED']) {
    const run = activity(request => request.url === SYSTIME_URL
      ? response(200, { code, data: { sysTime: wednesday } }, {
        Date: new Date(wednesday * 1000).toUTCString(),
      })
      : response(200, { code: 'FAILED' }));
    const result = await run.mark.run(cfg, { dryRun: true });
    assert.equal(result.rc, 1);
    assert.deepEqual(run.urls(), code === 'SUCCESS' ? [SYSTIME_URL, SECCONFIG_URL] : [SYSTIME_URL]);
  }
});

test('Beijing weekdays handle Sunday and the local midnight change', () => {
  const monday = Date.UTC(2026, 11, 27, 16) / 1000;
  assert.equal(cnWeekdayChinese(monday - 1), '日');
  assert.equal(cnWeekdayChinese(monday), '一');
  assert.equal(cnWeekdayChinese(wednesday), '三');
});

function wedSession(
  handler: TransportHandler, hours: unknown = [8], now = wednesday,
) {
  return activity((request: TransportRequest) => {
    if (request.url.endsWith('/queryDrawPrizeInfo')) {
      return response(200, { code: '0', data: { currentTime: now * 1000 } });
    }
    if (request.url.endsWith('/_pub/rec_login')) {
      return response(200, { code: '0', data: { seckillTime: hours } });
    }
    return handler(request);
  }, now);
}

test('Wednesday chooses earliest future slot and rejects invalid clock hours', async () => {
  const run = wedSession(unsigned, ['18', 12, '12', 7]);
  const preview = await run.wed.runSeckill(cfg, { dryRun: true });
  assert.match(preview.summary, /选定目标：2026-12-30 12:00:00/);
  assert.equal(run.urls().length, 2);
  const bad = wedSession(unsigned, [25]);
  await assert.rejects(() => bad.wed.runSeckill(cfg, { dryRun: true }), /场次/);
});

test('Wednesday stops on exhausted stock and reports request failures', async () => {
  for (const [code, attempts] of [['160002', 1], ['160030', 2]] as const) {
    const run = wedSession(() => response(200, { code, msg: '未成功' }));
    const result = await run.wed.runSeckill(cfg, { maxAttempts: 2 });
    assert.equal(result.rc, 1);
    assert.equal(run.urls().filter(url => url.endsWith('/drawPrize')).length, attempts);
  }
});

test('seckill stops after HTTP rejection and never retries an unauthorized write', async () => {
  for (const status of [401, 403, 429]) {
    const denied = () => response(status, 'rejected');
    const mark = markSession(request => request.url === TODAY_MARK_URL
      ? response(200, { code: 'SUCCESS', data: { markStatus: 'marked' } })
      : denied());
    const result = await mark.mark.run(cfg, { maxAttempts: 3 });
    assert.equal(result.rc, 1);
    assert.deepEqual(mark.urls(), [SYSTIME_URL, SECCONFIG_URL, TODAY_MARK_URL, REDEEM_URL]);
    assert.match(result.summary, new RegExp('HTTP ' + status));
    const wed = wedSession(denied);
    const draw = await wed.wed.runSeckill(cfg, { maxAttempts: 3 });
    assert.equal(draw.rc, 1);
    assert.match(draw.summary, new RegExp('HTTP ' + status));
    assert.equal(wed.urls().filter(url => url.endsWith('/drawPrize')).length, 1);
  }
});

test('Wednesday rejects an inaccessible schedule and a stalled server clock before drawing', async () => {
  const denied = activity(request => request.url.endsWith('/queryDrawPrizeInfo')
    ? response(200, { code: '0', data: { currentTime: wednesday * 1000 } })
    : response(429));
  await assert.rejects(() => denied.wed.runSeckill(cfg, { maxAttempts: 1 }), /429/);
  assert.equal(denied.urls().length, 2);
  const stalled = wedSession(unsigned, [9]);
  await assert.rejects(() => stalled.wed.runSeckill(cfg), /时间未向前/);
  assert.equal(stalled.urls().length, 3);
});

test('Wednesday does not redeem after detecting a malformed clock while waiting', async () => {
  let clocks = 0;
  const run = activity(request => {
    if (request.url.endsWith('/queryDrawPrizeInfo')) {
      const currentTime = ++clocks === 1 ? wednesday * 1000 : null;
      return response(200, { code: 0, data: { currentTime } });
    }
    if (request.url.endsWith('/_pub/rec_login')) return response(200, { code: 0, data: {} });
    return response(200, { code: '160002' });
  });
  await assert.rejects(() => run.wed.runSeckill(cfg, { at: '08:03', lead: 0 }), /currentTime/);
  assert.equal(run.urls().length, 3);
});

test('seckill aborts a countdown if the local clock cannot advance', async () => {
  const mark = markSession(() => response(200, { code: 'SUCCESS', data: { markStatus: 'marked' } }), {
    startTime: (wednesday + 10) * 1000,
  });
  const wed = wedSession(unsigned);
  for (const run of [mark, wed]) {
    let sleeps = 0;
    run.runtime.sleep = async () => {
      if (++sleeps > 2) throw new Error('countdown loop');
    };
  }
  const result = await mark.mark.run(cfg);
  assert.match(result.summary, /本机时间未向前/);
  assert.equal(mark.urls().includes(REDEEM_URL), false);
  await assert.rejects(() => wed.wed.runSeckill(cfg, { at: '08:00:05' }), /本机时间未向前/);
  assert.equal(wed.urls().length, 2);
});

test('Wednesday respects the server clock despite a slow schedule response and a day change', async () => {
  const nextDay = wedSession(unsigned, [], wednesday - 9 * 3600);
  const preview = await nextDay.wed.runSeckill(cfg, { at: '08:00', dryRun: true });
  assert.match(preview.summary, /2026-12-30 08:00:00.*周三/);
  const wait = activity(request => {
    if (request.url.endsWith('/queryDrawPrizeInfo')) {
      return response(200, { code: 0, data: { currentTime: (wednesday - 5) * 1000 } });
    }
    if (request.url.endsWith('/_pub/rec_login')) {
      wait.runtime.currentNow += 2;
      return response(200, { code: 0, data: { seckillTime: null } });
    }
    return response(200, { code: 0, data: { actPrizes: [{ prizeName: '话费券' }] } });
  });
  const result = await wait.wed.runSeckill(cfg, { lead: 0 });
  assert.equal(result.rc, 0);
  assert.equal(wait.runtime.currentNow, wednesday + 5);
  assert.match(result.summary, /话费券/);
});

test('Wednesday draw failures propagate without retrying completed or exhausted tasks', async () => {
  const run = activity(request => {
    if (request.url.endsWith('/taskList')) {
      return response(200, { code: '0', data: [
        { taskId: 'done', status: '2' },
        { taskId: 'full', status: 0, completedTimes: '2', requireTimes: '2' },
        { taskId: 'czhf', status: 0 },
      ] });
    }
    if (request.url.endsWith('/queryPictureActInfo')) {
      return response(200, { code: '0', data: { activeIndex: 1, drawTimes: 1, pictureList: { '1': { a: '0' } } } });
    }
    if (request.url.endsWith('/drawPicture')) return response(200, { code: '160030', msg: '失败' });
    return response(200, { code: '0', data: {} });
  });
  const result = await run.wed.run(cfg, false);
  assert.equal(result.rc, 1);
  assert.equal(run.urls().some(url => url.endsWith('/finishTask')), false);
  assert.match(result.summary, /160030/);
});

test('Wednesday dry-run only reads the puzzle and tasks without registering a visit', async () => {
  const run = activity(request => {
    if (request.url.endsWith('/taskList')) return response(200, { code: 0, data: [{ taskId: 'todo' }] });
    return response(200, { code: 0, data: { drawTimes: 1, pictureList: { '1': { a: 1 } } } });
  });
  const result = await run.wed.run(cfg, true);
  assert.equal(result.rc, 0);
  assert.deepEqual(run.urls(), [`${API_WED}/queryPictureActInfo`, `${API_WED}/taskList`]);
});

test('an empty schedule is skipped, but a rejected or malformed schedule fails', async () => {
  for (const reply of [
    { code: 'SUCCESS', data: { secKillData: { secKillZones: [] } } },
    { code: 'FAILED', data: { secKillData: { secKillZones: [] } } },
    { code: 'SUCCESS', data: {} },
  ]) {
    const run = activity(request => request.url === SYSTIME_URL
      ? response(200, { code: 'SUCCESS', data: { sysTime: wednesday * 1000 } })
      : response(200, reply));
    const result = await run.mark.run(cfg);
    const skipped = reply.code === 'SUCCESS' && reply.data.secKillData;
    assert.equal(result.rc, skipped ? 0 : 1);
    assert.equal(run.runtime.notifications.length, skipped ? 0 : 1);
    assert.deepEqual(run.urls(), [SYSTIME_URL, SECCONFIG_URL]);
  }
  const ended = markSession(unsigned, { startTime: wednesday * 1000 - 100, endTime: wednesday * 1000 - 1 });
  assert.equal((await ended.mark.run(cfg)).rc, 0);
  assert.deepEqual(ended.urls(), [SYSTIME_URL, SECCONFIG_URL]);
});

test('unknown eligibility does not initiate a write', async () => {
  const run = markSession(() => response(200, { code: 'SUCCESS', data: { markStatus: 'unknown' } }));
  assert.equal((await run.mark.run(cfg)).rc, 1);
  assert.deepEqual(run.urls(), [SYSTIME_URL, SECCONFIG_URL, TODAY_MARK_URL]);
});

test('a lost or unusable redemption response is not replayed', async () => {
  for (const failure of [
    () => { throw new Error('connection dropped after send'); },
    () => response(503), () => response(200, '{}'), () => response(200, 'not json'),
  ]) {
    const mark = markSession(request => request.url === TODAY_MARK_URL
      ? response(200, { code: 'SUCCESS', data: { markStatus: 'marked' } }) : failure());
    const wed = wedSession(failure);
    assert.equal((await mark.mark.run(cfg, { maxAttempts: 3 })).rc, 1);
    assert.equal(mark.urls().filter(url => url === REDEEM_URL).length, 1);
    assert.equal((await wed.wed.runSeckill(cfg, { maxAttempts: 3 })).rc, 1);
    assert.equal(wed.urls().filter(url => url.endsWith('/drawPrize')).length, 1);
  }
});

test('Wednesday does not resubmit a task after an ambiguous failure or draw against a stale balance', async () => {
  for (const task of [true, false]) {
    const run = activity(request => {
      if (request.url.endsWith('/taskList')) {
        return response(200, { code: 0, data: task ? [{ taskId: 'read', status: 0 }] : [] });
      }
      if (request.url.endsWith('/finishTask')) throw new Error('connection dropped');
      if (request.url.endsWith('/queryPictureActInfo')) {
        return response(200, { code: 0, data: {
          drawTimes: task ? 0 : 1, activeIndex: 1, pictureList: { '1': { a: 0 } },
        } });
      }
      return response(200, { code: 0, data: {} });
    });
    const result = await run.wed.run(cfg, false);
    assert.equal(run.urls().filter(url => url.endsWith(task ? '/finishTask' : '/drawPicture')).length, 1);
    assert.equal(result.rc, 1);
  }
});
