import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CheckinConfig } from '../src/core/config';
import { createTestContext, MockRuntime, response } from './helpers';
import {
  ACTS,
  videoTasks,
} from '../src/services/extra';
import {
  fetchGoldState,
  GOLD_LIST_URL,
  pickGoldTarget,
} from '../src/services/gold';
import {
  fmtAge,
  seedTargetKey,
} from '../src/services/seed';
import {
  notify,
} from '../src/services/cmcc';
import {
  puzzleComplete,
  puzzleLines,
  quotaLeft,
  taskLines,
} from '../src/services/wed';
import { HttpClient } from '../src/core/http';
import { runSelfTests } from '../src/services/self-test';

test('offline self-tests cover session, flow parsing and notification deduplication', async () => {
  const runtime = new MockRuntime(() => response(200, {}));
  const result = await runSelfTests(runtime);
  assert.match(result.summary, /self-test OK/);
  assert.equal(result.total.remain_mb, 3977);
  assert.equal(result.total.server_remain_mb, 3983.36);
});

test('Wednesday puzzle helpers report counts, quotas and manual-only tasks', () => {
  assert.equal(puzzleComplete({ a: '1', b: '2' }), true);
  assert.equal(puzzleComplete({ a: '0', b: '1' }), false);
  assert.equal(puzzleComplete({}), false);
  const lines = puzzleLines({
    pictureList: {
      1: { a: '2', b: '0' },
      2: { a: '1', b: '1' },
    },
  });
  assert.deepEqual(lines, [
    '拼图1（95折话费券）碎片 1/2（重复抽到x1）',
    '拼图2（9折话费券）碎片 2/2 ✓已集齐',
  ]);
  assert.equal(quotaLeft({ requireTimes: 4, completedTimes: 3 }), 1);
  assert.equal(quotaLeft({ requireTimes: 0 }), null);
  const rendered = taskLines([
    { taskId: 'yqyh', title: '邀请', order: 2, addDrawTimes: 1, status: 0 },
    { taskId: 'a', title: '浏览', order: 1, addDrawTimes: 2, status: 0, requireTimes: 4, completedTimes: 1 },
    { taskId: 'c', title: '已完', order: 3, status: 2, addDrawTimes: 1 },
  ]);
  assert.match(rendered[0] as string, /^→ 浏览.*脚本代做/);
  assert.match(rendered[1] as string, /^· 邀请.*需邀请真实用户/);
  assert.match(rendered[2] as string, /^✓ 已完/);
});

test('gold exchange selects highest value affordable tier only when in stock', () => {
  const prizes = [
    { name: '5元话费券', status: 'WITHOUT', stock: 101, cost: 500 },
    { name: '2元话费券', status: 'WITHOUT', stock: 500, cost: 200 },
    { name: '1.5元话费券', status: 'WITHOUT', stock: 500, cost: 150 },
    { name: '1元话费券', status: 'USED', stock: 500, cost: 100 },
  ];
  assert.equal(pickGoldTarget(prizes, 600)?.name, '5元话费券');
  assert.equal(pickGoldTarget(prizes, 499)?.name, '2元话费券');
  prizes[0]!.status = 'SOLDOUT';
  assert.equal(pickGoldTarget(prizes, 600)?.name, '2元话费券');
  assert.equal(
    pickGoldTarget(
      [{ name: '5元话费券', status: 'WITHOUT', stock: 100, cost: 500 }],
      999,
    ),
    undefined,
  );
});

test('video task selection handles renamed single task and Sunday multi-task', () => {
  const data = {
    undoTodayTaskList: [
      {
        name: '看精彩视频',
        description: '',
        taskStage: 'UNDO',
        todayRemain: '1',
        earnOpportunity: '1',
        url: '/cmlive/feed',
      },
      {
        name: '普通浏览',
        description: '',
        taskStage: 'UNDO',
        todayRemain: 1,
        earnOpportunity: 1,
        url: '/browse',
      },
      {
        name: '已完成',
        taskStage: 'DONE',
        todayRemain: 1,
        earnOpportunity: 1,
      },
    ],
  };
  assert.deepEqual(
    videoTasks(data).map((task) => task.name),
    ['看精彩视频'],
  );
  assert.equal(
    videoTasks({
      undoTodayTaskList: [
        {
          name: '服务端改名',
          description: '今日任务',
          taskStage: 'UNDO',
          todayRemain: 1,
          earnOpportunity: 1,
          url: '/generic',
        },
      ],
    }).length,
    1,
  );
  assert.equal(Object.keys(ACTS).length, 3);
});

test('seed helpers extract targets and format token age', () => {
  assert.equal(
    seedTargetKey({ unfinishRedirectUrl: 'https://x/online/yidongaini?x=1' }),
    'yidongaini',
  );
  assert.equal(seedTargetKey({}), '');
  assert.equal(fmtAge(30), '不到 1 分钟');
  assert.equal(fmtAge(3660), '1 小时 1 分钟');
  assert.equal(fmtAge(90000), '1 天 1 小时');
});

test('notification sends ServerChan and Bark via independent POSTs', async () => {
  const runtime = new MockRuntime((req) => {
    assert.equal(req.method, 'POST');
    if (req.url.includes('sctapi.ftqq.com')) {
      assert.match(req.headers['Content-Type'] || '', /x-www-form-urlencoded/);
      assert.match(req.body || '', /title=/);
      return response(200, '{"code":0}');
    }
    assert.equal(req.url, 'https://bark.example.test/push');
    const payload = JSON.parse(req.body || '{}');
    assert.equal(payload.title, '测试');
    assert.ok(Array.from(payload.body as string).length <= 3820);
    assert.match(payload.body, /内容过长已截断/);
    return response(200, '{"code":200}');
  });
  const { ctx } = createTestContext(runtime);
  const cfg = new CheckinConfig({
    phone: '15100000000',
    serverchan_sendkey: ['test', 'key', '123'].join(''),
    bark_url: 'https://bark.example.test/push',
    quanx_notify: true,
  });
  await notify(ctx, cfg, '测试', '长'.repeat(3900));
  assert.equal(runtime.transport.calls.length, 2);
  assert.equal(runtime.notifications.length, 1);
  assert.equal(runtime.notifications[0]?.[0], '测试');
});

test('gold API client parses balance and prize payload', async () => {
  const runtime = new MockRuntime((req) => {
    assert.equal(req.url, GOLD_LIST_URL);
    return response(200, {
      data: {
        currentFee: '360',
        totalFee: '500',
        exchangeFee: '140',
        prizes: [{ name: '2元话费券', status: 'WITHOUT', stock: 500, cost: 200 }],
      },
    });
  });
  const client = new HttpClient(runtime);
  const state = await fetchGoldState(client, 'https://wx.10086.cn/page');
  assert.equal(state.balance, 360);
  assert.equal(state.prizes.length, 1);
});
