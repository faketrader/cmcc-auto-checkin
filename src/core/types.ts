export type JsonObject = Record<string, unknown>;
export type HeadersMap = Record<string, string | string[]>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface TransportRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  followRedirects: boolean;
  policy?: string;
}

export interface TransportResponse {
  statusCode: number;
  headers: HeadersMap;
  body: string;
}

export interface Transport {
  request(request: TransportRequest): Promise<TransportResponse>;
}

export interface PersistentStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  remove(key: string): void;
  withLock?<T>(key: string, operation: () => T): T;
}

export interface RuntimeEnvironment {
  executor?: string;
  version?: string;
  sourcePath?: string;
  variables?: Record<string, string>;
}

export interface Runtime {
  readonly kind: 'qx' | 'node' | 'test';
  readonly version: string;
  readonly store: PersistentStore;
  readonly transport: Transport;
  readonly environment: RuntimeEnvironment;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(message: string): void;
  notify(title: string, subtitle: string, message: string): void;
  syncFlowWidget?(state: JsonObject, tail: string): string | undefined;
  flowStorageIssue?(): string | undefined;
}

export interface LogEntry {
  time: string;
  level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG';
  logger: string;
  message: string;
}

export interface TaskResult<T = unknown> {
  ok: boolean;
  rc: number;
  task: string;
  account?: string;
  summary: string;
  lines: string[];
  data?: T;
  logs?: LogEntry[];
  durationMs: number;
  duration_ms: number;
}

export interface OperationResult<T = unknown> {
  rc: number;
  summary: string;
  lines: string[];
  data?: T;
}

export interface AccountConfig {
  account?: string;
  config_path?: string;
  app_token?: string;
  phone?: string;
  province_code?: string;
  city_code?: string;
  carrier_operator?: string;
  app_version_code?: string;
  activity_id?: string;
  channel_id?: string;
  serverchan_sendkey?: string;
  bark_url?: string;
  session_template?: JsonObject;
  coc3_ticket?: string;
  coc3_channel?: string;
  coc3_wtac?: string;
  fee_session_cookie?: string;
  fee_prov_code?: string;
  jwt?: string;
  network_policy?: string;
  quanx_notify?: boolean;
}
