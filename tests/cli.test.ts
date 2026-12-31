import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createNodeRuntime,
  defaultStateDirectory,
  NodeFileStore,
  usesLegacyTls,
} from '../src/cli/node-runtime';
import { parseCliArgs } from '../src/cli/args';
import { writeConfigToken } from '../src/cli/config-file';
import { launchAgent } from '../src/cli/launchd';
import { StateRepository } from '../src/core/state';
import { CheckinConfig } from '../src/core/config';
import { Logger } from '../src/core/logger';
import { CMLIVE_BASE } from '../src/services/extra';
import { createContext } from '../src/services/context';
import { FlowService, pruneFlowSnapshots } from '../src/services/flow';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'dist/cli.js');
const version =
  process.env.APP_VERSION ||
  (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version as string);

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-cli-'));
after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const offline = 'data:text/javascript,' + encodeURIComponent(`
  import { Socket } from 'node:net';
  Socket.prototype.connect = () => {
    console.error('Unexpected network request from CLI test');
    process.exit(70);
  };
`);

function runCli(args: string[], env: NodeJS.ProcessEnv = {}, script = cli) {
  // Never let local config.json, account state or CI credentials affect these tests.
  return spawnSync(process.execPath, ['--import', offline, script, ...args], {
    cwd: sandbox,
    env: {
      HOME: sandbox,
      CMCC_STATE_DIR: sandbox,
      CMCC_ICLOUD_DIR: path.join(sandbox, 'iCloud'),
      ...env,
    },
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('built CLI reports version, help and embedded self-tests', () => {
  const versionRun = runCli(['--version']);
  assert.equal(versionRun.status, 0, versionRun.stderr);
  assert.equal(versionRun.stdout.trim(), version);
  for (const args of [['version'], ['sign', '--version'], ['sign', '--claim', '--version'], ['-v']]) {
    const alternate = runCli(args);
    assert.equal(alternate.status, 0, alternate.stderr);
    assert.equal(alternate.stdout.trim(), version, args.join(' '));
  }

  const help = runCli(['help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /cli sign\|daily/);

  const tested = runCli(['self-test']);
  assert.equal(tested.status, 0, tested.stderr);
  assert.match(tested.stdout, /self-test OK/);

  const flowTested = runCli(['flow', '--self-test']);
  assert.equal(flowTested.status, 0, flowTested.stderr);
  assert.match(flowTested.stdout, /流量解析、排序、通知去重、快照轮转全部通过/);
});

test('CLI session commands read existing profiles from state directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-cli-'));
  try {
    const template = {
      tel: '15100000000',
      xk: 'template-xk',
      reqBody: { cellNum: 'encrypted' },
      st: 2,
    };
    fs.writeFileSync(
      path.join(dir, '.cmcc_session_0000.json'),
      JSON.stringify({
        url: 'https://client.app.coc.10086.cn/biz-orange/LN/uamonekeylogin/autoLogin',
        cookie: '',
        template,
        xk: template.xk,
        phone: template.tel,
      }),
    );
    const printed = runCli(['session', '--print-template', '--phone', '0000'], {
      CMCC_STATE_DIR: dir,
    });
    assert.equal(printed.status, 0, printed.stderr);
    assert.deepEqual(JSON.parse(printed.stdout), template);

    const shown = runCli(['session', '--show', '--phone', '0000'], {
      CMCC_STATE_DIR: dir,
    });
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /有效期未知/);

    const missing = runCli(['sign', '--config', path.join(dir, 'missing.json')], {
      CMCC_STATE_DIR: dir,
      CMCC_APP_TOKEN: ['offline', 'fixture'].join('-'),
      CMCC_PHONE: template.tel,
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /配置文件不存在/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy TLS compatibility is limited to the mobile endpoints that require it', () => {
  const cmliveHost = new URL(CMLIVE_BASE).hostname;
  for (const host of ['wx.10086.cn', 'client.app.coc.10086.cn', 'touch.10086.cn', cmliveHost]) {
    assert.equal(usesLegacyTls(host), true, host);
  }
  for (const host of [
    'sctapi.ftqq.com',
    'api.day.app',
    'v.example-cs.cn',
    'unrelated.10086.cn',
    'example.com',
    '10086.cn.evil.example',
  ]) {
    assert.equal(usesLegacyTls(host), false, host);
  }
});

test('CLI state defaults to the project root instead of the caller working directory', () => {
  const previous = process.argv[1];
  try {
    process.argv[1] = path.join(root, 'dist/cli.js');
    assert.equal(defaultStateDirectory(), root);
    process.argv[1] = path.join(sandbox, 'release', 'cli.js');
    const runtime = createNodeRuntime({ env: { HOME: sandbox } });
    assert.equal(runtime.fileStore.rootDirectory(), path.join(sandbox, 'release'));
    assert.equal(runtime.widgetSource, path.join(sandbox, 'release', 'flow-widget.js'));
    assert.equal(runtime.fileStore.iCloudDirectory(), path.join(
      sandbox, 'Library', 'Mobile Documents', 'iCloud~dk~simonbs~Scriptable', 'Documents',
    ));
  } finally {
    if (previous === undefined) delete process.argv[1];
    else process.argv[1] = previous;
  }
});

test('CLI rejects unknown flags and invalid numeric values before doing any work', () => {
  for (const args of [
    ['sign', '--dryrun'],
    ['sign', '--dry-run=false'],
    ['sign', '--no_claim'],
    ['sign', 'extra-positional'],
  ]) {
    const result = runCli(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /未知参数|不接受参数值|无法识别的参数/);
  }
  const numeric = runCli(['sign', '--delay', 'not-a-number']);
  assert.equal(numeric.status, 1);
  assert.match(numeric.stderr, /--delay 需要数字/);
});

test('CLI validates options before reading files, waiting, installing jobs or dispatching requests', () => {
  for (const args of [
    ['constructor', '--dry-run'],
    ['sign', '--config', '-h'],
    ['sign', '--delay', '-1'],
    ['sign', '--delay=1.5'],
    ['wed', '--max-attempts', '4'],
    ['wed', '--seckill', '--max-attempts', '2.5'],
    ['wed', '--seckill', '--interval', 'Infinity'],
    ['seckill', '--lead', '0x11'],
    ['seckill', '--at=24:01'],
    ['session', '--refresh', '--phone=xyz'],
    ['session', '--har', 'file.har', '--timeout=0'],
    ['session', '--har', 'file.har', '--timeout=1.5'],
    ['rate', '--exchange='],
    ['flow', '--install-launchd', '--dry-run'],
    ['flow', '--install-launchd', '--self-test'],
  ]) {
    assert.throws(() => parseCliArgs(args), { name: 'UsageError' }, args.join(' '));
  }
  assert.equal(parseCliArgs(['sign', '--claim', '--no-claim']).claim, false);
  assert.equal(parseCliArgs(['daily', '--no-claim', '--claim']).claim, true);
  assert.equal(parseCliArgs(['rate', '--exchange', '-h']).flags.help, true);
  assert.equal(parseCliArgs(['rate', '--exchange', '--dry-run']).flags.exchange, 'auto');
  assert.equal(parseCliArgs(['rate', '--exchange', '123']).flags.exchange, '123');
  assert.equal(parseCliArgs(['fee', '--dry-run']).dryRun, true);
  assert.equal(parseCliArgs(['seckill', '--interval=.5']).seckillTiming.interval, 0.5);
});

test('standalone CLI runs in both CommonJS and ESM directories', () => {
  for (const type of ['commonjs', 'module']) {
    const dir = fs.mkdtempSync(path.join(sandbox, 'release-'));
    const script = path.join(dir, 'cli.js');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type }));
    fs.copyFileSync(cli, script);
    const result = runCli(['--version'], {}, script);
    assert.equal(result.status, 0, result.stderr.slice(0, 250));
    assert.equal(result.stdout.trim(), version);
  }
});

test('configuration writeback preserves unrelated keys and symlinks and rejects account mismatches', () => {
  const dir = fs.mkdtempSync(path.join(sandbox, 'config-'));
  const file = path.join(dir, 'account.json');
  const link = path.join(dir, 'config.json');
  const phone = '15100001234';
  const value = { phone, extra: { enabled: true }, app_token: 'old' };
  fs.writeFileSync(file, JSON.stringify(value));
  fs.symlinkSync(file, link);
  const wrong = runCli(['session', '--refresh', '--config', link, '--phone', '13800001234']);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /与回写配置不一致/);
  assert.throws(() => writeConfigToken(link, '13800001234', 'bad'), /不一致/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), value);
  writeConfigToken(link, phone, 'renewed');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ...value, app_token: 'renewed' });
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  const secret = ['test', 'private', 'value'].join('-');
  fs.writeFileSync(file, `{"app_token": "${secret}"`);
  const result = runCli(['sign', '--config', link]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /合法 JSON/);
  assert.equal(result.stderr.includes(secret), false);
});

test('launchd jobs use the selected state root, resolved paths and separate labels for matching tails', () => {
  const directory = path.join(sandbox, 'a & b');
  const runtime = createNodeRuntime({
    env: {
      CMCC_STATE_DIR: directory,
      CMCC_ICLOUD_DIR: path.join(directory, 'Scriptable'),
      CMCC_WIDGET_SOURCE: path.join(directory, 'widget.js'),
      CMCC_APP_TOKEN: 'must-not-be-persisted',
    },
  });
  const state = new StateRepository(runtime.fileStore);
  const config = path.join(sandbox, 'external & account.json');
  const first = launchAgent(runtime, config, state.slotForPhone('15100001234'));
  const second = launchAgent(runtime, config, state.slotForPhone('13800001234'));
  assert.match(first.label, /\.flow\.1234$/);
  assert.match(second.label, /\.flow\.1234_a2$/);
  assert.match(second.plist, /a &amp; b\/Scriptable/);
  assert.match(second.plist, /a &amp; b\/widget\.js/);
  assert.match(second.plist, /a &amp; b\/flow\.log/);
  assert.match(second.plist, /external &amp; account\.json/);
  assert.doesNotMatch(second.plist, /must-not-be-persisted|15100001234|13800001234/);
  if (process.platform === 'darwin') {
    const lint = spawnSync('/usr/bin/plutil', ['-lint', '-'], { input: second.plist, encoding: 'utf8' });
    assert.equal(lint.status, 0, lint.stderr || lint.stdout);
  }
});

test('environment-only scheduled commands do not require a config.json file', () => {
  for (const command of ['sign', 'daily', 'wed', 'rate', 'gold', 'seckill', 'fee']) {
    const result = runCli([command]);
    assert.equal(result.status, 1, command);
    assert.doesNotMatch(result.stderr, /配置文件不存在/, command);
    assert.match(result.stderr, command === 'fee' ? /缺少合法手机号/ : /缺少 app_token/, command);
  }
});

test('a phone override cannot silently use credentials belonging to the file owner', () => {
  const file = path.join(sandbox, 'different-account.json');
  fs.writeFileSync(file, JSON.stringify({
    phone: '15100001234', app_token: 'old', coc3_ticket: 'seed', fee_session_cookie: 'fee',
  }));
  for (const task of ['gold', 'seed', 'fee']) {
    const result = runCli([task, '--config', file, '--dry-run'], { CMCC_PHONE: '13800001234' });
    assert.equal(result.status, 1, task);
    assert.match(result.stderr, /手机号.*不一致/);
  }
});

test('flow returns the legacy exit code 3 when Scriptable iCloud storage is absent', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-no-icloud-'));
  const missing = path.join(rootDir, 'Scriptable');
  try {
    const file = path.join(rootDir, 'config.json');
    fs.writeFileSync(file, '{}');
    const args = ['flow', '--force', '--config', file];
    assert.equal(runCli(args).status, 2);
    fs.writeFileSync(file, JSON.stringify({ phone: '15100000000' }));
    assert.equal(runCli(args, { CMCC_ICLOUD_DIR: missing }).status, 3);
    const runtime = createNodeRuntime({ root: rootDir, env: { CMCC_ICLOUD_DIR: missing } });
    const messages: string[] = [];
    runtime.log = message => { messages.push(message); };
    const ctx = createContext(runtime, new Logger(runtime, 'test'));
    const result = await new FlowService(ctx).run(
      new CheckinConfig({ phone: '15100000000', app_token: 'token' }),
      { force: true },
    );
    assert.equal(result.rc, 3);
    assert.match(messages.join(' '), /找不到目录/);
    assert.match(result.summary, /Scriptable/);
    assert.equal(fs.existsSync(missing), false);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('Node snapshot pruning also removes legacy unindexed rotated snapshots', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-legacy-flow-'));
  const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-legacy-cloud-'));
  try {
    fs.writeFileSync(path.join(cloudDir, 'flow_9819_1000.json'), '{"old":true}');
    fs.writeFileSync(path.join(cloudDir, 'flow_9819_1999999000000.json'), '{"new":true}');
    const runtime = createNodeRuntime({ root: rootDir, env: { CMCC_ICLOUD_DIR: cloudDir } });
    const ctx = createContext(runtime, new Logger(runtime, 'test'));
    pruneFlowSnapshots(ctx, '9819', 1999999999);
    assert.equal(fs.existsSync(path.join(cloudDir, 'flow_9819_1000.json')), false);
    assert.equal(fs.existsSync(path.join(cloudDir, 'flow_9819_1999999000000.json')), true);
    assert.deepEqual(JSON.parse(runtime.store.get('flow-snapshot-index:9819') || '[]'), [
      1999999000000,
    ]);
    fs.unlinkSync(path.join(cloudDir, 'flow_9819_1999999000000.json'));
    assert.equal(runtime.store.get('flow-snapshot-index:9819'), '[]');
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(cloudDir, { recursive: true, force: true });
  }
});

test('independent stores preserve account bindings and no partial state survives failed writes', () => {
  const dir = fs.mkdtempSync(path.join(sandbox, 'store-'));
  const first = new NodeFileStore(dir, dir);
  const second = new NodeFileStore(dir, dir);
  const state = new StateRepository(first);
  const other = new StateRepository(second);
  assert.equal(state.slotForPhone('15100009819'), '9819');
  assert.equal(other.slotForPhone('13800009819'), '9819_a2');
  assert.deepEqual(state.phonesForTail('9819'), ['15100009819', '13800009819']);
  first.set('config:one', '{}');
  second.set('config:two', '{}');
  assert.equal(first.get('config:two'), '{}');
  assert.equal(second.get('config:one'), '{}');
  assert.throws(() => first.withLock('index', () => { throw new Error('aborted'); }), /aborted/);
  first.remove('config:one');
  assert.equal(second.get('config:one'), undefined);
  fs.mkdirSync(path.join(dir, '.cmcc_mint_9819.json'));
  assert.throws(() => first.set('mint:9819', '{}'));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.cmcc_backend_state.json', '.cmcc_mint_9819.json']);
  const index = path.join(dir, '.cmcc_backend_state.json');
  assert.equal(fs.statSync(index).mode & 0o077, 0);
  const lock = index + '.lock';
  const external = fs.mkdtempSync(path.join(sandbox, 'unrelated-'));
  fs.writeFileSync(path.join(external, '99999999'), '');
  fs.symlinkSync(external, lock);
  assert.throws(() => first.set('config:two', '{}'), /索引锁路径无效/);
  assert.deepEqual(fs.readdirSync(external), ['99999999']);
  fs.unlinkSync(lock);
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, '99999999'), '');
  first.set('config:two', 'updated');
  assert.equal(second.get('config:two'), 'updated');
  assert.equal(fs.existsSync(lock), false);
  fs.writeFileSync(index, '{broken');
  assert.throws(() => first.set('config:two', '{}'), /账号索引/);
  assert.equal(fs.readFileSync(index, 'utf8'), '{broken');
});

test('Node transport preserves repeated cookies and enforces a complete request deadline', async () => {
  const runtime = createNodeRuntime({ root: sandbox, env: {} });
  const server = http.createServer((req, res) => {
    if (req.url === '/slow') {
      const heartbeat = setInterval(() => res.write(' '), 10);
      const fallback = setTimeout(() => res.end(), 1000);
      res.on('close', () => {
        clearInterval(heartbeat);
        clearTimeout(fallback);
      });
      return;
    }
    res.writeHead(200, { 'Set-Cookie': ['a=1', 'b=2'], 'Content-Encoding': 'gzip' });
    res.end(zlib.gzipSync(Buffer.from('有效内容')));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const request = (suffix: string, timeoutMs: number) => runtime.transport.request({
      url: `http://127.0.0.1:${address.port}/${suffix}`,
      method: 'GET', headers: {}, timeoutMs, followRedirects: false,
    });
    const result = await request('headers', 5000);
    assert.equal(result.body, '有效内容');
    assert.deepEqual(result.headers['set-cookie'], ['a=1', 'b=2']);
    await assert.rejects(() => request('slow', 100), /请求超时/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('Node file store preserves legacy filename mapping and atomic mint writes', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-state-'));
  const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-icloud-'));
  try {
    const store = new NodeFileStore(rootDir, cloudDir);
    store.set('jwt:9819', '{"jwt":"value"}');
    assert.equal(
      fs.readFileSync(path.join(rootDir, '.cmcc_jwt_cache_9819.json'), 'utf8'),
      '{"jwt":"value"}',
    );
    store.set('mint:9819', '{"cookie":"c"}');
    assert.equal(
      fs.readFileSync(path.join(rootDir, '.cmcc_mint_9819.json'), 'utf8'),
      '{"cookie":"c"}',
    );
    assert.equal(
      fs.readdirSync(rootDir).some((name) => name.endsWith('.tmp')),
      false,
    );
    store.set('flow-latest:9819', '{"ok":true}');
    assert.equal(fs.statSync(path.join(cloudDir, 'flow_9819.json')).mode & 0o077, 0);
    assert.equal(
      fs.readFileSync(path.join(cloudDir, 'flow_9819.json'), 'utf8'),
      '{"ok":true}',
    );
    store.set('flow-snapshot:9819:1795485630123', '{"ok":true}');
    assert.equal(
      fs.existsSync(path.join(cloudDir, 'flow_9819_1795485630123.json')),
      true,
    );
    store.set('profile:9819', '{"phone":"15100000000"}');
    assert.equal(store.get('profile-index'), '["9819"]');
    store.set('config:main', '{"phone":"15100000000"}');
    const reloaded = new NodeFileStore(rootDir, cloudDir);
    assert.equal(reloaded.get('config:main'), '{"phone":"15100000000"}');
    reloaded.remove('jwt:9819');
    assert.equal(reloaded.get('jwt:9819'), undefined);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(cloudDir, { recursive: true, force: true });
  }
});

test('Node flow refresh syncs the Scriptable widget when source mtime changes', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-sync-root-'));
  const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-sync-cloud-'));
  const source = path.join(rootDir, 'flow-widget.js');
  try {
    fs.writeFileSync(source, 'const x = `${FAMILY} v5 ${text}\\n`;');
    const runtime = createNodeRuntime({
      root: rootDir, env: { CMCC_ICLOUD_DIR: cloudDir, CMCC_WIDGET_SOURCE: source },
    });
    const state: Record<string, unknown> = {};
    const message = runtime.syncFlowWidget?.(state, '9819');
    assert.match(String(message), /已同步 flow\.js\(v5\)/);
    assert.equal(
      fs.readFileSync(path.join(cloudDir, 'flow.js'), 'utf8'),
      fs.readFileSync(source, 'utf8'),
    );
    assert.equal(runtime.syncFlowWidget?.(state, '9819'), undefined);
    fs.writeFileSync(
      path.join(cloudDir, 'flow_widget_9819.log'),
      '2026-12-31 08:00:00 medium v4 OK\n',
    );
    assert.match(
      String(runtime.syncFlowWidget?.(state, '9819')),
      /已同步 flow\.js\(v5\)/,
    );
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(cloudDir, { recursive: true, force: true });
  }
});
