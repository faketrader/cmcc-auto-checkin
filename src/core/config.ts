import { AppError, UsageError } from './errors';
import { isPhone } from './state';
import { isRecord, type AccountConfig, type PersistentStore, type Runtime } from './types';

export const DEFAULTS = {
  province_code: '731',
  city_code: '0731',
  carrier_operator: '002',
  app_version_code: '12.5.2',
  activity_id: '1021122301',
  channel_id: 'P00000109876',
  coc3_channel: 'P00000011939',
  coc3_wtac: 'P00000008211_',
  fee_prov_code: '731',
};

export type EnvMap = Record<string, string | undefined>;
type ConfigOptions = { account?: string; configPath?: string; env?: EnvMap; entryUrl?: string };
type SavedAccount = { account: string; raw: AccountConfig };

const TEXT_FIELDS = [
  'account', 'phone', 'app_token', 'province_code', 'city_code', 'carrier_operator',
  'app_version_code', 'activity_id', 'channel_id', 'serverchan_sendkey', 'bark_url',
  'coc3_ticket', 'coc3_channel', 'coc3_wtac', 'fee_session_cookie', 'fee_prov_code',
  'jwt', 'network_policy',
] as const satisfies readonly (keyof AccountConfig)[];
export const CONFIG_FIELDS = [...TEXT_FIELDS, 'quanx_notify', 'session_template'] as const;
const NUMERIC_CODES = new Set(['phone', 'province_code', 'city_code', 'carrier_operator',
  'activity_id', 'fee_prov_code']);
const SECRET_FIELDS = new Set(['app_token', 'coc3_ticket', 'fee_session_cookie', 'jwt',
  'session_template', 'serverchan_sendkey', 'bark_url']);

export function accountName(value: unknown): string {
  if (value == null || value === '') return 'default';
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(value.trim())) {
    throw new UsageError('账号标识仅允许字母、数字、点、下划线和连字符，最长 64 个字符');
  }
  return value.trim();
}

export function accountFromConfig(raw: AccountConfig, requested?: unknown): string {
  if (requested != null && requested !== '') return accountName(requested);
  if (raw.account) return accountName(raw.account);
  return raw.phone ? `phone-${String(raw.phone).slice(-4)}` : 'default';
}

// Import only configuration data. Request controls and unrecognised keys must
// never become instance properties or appear in the public account summary.
export function parseAccountConfig(value: unknown): AccountConfig {
  if (!isRecord(value)) throw new UsageError('config 必须是 JSON 对象');
  const parsed: AccountConfig = {};
  for (const key of TEXT_FIELDS) {
    let field = value[key];
    if (field === undefined) continue;
    if (NUMERIC_CODES.has(key) && Number.isSafeInteger(field)) field = String(field);
    if (typeof field !== 'string' || /[\r\n\0]/.test(field)) {
      throw new UsageError(`配置项 ${key} 应为单行文本`);
    }
    parsed[key] = field.trim();
  }
  if (parsed.account) parsed.account = accountName(parsed.account);
  if (parsed.phone && !isPhone(parsed.phone)) throw new UsageError('手机号格式不正确');
  if (value.quanx_notify !== undefined) {
    if (typeof value.quanx_notify !== 'boolean') throw new UsageError('quanx_notify 应为布尔值');
    parsed.quanx_notify = value.quanx_notify;
  }
  if (value.session_template !== undefined) {
    if (!isRecord(value.session_template)) throw new UsageError('session_template 应为 JSON 对象');
    parsed.session_template = value.session_template;
    if (parsed.phone && parsed.session_template.tel && String(parsed.session_template.tel) !== parsed.phone) {
      throw new UsageError('会话模板手机号与账号不一致');
    }
  }
  return parsed;
}

function readTemplate(raw: AccountConfig, env: EnvMap): Record<string, unknown> {
  if (!env.CMCC_SESSION_TEMPLATE) return raw.session_template ?? {};
  let value: unknown;
  try {
    value = JSON.parse(env.CMCC_SESSION_TEMPLATE);
  } catch {
    throw new UsageError('CMCC_SESSION_TEMPLATE 不是合法 JSON');
  }
  if (!isRecord(value)) throw new UsageError('CMCC_SESSION_TEMPLATE 应为 JSON 对象');
  return value;
}

export class CheckinConfig implements AccountConfig {
  readonly account: string;
  readonly config_path: string;
  app_token: string;
  readonly phone: string;
  readonly province_code: string;
  readonly city_code: string;
  readonly carrier_operator: string;
  readonly app_version_code: string;
  readonly activity_id: string;
  readonly channel_id: string;
  readonly serverchan_sendkey: string;
  readonly bark_url: string;
  readonly session_template: Record<string, unknown>;
  readonly coc3_ticket: string;
  readonly coc3_channel: string;
  readonly coc3_wtac: string;
  readonly fee_session_cookie: string;
  readonly fee_prov_code: string;
  readonly jwt: string;
  readonly network_policy: string;
  readonly quanx_notify: boolean;
  readonly entry_url: string;
  readonly raw_config: Readonly<AccountConfig>;

  constructor(raw: AccountConfig, options: ConfigOptions = {}) {
    const env = options.env ?? {};
    this.raw_config = raw instanceof CheckinConfig ? raw.raw_config : { ...raw };
    this.account = accountName(options.account || raw.account);
    this.config_path = options.configPath ?? raw.config_path ?? '';
    this.app_token = env.CMCC_APP_TOKEN ?? raw.app_token ?? '';
    this.phone = (env.CMCC_PHONE ?? raw.phone ?? '').trim();
    this.province_code = env.CMCC_PROVINCE_CODE ?? raw.province_code ?? DEFAULTS.province_code;
    this.city_code = env.CMCC_CITY_CODE ?? raw.city_code ?? DEFAULTS.city_code;
    this.carrier_operator = raw.carrier_operator ?? DEFAULTS.carrier_operator;
    this.app_version_code = raw.app_version_code ?? DEFAULTS.app_version_code;
    this.activity_id = env.CMCC_ACTIVITY_ID ?? raw.activity_id ?? DEFAULTS.activity_id;
    this.channel_id = env.CMCC_CHANNEL_ID ?? raw.channel_id ?? DEFAULTS.channel_id;
    this.serverchan_sendkey = env.CMCC_SERVERCHAN_SENDKEY ?? raw.serverchan_sendkey ?? '';
    this.bark_url = env.CMCC_BARK_URL ?? raw.bark_url ?? '';
    this.coc3_ticket = env.CMCC_COC3_TICKET || raw.coc3_ticket || '';
    this.coc3_channel = env.CMCC_COC3_CHANNEL || raw.coc3_channel || DEFAULTS.coc3_channel;
    this.coc3_wtac = raw.coc3_wtac || DEFAULTS.coc3_wtac;
    this.fee_session_cookie = raw.fee_session_cookie || env.CMCC_FEE_SESSION || '';
    this.fee_prov_code = env.CMCC_FEE_PROV || raw.fee_prov_code || this.province_code || DEFAULTS.fee_prov_code;
    this.jwt = raw.jwt || '';
    this.network_policy = env.CMCC_NETWORK_POLICY || raw.network_policy || '';
    this.quanx_notify = raw.quanx_notify === true;
    this.entry_url = options.entryUrl || '';
    this.session_template = readTemplate(raw, env);
  }

  get act_url(): string {
    return this.entry_url || `https://wx.10086.cn/qwhdhub/qwhdmark/${this.activity_id}?channelId=${this.channel_id}`;
  }

  validate(): string | null {
    if (!this.app_token.trim()) return '缺少 app_token';
    if (!isPhone(this.phone)) return '缺少合法手机号';
    return null;
  }

  tail(): string {
    return this.phone.slice(-4) || '0000';
  }

  withActUrl(entryUrl: string): CheckinConfig {
    return new CheckinConfig(this, { entryUrl });
  }
}

function maskSecret(value: unknown): string {
  if (!value) return '';
  if (isRecord(value)) {
    const count = Object.keys(value).length;
    return count ? `[已配置 ${count} 个字段]` : '';
  }
  const text = String(value);
  return text.length <= 8 ? '********' : `${text.slice(0, 3)}…${text.slice(-3)}（${text.length} 字符）`;
}

export function redactConfig(raw: AccountConfig) {
  const output: Record<string, string | boolean> = {};
  for (const key of CONFIG_FIELDS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (SECRET_FIELDS.has(key)) {
      const masked = maskSecret(value);
      if (masked) output[`${key}_masked`] = masked;
      output[`${key}_configured`] = Boolean(masked);
    } else if (key === 'phone' && typeof value === 'string') {
      output.phone = value && `*******${value.slice(-4)}`;
    } else if (typeof value === 'string' || typeof value === 'boolean') {
      output[key] = value;
    }
  }
  return output;
}

function mergeAccount(account: string, existing: AccountConfig | undefined, update: AccountConfig): AccountConfig {
  if (existing?.phone && update.phone !== undefined && existing.phone !== update.phone) {
    throw new AppError('账号已绑定其他手机号，请使用不同账号名', 'ACCOUNT_CONFLICT', 409);
  }
  return parseAccountConfig({ ...existing, ...update, account });
}

export class ConfigRepository {
  private readonly indexKey = 'backend:config-index';
  private readonly activeKey = 'backend:active-account';

  constructor(private readonly store: PersistentStore) {}

  save(accountInput: unknown, raw: AccountConfig): string {
    const account = accountName(accountInput);
    const merged = mergeAccount(account, this.read(account), parseAccountConfig(raw));
    const index = this.list();
    this.store.set(`config:${account}`, JSON.stringify(merged));
    if (!index.includes(account)) this.store.set(this.indexKey, JSON.stringify([...index, account]));
    if (!this.active()) this.store.set(this.activeKey, account);
    return account;
  }

  read(account: string): AccountConfig | undefined {
    const text = this.store.get(`config:${accountName(account)}`);
    if (!text) return undefined;
    try {
      return parseAccountConfig(JSON.parse(text));
    } catch {
      throw new AppError('保存的账号配置损坏，已停止使用', 'INVALID_SAVED_CONFIG');
    }
  }

  get(accountInput?: unknown): SavedAccount {
    const account = accountInput ? accountName(accountInput) : this.active() || 'default';
    const raw = this.read(account);
    if (!raw) throw new UsageError(`未找到账号 ${account}，请先 POST /config`);
    return { account, raw };
  }

  resolve(input: { account?: unknown; config?: unknown }): SavedAccount {
    if (input.config === undefined) return this.get(input.account);
    const inline = parseAccountConfig(input.config);
    const account = accountFromConfig(inline, input.account);
    return { account, raw: mergeAccount(account, this.read(account), inline) };
  }

  list(): string[] {
    const text = this.store.get(this.indexKey);
    if (!text) return [];
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed) && parsed.every((name) => typeof name === 'string' && name)) {
        return Array.from(new Set(parsed.map(accountName)));
      }
    } catch {
      // Do not silently overwrite a corrupt index with a partial one.
    }
    throw new AppError('账号列表损坏，已停止更新', 'INVALID_ACCOUNT_INDEX');
  }

  active(): string {
    return this.store.get(this.activeKey) || '';
  }

  setActive(accountInput: unknown): string {
    const account = accountName(accountInput);
    if (!this.read(account)) throw new UsageError(`未找到账号 ${account}`);
    this.store.set(this.activeKey, account);
    return account;
  }

  delete(accountInput: unknown): boolean {
    const account = accountName(accountInput);
    const existed = this.store.get(`config:${account}`) !== undefined;
    const index = this.list().filter((item) => item !== account);
    if (existed) this.store.remove(`config:${account}`);
    this.store.set(this.indexKey, JSON.stringify(index));
    if (this.active() === account) {
      if (index[0]) this.store.set(this.activeKey, index[0]);
      else this.store.remove(this.activeKey);
    }
    return existed;
  }
}

export function runtimeConfig(
  _runtime: Runtime,
  account: string,
  raw: AccountConfig,
  options: Omit<ConfigOptions, 'account'> = {},
): CheckinConfig {
  return new CheckinConfig(raw, { ...options, account });
}
