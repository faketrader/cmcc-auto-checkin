import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  accountFromConfig,
  CheckinConfig,
  ConfigRepository,
  redactConfig,
} from '../src/core/config';
import {
  assertSafeUrl,
} from '../src/core/security';
import { MemoryStore } from '../src/core/state';
import {
  asBool,
  formatFixed,
  formatGeneral,
  roundTo,
} from '../src/core/format';
import { HttpClient } from '../src/core/http';
import { header, MockRuntime, response } from './helpers';
import {
  appendQuery,
  parseQuery,
  parseUrl,
  resolveUrl,
} from '../src/core/url';
import {
  cnDateParts,
  cnWallTimeMs,
  cnWeekday,
  formatCnDateTime,
  formatLocalCompactDate,
} from '../src/core/time';

test('URL utilities encode request-compatible queries and resolve redirects', () => {
  const url = appendQuery('https://example.com/a?x=1', {
    actUrl: 'https://wx.10086.cn/p?q=a b',
    count: 3,
    skip: undefined,
  });
  assert.equal(
    url,
    'https://example.com/a?x=1&actUrl=https%3A%2F%2Fwx.10086.cn%2Fp%3Fq%3Da+b&count=3',
  );
  assert.deepEqual(parseQuery('?a=1+2&b=%E4%B8%AD%E5%9B%BD'), {
    a: '1 2',
    b: '中国',
  });
  assert.equal(parseUrl('https://Example.com:8443/a?x=1').origin, 'https://Example.com:8443');
  assert.equal(resolveUrl('https://example.com/a/b', '../c?x=1'), 'https://example.com/c?x=1');
});

test('HTTP client follows redirects and carries cookies between hops', async () => {
  const runtime = new MockRuntime((request) => {
    if (request.url.endsWith('/start')) {
      return response(302, '', {
        Location: '/middle',
        'Set-Cookie': 'first=1; Path=/; HttpOnly',
      });
    }
    if (request.url.endsWith('/middle')) {
      assert.equal(header(request, 'cookie'), 'first=1');
      return response(303, '', {
        Location: '/final',
        'Set-Cookie': [
          'second=2; Path=/; Secure',
          'third=3; Path=/',
        ],
      });
    }
    if (request.url.endsWith('/final')) {
      assert.equal(request.method, 'GET');
      assert.equal(request.body, undefined);
      assert.match(header(request, 'cookie'), /first=1/);
      assert.match(header(request, 'cookie'), /second=2/);
      assert.match(header(request, 'cookie'), /third=3/);
      return response(200, { done: true });
    }
    throw new Error(`unexpected ${request.url}`);
  });
  const client = new HttpClient(runtime);
  const result = await client.post('https://example.com/start', { json: { a: 1 } });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.json(), { done: true });
  assert.equal(runtime.transport.calls.length, 3);
});

test('explicit Cookie headers do not leak across redirect origins', async () => {
  const runtime = new MockRuntime((request) => {
    if (request.url.includes('origin.example')) {
      assert.equal(header(request, 'cookie'), 'secret=1');
      return response(302, '', { Location: 'https://target.example/final' });
    }
    assert.equal(header(request, 'cookie'), '');
    return response(200, 'ok');
  });
  const client = new HttpClient(runtime);
  await client.get('https://origin.example/start', {
    headers: { Cookie: 'secret=1' },
  });
  assert.equal(runtime.transport.calls.length, 2);
});

test('Authorization headers are stripped on cross-origin redirects but kept on the same origin', async () => {
  const runtime = new MockRuntime((request) => {
    if (request.url === 'https://origin.example/start') {
      assert.equal(header(request, 'authorization'), 'Bearer review-token');
      assert.equal(header(request, 'proxy-authorization'), 'proxy-credential');
      return response(302, '', { Location: '/same-origin' });
    }
    if (request.url === 'https://origin.example/same-origin') {
      assert.equal(header(request, 'authorization'), 'Bearer review-token');
      assert.equal(header(request, 'proxy-authorization'), 'proxy-credential');
      return response(302, '', { Location: 'https://target.example/final' });
    }
    assert.equal(header(request, 'authorization'), '');
    assert.equal(header(request, 'proxy-authorization'), '');
    return response(200, 'ok');
  });
  const client = new HttpClient(runtime);
  await client.get('https://origin.example/start', {
    headers: {
      Authorization: 'Bearer review-token',
      'Proxy-Authorization': 'proxy-credential',
    },
  });
  assert.equal(runtime.transport.calls.length, 3);
});

test('ambiguous redirect authorities are rejected before credentials can be forwarded', async () => {
  for (const location of [
    'https://evil.example\\@wx.10086.cn/final',
    'https://127%2e0%2e0%2e1/final',
  ]) {
    const runtime = new MockRuntime((request) => {
      assert.equal(request.url, 'https://wx.10086.cn/start');
      assert.equal(header(request, 'authorization'), 'Bearer review-token');
      return response(302, '', { Location: location });
    });
    const client = new HttpClient(runtime);
    await assert.rejects(
      () => client.get('https://wx.10086.cn/start', {
        headers: { Authorization: 'Bearer review-token' },
      }),
      /主机部分包含不支持的字符/,
    );
    assert.equal(runtime.transport.calls.length, 1, location);
  }
});

test('safe URL guard allows public HTTPS and rejects SSRF targets', () => {
  assert.doesNotThrow(() => assertSafeUrl('https://wx.10086.cn/a'));
  assert.doesNotThrow(() => assertSafeUrl('https://8.8.8.8/a'));
  assert.doesNotThrow(() => assertSafeUrl('https://[2606:4700:4700::1111]/a'));
  assert.doesNotThrow(() => assertSafeUrl('https://[::ffff:8.8.8.8]/a'));
  for (const url of [
    'http://wx.10086.cn/a',
    'https://localhost/a',
    'https://127.0.0.1/a',
    'https://10.0.0.1/a',
    'https://169.254.169.254/latest',
    'https://198.18.0.2/a',
    'https://198.51.100.1/a',
    'https://203.0.113.1/a',
    'https://[2001:db8::1]/a',
    'https://[2002:7f00:1::1]/a',
    'https://[::ffff:127.0.0.1]/a',
    'https://2130706433/a',
    'https://0x7f000001/a',
    'https://127.1/a',
    'https://0177.0.0.1/a',
    'https://127%2e0%2e0%2e1/a',
    'https://%31%32%37.0.0.1/a',
    'https://evil.example\\@wx.10086.cn/a',
    'https://127。0。0。1/a',
    'https://wx.10086.cn%2f@evil.example/a',
    'https://localhost../a',
    '[::1]',
  ]) {
    const candidate = url.startsWith('[') ? `https://${url}/a` : url;
    assert.throws(() => assertSafeUrl(candidate), `expected rejection: ${candidate}`);
  }
  assert.throws(
    () => assertSafeUrl('https://evil.example/a', ['wx.10086.cn']),
    /不在白名单/,
  );
});

test('configuration precedence, redaction and account persistence are stable', () => {
  const raw = {
    phone: '15100000000',
    app_token: 'secret-token',
    province_code: '731',
    bark_url: 'https://api.day.app/bark-secret-key',
    fee_session_cookie: 'file-cookie',
    session_template: { tel: '15100000000', xk: 'x' },
  };
  const cfg = new CheckinConfig(raw, {
    env: {
      CMCC_PHONE: '13800000000',
      CMCC_PROVINCE_CODE: '240',
      CMCC_SESSION_TEMPLATE: '{"tel":"13800000000"}',
      CMCC_FEE_SESSION: 'env-cookie',
    },
  });
  assert.equal(cfg.phone, '13800000000');
  assert.equal(cfg.province_code, '240');
  assert.equal(cfg.fee_prov_code, '240');
  assert.equal(cfg.fee_session_cookie, 'file-cookie');
  assert.deepEqual(cfg.session_template, { tel: '13800000000' });
  assert.equal(cfg.tail(), '0000');
  assert.equal(accountFromConfig(raw), 'phone-0000');
  assert.equal(accountFromConfig(raw, 'main'), 'main');
  const masked = redactConfig(raw);
  assert.equal(masked.app_token, undefined);
  assert.equal(masked.app_token_configured, true);
  assert.match(masked.app_token_masked, /…/);
  assert.equal(masked.bark_url, undefined);
  assert.equal(masked.bark_url_configured, true);
  assert.match(masked.bark_url_masked, /…/);
  const envOnly = new CheckinConfig(
    { phone: '15100000000', app_token: 'x', serverchan_sendkey: 'file-key' },
    { env: { CMCC_FEE_SESSION: 'env-only', CMCC_SERVERCHAN_SENDKEY: '' } },
  );
  assert.equal(envOnly.fee_session_cookie, 'env-only');
  assert.equal(envOnly.serverchan_sendkey, '');

  const store = new MemoryStore();
  const repo = new ConfigRepository(store);
  assert.equal(repo.save('main', raw), 'main');
  assert.equal(repo.active(), 'main');
  assert.deepEqual(repo.list(), ['main']);
  assert.equal(repo.get().raw.phone, '15100000000');
  repo.save('main', { bark_url: 'https://bark.example/push' });
  assert.equal(repo.read('main')?.app_token, 'secret-token');
  assert.equal(repo.setActive('main'), 'main');
  assert.equal(repo.delete('main'), true);
  assert.deepEqual(repo.list(), []);
});

test('formatting and Beijing time helpers follow deterministic rules', () => {
  assert.equal(roundTo(12.345, 2), 12.35);
  assert.equal(formatFixed(1.25, 1), '1.3');
  assert.equal(formatGeneral(1000), '1000');
  assert.equal(formatGeneral(0.00001), '1e-5');
  assert.equal(asBool('true'), true);
  assert.equal(asBool('0'), false);
  const timestamp = Date.UTC(2026, 11, 31, 0, 0, 0) / 1000;
  assert.deepEqual(
    {
      date: formatCnDateTime(timestamp),
      weekday: cnWeekday(timestamp),
      hour: cnDateParts(timestamp).hour,
    },
    { date: '2026-12-31 08:00:00', weekday: 4, hour: 8 },
  );
  assert.equal(cnWallTimeMs(timestamp, 8, 0, 0) / 1000, timestamp);
  assert.match(formatLocalCompactDate(timestamp), /^\d{8}$/);
});
