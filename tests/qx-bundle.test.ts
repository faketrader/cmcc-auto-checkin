import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { feeAesEncrypt } from '../src/services/fee';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = fs.readFileSync(path.join(root, 'dist/quanx-backend.js'), 'utf8');
const packageVersion =
  process.env.APP_VERSION ||
  (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version as string);

interface BundleResult {
  status: string;
  headers: Record<string, string>;
  body: string;
}

async function runQxRequest(
  request: Record<string, any>,
  prefs: Map<string, string>,
  fetchHandler: (request: any) => Promise<any>,
  environment: Record<string, any> = {},
): Promise<BundleResult> {
  let resolveDone: (value: BundleResult) => void = () => undefined;
  const completed = new Promise<BundleResult>((resolve) => {
    resolveDone = resolve;
  });
  const logs: string[] = [];
  const notifyCalls: any[] = [];
  const qxPrefs = {
    valueForKey: (key: string) => prefs.get(key),
    setValueForKey: (value: string, key: string) => {
      prefs.set(key, value);
      return true;
    },
    removeValueForKey: (key: string) => prefs.delete(key),
  };
  const runner = new Function(
    '$request',
    '$task',
    '$prefs',
    '$notify',
    '$done',
    '$environment',
    'console',
    bundle,
  );
  runner(
    request,
    { fetch: fetchHandler },
    qxPrefs,
    (...args: any[]) => notifyCalls.push(args),
    (result: BundleResult) => resolveDone(result),
    {
      executor: 'http-backend',
      version: 'test',
      sourcePath: 'dist/quanx-backend.js',
      ...environment,
    },
    { log: (...args: any[]) => logs.push(args.join(' ')) },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      completed,
      new Promise<BundleResult>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Quantumult X bundle did not call $done')),
          5000,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('built Quantumult X bundle serves /version and /health through official globals', async () => {
  assert.equal(bundle.includes('node:fs'), false);
  assert.equal(bundle.includes('process.exitCode'), false);
  const prefs = new Map<string, string>();
  const version = await runQxRequest(
    {
      method: 'GET',
      url: 'http://127.0.0.1:9999/checkin/v1/version',
      path: '/checkin/v1/version',
      headers: { Host: '127.0.0.1:9999' },
    },
    prefs,
    async () => {
      throw new Error('no network expected');
    },
  );
  assert.equal(version.status, 'HTTP/1.1 200 OK');
  assert.equal(version.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(version.headers['X-Checkin-Version'], packageVersion);
  const body = JSON.parse(version.body);
  assert.equal(body.ok, true);
  assert.equal(body.version, packageVersion);
  assert.equal(body.protocol, 'quantumult-x-http-backend');
});

test('built bundle stores config in $prefs and executes embedded self-test', async () => {
  const prefs = new Map<string, string>();
  const saved = await runQxRequest(
    {
      method: 'POST',
      url: 'http://127.0.0.1:9999/checkin/v1/config',
      path: '/checkin/v1/config',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        account: 'qx-test',
        phone: '15100000000',
        app_token: ['qx', 'token'].join('-'),
      }),
    },
    prefs,
    async () => {
      throw new Error('no network expected');
    },
  );
  assert.equal(JSON.parse(saved.body).ok, true);
  assert.ok(
    Array.from(prefs.keys()).some((key) => key.endsWith('config:qx-test')),
  );

  const tested = await runQxRequest(
    {
      method: 'POST',
      url: 'http://127.0.0.1:9999/checkin/v1/run/self-test',
      path: '/checkin/v1/run/self-test',
      headers: {},
    },
    prefs,
    async () => {
      throw new Error('no network expected');
    },
  );
  assert.equal(tested.status, 'HTTP/1.1 200 OK');
  const payload = JSON.parse(tested.body);
  assert.equal(payload.ok, true);
  assert.match(payload.summary, /self-test OK/);
});

test('built bundle accepts nested config and namespaces $prefs keys', async () => {
  const prefs = new Map<string, string>();
  let observed: any;
  const response = await runQxRequest(
    {
      method: 'POST',
      url: 'http://127.0.0.1:9999/checkin/v1/config',
      path: '/checkin/v1/config',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: 'network', config: {
        phone: '15100000000',
        app_token: 'token',
        network_policy: 'direct',
        bark_url: 'https://bark.example.test/push',
        serverchan_sendkey: 'testkey123',
      } }),
    },
    prefs,
    async (request: any) => {
      observed = request;
      return {
        statusCode: 200,
        headers: { 'content-type': ['application/json'] },
        body: '{"ok":true}',
      };
    },
  );
  assert.equal(JSON.parse(response.body).ok, true);
  assert.equal(observed, undefined);
  assert.ok(
    Array.from(prefs.keys()).some((key) => key.endsWith('config:network')),
  );
});

test('built bundle reads the optional access token from the Quantumult X script URL fragment', async () => {
  const token = ['local', 'qx', 'review', 'token'].join('-');
  const prefs = new Map<string, string>();
  const environment = {
    sourcePath: `https://raw.githubusercontent.com/example/repo/main/quanx-backend.js#tag=demo&token=${encodeURIComponent(token)}`,
  };
  const denied = await runQxRequest(
    { url: 'http://127.0.0.1:9999/checkin/v1/health', path: '/checkin/v1/health', headers: {} },
    prefs,
    async () => {
      throw new Error('no network expected');
    },
    environment,
  );
  assert.equal(denied.status, 'HTTP/1.1 401 Unauthorized');
  const allowed = await runQxRequest(
    {
      url: 'http://127.0.0.1:9999/checkin/v1/health',
      path: '/checkin/v1/health',
      headers: { 'X-Backend-Token': token },
    },
    prefs,
    async () => {
      throw new Error('no network expected');
    },
    environment,
  );
  assert.equal(allowed.status, 'HTTP/1.1 200 OK');
  assert.equal(JSON.parse(allowed.body).ok, true);
});

test('empty QX variables cannot disable a token from the script URL', async () => {
  const prefs = new Map<string, string>();
  const offline = async () => { throw new Error('unexpected network request'); };
  const environment = {
    sourcePath: 'dist/backend.js#token=' + encodeURIComponent('a+b&c'),
    variables: { token: '' },
  };
  const path = '/checkin/v1/health';
  const denied = await runQxRequest({ path }, prefs, offline, environment);
  assert.match(denied.status, /401/);
  const allowed = await runQxRequest({ path, headers: { 'X-Backend-Token': 'a+b&c' } }, prefs, offline, environment);
  assert.match(allowed.status, /200/);
});

test('QX preserves UTF-8 bodyBytes and rejects undecodable writes before changing state', async () => {
  const path = '/checkin/v1/config';
  const offline = async () => { throw new Error('unexpected network request'); };
  const prefs = new Map<string, string>();
  const bad = await runQxRequest({ path, bodyBytes: Uint8Array.of(255).buffer }, prefs, offline);
  assert.match(bad.status, /400/);
  assert.equal(prefs.size, 0);
  const bodyBytes = new TextEncoder().encode(JSON.stringify({
    account: 'bytes', phone: '15100000000', network_policy: '直连',
  })).buffer;
  const saved = await runQxRequest({ path, bodyBytes }, prefs, offline);
  assert.equal(JSON.parse(saved.body).config.network_policy, '直连');
  assert.equal(JSON.parse(saved.body).account, 'bytes');
  const result = await runQxRequest({
    path: '/checkin/v1/accounts/delete', body: '{"account":"bytes"}',
  }, prefs, offline);
  assert.equal(JSON.parse(result.body).deleted, true);
});

test('QX fee preview accepts the fee cookie alone and decodes binary transport bodies', async () => {
  const outParam = feeAesEncrypt(JSON.stringify({ realBalanceFee: '0.00', realFee: 0 }));
  const bodyBytes = new TextEncoder().encode(JSON.stringify({ retCode: '000000', data: { outParam } })).buffer;
  let calls = 0;
  const result = await runQxRequest({
    path: '/checkin/v1/fee',
    body: JSON.stringify({ dry_run: true, config: {
      phone: '15100000000', fee_session_cookie: 'test', network_policy: 'direct',
      bark_url: 'https://push.example.test/key',
    } }),
  }, new Map(), async request => {
    calls++;
    assert.equal(request.method, 'GET');
    assert.deepEqual(request.opts, {
      redirection: false, 'skip-cert-verify': false, 'auto-cookie': false, policy: 'direct',
    });
    return { statusCode: 200, bodyBytes };
  });
  assert.equal(calls, 1);
  assert.equal(JSON.parse(result.body).ok, true);
  assert.equal(JSON.parse(result.body).data.real_balance_fee, '0.00');
});
