import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createNodeRuntime,
  defaultStateDirectory,
  NodeFileStore,
  usesLegacyTls,
} from '../src/cli/node-runtime';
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

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    env: { ...process.env, ...env },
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
      CMCC_APP_TOKEN: '',
      CMCC_PHONE: '',
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /缺少 app_token/);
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

test('environment-only scheduled commands do not require a config.json file', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-env-only-'));
  try {
    for (const command of ['sign', 'daily', 'wed', 'rate', 'gold', 'seckill', 'fee']) {
      const result = runCli([command], {
        CMCC_STATE_DIR: state,
        CMCC_APP_TOKEN: '',
        CMCC_PHONE: '',
        CMCC_PROVINCE_CODE: '',
        CMCC_CITY_CODE: '',
        CMCC_SESSION_TEMPLATE: '',
        CMCC_BARK_URL: '',
        CMCC_SERVERCHAN_SENDKEY: '',
        CMCC_COC3_TICKET: '',
      });
      assert.equal(result.status, 1, command);
      assert.doesNotMatch(result.stderr, /配置文件不存在/, command);
      assert.match(result.stderr, /缺少 app_token/, command);
    }
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('flow returns the legacy exit code 3 when Scriptable iCloud storage is absent', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-no-icloud-'));
  const missing = path.join(rootDir, 'Scriptable');
  const previous = process.env.CMCC_ICLOUD_DIR;
  try {
    process.env.CMCC_ICLOUD_DIR = missing;
    const runtime = createNodeRuntime({ root: rootDir });
    const ctx = createContext(runtime, new Logger(runtime, 'test'));
    const result = await new FlowService(ctx).run(
      new CheckinConfig({ phone: '15100000000', app_token: 'token' }),
      { force: true },
    );
    assert.equal(result.rc, 3);
    assert.match(result.summary, /Scriptable/);
    assert.equal(fs.existsSync(missing), false);
  } finally {
    if (previous === undefined) delete process.env.CMCC_ICLOUD_DIR;
    else process.env.CMCC_ICLOUD_DIR = previous;
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('Node snapshot pruning also removes legacy unindexed rotated snapshots', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-legacy-flow-'));
  const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-legacy-cloud-'));
  const previous = process.env.CMCC_ICLOUD_DIR;
  try {
    fs.writeFileSync(path.join(cloudDir, 'flow_9819_1000.json'), '{"old":true}');
    fs.writeFileSync(path.join(cloudDir, 'flow_9819_1999999000000.json'), '{"new":true}');
    process.env.CMCC_ICLOUD_DIR = cloudDir;
    const runtime = createNodeRuntime({ root: rootDir });
    const ctx = createContext(runtime, new Logger(runtime, 'test'));
    pruneFlowSnapshots(ctx, '9819', 1999999999);
    assert.equal(fs.existsSync(path.join(cloudDir, 'flow_9819_1000.json')), false);
    assert.equal(fs.existsSync(path.join(cloudDir, 'flow_9819_1999999000000.json')), true);
    assert.deepEqual(JSON.parse(runtime.store.get('flow-snapshot-index:9819') || '[]'), [
      1999999000000,
    ]);
  } finally {
    if (previous === undefined) delete process.env.CMCC_ICLOUD_DIR;
    else process.env.CMCC_ICLOUD_DIR = previous;
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(cloudDir, { recursive: true, force: true });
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
  const oldIcloud = process.env.CMCC_ICLOUD_DIR;
  const oldSource = process.env.CMCC_WIDGET_SOURCE;
  try {
    fs.writeFileSync(source, 'const x = `${FAMILY} v5 ${text}\\n`;');
    process.env.CMCC_ICLOUD_DIR = cloudDir;
    process.env.CMCC_WIDGET_SOURCE = source;
    const runtime = createNodeRuntime({ root: rootDir });
    const state: Record<string, any> = {};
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
    if (oldIcloud === undefined) delete process.env.CMCC_ICLOUD_DIR;
    else process.env.CMCC_ICLOUD_DIR = oldIcloud;
    if (oldSource === undefined) delete process.env.CMCC_WIDGET_SOURCE;
    else process.env.CMCC_WIDGET_SOURCE = oldSource;
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(cloudDir, { recursive: true, force: true });
  }
});
