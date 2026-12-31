import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeRuntime, NodeFileStore } from '../src/cli/node-runtime';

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
