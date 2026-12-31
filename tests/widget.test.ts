import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'dist/flow-widget.js'), 'utf8');
const tsSource = fs.readFileSync(path.join(root, 'src/widget/flow-widget.ts'), 'utf8');

const any: any = new Proxy(function noop() {}, {
  get: (_target, key) => (key === Symbol.toPrimitive ? () => 0 : any),
  set: () => true,
  apply: () => any,
  construct: () => any,
});

function fakeFileManager(
  files: Record<string, string | null>,
  directory: string,
  options: { never?: boolean; freshRaw?: string; wallpaperOffline?: boolean } = {},
): any {
  return {
    documentsDirectory: () => directory,
    joinPath: (base: string, leaf: string) => `${base}/${leaf}`,
    fileExists: (file: string) => file in files,
    isFileDownloaded: (file: string) => !file.endsWith('.jpg') || !options.wallpaperOffline,
    downloadFileFromiCloud: (file: string) =>
      new Promise<void>((resolve) =>
        setTimeout(() => {
          if (!options.never && !files[file]) files[file] = options.freshRaw ?? null;
          resolve();
        }, 5),
      ),
    readString: (file: string) => files[file] ?? null,
    writeString: (file: string, value: string) => {
      files[file] = value;
    },
    listContents: (dir: string) =>
      Object.keys(files)
        .filter((file) => file.startsWith(`${dir}/`))
        .map((file) => file.slice(dir.length + 1)),
    readImage: () => {
      if (options.wallpaperOffline) throw new Error('wallpaper unavailable');
      return null;
    },
  };
}

async function runWidget(
  files: Record<string, string | null>,
  options: {
    never?: boolean;
    freshRaw?: string;
    backendJson?: unknown;
    backendError?: boolean;
    backendStatus?: number;
    widgetParameter?: string;
    noIcloud?: boolean;
    wallpaperOffline?: boolean;
    now?: number;
    family?: string;
  } = {},
): Promise<{
  log: string;
  widget: any;
  requests: string[];
  requestHeaders: Array<Record<string, string>>;
  labels: string[];
  blockedRedirect: boolean;
  files: Record<string, string | null>;
}> {
  const requests: string[] = [];
  const requestHeaders: Array<Record<string, string>> = [];
  const labels: string[] = [];
  let blockedRedirect = false;
  const stack = {
    addText(text: string) { labels.push(text); return {}; },
    addStack() { return stack; },
    addSpacer() {},
    addImage() { return {}; },
    centerAlignContent() {},
    layoutVertically() {},
    layoutHorizontally() {},
    setPadding() {},
  };
  let resolveComplete: () => void = () => undefined;
  const completed = new Promise<void>((resolve) => {
    resolveComplete = resolve;
  });
  let widget: any;
  class FakeRequest {
    method = 'GET';
    timeoutInterval = 0;
    response = { statusCode: options.backendStatus ?? 200 };
    onRedirect?: (request: object) => object | null;
    headers: Record<string, string> = {};
    constructor(readonly url: string) {
      requests.push(url);
    }
    async loadJSON(): Promise<any> {
      requestHeaders.push({ ...this.headers });
      blockedRedirect = this.onRedirect?.({ url: 'https://other.example.test' }) === null;
      if (options.backendError || options.backendJson === undefined) {
        throw new Error('backend offline');
      }
      return options.backendJson;
    }
  }
  const globals: Record<string, any> = {
    FileManager: {
      iCloud: () => {
        if (options.noIcloud) throw new Error('iCloud disabled');
        return fakeFileManager(files, '/iCloud', options);
      },
      local: () => fakeFileManager(files, '/local', options),
    },
    Device: { isUsingDarkAppearance: () => false },
    Date: class extends Date {
      static override now() { return options.now ?? Date.now(); }
    },
    Color: any,
    Font: any,
    ListWidget: function ListWidget() {
      return stack;
    },
    Size: any,
    Point: any,
    Rect: any,
    DrawContext: any,
    Path: any,
    Request: FakeRequest,
    args: { widgetParameter: options.widgetParameter ?? '9819' },
    config: { widgetFamily: options.family || 'medium', runsInWidget: true },
    Script: {
      setWidget(value: any) {
        widget = value;
      },
      complete() {
        resolveComplete();
      },
    },
    console: { log: () => undefined },
  };
  const runner = new Function(...Object.keys(globals), source);
  runner(...Object.values(globals));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      completed,
      new Promise<void>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('widget did not call Script.complete')),
          2000,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return {
    log: String(files['/iCloud/flow_widget_9819.log'] || ''),
    widget,
    requests,
    requestHeaders,
    labels,
    blockedRedirect,
    files,
  };
}

test('widget awaits iCloud download, identifies v5 and keeps center text dynamic', async () => {
  const fresh = JSON.stringify({
    updated_at: Math.floor(Date.now() / 1000),
    ok: true,
    total: { total_mb: 2000, used_mb: 766, remain_mb: 1234 },
    packages: [
      {
        id: 'g',
        name: '包',
        total_mb: 2000,
        used_mb: 766,
        remain_mb: 1234,
        expire: '2099-01-01 00:00:00',
      },
    ],
  });
  const result = await runWidget({ '/iCloud/flow_9819.json': null }, { freshRaw: fresh });
  assert.match(result.log, /OK remain=1234 .*raw=\d+ tries=1/);
  assert.match(result.log, /v5/);
  assert.ok(result.requests.some((url) => url.includes('tail=9819')));
  assert.ok(!/drawTextInRect/.test(source));
  assert.match(
    tsSource,
    /line\.addSpacer\(\);\s*label\(line, text, font, textColor\);\s*line\.addSpacer\(\);/,
  );
});

test('widget reads newest rotated snapshot and falls back to the next one', async () => {
  const fresh = JSON.stringify({
    updated_at: Math.floor(Date.now() / 1000),
    ok: true,
    total: { total_mb: 2000, used_mb: 766, remain_mb: 1234 },
    packages: [],
  });
  const newer = JSON.stringify({
    updated_at: Math.floor(Date.now() / 1000),
    ok: true,
    total: { total_mb: 2000, used_mb: 766, remain_mb: 4321 },
    packages: [
      {
        id: 'g',
        name: '包',
        total_mb: 2000,
        used_mb: 766,
        remain_mb: 4321,
        expire: '2099-01-01 00:00:00',
      },
    ],
  });
  const stale = JSON.stringify({
    updated_at: 1,
    ok: true,
    total: { total_mb: 2000, used_mb: 1001, remain_mb: 999 },
    packages: [],
  });
  let result = await runWidget({
    '/iCloud/flow_9819.json': '',
    '/iCloud/flow_9819_1795485630123.json': newer,
    '/iCloud/flow_9819_1795484690123.json': stale,
  });
  assert.match(
    result.log,
    /OK remain=4321 .*src=flow_9819_1795485630123\.json/,
  );
  result = await runWidget({
    '/iCloud/flow_9819_1795485630123.json': '',
    '/iCloud/flow_9819_1795484690123.json': fresh,
  });
  assert.match(
    result.log,
    /OK remain=1234 .*src=flow_9819_1795484690123\.json/,
  );
});

test('widget exhausts download retries then uses local cache', async () => {
  const stale = JSON.stringify({
    updated_at: 1,
    ok: true,
    total: { total_mb: 2000, used_mb: 1001, remain_mb: 999 },
    packages: [],
  });
  const fresh = JSON.stringify({
    updated_at: Math.floor(Date.now() / 1000),
    ok: true,
    total: { total_mb: 2000, used_mb: 766, remain_mb: 1234 },
    packages: [],
  });
  const result = await runWidget(
    { '/iCloud/flow_9819.json': null, '/local/flow_9819.cache.json': stale },
    { freshRaw: fresh, never: true },
  );
  assert.match(result.log, /OK remain=999 .*raw=0 tries=3/);
  assert.match(result.log, /cache/);
});

test('widget prefers HTTP backend snapshot and refreshes local cache', async () => {
  const backend = {
    updated_at: Math.floor(Date.now() / 1000),
    ok: true,
    total: { total_mb: 5000, used_mb: 1000, remain_mb: 4000 },
    packages: [
      {
        id: 'http',
        name: 'Backend',
        total_mb: 5000,
        used_mb: 1000,
        remain_mb: 4000,
        expire: '2099-01-01 00:00:00',
      },
    ],
  };
  const files: Record<string, string | null> = {};
  const result = await runWidget(files, { backendJson: backend });
  assert.match(result.log, /OK remain=4000 .*src=http/);
  assert.equal(result.requests.length, 1);
  assert.match(result.requests[0] as string, /\/checkin\/v1\/flow\?tail=9819$/);
  assert.equal(
    JSON.parse(String(files['/local/flow_9819.cache.json'])).total.remain_mb,
    4000,
  );
});

test('widget sends the Backend token header without putting the token in the request URL', async () => {
  const token = ['review', 'token', '123'].join('-');
  const backend = {
    updated_at: Math.floor(Date.now() / 1000),
    ok: true,
    total: { total_mb: 5000, used_mb: 1000, remain_mb: 4000 },
    packages: [],
  };
  const files: Record<string, string | null> = {};
  const result = await runWidget(files, {
    backendJson: backend,
    widgetParameter: `9819@http://127.0.0.1:9999/checkin/v1/flow#token=${encodeURIComponent(token)}`,
  });
  assert.match(result.log, /OK remain=4000 .*src=http/);
  assert.equal(result.requests.length, 1);
  assert.equal(result.requests[0], 'http://127.0.0.1:9999/checkin/v1/flow?tail=9819');
  assert.equal(result.requests[0]?.includes(token), false);
  assert.equal(result.requestHeaders[0]?.['X-Backend-Token'], token);
  assert.equal(result.blockedRedirect, true);
});

const validSnapshot = {
  updated_at: Date.UTC(2026, 11, 31, 16) / 1000,
  phone_tail: '9819',
  ok: true,
  total: { total_mb: 5000, used_mb: 1000, remain_mb: 4000 },
  packages: [],
};

test('first failed refresh is shown even before a usable snapshot exists', async () => {
  const failure = { updated_at: 0, phone_tail: '9819', ok: false, error: '没有可用的会话模板' };
  for (const backendJson of [failure, { snapshot: failure }, undefined]) {
    const result = await runWidget({ '/iCloud/flow_9819.json': JSON.stringify(failure) }, { backendJson });
    assert.match(result.labels.join(''), /更新失败.*会话模板/);
    assert.equal(result.files['/local/flow_9819.cache.json'], undefined);
  }
});

test('widget can use the Backend without iCloud or with a broken wallpaper', async () => {
  for (const options of [{ noIcloud: true }, { wallpaperOffline: true }]) {
    const result = await runWidget(
      { '/iCloud/flow_bg_9819.jpg': null },
      { ...options, backendJson: validSnapshot },
    );
    assert.ok(result.labels.includes('3.9 GB'));
    assert.equal(result.labels.some((text) => text.includes('渲染失败')), false);
  }
});

test('widget refuses an ambiguous account, malformed responses and other phone tails', async () => {
  const cache = JSON.stringify(validSnapshot);
  const conflict = await runWidget({ '/local/flow_9819.cache.json': cache }, {
    backendStatus: 409, backendJson: { ok: false, error: { code: 'CONFLICT' } },
  });
  assert.equal(conflict.labels.includes('3.9 GB'), false);
  assert.ok(conflict.labels.some((text) => text.includes('尾号')));
  for (const backendJson of [
    { ...validSnapshot, phone_tail: '1234' },
    { phone_tail: '1234', snapshot: { ...validSnapshot, phone_tail: undefined } },
    { ...validSnapshot, total: {} },
    { ...validSnapshot, packages: [null] },
  ]) {
    const files = { '/local/flow_9819.cache.json': cache };
    const result = await runWidget(files, { backendJson });
    assert.equal(files['/local/flow_9819.cache.json'], cache);
    assert.equal(result.log.includes('src=http'), false);
  }
});

test('widget isolates account-specific requests from all tail-only snapshots and cache', async () => {
  const cache = JSON.stringify(validSnapshot);
  const files = { '/local/flow_9819.cache.json': cache, '/iCloud/flow_9819.json': cache };
  const url = 'http://127.0.0.1:9999/checkin/v1/flow?account=A';
  const widgetParameter = '9819@' + url;
  const other = await runWidget(files, { widgetParameter, backendError: true });
  assert.equal(other.requests[0], url);
  assert.equal(other.labels.includes('3.9 GB'), false);
  const scoped = await runWidget(files, { widgetParameter, backendJson: validSnapshot });
  assert.ok(scoped.labels.includes('3.9 GB'));
  const offline = await runWidget(files, { widgetParameter, backendError: true });
  assert.ok(offline.labels.includes('3.9 GB'));
  const second = await runWidget(files, { widgetParameter: widgetParameter + '2', backendError: true });
  assert.equal(second.labels.includes('3.9 GB'), false);
  const missing = await runWidget(files, {
    widgetParameter, backendStatus: 404, backendJson: { error: { code: 'ACCOUNT_NOT_FOUND' } },
  });
  assert.match(missing.labels.join(''), /账号不存在/);
  assert.equal(missing.labels.includes('3.9 GB'), false);
});

test('widget rejects unauthorized or ambiguous HTTP responses even if JSON parsing fails', async () => {
  const cache = JSON.stringify(validSnapshot);
  for (const backendStatus of [401, 403, 409]) {
    const result = await runWidget({ '/local/flow_9819.cache.json': cache }, {
      backendStatus, backendError: true,
    });
    assert.equal(result.labels.includes('3.9 GB'), false);
    assert.match(result.labels.join(''), backendStatus === 409 ? /尾号/ : /访问令牌/);
  }
});

test('widget reads the selected iCloud slot without requesting the shared phone tail', async () => {
  const files = {
    '/iCloud/flow_9819_a2_12345.json': JSON.stringify(validSnapshot),
    '/iCloud/flow_9819.json': JSON.stringify({
      ...validSnapshot, total: { total_mb: 5000, used_mb: 4800, remain_mb: 200 },
    }),
  };
  const result = await runWidget(files, { widgetParameter: '9819_a2' });
  assert.deepEqual(result.requests, []);
  assert.ok(result.labels.includes('3.9 GB'));
  assert.match(String(result.files['/iCloud/flow_widget_9819_a2.log']), /src=flow_9819_a2_12345.json/);
  assert.equal(result.files['/local/flow_9819.cache.json'], undefined);
  assert.deepEqual(JSON.parse(String(result.files['/local/flow_9819_a2.cache.json'])), validSnapshot);
});

test('widget ignores old drain events without expiry and retains the newer cache', async () => {
  const legacy = {
    ...validSnapshot,
    drained_last: { id: 'a', name: '旧套餐', total_mb: 500, at: validSnapshot.updated_at - 60 },
  };
  const cache = JSON.stringify(legacy);
  const result = await runWidget({ '/local/flow_9819.cache.json': cache }, {
    backendJson: { ...validSnapshot, updated_at: validSnapshot.updated_at - 60 },
  });
  assert.match(result.log, /src=cache/);
  assert.ok(result.labels.includes('3.9 GB'));
  assert.equal(result.labels.some((label) => label.includes('旧套餐')), false);
  assert.equal(result.files['/local/flow_9819.cache.json'], cache);
});

test('widget rejects remote plaintext tokens or bad tails before making requests', async () => {
  for (const widgetParameter of [
    '9819@http://external.example.test/checkin/v1/flow#token=private',
    '9819@http://127.0.0.1:9999/checkin/v1/flow?token=private',
    '../private',
  ]) {
    const result = await runWidget({}, { widgetParameter });
    assert.deepEqual(result.requests, []);
    assert.equal(result.labels.join('').includes('private'), false);
    assert.equal(result.log.includes('private'), false);
  }
});

test('widget treats package dates as Beijing time and excludes expired packages from remaining amounts', async () => {
  const now = Date.UTC(2026, 11, 31, 16);
  const packages = [
    { id: 'a', name: '已过期', total_mb: 3000, used_mb: 0, remain_mb: 3000, expire: '2026-12-31 23:59:59' },
    { id: 'b', name: '可用包', total_mb: 2000, used_mb: 1000, remain_mb: 1000, expire: '2027-01-01 12:00:00' },
  ];
  const result = await runWidget({}, { now, family: 'large', backendJson: { ...validSnapshot, packages } });
  assert.ok(result.labels.includes('1000 MB'), result.labels.join(' '));
  assert.ok(result.labels.some((text) => text.includes('今天 12:00 到期')));
  assert.ok(result.labels.some((text) => text.includes('50% · 刚刚')));
  assert.equal(result.labels.some((text) => text.includes('已用完（未到期）')), false);
});
