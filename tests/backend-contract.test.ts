import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleBackendRequest, type BackendRequest } from '../src/backend/app';
import { CheckinConfig, ConfigRepository } from '../src/core/config';
import { Logger } from '../src/core/logger';
import { createContext } from '../src/services/context';
import { notify } from '../src/services/notifications';
import { createTestContext, MockRuntime, response } from './helpers';
import { REQ_IV, RESP_KEY, encryptBody, REFRESH_PATH } from '../src/services/session';
import { aesCbcEncrypt, base64EncodeBytes, encodeUtf8 } from '../src/core/crypto';

const phone = '15100001234';
const other = '13800001234';
const template = { tel: phone, xk: 'test-xk' };
const profile = { phone, template };
const noNetwork = () => new MockRuntime(() => { throw new Error('unexpected request'); });

async function request(runtime: MockRuntime, path: string, body?: unknown, overrides: BackendRequest = {}) {
  const result = await handleBackendRequest(runtime, {
    method: body === undefined ? 'GET' : 'POST', path: '/checkin/v1' + path,
    body: body === undefined ? undefined : JSON.stringify(body), ...overrides,
  });
  return { status: result.statusCode, payload: JSON.parse(result.body), headers: result.headers };
}

test('the HTTP boundary rejects missing routes, wrong verbs and unauthorised malformed requests', async () => {
  const runtime = noNetwork();
  assert.equal((await request(runtime, 'health')).status, 404);
  assert.equal((await request(runtime, '/missing', {})).status, 404);
  assert.equal((await request(runtime, '/run/unavailable', {})).status, 404);
  assert.equal((await request(runtime, '/sign')).status, 405);
  assert.equal((await request(runtime, '/health', {})).status, 405);
  assert.equal((await request(runtime, '/health/', undefined, { method: undefined })).status, 200);
  assert.equal((await request(runtime, '/run', {})).status, 400);
  runtime.environment.variables = { token: 'local-only' };
  const result = await request(runtime, '/config', {}, { body: '{bad' });
  assert.equal(result.status, 401);
  assert.equal(runtime.store.data.size, 0);
  assert.equal(runtime.transport.calls.length, 0);
});

test('invalid write intent never falls back to the active account or starts network calls', async () => {
  const runtime = noNetwork();
  new ConfigRepository(runtime.store).save('main', { phone, app_token: 'example' });
  for (const [path, body] of [
    ['/config', { config: [] }], ['/config', { config: 'bad' }], ['/config', {}],
    ['/config', { phone, session_template: { tel: other } }], ['/active', {}],
    ['/sign', { dryrun: true }], ['/sign', { dry_run: 'oops' }],
    ['/sign', { dryRun: false, dry_run: true }], ['/sign', { config: [] }],
    ['/sign', { config: null }], ['/sign', { no_claim: 'wrong' }], ['/sign', { delay: -1 }],
    ['/run', { task: 'sign', action: 'daily' }], ['/run/rate', { exchange: [] }],
    ['/seckill', { max_attempts: 1.5 }], ['/seckill', { interval: 'maybe' }],
    ['/wed', { at: 'junk', seckill: true }], ['/session/refresh', { timeout: 0, profile }],
    ['/session/refresh', { account: 'main', profile: { ...profile, phone: other } }],
    ['/session/import', { profile: { ...profile, url: 'https://untrusted.example/autoLogin' } }],
    ['/session/import', { account: 'main', profile: { phone: other, template: { ...template, tel: other } } }],
  ] as const) {
    const result = await request(runtime, path, body);
    assert.equal(result.status, 400, path + ' ' + JSON.stringify(body));
  }
  assert.equal(runtime.transport.calls.length, 0);
  assert.equal(runtime.store.get('profile:1234'), undefined);
  assert.deepEqual(new ConfigRepository(runtime.store).list(), ['main']);
});

test('nested controls, misspelled account selectors and missing methods never start a write', async () => {
  const runtime = noNetwork();
  new ConfigRepository(runtime.store).save('main', { phone, app_token: 'test' });
  for (const [path, params] of [
    ['/sign', { account: 'main', config: { phone, dry_run: true } }],
    ['/config', { account: 'main', config: { phone }, app_token: 'outside' }],
    ['/session/import', { acount: 'main', profile }],
  ] as const) {
    assert.equal((await request(runtime, path, params)).status, 400, path);
  }
  const missing = await request(runtime, '/sign', undefined, { method: undefined });
  assert.equal(missing.status, 405);
  assert.equal(runtime.transport.calls.length, 0);
  assert.equal(runtime.store.get('profile:1234'), undefined);
});

test('an account with no phone cannot select another profile with tail 0000', async () => {
  const runtime = noNetwork();
  const { ctx } = createTestContext(runtime);
  const number = '15100000000';
  ctx.session.saveProfile({ phone: number, template: { tel: number, xk: 'test' } });
  ctx.configs.save('blank', { app_token: 'new' });
  assert.equal((await request(runtime, '/session/show?account=blank')).status, 400);
  assert.equal((await request(runtime, '/session/refresh', { account: 'blank' })).status, 400);
  assert.equal(runtime.transport.calls.length, 0);
});

test('template export requires the configured Backend token even when a profile is saved', async () => {
  const runtime = noNetwork();
  createTestContext(runtime).ctx.session.saveProfile(profile);
  const path = '/session/template?tail=1234';
  const denied = await request(runtime, path);
  assert.equal(denied.status, 403);
  assert.equal(JSON.stringify(denied.payload).includes(template.xk), false);
  runtime.environment.variables = { token: 'local-only' };
  assert.equal((await request(runtime, path)).status, 401);
  const allowed = await request(runtime, path, undefined, { headers: { 'X-Backend-Token': 'local-only' } });
  assert.deepEqual(allowed.payload.template, template);
  assert.equal(allowed.headers['Cache-Control'], 'no-store');
});

test('session selectors use configured templates and reject ambiguous tails without logging in', async () => {
  const runtime = noNetwork();
  const { ctx } = createTestContext(runtime);
  ctx.configs.save('main', { phone, session_template: template });
  const single = await request(runtime, '/session/show?tail=1234');
  assert.equal(single.status, 200);
  assert.equal(single.payload.phone_tail, '1234');
  ctx.session.saveProfile(profile);
  ctx.configs.save('other', { phone: other });
  assert.equal((await request(runtime, '/session/show?tail=1234')).status, 409);
  assert.equal((await request(runtime, '/session/refresh', { tail: '1234' })).status, 409);
  assert.equal((await request(runtime, '/session/show?account=main')).status, 200);
  assert.equal(runtime.transport.calls.length, 0);
});

test('malformed input and cross-site requests cannot trigger saved operations', async () => {
  const runtime = noNetwork();
  new ConfigRepository(runtime.store).save('default', { phone, app_token: 'example' });
  const overridesList: BackendRequest[] = [
    { headers: { 'content-type': 'text/plain' }, body: '{broken' },
    { headers: { 'sec-fetch-site': 'cross-site' } },
    { headers: { origin: 'https://untrusted.example', host: '127.0.0.1:9999' } },
  ];
  for (const overrides of overridesList) {
    const result = await request(runtime, '/sign', {}, overrides);
    assert.ok([400, 403, 415].includes(result.status));
  }
  assert.equal((await request(runtime, '/config', undefined, { method: 'DELETE' })).status, 400);
  assert.equal(new ConfigRepository(runtime.store).active(), 'default');
  assert.equal(runtime.transport.calls.length, 0);
});

test('query and body parameters select the same account and invalid inputs do not expose credentials', async () => {
  const runtime = noNetwork();
  const store = new ConfigRepository(runtime.store);
  store.save('other', { phone: other, app_token: 'else' });
  const sampleToken = ['mock', 'app', 'value'].join('-');
  const result = await request(runtime, '/config?account=primary', {
    phone, app_token: sampleToken, bark_url: 'https://bark.example/push-key',
  });
  assert.equal(result.payload.account, 'primary');
  const listed = await request(runtime, '/config', undefined, {
    url: 'http://127.0.0.1:9999/checkin/v1/config?account=primary',
  });
  assert.equal(listed.payload.config.account, 'primary');
  const text = JSON.stringify(listed.payload);
  for (const secret of [phone, sampleToken, 'push-key']) assert.ok(!text.includes(secret));
  assert.equal((await request(runtime, '/sign?dry_run=true', { dry_run: false })).status, 400);
  assert.equal((await request(runtime, '/config?account=primary', undefined, {method: 'DELETE'})).payload.deleted, true);
  assert.deepEqual(store.list(), ['other']);
  assert.equal(runtime.transport.calls.length, 0);
});

test('an imported HAR can be shown and refreshed without a separate config file', async () => {
  const body = base64EncodeBytes(aesCbcEncrypt(RESP_KEY, REQ_IV, encodeUtf8(JSON.stringify({
    retCode: '000000', rspBody: { validityTerm: 1800000000000 },
  }))));
  const runtime = new MockRuntime(() => response(200, body, { 'set-cookie': 'JSESSIONID=sample; Path=/' }));
  const har = { log: { entries: [{ request: {
    url: 'https://client.app.coc.10086.cn' + REFRESH_PATH,
    headers: [{ name: 'x-token', value: 'header' }],
    postData: { text: encryptBody(JSON.stringify(template)) },
  } }] } };
  assert.equal((await request(runtime, '/session/import', har)).status, 200);
  assert.equal((await request(runtime, '/session/show')).payload.phone_tail, '1234');
  const refreshed = await request(runtime, '/session/refresh', {});
  assert.equal(refreshed.payload.ok, true);
  assert.equal(refreshed.payload.data.config_persisted, false);
  assert.equal(refreshed.payload.duration_ms, refreshed.payload.durationMs);
  assert.equal(runtime.transport.calls.length, 1);
  assert.equal(runtime.transport.calls[0]?.followRedirects, false);
  assert.doesNotMatch(JSON.stringify(refreshed.payload), /JSESSIONID|test-xk|15100001234/);
});

test('failed or empty session cookies never report success or overwrite a saved token', async () => {
  const body = base64EncodeBytes(aesCbcEncrypt(RESP_KEY, REQ_IV, encodeUtf8('{"retCode":"000000"}')));
  for (const cookie of ['', 'UID=other; Path=/', 'JSESSIONID=expired; Max-Age=0; Path=/']) {
    const runtime = new MockRuntime(() => response(200, body, { 'set-cookie': cookie }));
    const { ctx } = createTestContext(runtime);
    ctx.configs.save('main', { phone, app_token: 'original', network_policy: 'direct' });
    const result = await request(runtime, '/session/refresh', { account: 'main', profile });
    assert.equal(result.payload.ok, false);
    assert.equal(ctx.configs.read('main')?.app_token, 'original');
    assert.equal(runtime.transport.calls[0]?.policy, 'direct');
  }
});

test('upstream errors and notification failures stay separate and never echo secrets', async () => {
  const runtime = new MockRuntime((req) => {
    if (req.url.startsWith('https://bark.example/')) return response(200, { code: 200 });
    return response(503, 'internal failure with private-value');
  });
  const result = await request(runtime, '/sign', { config: { phone, app_token: 'example' } });
  assert.equal(result.status, 502);
  assert.doesNotMatch(JSON.stringify(result.payload), /private-value|15100001234/);
  const ctx = createContext(runtime, new Logger(runtime, 'test'));
  await notify(ctx, new CheckinConfig({
    phone, serverchan_sendkey: 'example', bark_url: 'https://bark.example/send',
  }), 'test', 'data');
  assert.equal(runtime.transport.calls.length, 3);
  assert.doesNotMatch(runtime.logs.join(' '), /private-value|15100001234/);
});

test('upstream login messages cannot echo the submitted credential into logs or responses', async () => {
  const value = ['test', 'credential', '123'].join('-');
  const runtime = new MockRuntime(request => request.method === 'GET'
    ? response(200, "var loginPath = '/appTokenLogin?sid=demo';")
    : response(200, { code: 'FAILED', msg: 'invalid ' + value }));
  const result = await request(runtime, '/sign', { config: { phone, app_token: value } });
  assert.equal(result.payload.ok, false);
  assert.equal(runtime.transport.calls.length, 2);
  assert.equal((JSON.stringify(result.payload) + runtime.logs.join(' ')).includes(value), false);
});

test('upstream notification data and local alerts hide sensitive values', async () => {
  const runtime = new MockRuntime(() => response(200, { code: 0 }));
  const { ctx } = createTestContext(runtime);
  const secret = ['sample', 'credential'].join('-');
  await notify(ctx, new CheckinConfig({
    phone, serverchan_sendkey: 'example', bark_url: 'https://push.example.test/send', quanx_notify: true,
  }), 'test', 'x-token=' + secret);
  const messages = [...runtime.transport.calls.map(call => call.body), runtime.notifications];
  assert.equal(runtime.transport.calls.length, 2);
  assert.equal(JSON.stringify(messages).includes(secret), false);
});
