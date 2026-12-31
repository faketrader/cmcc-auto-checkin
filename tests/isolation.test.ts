import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleBackendRequest } from '../src/backend/app';
import { CheckinConfig, ConfigRepository, redactConfig } from '../src/core/config';
import { MemoryStore } from '../src/core/state';
import { createTestContext, MockRuntime, response } from './helpers';

const phoneA = '15100001234';
const phoneB = '13800001234';
function profile(phone: string) {
  return { phone, template: { tel: phone, xk: 'template-value' } };
}

test('different phone numbers sharing a suffix never reuse a profile, login, cooldown, or snapshot', async () => {
  const runtime = new MockRuntime(() => response(503, 'offline'));
  const { ctx: first } = createTestContext(runtime);
  first.session.saveProfile(profile(phoneA));
  first.session.recordMintOk(phoneA, 'JSESSIONID=first');
  first.store.setJson('flow-latest:1234', { phone_tail: '1234', total: { remain_mb: 41 } });
  first.store.saveSeedState('1234', { last_sign_count: 4 });
  const { ctx: second } = createTestContext(runtime);
  assert.equal(second.session.profileForConfig(new CheckinConfig({ phone: phoneB })), undefined);
  assert.equal(second.session.reusableCookie(phoneB), undefined);
  assert.equal(second.session.mintBlockedReason(phoneB), '');
  second.session.saveProfile(profile(phoneB));
  second.session.recordRisk(phoneB, '214100');
  second.store.setJson('flow-latest:1234', { phone_tail: '1234', total: { remain_mb: 92 } });
  assert.deepEqual(second.store.seedState('1234'), {});
  const { ctx: fresh } = createTestContext(runtime);
  assert.equal(fresh.session.loadProfile(phoneA).phone, phoneA);
  assert.equal(fresh.session.loadProfile(phoneB).phone, phoneB);
  assert.throws(() => fresh.session.loadProfile('1234'), /尾号/);
  assert.equal(fresh.session.reusableCookie(phoneA), 'JSESSIONID=first');
  assert.match(fresh.session.mintBlockedReason(phoneB), /214100/);
  first.configs.save('one', { phone: phoneA });
  second.configs.save('two', { phone: phoneB });
  const read = (query: string) => handleBackendRequest(runtime, {
    method: 'GET', path: '/checkin/v1/flow', url: 'http://127.0.0.1:9999/checkin/v1/flow?' + query,
  });
  assert.equal((await read('tail=1234')).statusCode, 409);
  assert.equal(JSON.parse((await read('account=one')).body).total.remain_mb, 41);
  assert.equal(JSON.parse((await read('account=two')).body).total.remain_mb, 92);
  assert.equal((await read('account=two&tail=9999')).statusCode, 400);
  assert.equal((await read('snapshot=invalid&account=one')).statusCode, 400);
  assert.equal(runtime.transport.calls.length, 0);
});

test('a failed renewal never gives a stale cookie another eight hours', async () => {
  const runtime = new MockRuntime(() => response(502, 'unavailable'));
  const { ctx } = createTestContext(runtime);
  ctx.session.saveMint(phoneA, { cookie: 'JSESSIONID=expired', ts: runtime.now() - 30000 });
  assert.equal(await ctx.session.mintCookie(profile(phoneA)), undefined);
  assert.equal(ctx.session.reusableCookie(phoneA), undefined);
  assert.match(ctx.session.mintBlockedReason(phoneA), /不足/);
  assert.equal(await ctx.session.mintCookie(profile(phoneA)), undefined);
  assert.equal(runtime.transport.calls.length, 1);
});

test('account updates cannot combine another number with saved credentials', () => {
  const repo = new ConfigRepository(new MemoryStore());
  repo.save('primary', { phone: phoneA, app_token: 'existing' });
  assert.throws(() => repo.save('primary', { phone: phoneB }), /手机号/);
  assert.throws(() => repo.resolve({ account: 'primary', config: { phone: phoneB } }), /手机号/);
  assert.equal(repo.get().raw.phone, phoneA);
  assert.equal(repo.get().raw.app_token, 'existing');
  const output = JSON.stringify(redactConfig({ ...repo.get().raw, session_template: {} }));
  assert.doesNotMatch(output, /15100001234|existing/);
  assert.equal(JSON.parse(output).session_template_configured, false);
});

test('legacy profile identifies its owner before a second phone signs in', () => {
  const runtime = new MockRuntime(() => response(503));
  runtime.store.set('profile:1234', JSON.stringify(profile(phoneA)));
  runtime.store.set('profile-index', '["1234"]');
  runtime.store.set('mint:1234', JSON.stringify({ cookie: 'JSESSIONID=first', ts: runtime.now() }));
  const { ctx } = createTestContext(runtime);
  assert.equal(ctx.session.reusableCookie(phoneB), undefined);
  ctx.session.saveProfile(profile(phoneB));
  assert.equal(ctx.session.reusableCookie(phoneA), 'JSESSIONID=first');
  assert.equal(ctx.session.loadProfile(phoneA).phone, phoneA);
  assert.equal(ctx.session.loadProfile(phoneB).phone, phoneB);
});

test('an unreadable ownership index must never be reset or used for another number', () => {
  for (const index of ['{', '', 'null', '[]', JSON.stringify([phoneB, phoneB])]) {
    const runtime = new MockRuntime(() => response(503));
    runtime.store.set('phone-index:1234', index);
    const { ctx } = createTestContext(runtime);
    assert.throws(() => ctx.store.slotForPhone(phoneA), { code: 'INVALID_PHONE_INDEX' });
    assert.equal(runtime.store.get('phone-index:1234'), index);
  }
});

test('registering a new phone does not adopt an unowned legacy login cookie', () => {
  const runtime = new MockRuntime(() => response(503));
  const { ctx } = createTestContext(runtime);
  runtime.store.set('mint:1234', JSON.stringify({ cookie: 'JSESSIONID=old', ts: runtime.now() }));
  assert.equal(ctx.session.reusableCookie(phoneB), undefined);
  ctx.session.saveProfile(profile(phoneB));
  assert.equal(ctx.session.reusableCookie(phoneB), undefined);
  assert.throws(() => ctx.session.reusableCookie('1234'), /手机号/);
});

test('a new profile never overwrites an existing secondary slot if its index disappeared', () => {
  const runtime = new MockRuntime(() => response(503));
  const { ctx } = createTestContext(runtime);
  ctx.session.saveProfile(profile(phoneA));
  ctx.session.saveProfile(profile(phoneB));
  runtime.store.remove('phone-index:1234');
  const fresh = createTestContext(runtime).ctx;
  assert.throws(() => fresh.session.saveProfile(profile('13900001234')), { code: 'INVALID_PHONE_INDEX' });
  assert.equal(JSON.parse(runtime.store.get('profile:1234_a2') || '{}').phone, phoneB);
});
