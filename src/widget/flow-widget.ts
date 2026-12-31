const rawParameter = String(args.widgetParameter || '9819').trim();
let TAIL = rawParameter;
let BACKEND = 'http://127.0.0.1:9999/checkin/v1/flow';
let BACKEND_TOKEN = '';
let parameterBody = rawParameter;
const fragmentAt = parameterBody.indexOf('#');
if (fragmentAt >= 0) {
  const fragment = parameterBody.slice(fragmentAt + 1);
  parameterBody = parameterBody.slice(0, fragmentAt);
  for (const pair of fragment.split('&')) {
    const equals = pair.indexOf('=');
    const key = equals >= 0 ? pair.slice(0, equals) : pair;
    if (key !== 'token' || equals < 0) continue;
    try {
      BACKEND_TOKEN = decodeURIComponent(pair.slice(equals + 1));
    } catch {
      BACKEND_TOKEN = pair.slice(equals + 1);
    }
  }
}
const atIndex = parameterBody.lastIndexOf('@');
if (atIndex > 0) {
  TAIL = parameterBody.slice(0, atIndex).trim() || '9819';
  BACKEND = parameterBody.slice(atIndex + 1).trim() || BACKEND;
} else {
  TAIL = parameterBody.trim() || '9819';
}
const FAMILY = config.widgetFamily || 'medium';
const MAX_ROWS = FAMILY === 'small' ? 0 : FAMILY === 'large' ? 99 : 3;
const fm = FileManager.iCloud();
const localFm = FileManager.local();
const CACHE = localFm.joinPath(localFm.documentsDirectory(), `flow_${TAIL}.cache.json`);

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
const S = Device.isDarkMode ? DARK : LIGHT;
const C: Record<string, any> = {};
for (const key of Object.keys(DARK)) {
  C[key] = Color.dynamic(new Color((LIGHT as any)[key]), new Color((DARK as any)[key]));
}
const SEG = Device.isDarkMode
  ? ['#60a5fa', '#4ade80', '#fbbf24', '#f472b6', '#a78bfa', '#22d3ee']
  : ['#2563eb', '#16a34a', '#d97706', '#db2777', '#7c3aed', '#0891b2'];
const SEG_REST = Device.isDarkMode ? '#64748b' : '#94a3b8';

function fmtMB(mb: number | null | undefined): string {
  if (mb === null || mb === undefined || !Number.isFinite(mb)) return '—';
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

function shortName(name: unknown): string {
  return String(name || '')
    .replace(/\s*[（(]\d{4}\/\d{1,2}\/\d{1,2}.*$/, '')
    .replace(/（已失效）/, '');
}

function dateMatch(dateStr: unknown): RegExpExecArray | null {
  return /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(String(dateStr || ''));
}

function expiry(dateStr: unknown): string {
  const match = dateMatch(dateStr);
  if (!match) return '';
  const hm = match[4] ? ` ${match[4]}:${match[5]}` : '';
  const value = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const today = new Date();
  const diff = Math.round(
    (value.getTime() -
      new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) /
      86400000,
  );
  if (diff === 0) return `今天${hm} 到期`;
  if (diff === 1) return `明天${hm} 到期`;
  return `${Number(match[2])}-${Number(match[3])}${hm} 到期`;
}

function pastMoment(dateStr: unknown, suffix: string): string {
  const match = dateMatch(dateStr);
  if (!match) return '';
  const hm = match[4] ? ` ${match[4]}:${match[5]}` : '';
  const value = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const today = new Date();
  const diff = Math.round(
    (value.getTime() -
      new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) /
      86400000,
  );
  if (diff === 0) return `今天${hm} ${suffix}`;
  if (diff === -1) return `昨天${hm} ${suffix}`;
  return `${Number(match[2])}-${Number(match[3])}${hm} ${suffix}`;
}

function stampOf(sec: number, withSec = false): string {
  const value = new Date(sec * 1000);
  const pad = (part: number) => String(part).padStart(2, '0');
  return (
    `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ` +
    `${pad(value.getHours())}:${pad(value.getMinutes())}` +
    (withSec ? `:${pad(value.getSeconds())}` : '')
  );
}

function recentLine(data: any): string {
  const gone = data.expired_last;
  const done = data.drained_last;
  const goneMs = gone
    ? Date.parse(String(gone.expire || '').replace(' ', 'T')) || 0
    : 0;
  const doneMs = done && done.at ? done.at * 1000 : 0;
  const spent =
    done &&
    done.expire &&
    (Date.parse(String(done.expire).replace(' ', 'T')) || 0) >= Date.now();
  if (spent && doneMs > goneMs) {
    return `已用完：${shortName(done.name)} ${fmtMB(done.total_mb)} · ${pastMoment(
      stampOf(done.at),
      '用完',
    )}`;
  }
  if (gone) {
    const when = pastMoment(gone.expire, '失效');
    return `刚失效：${shortName(gone.name)} ${fmtMB(gone.total_mb)}${when ? ` · ${when}` : ''}`;
  }
  return '';
}

function ago(sec: number): string {
  if (!sec) return '从未更新';
  if (sec < 90) return '刚刚';
  if (sec < 3600) return `${Math.round(sec / 60)} 分钟前`;
  if (sec < 86400) return `${Math.round(sec / 3600)} 小时前`;
  return `${Math.round(sec / 86400)} 天前`;
}

function logLine(text: string): void {
  try {
    const file = fm.joinPath(fm.documentsDirectory(), `flow_widget_${TAIL}.log`);
    let old = '';
    if (fm.fileExists(file)) {
      if (!fm.isFileDownloaded(file)) fm.downloadFileFromiCloud(file);
      old = fm.readString(file) || '';
    }
    if (old.length > 16000) old = old.slice(-12000);
    fm.writeString(
      file,
      `${old}${stampOf(Date.now() / 1000, true)} ${FAMILY} v5 ${text}\n`,
    );
  } catch {
    // Widget logging is diagnostic only.
  }
}

async function readJson(path: string): Promise<{ data: any; info: Record<string, any> }> {
  const info: Record<string, any> = {
    exists: false,
    downloaded: false,
    dl: 'skip',
    raw: 0,
    tries: 0,
  };
  for (let attempt = 1; attempt <= 3; attempt++) {
    info.tries = attempt;
    info.exists = fm.fileExists(path);
    info.downloaded = info.exists && fm.isFileDownloaded(path);
    try {
      await fm.downloadFileFromiCloud(path);
      info.dl = 'ok';
    } catch (error) {
      info.dl = `dl:${String(error).slice(0, 80)}`;
    }
    let raw: string | null = null;
    try {
      raw = fm.readString(path);
    } catch (error) {
      info.dl += ` read:${String(error).slice(0, 60)}`;
    }
    info.raw = raw ? raw.length : 0;
    if (raw) {
      try {
        const data = JSON.parse(raw);
        if (data && data.total) {
          try {
            localFm.writeString(CACHE, raw);
          } catch {
            // Cache refresh is best-effort.
          }
          return { data, info };
        }
        info.dl += ` shape:${String(
          data && typeof data === 'object' ? Object.keys(data).join('/') : data,
        ).slice(0, 60)}`;
      } catch (error) {
        info.dl += ` parse:${String(error).slice(0, 80)}`;
      }
    }
  }
  return { data: null, info };
}

async function readBackend(): Promise<{ data: any; info: Record<string, any> }> {
  const info: Record<string, any> = {
    src: 'http',
    exists: true,
    downloaded: true,
    dl: 'backend',
    raw: 0,
    tries: 1,
  };
  try {
    const RequestClass: any = typeof Request !== 'undefined' ? Request : undefined;
    if (!RequestClass) throw new Error('Request unavailable');
    const url = `${BACKEND}${BACKEND.includes('?') ? '&' : '?'}tail=${encodeURIComponent(TAIL)}`;
    const request = new RequestClass(url);
    request.method = 'GET';
    request.timeoutInterval = 8;
    if (BACKEND_TOKEN) request.headers = { 'X-Backend-Token': BACKEND_TOKEN };
    const data = await request.loadJSON();
    if (data && data.total) {
      const serialized = JSON.stringify(data);
      info.raw = serialized.length;
      try {
        localFm.writeString(CACHE, serialized);
      } catch {
        // Cache refresh is best-effort.
      }
      return { data, info };
    }
    if (data && data.error) info.dl = `backend:${String(data.error).slice(0, 100)}`;
    else info.dl = 'backend:empty';
  } catch (error) {
    info.dl = `backend-error:${String(error).slice(0, 100)}`;
  }
  return { data: null, info };
}

function arcPoints(
  center: number,
  radius: number,
  start: number,
  sweep: number,
  steps: number,
): any[] {
  const points: any[] = [];
  for (let i = 0; i <= steps; i++) {
    const angle = start + (sweep * i) / steps;
    points.push(
      new Point(center + radius * Math.cos(angle), center + radius * Math.sin(angle)),
    );
  }
  return points;
}

function ring(size: number, ratio: number, color: string): any {
  const dc = new DrawContext();
  dc.size = new Size(size, size);
  dc.opaque = false;
  dc.respectScreenScale = true;
  const lineWidth = Math.max(4, Math.round(size / 9));
  const inset = lineWidth / 2 + 1;
  dc.setLineWidth(lineWidth);
  dc.setStrokeColor(new Color(S.track));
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
    dc.setStrokeColor(new Color(color));
    dc.setLineWidth(lineWidth);
    dc.strokePath();
  }
  return dc.getImage();
}

function segmentRing(size: number, segments: Array<{ ratio: number; hex: string }>): any {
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
    dc.setStrokeColor(new Color(S.track));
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
      dc.setStrokeColor(new Color(segment.hex));
      dc.setLineWidth(lineWidth);
      dc.strokePath();
    }
    start += full;
  }
  return dc.getImage();
}

function label(stack: any, text: string, font: any, color: any): any {
  const item = stack.addText(text);
  item.font = font;
  item.textColor = color;
  item.lineLimit = 1;
  item.minimumScaleFactor = 0.7;
  return item;
}

function header(
  widget: any,
  data: any,
  ratio: number,
  age: number,
  size: number,
  segments: Array<{ ratio: number; hex: string }> | null,
): void {
  const stale = data.ok === false || age > 3600;
  const row = widget.addStack();
  row.layoutHorizontally();
  row.centerAlignContent();
  try {
    const color = stale ? S.warn : S.ok;
    if (segments) {
      const box = row.addStack();
      box.size = new Size(size, size);
      box.backgroundImage = ring(size, ratio, color);
      box.layoutVertically();
      box.spacing = 0;
      box.addSpacer();
      const centerLine = (text: string, font: any, textColor: any) => {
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
    fmtMB(data.total.remain_mb),
    Font.boldSystemFont(FAMILY === 'small' ? 22 : 26),
    C.text,
  );
  label(
    column,
    `${Math.round(ratio * 100)}% · ${ago(age)}`,
    Font.systemFont(10),
    stale ? C.warn : C.dim,
  );
}

function packageRow(widget: any, pkg: any, tall: boolean, hex: string | null): void {
  const row = widget.addStack();
  row.layoutHorizontally();
  row.centerAlignContent();
  if (hex) {
    const dot = row.addText('●');
    dot.font = Font.systemFont(7);
    dot.textColor = new Color(hex);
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
  label(row, ` · ${expiry(pkg.expire)}`, Font.systemFont(10), C.faint);
}

function wallpaperSlice(): any {
  const bgPath = fm.joinPath(fm.documentsDirectory(), `flow_bg_${TAIL}.jpg`);
  if (!fm.fileExists(bgPath)) return null;
  if (!fm.isFileDownloaded(bgPath)) fm.downloadFileFromiCloud(bgPath);
  return fm.readImage(bgPath);
}

function build(data: any): any {
  const widget = new ListWidget();
  widget.setPadding(12, 14, 12, 14);
  const background = wallpaperSlice();
  if (background) widget.backgroundImage = background;
  else widget.backgroundColor = C.bg;
  const remain = data.total.remain_mb || 0;
  const total = data.total.total_mb || 0;
  const ratio = total ? remain / total : 0;
  const age = Math.round(Date.now() / 1000 - data.updated_at);
  const packages = data.packages || [];
  const nowMs = Date.now();
  const live = packages.filter(
    (pkg: any) =>
      pkg.remain_mb > 0 &&
      !(pkg.expire && Date.parse(String(pkg.expire).replace(' ', 'T')) < nowMs),
  );
  const drained = packages.length - live.length;
  let segments: Array<{ ratio: number; hex: string }> | null = null;
  let restShare = 0;
  if (FAMILY === 'medium' && live.length) {
    const liveRemain = live.reduce((sum: number, pkg: any) => sum + pkg.remain_mb, 0);
    const top = live.slice(0, MAX_ROWS);
    const topRemain = top.reduce((sum: number, pkg: any) => sum + pkg.remain_mb, 0);
    const segmentList: Array<{ ratio: number; hex: string }> = top.map((pkg: any, index: number) => ({
      ratio: pkg.remain_mb / liveRemain,
      hex: SEG[index % SEG.length] as string,
    }));
    if (liveRemain > topRemain) {
      restShare = Math.round(((liveRemain - topRemain) / liveRemain) * 100);
      segmentList.push({
        ratio: (liveRemain - topRemain) / liveRemain,
        hex: SEG_REST,
      });
    }
    segments = segmentList;
  }
  header(
    widget,
    data,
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
        FAMILY === 'medium' ? (SEG[index % SEG.length] as string) : null,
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
    const recent = recentLine(data);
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

function placeholder(text: string, color: any): any {
  const widget = new ListWidget();
  const background = wallpaperSlice();
  if (background) widget.backgroundImage = background;
  else widget.backgroundColor = C.bg;
  widget.setPadding(12, 14, 12, 14);
  const item = widget.addText(text);
  item.font = Font.systemFont(11);
  item.textColor = color;
  widget.refreshAfterDate = new Date(Date.now() + 5 * 60 * 1000);
  return widget;
}

function readCache(): any {
  try {
    const data = JSON.parse(localFm.readString(CACHE) || '');
    return data && data.total ? data : null;
  } catch {
    return null;
  }
}

function snapshotPaths(): string[] {
  const directory = fm.documentsDirectory();
  const prefix = `flow_${TAIL}_`;
  let names: string[] = [];
  try {
    names = fm.listContents(directory);
  } catch {
    names = [];
  }
  const newest = names
    .map((name: string) => String(name).replace(/\.icloud$/, ''))
    .filter(
      (name: string) =>
        name.startsWith(prefix) &&
        name.endsWith('.json') &&
        /^\d+$/.test(name.slice(prefix.length, -5)),
    )
    .sort()
    .reverse()
    .slice(0, 2)
    .map((name: string) => fm.joinPath(directory, name));
  newest.push(fm.joinPath(directory, `flow_${TAIL}.json`));
  return newest;
}

async function main(): Promise<void> {
  let data: any = null;
  let info: Record<string, any> = {};
  ({ data, info } = await readBackend());
  if (!data) {
    try {
      for (const path of snapshotPaths()) {
        const result = await readJson(path);
        data = result.data;
        info = result.info;
        info.src = path.slice(path.lastIndexOf('/') + 1);
        if (data && data.total) break;
      }
    } catch (error) {
      data = { ok: false, error: String(error), updated_at: 0 };
      info = { dl: `throw:${String(error).slice(0, 100)}` };
    }
  }
  if (!data || !data.total) {
    const cached = readCache();
    if (cached) {
      data = cached;
      info.src = 'cache';
      info.dl = `${info.dl || ''} cache`;
    }
  }
  if (!data || !data.total) {
    logLine(
      `MISS src=${info.src || '-'} exists=${info.exists} downloaded=${info.downloaded} raw=${info.raw} tries=${info.tries} dl=${info.dl}`,
    );
    Script.setWidget(
      placeholder(
        `还没有流量数据\n${BACKEND}\n先请求 POST /checkin/v1/flow`,
        C.dim,
      ),
    );
  } else {
    logLine(
      `OK remain=${data.total.remain_mb} updated_at=${data.updated_at} src=${info.src || '-'} raw=${info.raw || 0} tries=${info.tries || 0} dl=${info.dl || ''}`,
    );
    Script.setWidget(build(data));
  }
  Script.complete();
}

void main().catch((error) => {
  try {
    logLine(`FATAL ${String(error).slice(0, 200)}`);
    Script.setWidget(placeholder(`组件渲染失败\n${String(error)}`, C.warn));
    Script.complete();
  } catch {
    Script.complete();
  }
});
