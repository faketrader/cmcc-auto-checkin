import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  aesCbcEncrypt,
  base64EncodeBytes,
  encodeUtf8,
} from '../src/core/crypto';
import {
  encryptBody,
  REQ_IV,
  RESP_KEY,
  REFRESH_PATH,
  SessionService,
  SESSION_UA,
} from '../src/services/session';
import { CheckinConfig } from '../src/core/config';
import { Logger } from '../src/core/logger';
import { MemoryStore, StateRepository } from '../src/core/state';
import type { JsonObject } from '../src/core/types';
import { createTestContext, header, MockRuntime, response } from './helpers';
import { appTokenLogin, JwtCache } from '../src/services/cmcc';
import { HttpClient } from '../src/core/http';

function encryptedResponse(payload: object): string {
  return base64EncodeBytes(
    aesCbcEncrypt(RESP_KEY, REQ_IV, encodeUtf8(JSON.stringify(payload))),
  );
}

test('HAR import decrypts autoLogin template and prefers the autoLogin entry', () => {
  const runtime = new MockRuntime(() => response(200, {}));
  const service = new SessionService(runtime, new Logger(runtime, 'session'));
  const template = {
    tel: '15100000000',
    xk: 'abcdef0123456789',
    reqBody: { cellNum: 'encrypted-cell' },
    st: 2,
  };
  const har = {
    log: {
      entries: [
        {
          startedDateTime: '2026-12-31T00:00:00Z',
          request: {
            url: 'https://client.app.coc.10086.cn/other/endpoint',
            headers: [
              { name: 'x-token', value: 'token' },
              { name: 'Cookie', value: 'JSESSIONID=other' },
            ],
            postData: { text: encryptBody(JSON.stringify(template)) },
          },
        },
        {
          startedDateTime: '2026-12-31T00:00:01Z',
          request: {
            url: `https://client.app.coc.10086.cn${REFRESH_PATH}`,
            headers: [
              { name: 'X-Token', value: 'token' },
              { name: 'cookie', value: 'JSESSIONID=auto; UID=u' },
            ],
            postData: { text: encryptBody(JSON.stringify(template)) },
          },
        },
      ],
    },
  };
  const profile = service.loadProfileFromHar(JSON.stringify(har));
  assert.equal(profile.url, `https://client.app.coc.10086.cn${REFRESH_PATH}`);
  assert.equal(profile.cookie, 'JSESSIONID=auto; UID=u');
  assert.equal(profile.xk, template.xk);
  assert.deepEqual(profile.template, template);
  assert.throws(() => service.loadProfileFromHar({ log: { entries: [] } }), /CONNECT/);
});

test('refresh encrypts request, captures Set-Cookie, persists profile and obeys cooldown', async () => {
  let calls = 0;
  const template = {
    tel: '15100000000',
    xk: 'abcdef0123456789',
    reqBody: { cellNum: 'encrypted-cell' },
    st: 2,
  };
  const runtime = new MockRuntime((request) => {
    calls++;
    assert.equal(request.url, `https://client.app.coc.10086.cn${REFRESH_PATH}`);
    assert.equal(request.method, 'POST');
    assert.equal(header(request, 'user-agent'), SESSION_UA);
    assert.match(header(request, 'cookie'), /^JSESSIONID=.*; UID=(placeholder|old)$/);
    assert.equal(header(request, 'x-qen'), '14');
    assert.ok(header(request, 'xs'));
    assert.ok(header(request, 'x-sign'));
    assert.ok(header(request, 'x-token'));
    // The encrypted body is non-empty Base64 and never contains the plaintext phone number.
    assert.ok(request.body);
    assert.equal(request.body?.includes(template.tel), false);
    return response(
      200,
      encryptedResponse({
        retCode: '000000',
        retDesc: 'success',
        rspBody: {
          validityTerm: 1799999999000,
          provinceName: '湖南',
          cityName: '长沙',
        },
      }),
      {
        'set-cookie': [
          'JSESSIONID=fresh-session; Path=/; HttpOnly; Secure',
          'UID=user-1; Path=/; Secure',
          'ticketID=ChangSha; Path=/; Secure',
        ],
      },
    );
  });
  const { ctx } = createTestContext(runtime);
  const profile: JsonObject = {
    url: `https://client.app.coc.10086.cn${REFRESH_PATH}`,
    cookie: 'JSESSIONID=old; UID=old',
    template,
    xk: template.xk,
    phone: template.tel,
  };
  const result = await ctx.session.refresh(profile, { force: true });
  assert.equal(result.ok, true);
  assert.equal(result.province, '湖南');
  assert.equal(result.city, '长沙');
  assert.equal(result.retCode, '000000');
  assert.equal(calls, 1);
  assert.match(String(result.cookie), /JSESSIONID=fresh-session/);
  assert.equal(typeof profile.cookie, 'string');
  assert.match(String(profile.cookie), /UID=user-1/);
  assert.equal(profile.validity_term, 1799999999000);
  assert.equal(ctx.store.profile('0000')?.phone, template.tel);

  const blocked = await ctx.session.refresh(profile);
  assert.equal(blocked.ok, false);
  assert.match(String(blocked.reason), /不足 10 分钟/);
  assert.equal(calls, 1);
});

test('mintCookie records risk codes and blocks repeated login attempts', async () => {
  const template = { tel: '15100000000', xk: 'abcdef', st: 2 };
  const runtime = new MockRuntime(() =>
    response(
      200,
      encryptedResponse({ retCode: '214100', retDesc: '请求疑似存在风险' }),
    ),
  );
  const { ctx } = createTestContext(runtime);
  const profile = {
    url: `https://client.app.coc.10086.cn${REFRESH_PATH}`,
    cookie: '',
    template,
    xk: template.xk,
    phone: template.tel,
  };
  assert.equal(await ctx.session.mintCookie(profile), undefined);
  assert.match(ctx.session.lastErrorHint(), /214100/);
  assert.ok(ctx.session.riskBlockedUntil(template.tel) > runtime.now());
  assert.match(ctx.session.mintBlockedReason(template.tel), /214100/);
  assert.equal(await ctx.session.mintCookie(profile), undefined);
  assert.equal(runtime.transport.calls.length, 1);
});

test('decrypting malformed response fails without leaking plaintext', () => {
  const runtime = new MockRuntime(() => response(200, 'broken'));
  const service = new SessionService(
    runtime,
    new Logger(runtime, 'session'),
    new StateRepository(runtime.store),
  );
  assert.equal(service.lastErrorHint(), '');
  assert.equal(service.describe({}), '有效期未知（尚未续期过）');
});

test('optional cache writes are best-effort after a successful login', async () => {
  const template = { tel: '15100000000', xk: 'abcdef', st: 2 };
  const runtime = new MockRuntime(
    () =>
      response(
        200,
        encryptedResponse({ retCode: '000000', rspBody: { validityTerm: 1800000000000 } }),
        { 'set-cookie': ['JSESSIONID=fresh-session; Path=/; Secure', 'UID=user; Path=/'] },
      ),
  );
  const originalSet = runtime.store.set.bind(runtime.store);
  runtime.store.set = (key: string, value: string) => {
    if (key.startsWith('mint:')) throw new Error('disk full');
    originalSet(key, value);
  };
  const { ctx } = createTestContext(runtime);
  const cookie = await ctx.session.mintCookie({
    url: `https://client.app.coc.10086.cn${REFRESH_PATH}`,
    cookie: '',
    template,
    xk: template.xk,
    phone: template.tel,
  });
  assert.match(String(cookie), /JSESSIONID=fresh-session/);
  assert.ok(runtime.logs.some((line) => line.includes('现签状态写入失败')));

  const jwtStore = new MemoryStore();
  const originalJwtSet = jwtStore.set.bind(jwtStore);
  jwtStore.set = (key: string, value: string) => {
    if (key.startsWith('jwt:')) throw new Error('disk full');
    originalJwtSet(key, value);
  };
  const cacheRuntime = new MockRuntime(() => response(200, {}));
  const cache = new JwtCache(
    cacheRuntime,
    new Logger(cacheRuntime, 'jwt-test'),
    new StateRepository(jwtStore),
  );
  const cfg = new CheckinConfig({ phone: template.tel, app_token: 'token' });
  assert.doesNotThrow(() => cache.save(cfg, 'new-jwt'));
  assert.ok(cacheRuntime.logs.some((line) => line.includes('JWT 缓存写入失败')));
});

test('appTokenLogin propagates transport failures instead of returning an empty response', async () => {
  const runtime = new MockRuntime(() => {
    throw new Error('network unavailable');
  });
  const client = new HttpClient(runtime);
  await assert.rejects(
    () => appTokenLogin(client, 'https://wx.10086.cn/qwhdsso/appTokenLogin', {}, 'token'),
    /network unavailable/,
  );
});
