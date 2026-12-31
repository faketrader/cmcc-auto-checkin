import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  API_PREFIX,
  handleBackendRequest,
} from '../src/backend/app';
import {
  aesCbcEncrypt,
  base64EncodeBytes,
  encodeUtf8,
} from '../src/core/crypto';
import { ConfigRepository } from '../src/core/config';
import { REQ_IV, RESP_KEY, REFRESH_PATH } from '../src/services/session';
import { header, MockRuntime, response } from './helpers';

function parse(responseBody: string): any {
  return JSON.parse(responseBody);
}

test('backend health, version, errors and config redaction work', async () => {
  const runtime = new MockRuntime(() => response(500, 'unused'));
  const version = await handleBackendRequest(runtime, {
    method: 'GET',
    path: `${API_PREFIX}/version`,
  });
  assert.equal(version.statusCode, 200);
  assert.equal(version.headers['X-Checkin-Version'], runtime.version);
  assert.deepEqual(parse(version.body).protocol, 'quantumult-x-http-backend');

  const health = await handleBackendRequest(runtime, {
    method: 'GET',
    path: `${API_PREFIX}/health`,
  });
  assert.equal(parse(health.body).ok, true);
  assert.equal(parse(health.body).accounts, 0);

  const invalid = await handleBackendRequest(runtime, {
    method: 'POST',
    path: `${API_PREFIX}/sign`,
    headers: { 'content-type': 'application/json' },
    body: '{broken',
  });
  assert.equal(invalid.statusCode, 400);
  assert.equal(parse(invalid.body).error.code, 'BAD_REQUEST');

  const unknown = await handleBackendRequest(runtime, {
    method: 'GET',
    path: `${API_PREFIX}/missing`,
  });
  assert.equal(unknown.statusCode, 404);

  const secretToken = ['secret', 'app', 'token'].join('-');
  const saved = await handleBackendRequest(runtime, {
    method: 'POST',
    path: `${API_PREFIX}/config`,
    body: JSON.stringify({
      phone: '15100000000',
      app_token: secretToken,
      session_template: { tel: '15100000000', xk: 'secret-xk' },
      bark_url: 'https://bark.example.test/push',
    }),
  });
  assert.equal(saved.statusCode, 200);
  const savedJson = parse(saved.body);
  assert.equal(savedJson.account, 'phone-0000');
  assert.equal(savedJson.config.app_token, undefined);
  assert.equal(savedJson.config.app_token_configured, true);
  assert.equal(saved.body.includes(secretToken), false);
  assert.equal(saved.body.includes('secret-xk'), false);

  const listed = await handleBackendRequest(runtime, {
    method: 'GET',
    path: `${API_PREFIX}/config`,
  });
  assert.deepEqual(parse(listed.body).accounts, ['phone-0000']);
  assert.equal(parse(listed.body).active, 'phone-0000');
  assert.equal(listed.body.includes(secretToken), false);

  const method = await handleBackendRequest(runtime, {
    method: 'DELETE',
    path: `${API_PREFIX}/health`,
  });
  assert.equal(method.statusCode, 405);
});

test('optional backend token protects every route with header or bearer auth', async () => {
  const runtime = new MockRuntime(() => response(500, 'unused'));
  const accessToken = ['local', 'access', 'token'].join('-');
  runtime.environment.variables = { token: accessToken };
  const denied = await handleBackendRequest(runtime, {
    method: 'GET',
    path: `${API_PREFIX}/version`,
  });
  assert.equal(denied.statusCode, 401);
  assert.equal(parse(denied.body).error.code, 'UNAUTHORIZED');

  const wrong = await handleBackendRequest(runtime, {
    method: 'GET',
    path: `${API_PREFIX}/version`,
    headers: { Authorization: 'Bearer wrong' },
  });
  assert.equal(wrong.statusCode, 401);

  const explicit = await handleBackendRequest(runtime, {
    method: 'GET',
    path: `${API_PREFIX}/version`,
    headers: { 'X-Backend-Token': accessToken },
  });
  assert.equal(explicit.statusCode, 200);

  const bearer = await handleBackendRequest(runtime, {
    method: 'GET',
    path: `${API_PREFIX}/health`,
    headers: { authorization: 'Bearer local-access-token' },
  });
  assert.equal(bearer.statusCode, 200);
});

test('sign endpoint executes full SSO cookie chain in dry-run mode', async () => {
  const token = 'QWHD_SESSION_TOKEN=session-token-12345; Path=/; Secure; HttpOnly';
  let marked = 0;
  const runtime = new MockRuntime((request) => {
    if (request.url.startsWith('https://wx.10086.cn/qwhdsso/login?')) {
      assert.equal(request.method, 'GET');
      return response(200, "<script>var loginPath = '/appTokenLogin?sid=sid-1';</script>");
    }
    if (request.url === 'https://wx.10086.cn/qwhdsso/appTokenLogin?sid=sid-1') {
      assert.equal(request.method, 'POST');
      const body = JSON.parse(request.body || '{}');
      assert.equal(body.token, 'app-token');
      assert.equal(body.jwtToken, null);
      assert.equal(typeof body.userCheckId, 'string');
      return response(200, {
        code: 'SUCCESS',
        data: {
          jwt: 'new-jwt-value',
          url: 'https://wx.10086.cn/qwhdhub/qwhdmark/1021122301?token=QWHDSSOD-success',
        },
      });
    }
    if (
      request.url ===
      'https://wx.10086.cn/qwhdhub/qwhdmark/1021122301?token=QWHDSSOD-success'
    ) {
      assert.equal(request.method, 'GET');
      assert.equal(request.followRedirects, false);
      return response(200, '', { 'set-cookie': token });
    }
    if (request.url.endsWith('/qwhdhub/api/mark/mark31/markstatus')) {
      assert.match(header(request, 'cookie'), /QWHD_SESSION_TOKEN=session-token-12345/);
      marked++;
      const today = '20261231';
      return response(200, {
        code: 'SUCCESS',
        data: {
          userinfo: { accumulateTimes: 12 },
          markstatus: [{ date: today, status: '0' }],
          taskAwardChance: [{ id: 9, taskType: 'accumulate', num: 7 }],
        },
      });
    }
    throw new Error(`unexpected request ${request.method} ${request.url}`);
  }, { now: Date.UTC(2026, 11, 31, 0, 0, 0) / 1000 });

  const saved = await handleBackendRequest(runtime, {
    method: 'POST',
    path: `${API_PREFIX}/config`,
    body: JSON.stringify({
      account: 'daily',
      phone: '15100000000',
      app_token: 'app-token',
    }),
  });
  assert.equal(saved.statusCode, 200);

  const result = await handleBackendRequest(runtime, {
    method: 'POST',
    path: `${API_PREFIX}/sign`,
    body: JSON.stringify({ dry_run: true }),
  });
  assert.equal(result.statusCode, 200);
  const payload = parse(result.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.rc, 0);
  assert.equal(payload.task, 'sign');
  assert.equal(payload.account, 'daily');
  assert.match(payload.summary, /\[dry-run\] 今日未签/);
  assert.match(payload.summary, /发现可领未领奖励/);
  assert.equal(marked, 2);
  assert.equal(runtime.transport.calls.length, 5);
  assert.equal(payload.data.signed_today, false);
  assert.equal(payload.data.accumulate_times, 12);
  assert.ok(Array.isArray(payload.logs));
  assert.equal(JSON.parse(runtime.store.get('jwt:0000') || '{}').jwt, 'new-jwt-value');
});

test('backend serves raw flow snapshots and envelope metadata', async () => {
  const runtime = new MockRuntime(() => response(500, 'unused'), {
    now: Date.UTC(2026, 11, 31, 0, 0, 0) / 1000,
  });
  runtime.store.set('flow-latest:0000', JSON.stringify({
    updated_at: 1798694400,
    ok: true,
    total: { total_mb: 2048, used_mb: 1024, remain_mb: 1024 },
    packages: [],
  }));
  const raw = await handleBackendRequest(runtime, {
    method: 'GET',
    path: `${API_PREFIX}/flow?tail=0000`,
  });
  assert.equal(raw.statusCode, 200);
  const snapshot = parse(raw.body);
  assert.equal(snapshot.version, undefined);
  assert.equal(snapshot.total.remain_mb, 1024);

  const envelope = await handleBackendRequest(runtime, {
    method: 'GET',
    path: `${API_PREFIX}/flow?tail=0000&envelope=1`,
  });
  assert.equal(parse(envelope.body).ok, true);
  assert.equal(parse(envelope.body).snapshot.total.remain_mb, 1024);

  const missing = await handleBackendRequest(runtime, {
    method: 'GET',
    path: `${API_PREFIX}/flow?tail=9999`,
  });
  assert.equal(missing.statusCode, 404);
  assert.equal(parse(missing.body).error.code, 'FLOW_NOT_FOUND');
});

test('backend self-test route exercises embedded fixture without network', async () => {
  const runtime = new MockRuntime(() => {
    throw new Error('self-test must not access network');
  });
  const result = await handleBackendRequest(runtime, {
    method: 'POST',
    path: `${API_PREFIX}/run/self-test`,
  });
  assert.equal(result.statusCode, 200);
  const payload = parse(result.body);
  assert.equal(payload.ok, true);
  assert.match(payload.summary, /self-test OK/);
});

test('missing HTTP method is inferred for GET and bodyless POST routes', async () => {
  const runtime = new MockRuntime(() => {
    throw new Error('implicit self-test must stay offline');
  });
  const getHealth = await handleBackendRequest(runtime, {
    path: `${API_PREFIX}/health`,
  });
  assert.equal(getHealth.statusCode, 200);
  const postSelfTest = await handleBackendRequest(runtime, {
    path: `${API_PREFIX}/run/self-test`,
    body: '',
  });
  assert.equal(postSelfTest.statusCode, 200);
  assert.equal(parse(postSelfTest.body).task, 'self-test');
});

test('session refresh persists a renewed app_token for profile and phone-selected accounts', async () => {
  const encrypted = base64EncodeBytes(
    aesCbcEncrypt(
      RESP_KEY,
      REQ_IV,
      encodeUtf8(
        JSON.stringify({
          retCode: '000000',
          rspBody: { validityTerm: 1800000000000, provinceName: '湖南', cityName: '长沙' },
        }),
      ),
    ),
  );
  const runtime = new MockRuntime(
    (request) => {
      assert.equal(request.url, `https://client.app.coc.10086.cn${REFRESH_PATH}`);
      return response(200, encrypted, {
        'set-cookie': ['JSESSIONID=renewed-session; Path=/; Secure', 'UID=user-1; Path=/'],
      });
    },
    { now: Date.UTC(2026, 11, 31, 0, 0, 0) / 1000 },
  );
  const saved = await handleBackendRequest(runtime, {
    method: 'POST',
    path: `${API_PREFIX}/config`,
    body: JSON.stringify({
      account: 'main',
      phone: '15100000000',
      app_token: 'old-token',
    }),
  });
  assert.equal(saved.statusCode, 200);
  const profile = {
    url: `https://client.app.coc.10086.cn${REFRESH_PATH}`,
    cookie: 'JSESSIONID=old; UID=old',
    template: { tel: '15100000000', xk: 'xk' },
    xk: 'xk',
    phone: '15100000000',
  };
  const explicit = await handleBackendRequest(runtime, {
    method: 'POST',
    path: `${API_PREFIX}/session/refresh`,
    body: JSON.stringify({ account: 'main', force: true, profile }),
  });
  const explicitPayload = parse(explicit.body);
  assert.equal(explicit.statusCode, 200, explicit.body);
  assert.equal(explicitPayload.ok, true, explicit.body);
  assert.equal(explicitPayload.data.config_persisted, true);
  assert.match(
    String(JSON.parse(runtime.store.get('config:main') || '{}').app_token),
    /JSESSIONID=renewed-session/,
  );

  // 未显式传 account 时，按 profile 手机号匹配已保存账号并回写。
  const repo = new ConfigRepository(runtime.store);
  repo.save('main', { ...(repo.read('main') || {}), app_token: 'stale-token' });
  const matched = await handleBackendRequest(runtime, {
    method: 'POST',
    path: `${API_PREFIX}/session/refresh`,
    body: JSON.stringify({ profile, phone: '0000', force: true }),
  });
  const matchedPayload = parse(matched.body);
  assert.equal(matchedPayload.ok, true, matched.body);
  assert.equal(matchedPayload.data.config_persisted, true);
  assert.equal(matchedPayload.account, 'main');
  assert.match(
    String(JSON.parse(runtime.store.get('config:main') || '{}').app_token),
    /JSESSIONID=renewed-session/,
  );
});
