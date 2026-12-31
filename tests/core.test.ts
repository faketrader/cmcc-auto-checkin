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
import { safeMessage } from '../src/core/errors';
import {
  asBool,
  formatFixed,
  formatGeneral,
  roundTo,
} from '../src/core/format';
import { CookieJar, HttpClient, HttpResponse } from '../src/core/http';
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

test('relative redirects preserve query URLs, repeated slashes and directory boundaries', () => {
  const base = 'https://example.com/a/b?old=1#old';
  for (const [location, path] of [
    ['../task/?return=https://other.example/x/../y', '/task/?return=https://other.example/x/../y'],
    ['part//nested/', '/a/part//nested/'],
    ['../..', '/'],
    ['.', '/a/'],
    ['/a/../b#view', '/b#view'],
    ['?new=2', '/a/b?new=2'],
    ['#view', '/a/b?old=1#view'],
  ] as const) {
    assert.equal(resolveUrl(base, location), `https://example.com${path}`);
  }
});

test('Cookie scope, expiry and deletion use the requesting host and the same clock', async () => {
  const start = 'https://a.example.com/account/start';
  const runtime = new MockRuntime((request) => {
    if (request.url === start) {
      return response(302, '', {
        Location: 'next',
        'Set-Cookie': [
          'session=host; Max-Age=5; Secure',
          'shared=domain; Domain=.example.com; Path=/; Max-Age=10',
          'foreign=bad; Domain=other.example; Path=/',
          'parent=bad; Domain=com; Path=/',
        ],
      });
    }
    return response(200);
  }, { now: 1000 });
  const client = new HttpClient(runtime);
  await client.get(start);
  const cookies = client.cookies;
  const followUp = runtime.transport.calls[1];
  assert.ok(followUp);
  assert.equal(header(followUp, 'cookie'), 'session=host; shared=domain');
  assert.equal(cookies.headerFor('https://b.example.com/account/next'), 'shared=domain');
  assert.equal(cookies.headerFor('https://a.example.com/accounts'), 'shared=domain');
  assert.equal(cookies.headerFor('https://other.example/'), '');
  assert.deepEqual(cookies.names(), ['session', 'shared']);
  runtime.currentNow += 5;
  assert.equal(cookies.get('session'), undefined);
  assert.deepEqual(cookies.names(start), ['shared']);
  cookies.storeFromResponse('https://other.example/', {
    'set-cookie': 'shared=; Max-Age=0; Domain=example.com; Path=/',
  });
  assert.equal(cookies.get('shared', start), 'domain');
  runtime.currentNow += 5;
  assert.deepEqual(cookies.snapshot(), []);
});

test('CookieJar handles merged headers, replacement, secure flags and Max-Age precedence', () => {
  const jar = new CookieJar();
  const url = 'https://app.example.com/';
  jar.storeFromResponse(url, {
    'Set-Cookie': 'a=first; Expires=Wed, 01 Jan 2020 00:00:00 GMT; Max-Age=30, b=2; Secure',
  });
  assert.equal(jar.headerFor(url), 'a=first; b=2');
  assert.equal(jar.headerFor('http://app.example.com/'), 'a=first');
  jar.storeFromResponse(url, { 'Set-Cookie': 'a=new; Max-Age=0; Expires=Thu, 01 Jan 2099 00:00:00 GMT' });
  assert.equal(jar.headerFor(url), 'b=2');
  jar.set('c', 'first', '.EXAMPLE.COM');
  jar.set('c', 'new', '.example.com');
  assert.equal(jar.headerFor('https://other.example.com/'), 'c=new');
});

test('prefixed cookies require Secure and an explicit root path for __Host-', () => {
  const jar = new CookieJar();
  const url = 'https://app.example.com/';
  jar.storeFromResponse(url, {
    'Set-Cookie': [
      '__Host-id=valid; Secure; Path=/',
      '__Host-id=invalid; Secure',
      '__HOST-domain=invalid; Secure; Domain=app.example.com; Path=/',
      '__host-nested=invalid; Secure; Path=/nested',
      '__sEcUrE-id=invalid',
      '__Secure-id=valid; Secure',
    ],
  });
  assert.equal(jar.headerFor(url + 'nested'), '__Host-id=valid; __Secure-id=valid');
});

test('redirect origin accounts for port and trailing DNS root dot', async () => {
  for (const target of ['example.com:8443', 'example.com.']) {
    const runtime = new MockRuntime(({ url }) => url.endsWith('/start')
      ? response(302, '', { location: `https://${target}/next` }) : response(200));
    const client = new HttpClient(runtime);
    await client.get('https://example.com/start', { headers: { Authorization: 'Bearer test' } });
    const next = runtime.transport.calls[1];
    assert.ok(next);
    assert.equal(header(next, 'authorization'), '');
  }
});

test('redirects never restore credentials across an origin change or mutate caller headers', async () => {
  const runtime = new MockRuntime((request) => {
    if (request.url.endsWith('/start')) {
      return response(302, '', { Location: 'https://example.com:443/step' });
    }
    if (request.url.endsWith('/step')) {
      return response(302, '', { Location: '//other.example/visit' });
    }
    if (request.url.endsWith('/visit')) {
      return response(302, '', { Location: 'https://EXAMPLE.com/back' });
    }
    return response(200);
  });
  const client = new HttpClient(runtime, {
    headers: { Cookie: 'initial=1', Phone: 'token', Accept: 'application/json' },
  });
  const headers = {
    Authorization: 'Bearer test',
    'Content-Type': 'application/json',
    'content-length': '2',
    Referer: 'https://example.com/?code=token',
    'X-Token': 'token',
  };
  await client.post('https://EXAMPLE.com/start', { json: {}, headers });
  const calls = runtime.transport.calls;
  assert.equal(calls.length, 4);
  assert.equal(headers['Content-Type'], 'application/json');
  const sameSite = calls[1];
  assert.ok(sameSite);
  assert.equal(header(sameSite, 'authorization'), 'Bearer test');
  for (const call of calls.slice(1)) {
    assert.equal(call.method, 'GET');
    assert.equal(call.body, undefined);
    assert.equal(header(call, 'content-type'), '');
    assert.equal(header(call, 'content-length'), '');
  }
  for (const call of calls.slice(2)) {
    assert.deepEqual(call.headers, { Accept: 'application/json' });
  }
});

test('manual cookies are rebuilt from Set-Cookie on redirects, including explicit expiration', async () => {
  for (const [update, expected] of [
    ['sid=; Max-Age=0; Path=/', ''],
    ['sid=fresh; Path=/', 'sid=fresh'],
  ] as const) {
    const runtime = new MockRuntime((request) => request.url.endsWith('/start')
      ? response(302, '', { location: '/next', 'set-cookie': update }) : response(200));
    const client = new HttpClient(runtime);
    await client.get('https://example.com/start', { headers: { Cookie: 'sid=old' } });
    const next = runtime.transport.calls[1];
    assert.ok(next);
    assert.equal(header(next, 'cookie'), expected);
  }
});

test('invalid headers are rejected consistently before reaching the transport', async () => {
  const runtime = new MockRuntime(() => response(200));
  const client = new HttpClient(runtime);
  for (const [name, value] of [['bad header', 'a'], ['x-custom', 'abc\r\ninvalid']] as const) {
    await assert.rejects(() => client.get('https://example.com/', {
      headers: { [name]: value },
    }), /请求头/);
  }
  assert.equal(runtime.transport.calls.length, 0);
});

test('all outgoing hops use public HTTPS and private POST data stays on its origin', async () => {
  for (const location of ['https://localhost/x', 'http://example.com/x', 'https://other.example/x']) {
    const runtime = new MockRuntime(() => response(307, '', { location }));
    const client = new HttpClient(runtime);
    await assert.rejects(() => client.post('https://example.com/start', { json: { value: 'data' } }));
    assert.equal(runtime.transport.calls.length, 1);
  }
  const runtime = new MockRuntime((request) => request.url.endsWith('/start')
    ? response(308, '', { location: '/end#never-sent' }) : response(200));
  const client = new HttpClient(runtime);
  await assert.rejects(() => client.get('http://example.com/plain'));
  assert.equal(runtime.transport.calls.length, 0);
  const direct = await client.get('https://example.com/start', { allowRedirects: false });
  assert.equal(direct.statusCode, 308);
  assert.equal(runtime.transport.calls.length, 1);
  await client.post('https://example.com/start', { json: { value: 2 } });
  assert.equal(runtime.transport.calls[2]?.url, 'https://example.com/end');
  assert.equal(runtime.transport.calls[2]?.method, 'POST');
  assert.equal(runtime.transport.calls[2]?.body, '{"value":2}');
});

test('transport and parser errors do not echo URLs, credentials or upstream bodies', async () => {
  const marker = 'private-input';
  const runtime = new MockRuntime((request) => { throw new Error(`failure for ${request.url}`); });
  const client = new HttpClient(runtime);
  const clean = (error: unknown) => error instanceof Error && !error.message.includes(marker);
  await assert.rejects(() => client.get(`https://example.com/${marker}`), clean);
  assert.throws(() => parseUrl(`bad-link/${marker}`), clean);
  assert.throws(() => assertSafeUrl(`http://example.com/${marker}`), clean);
  assert.throws(() => new HttpResponse(response(200, marker)).json(), clean);
  assert.throws(() => new HttpResponse(response(401, marker)).raiseForStatus(), clean);
  const missingStatus = new HttpClient(new MockRuntime(() => response(0)));
  await assert.rejects(() => missingStatus.get('https://example.com/'), /HTTP/);
});

test('diagnostics hide complete cookie headers, nested tokens and phone numbers', () => {
  const marker = 'sensitive-test-value';
  for (const detail of [
    'Cookie: first=opaque; another=' + marker,
    'Authorization: Custom ' + marker,
    JSON.stringify({ access_token: marker, cToken: marker }),
    'jtToken=' + marker,
    '账号_15100001234',
  ]) {
    assert.doesNotMatch(safeMessage(detail), /sensitive-test-value|15100001234/);
  }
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
  assert.doesNotThrow(() => assertSafeUrl('https://wx.10086.cn:443/a', ['wx.10086.cn']));
  assert.doesNotThrow(() => assertSafeUrl('https://example.com:8443/a'));
  assert.throws(() => assertSafeUrl('https://wx.10086.cn:8443/a', ['wx.10086.cn']));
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
    'https://intranet/a',
    'https://[2606::1.]/a',
    'https://app.localhost/a',
    'https://user@example.com/a',
    'https://example.com:65536/a',
    'https://example.com:0/a',
    'https://example.com:/a',
    'https://example.com:invalid/a',
    'https://[2606:4700:4700::1111]bad/a',
    'https://2606:4700:4700::1111/a',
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
  assert.match(String(masked.app_token_masked), /…/);
  assert.equal(masked.bark_url, undefined);
  assert.equal(masked.bark_url_configured, true);
  assert.match(String(masked.bark_url_masked), /…/);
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
