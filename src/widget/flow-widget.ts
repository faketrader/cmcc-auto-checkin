import { isFlowSnapshot, type FlowSnapshot, type FlowPackage } from '../core/flow-snapshot';
import { cnDateParts, formatCnDateTime } from '../core/time';
import { isRecord } from '../core/types';
import { appendQuery, parseQuery, parseUrl, scriptVariables } from '../core/url';

// Scriptable's native Request is unrelated to the browser fetch API.
declare const Request: new (url: string) => ScriptableRequest;

const DEFAULT_BACKEND = 'http://127.0.0.1:9999/checkin/v1/flow';
const FAMILY = config.widgetFamily || 'medium';
const MAX_ROWS = FAMILY === 'small' ? 0 : FAMILY === 'large' ? 99 : 3;

interface WidgetSettings {
  tail: string;
  slot: string;
  account: string;
  url: string;
  token: string;
}

function settings(parameter: string): WidgetSettings | null {
  const fragmentAt = parameter.indexOf('#');
  const body = fragmentAt < 0 ? parameter : parameter.slice(0, fragmentAt);
  const fragment = fragmentAt < 0 ? '' : parameter.slice(fragmentAt + 1);
  const at = body.indexOf('@');
  const slot = (at < 0 ? body : body.slice(0, at)).trim();
  if (!/^\d{4}(?:_a[1-9]\d*)?$/.test(slot)) return null;
  const tail = slot.slice(0, 4);
  if (slot !== tail) {
    if (at >= 0 || fragment) return null;
    return { tail, slot, account: '', token: '', url: '' };
  }
  const base = at < 0 ? DEFAULT_BACKEND : body.slice(at + 1).trim();
  const parsed = parseUrl(base);
  const query = parseQuery(parsed.search);
  if ('token' in query || 'phone' in query || (query.tail && query.tail !== tail)) return null;
  const account = query.account || '';
  if (account && (!/^[\w.-]{1,64}$/.test(account) || query.tail !== undefined)) return null;
  const token = scriptVariables(fragment).token || '';
  const local = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname);
  if (/[^\x21-\x7e]/.test(token) ||
      (parsed.scheme !== 'https' && (parsed.scheme !== 'http' || (token && !local)))) return null;
  return { tail, slot, account, token, url: account || query.tail ? base : appendQuery(base, { tail }) };
}

function cloudFiles(): ScriptableFiles | undefined {
  try {
    return FileManager.iCloud();
  } catch {
    return undefined;
  }
}

const fm = cloudFiles();
const localFm = FileManager.local();

function cachePath(options: WidgetSettings): string {
  // Account names are case-sensitive even on case-insensitive filesystems.
  const account = options.account.replace(/[A-Z]/g, (letter) => '%' + letter.charCodeAt(0).toString(16));
  const suffix = account ? `_account_${account}` : '';
  return localFm.joinPath(localFm.documentsDirectory(), `flow_${options.slot}${suffix}.cache.json`);
}

const LIGHT = {
  bg: '#f2f5f8',
  text: '#101418',
  dim: '#5a6674',
  faint: '#8b97a6',
  line: '#2a3340',
  track: '#dde4ec',
  ok: '#16a34a',
  warn: '#dc2626',
};
const DARK = {
  bg: '#101418',
  text: '#f2f5f8',
  dim: '#8b9bb0',
  faint: '#4a5768',
  line: '#d5dde7',
  track: '#2a3340',
  ok: '#4ade80',
  warn: '#f87171',
};
type PaletteKey = keyof typeof LIGHT;
const dynamic = (key: PaletteKey) => Color.dynamic(new Color(LIGHT[key]), new Color(DARK[key]));
const C = {
  bg: dynamic('bg'),
  text: dynamic('text'),
  dim: dynamic('dim'),
  faint: dynamic('faint'),
  line: dynamic('line'),
  ok: dynamic('ok'),
  warn: dynamic('warn'),
  track: dynamic('track'),
};
const SEG = [Color.dynamic(new Color('#2563eb'), new Color('#60a5fa')), C.ok,
  Color.dynamic(new Color('#d97706'), new Color('#fbbf24'))];
const SEG_REST = Color.dynamic(new Color('#94a3b8'), new Color('#64748b'));

interface Segment {
  ratio: number;
  color: Color;
}

function fmtMB(mb: number | null | undefined): string {
  if (mb === null || mb === undefined || !Number.isFinite(mb)) return '—';
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

function shortName(name: unknown): string {
  return String(name || '')
    .replace(/\s*[（(]\d{4}\/\d{1,2}\/\d{1,2}.*$/, '')
    .replace(/（已失效）/, '');
}

function displayMoment(value: string, suffix: '到期' | '用完' | '失效'): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(value);
  if (!match) return '';
  const hm = match[4] ? ` ${match[4]}:${match[5]}` : '';
  const date = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const now = cnDateParts(Date.now() / 1000);
  const diff = (date - Date.UTC(now.year, now.month - 1, now.day)) / 86400000;
  const day = diff === 0 ? '今天' : diff === 1 ? '明天' : diff === -1 ? '昨天'
    : `${Number(match[2])}-${Number(match[3])}`;
  return `${day}${hm} ${suffix}`;
}

function expiryMs(value: string): number {
  if (!value) return 0;
  const local = value.replace(' ', 'T');
  const iso = local.length === 10 ? local + 'T00:00:00' : local;
  return Date.parse(/(?:[zZ]|[+-]\d\d:\d\d)$/.test(iso) ? iso : iso + '+08:00') || 0;
}

function recentLine(data: FlowSnapshot): string {
  const gone = data.expired_last;
  const done = data.drained_last;
  if (done?.expire && expiryMs(done.expire) >= Date.now() && done.at * 1000 > expiryMs(gone?.expire || '')) {
    return `已用完：${shortName(done.name)} ${fmtMB(done.total_mb)} · ${displayMoment(
      formatCnDateTime(done.at),
      '用完',
    )}`;
  }
  if (!gone) return '';
  const when = displayMoment(gone.expire, '失效');
  return `刚失效：${shortName(gone.name)} ${fmtMB(gone.total_mb)}${when ? ` · ${when}` : ''}`;
}

function ago(sec: number): string {
  if (sec < 90) return '刚刚';
  if (sec < 3600) return `${Math.round(sec / 60)} 分钟前`;
  if (sec < 86400) return `${Math.round(sec / 3600)} 小时前`;
  return `${Math.round(sec / 86400)} 天前`;
}

async function logLine(tail: string, text: string): Promise<void> {
  if (!fm) return;
  try {
    const file = fm.joinPath(fm.documentsDirectory(), `flow_widget_${tail}.log`);
    let old = '';
    if (fm.fileExists(file)) {
      if (!fm.isFileDownloaded(file)) await fm.downloadFileFromiCloud(file);
      old = fm.readString(file) || '';
    }
    if (old.length > 16000) old = old.slice(-12000);
    fm.writeString(file, `${old}${formatCnDateTime(Date.now() / 1000)} ${FAMILY} v5 ${text}\n`);
  } catch {
    // Widget logging is diagnostic only.
  }
}

interface ReadResult {
  data?: FlowSnapshot;
  source: string;
  tries: number;
  raw: number;
  error?: string;
}

function firstRefreshError(value: unknown, tail: string): string | undefined {
  if (isRecord(value) && value.phone_tail === tail && value.ok === false &&
      value.updated_at === 0 && typeof value.error === 'string') {
    return `更新失败：${value.error}`;
  }
  return undefined;
}

async function readJson(path: string, tail: string): Promise<ReadResult> {
  const result: ReadResult = { source: path.slice(path.lastIndexOf('/') + 1), tries: 0, raw: 0 };
  if (!fm) return result;
  for (let attempt = 1; attempt <= 3; attempt++) {
    result.tries = attempt;
    try {
      await fm.downloadFileFromiCloud(path);
    } catch {
      // An existing local copy may still be usable.
    }
    try {
      const raw = fm.readString(path);
      result.raw = raw?.length || 0;
      if (!raw) continue;
      const data: unknown = JSON.parse(raw);
      if (isFlowSnapshot(data, tail)) return { ...result, data };
      const error = firstRefreshError(data, tail);
      if (error) return { ...result, error };
    } catch {
      // iCloud can expose a partial file while syncing it.
    }
  }
  return result;
}

async function readBackend(options: WidgetSettings): Promise<ReadResult> {
  const result: ReadResult = { source: 'http', raw: 0, tries: 1 };
  if (!options.url) return result;
  try {
    const request = new Request(options.url);
    request.method = 'GET';
    request.timeoutInterval = 8;
    request.onRedirect = () => null;
    if (options.token) request.headers = { 'X-Backend-Token': options.token };
    // Scriptable may reject an empty or non-JSON error body after setting response.
    const response: unknown = await request.loadJSON().catch(() => undefined);
    const status = request.response?.statusCode;
    const code = isRecord(response) && isRecord(response.error) ? response.error.code : undefined;
    if (status === 409 || code === 'AMBIGUOUS_PHONE') {
      return { ...result, error: '手机尾号重复，请指定账号' };
    }
    if (status === 401 || status === 403 || code === 'UNAUTHORIZED') {
      return { ...result, error: 'Backend 访问令牌无效' };
    }
    if (code === 'ACCOUNT_NOT_FOUND') {
      return { ...result, error: 'Backend 账号不存在' };
    }
    if ((status && status !== 200) || !isRecord(response)) return result;
    if (response.phone_tail !== undefined && response.phone_tail !== options.tail) {
      return { ...result, error: 'Backend 账号与手机尾号不符' };
    }
    const data = 'snapshot' in response ? response.snapshot : response;
    if (isFlowSnapshot(data, options.tail)) {
      return { ...result, data, raw: JSON.stringify(data).length };
    }
    result.error = firstRefreshError(data, options.tail);
  } catch {
    // Network failures fall through to offline snapshots. Never log token-bearing requests.
  }
  return result;
}

function arcPoints(
  center: number,
  radius: number,
  start: number,
  sweep: number,
  steps: number,
): Point[] {
  const points: Point[] = [];
  for (let i = 0; i <= steps; i++) {
    const angle = start + (sweep * i) / steps;
    points.push(
      new Point(center + radius * Math.cos(angle), center + radius * Math.sin(angle)),
    );
  }
  return points;
}

function ring(size: number, ratio: number, color: Color): ScriptableImage {
  const dc = new DrawContext();
  dc.size = new Size(size, size);
  dc.opaque = false;
  dc.respectScreenScale = true;
  const lineWidth = Math.max(4, Math.round(size / 9));
  const inset = lineWidth / 2 + 1;
  dc.setLineWidth(lineWidth);
  dc.setStrokeColor(C.track);
  dc.strokeEllipse(new Rect(inset, inset, size - inset * 2, size - inset * 2));
  const sweep = Math.PI * 2 * Math.min(Math.max(ratio, 0), 1);
  if (sweep > 0.05) {
    const path = new Path();
    path.addLines(
      arcPoints(
        size / 2,
        (size - inset * 2) / 2,
        -Math.PI / 2,
        sweep,
        Math.max(10, Math.round(sweep / 0.06)),
      ),
    );
    dc.addPath(path);
    dc.setStrokeColor(color);
    dc.setLineWidth(lineWidth);
    dc.strokePath();
  }
  return dc.getImage();
}

function segmentRing(size: number, segments: Segment[]): ScriptableImage {
  const dc = new DrawContext();
  dc.size = new Size(size, size);
  dc.opaque = false;
  dc.respectScreenScale = true;
  const lineWidth = Math.max(4, Math.round(size / 9));
  const inset = lineWidth / 2 + 1;
  const radius = (size - inset * 2) / 2;
  const center = size / 2;
  dc.setLineWidth(lineWidth);
  if (!segments.length) {
    dc.setStrokeColor(C.track);
    dc.strokeEllipse(new Rect(inset, inset, size - inset * 2, size - inset * 2));
  }
  const total = segments.reduce((sum, item) => sum + item.ratio, 0) || 1;
  const gap = segments.length > 1 ? 0.05 : 0;
  let start = -Math.PI / 2;
  for (const segment of segments) {
    const full = (Math.PI * 2 * segment.ratio) / total;
    const sweep = full - gap;
    if (sweep > 0.02) {
      const path = new Path();
      path.addLines(
        arcPoints(
          center,
          radius,
          start + gap / 2,
          sweep,
          Math.max(6, Math.round(sweep / 0.06)),
        ),
      );
      dc.addPath(path);
      dc.setStrokeColor(segment.color);
      dc.setLineWidth(lineWidth);
      dc.strokePath();
    }
    start += full;
  }
  return dc.getImage();
}

function label(stack: WidgetContainer, text: string, font: Font, color: Color): WidgetText {
  const item = stack.addText(text);
  item.font = font;
  item.textColor = color;
  item.lineLimit = 1;
  item.minimumScaleFactor = 0.7;
  return item;
}

function header(
  widget: ListWidget,
  data: FlowSnapshot,
  remain: number,
  ratio: number,
  age: number,
  size: number,
  segments: Segment[] | null,
): void {
  const stale = data.ok === false || age > 3600;
  const row = widget.addStack();
  row.layoutHorizontally();
  row.centerAlignContent();
  try {
    const color = stale ? C.warn : C.ok;
    if (segments) {
      const box = row.addStack();
      box.size = new Size(size, size);
      box.backgroundImage = ring(size, ratio, color);
      box.layoutVertically();
      box.spacing = 0;
      box.addSpacer();
      const centerLine = (text: string, font: Font, textColor: Color) => {
        const line = box.addStack();
        line.layoutHorizontally();
        line.addSpacer();
        label(line, text, font, textColor);
        line.addSpacer();
      };
      centerLine(
        `${Math.round(Math.min(Math.max(ratio, 0), 1) * 100)}%`,
        Font.boldSystemFont(13),
        C.text,
      );
      centerLine('可用', Font.systemFont(8), C.dim);
      box.addSpacer();
    } else {
      const image = row.addImage(ring(size, ratio, color));
      image.imageSize = new Size(size, size);
    }
    row.addSpacer(10);
    if (segments) {
      const image = row.addImage(segmentRing(size, segments));
      image.imageSize = new Size(size, size);
      row.addSpacer(10);
    }
  } catch {
    row.addSpacer(0);
  }
  const column = row.addStack();
  column.layoutVertically();
  column.spacing = 0;
  label(column, '剩余流量', Font.mediumSystemFont(11), C.dim);
  label(
    column,
    fmtMB(remain),
    Font.boldSystemFont(FAMILY === 'small' ? 22 : 26),
    C.text,
  );
  label(
    column,
    `${Math.round(ratio * 100)}% · ${data.updated_at ? ago(age) : '从未更新'}`,
    Font.systemFont(10),
    stale ? C.warn : C.dim,
  );
}

function packageRow(widget: ListWidget, pkg: FlowPackage, tall: boolean, color: Color | null): void {
  const row = widget.addStack();
  row.layoutHorizontally();
  row.centerAlignContent();
  if (color) {
    const dot = row.addText('●');
    dot.font = Font.systemFont(7);
    dot.textColor = color;
    row.addSpacer(4);
  }
  label(row, shortName(pkg.name), Font.systemFont(tall ? 12 : 11), C.line);
  row.addSpacer(6);
  label(
    row,
    `${fmtMB(pkg.remain_mb)}/${fmtMB(pkg.total_mb)}`,
    Font.mediumSystemFont(tall ? 12 : 11),
    C.text,
  );
  const expiry = displayMoment(pkg.expire, '到期');
  if (expiry) label(row, ` · ${expiry}`, Font.systemFont(10), C.faint);
}

async function wallpaperSlice(tail: string): Promise<ScriptableImage | null> {
  if (!fm) return null;
  try {
    const bgPath = fm.joinPath(fm.documentsDirectory(), `flow_bg_${tail}.jpg`);
    if (!fm.fileExists(bgPath)) return null;
    if (!fm.isFileDownloaded(bgPath)) await fm.downloadFileFromiCloud(bgPath);
    return fm.readImage(bgPath);
  } catch {
    return null;
  }
}

function build(data: FlowSnapshot, background: ScriptableImage | null): ListWidget {
  const widget = new ListWidget();
  widget.setPadding(12, 14, 12, 14);
  if (background) widget.backgroundImage = background;
  else widget.backgroundColor = C.bg;
  const now = Date.now();
  const age = Math.round(now / 1000 - data.updated_at);
  let remain = data.total.remain_mb;
  let total = data.total.total_mb;
  let drained = 0;
  let lastGone = data.expired_last;
  const live: FlowPackage[] = [];
  for (const pkg of data.packages) {
    const expiry = expiryMs(pkg.expire);
    if (expiry > 0 && expiry < now) {
      remain -= pkg.remain_mb;
      total -= pkg.total_mb;
      if (!lastGone || expiry > expiryMs(lastGone.expire)) lastGone = pkg;
    } else if (pkg.remain_mb > 0) {
      live.push(pkg);
    } else {
      drained++;
    }
  }
  remain = Math.max(0, remain);
  const ratio = total > 0 ? Math.min(1, remain / total) : 0;
  let segments: Segment[] | null = null;
  let restShare = 0;
  if (FAMILY === 'medium' && live.length) {
    const liveRemain = live.reduce((sum, pkg) => sum + pkg.remain_mb, 0);
    const top = live.slice(0, MAX_ROWS);
    const topRemain = top.reduce((sum, pkg) => sum + pkg.remain_mb, 0);
    const segmentList: Segment[] = top.map((pkg, index) => ({
      ratio: pkg.remain_mb / liveRemain,
      color: SEG[index] ?? SEG_REST,
    }));
    if (liveRemain > topRemain) {
      restShare = Math.round(((liveRemain - topRemain) / liveRemain) * 100);
      segmentList.push({
        ratio: (liveRemain - topRemain) / liveRemain,
        color: SEG_REST,
      });
    }
    segments = segmentList;
  }
  header(
    widget,
    data,
    remain,
    ratio,
    age,
    FAMILY === 'small' ? 50 : FAMILY === 'large' ? 66 : 58,
    segments,
  );
  if (MAX_ROWS) {
    if (FAMILY === 'large' && data.avg_daily_mb_7d) {
      widget.addSpacer(4);
      const left = remain > 0 ? Math.floor(remain / data.avg_daily_mb_7d) : 0;
      label(
        widget,
        `近 7 天日均 ${fmtMB(data.avg_daily_mb_7d)} · 按此速度约 ${left} 天`,
        Font.systemFont(10),
        C.dim,
      );
    }
    widget.addSpacer(FAMILY === 'large' ? 8 : 6);
    if (!live.length) {
      label(widget, '没有可用流量包', Font.mediumSystemFont(12), C.warn);
    }
    for (const [index, pkg] of live.slice(0, MAX_ROWS).entries()) {
      packageRow(
        widget,
        pkg,
        FAMILY === 'large',
        FAMILY === 'medium' ? (SEG[index] ?? SEG_REST) : null,
      );
      widget.addSpacer(FAMILY === 'large' ? 4 : 3);
    }
    if (live.length > MAX_ROWS) {
      const more = `还有 ${live.length - MAX_ROWS} 个`;
      label(
        widget,
        restShare ? `${more} · ${restShare}%` : more,
        Font.systemFont(10),
        C.faint,
      );
    }
    if (FAMILY === 'large' && drained > 0) {
      label(
        widget,
        `另有 ${drained} 个已用完（未到期）`,
        Font.systemFont(10),
        C.faint,
      );
    }
    const recent = recentLine({ ...data, expired_last: lastGone });
    if (recent) label(widget, recent, Font.systemFont(9), C.faint);
  }
  if (data.ok === false) {
    label(
      widget,
      `更新失败：${data.error || '未知'}`,
      Font.systemFont(9),
      C.warn,
    );
  }
  widget.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);
  return widget;
}

function placeholder(text: string, color: Color): ListWidget {
  const widget = new ListWidget();
  widget.backgroundColor = C.bg;
  widget.setPadding(12, 14, 12, 14);
  const item = widget.addText(text);
  item.font = Font.systemFont(11);
  item.textColor = color;
  widget.refreshAfterDate = new Date(Date.now() + 5 * 60 * 1000);
  return widget;
}

function readCache(options: WidgetSettings): FlowSnapshot | undefined {
  try {
    const data: unknown = JSON.parse(localFm.readString(cachePath(options)) || '');
    if (isFlowSnapshot(data, options.tail)) return data;
  } catch {
    // No usable local snapshot yet.
  }
  return undefined;
}

function snapshotPaths(files: ScriptableFiles, slot: string): string[] {
  const directory = files.documentsDirectory();
  const prefix = `flow_${slot}_`;
  let names: string[] = [];
  try {
    names = files.listContents(directory);
  } catch {
    // The fixed-name file is still worth trying.
  }
  const newest = names
    .map((name) => name.endsWith('.icloud') ? name.replace(/^\./, '').slice(0, -7) : name)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.json') &&
      /^\d+$/.test(name.slice(prefix.length, -5)))
    .sort((a, b) => Number(b.slice(prefix.length, -5)) - Number(a.slice(prefix.length, -5)))
    .slice(0, 2)
    .map((name) => files.joinPath(directory, name));
  newest.push(files.joinPath(directory, `flow_${slot}.json`));
  return newest;
}

async function main(): Promise<ListWidget> {
  let options: WidgetSettings | null;
  try {
    options = settings(String(args.widgetParameter || '9819').trim());
  } catch {
    options = null;
  }
  if (!options) return placeholder('组件参数无效', C.warn);
  const { tail, slot, account } = options;
  let result = await readBackend(options);
  if (result.error) return placeholder(result.error, C.warn);
  if (!result.data && !account && fm) {
    try {
      for (const path of snapshotPaths(fm, slot)) {
        result = await readJson(path, tail);
        if (result.error) return placeholder(result.error, C.warn);
        if (result.data) break;
      }
    } catch {
      // iCloud may have become unavailable after startup.
    }
  }
  const cached = readCache(options);
  let data = result.data;
  if (cached && (!data || cached.updated_at > data.updated_at)) {
    data = cached;
    result.source = 'cache';
  } else if (data) {
    try {
      localFm.writeString(cachePath(options), JSON.stringify(data));
    } catch {
      // Cache refresh is best-effort.
    }
  }
  const detail = `src=${result.source} raw=${result.raw} tries=${result.tries}`;
  if (!data) {
    await logLine(slot, `MISS ${detail}`);
    return placeholder('还没有流量数据', C.dim);
  }
  const widget = build(data, await wallpaperSlice(slot));
  await logLine(slot, `OK remain=${data.total.remain_mb} updated_at=${data.updated_at} ${detail}`);
  return widget;
}

void main().then(
  (widget) => Script.setWidget(widget),
  () => Script.setWidget(placeholder('组件渲染失败', C.warn)),
).then(() => Script.complete(), () => Script.complete());
