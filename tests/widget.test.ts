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
  options: { never?: boolean; freshRaw?: string } = {},
): any {
  return {
    documentsDirectory: () => directory,
    joinPath: (base: string, leaf: string) => `${base}/${leaf}`,
    fileExists: (file: string) => file in files,
    isFileDownloaded: () => true,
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
    readImage: () => null,
  };
}

async function runWidget(
  files: Record<string, string | null>,
  options: {
    never?: boolean;
    freshRaw?: string;
    backendJson?: any;
    backendError?: boolean;
    widgetParameter?: string;
  } = {},
): Promise<{
  log: string;
  widget: any;
  requests: string[];
  requestHeaders: Array<Record<string, string>>;
  files: Record<string, string | null>;
}> {
  const requests: string[] = [];
  const requestHeaders: Array<Record<string, string>> = [];
  let resolveComplete: () => void = () => undefined;
  const completed = new Promise<void>((resolve) => {
    resolveComplete = resolve;
  });
  let widget: any;
  class FakeRequest {
    method = 'GET';
    timeoutInterval = 0;
    headers: Record<string, string> = {};
    constructor(readonly url: string) {
      requests.push(url);
    }
    async loadJSON(): Promise<any> {
      requestHeaders.push({ ...this.headers });
      if (options.backendError || options.backendJson === undefined) {
        throw new Error('backend offline');
      }
      return options.backendJson;
    }
  }
  const globals: Record<string, any> = {
    FileManager: {
      iCloud: () => fakeFileManager(files, '/iCloud', options),
      local: () => fakeFileManager(files, '/local', options),
    },
    Device: { isDarkMode: false },
    Color: any,
    Font: any,
    ListWidget: function ListWidget() {
      return any;
    },
    Size: any,
    Point: any,
    Rect: any,
    DrawContext: any,
    Path: any,
    Request: FakeRequest,
    args: { widgetParameter: options.widgetParameter ?? '9819' },
    config: { widgetFamily: 'medium' },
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
});
