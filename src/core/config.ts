import { UsageError } from './errors';
import type { AccountConfig, PersistentStore, Runtime } from './types';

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

export class CheckinConfig implements AccountConfig {
  [key: string]: any;

  readonly account: string;
  readonly config_path: string;
  app_token!: string;
  phone!: string;
  province_code!: string;
  city_code!: string;
  carrier_operator!: string;
  app_version_code!: string;
  activity_id!: string;
  channel_id!: string;
  serverchan_sendkey!: string;
  bark_url!: string;
  session_template!: Record<string, any>;
  coc3_ticket!: string;
  coc3_channel!: string;
  coc3_wtac!: string;
  fee_session_cookie!: string;
  fee_prov_code!: string;
  jwt!: string;
  network_policy!: string;
  quanx_notify!: boolean;
  entry_url!: string;
  raw_config!: Record<string, any>;

  constructor(
    raw: AccountConfig,
    options: { account?: string; configPath?: string; env?: EnvMap; entryUrl?: string } = {},
  ) {
    const env = options.env || {};
    const pick = (envName: string, key: keyof AccountConfig, fallback: any): any => {
      const envValue = env[envName];
      if (envValue !== undefined && envValue !== '') return envValue;
      const rawValue = raw[key];
      return rawValue !== undefined && rawValue !== null ? rawValue : fallback;
    };

    this.raw_config = { ...raw };
    for (const key of Object.keys(raw)) this[key] = raw[key];
    this.account = options.account || String(raw.account || '') || 'default';
    this.config_path = options.configPath || String(raw.config_path || '');
    this.app_token = String(pick('CMCC_APP_TOKEN', 'app_token', ''));
    this.phone = String(pick('CMCC_PHONE', 'phone', ''));
    this.province_code = String(pick('CMCC_PROVINCE_CODE', 'province_code', DEFAULTS.province_code));
    this.city_code = String(pick('CMCC_CITY_CODE', 'city_code', DEFAULTS.city_code));
    this.carrier_operator = String(pick('', 'carrier_operator', DEFAULTS.carrier_operator));
    this.app_version_code = String(pick('', 'app_version_code', DEFAULTS.app_version_code));
    this.activity_id = String(pick('CMCC_ACTIVITY_ID', 'activity_id', DEFAULTS.activity_id));
    this.channel_id = String(pick('CMCC_CHANNEL_ID', 'channel_id', DEFAULTS.channel_id));
    this.serverchan_sendkey = String(
      pick('CMCC_SERVERCHAN_SENDKEY', 'serverchan_sendkey', ''),
    );
    this.bark_url = String(pick('CMCC_BARK_URL', 'bark_url', ''));
    this.coc3_ticket = String(
      env.CMCC_COC3_TICKET || raw.coc3_ticket || '',
    );
    this.coc3_channel = String(
      env.CMCC_COC3_CHANNEL || raw.coc3_channel || DEFAULTS.coc3_channel,
    );
    this.coc3_wtac = String(raw.coc3_wtac || DEFAULTS.coc3_wtac);
    this.fee_session_cookie = String(
      env.CMCC_FEE_SESSION || raw.fee_session_cookie || '',
    );
    this.fee_prov_code = String(
      env.CMCC_FEE_PROV || raw.fee_prov_code || raw.province_code || DEFAULTS.fee_prov_code,
    );
    this.jwt = String(raw.jwt || '');
    this.network_policy = String(
      env.CMCC_NETWORK_POLICY || raw.network_policy || '',
    );
    this.quanx_notify = raw.quanx_notify === true;
    this.entry_url = options.entryUrl || '';

    let template: Record<string, any> = {};
    if (raw.session_template && typeof raw.session_template === 'object' && !Array.isArray(raw.session_template)) {
      template = raw.session_template;
    }
    const envTemplate = env.CMCC_SESSION_TEMPLATE;
    if (envTemplate) {
      try {
        const parsed = JSON.parse(envTemplate);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) template = parsed;
      } catch {
        // Invalid environment templates are ignored, matching the reference implementation.
      }
    }
    this.session_template = template;
  }

  get act_url(): string {
    if (this.entry_url) return this.entry_url;
    return `https://wx.10086.cn/qwhdhub/qwhdmark/${this.activity_id}?channelId=${this.channel_id}`;
  }

  validate(): string | null {
    if (!this.app_token) return '缺少 app_token';
    if (!/^1\d{10}$/.test(this.phone)) return '缺少合法手机号';
    return null;
  }

  tail(): string {
    const digits = this.phone.replace(/\D/g, '');
    return digits.slice(-4) || '0000';
  }

  withActUrl(entryUrl: string): CheckinConfig {
    return new CheckinConfig(this, {
      account: this.account,
      configPath: this.config_path,
      env: {},
      entryUrl,
    });
  }
}

export function accountName(value: unknown): string {
  const account = String(value || '').trim();
  if (!account) return 'default';
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(account)) {
    throw new UsageError('账号标识仅允许字母、数字、点、下划线和连字符，最长 64 个字符');
  }
  return account;
}

export function accountFromConfig(raw: AccountConfig, requested?: unknown): string {
  if (requested !== undefined && requested !== null && String(requested).trim() !== '') {
    return accountName(requested);
  }
  if (raw.account) return accountName(raw.account);
  const phone = String(raw.phone || '').replace(/\D/g, '');
  if (phone.length >= 4) return `phone-${phone.slice(-4)}`;
  return 'default';
}

const SECRET_FIELDS = new Set([
  'app_token',
  'coc3_ticket',
  'fee_session_cookie',
  'jwt',
  'session_template',
  'serverchan_sendkey',
  'backend_token',
]);

export function maskSecret(value: unknown): string {
  if (!value) return '';
  if (typeof value === 'object') {
    return `[已配置 ${Object.keys(value as object).length} 个字段]`;
  }
  const text = String(value);
  if (!text) return '';
  if (text.length <= 8) return '********';
  return `${text.slice(0, 3)}…${text.slice(-3)}（${text.length} 字符）`;
}

export function redactConfig(raw: AccountConfig): Record<string, any> {
  const output: Record<string, any> = {};
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (SECRET_FIELDS.has(key)) {
      const masked = maskSecret(value);
      if (masked) output[`${key}_masked`] = masked;
      output[`${key}_configured`] = Boolean(value);
    } else {
      output[key] = value;
    }
  }
  return output;
}

export class ConfigRepository {
  private readonly indexKey = 'backend:config-index';
  private readonly activeKey = 'backend:active-account';

  constructor(private readonly store: PersistentStore) {}

  save(accountInput: unknown, raw: AccountConfig): string {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new UsageError('config 必须是 JSON 对象');
    }
    const account = accountName(accountInput);
    const existing = this.read(account) || {};
    const merged = { ...existing, ...raw, account };
    this.store.set(`config:${account}`, JSON.stringify(merged));
    const index = this.list();
    if (!index.includes(account)) index.push(account);
    this.store.set(this.indexKey, JSON.stringify(index));
    if (!this.active()) this.store.set(this.activeKey, account);
    return account;
  }

  read(account: string): AccountConfig | undefined {
    const text = this.store.get(`config:${account}`);
    if (!text) return undefined;
    try {
      return JSON.parse(text) as AccountConfig;
    } catch {
      return undefined;
    }
  }

  get(accountInput?: unknown): { account: string; raw: AccountConfig } {
    const requested = accountInput ? accountName(accountInput) : this.active() || 'default';
    const raw = this.read(requested);
    if (!raw) throw new UsageError(`未找到账号 ${requested}，请先 POST /config`);
    return { account: requested, raw };
  }

  resolve(input: { account?: unknown; config?: AccountConfig }): {
    account: string;
    raw: AccountConfig;
  } {
    if (input.config !== undefined) {
      if (!input.config || typeof input.config !== 'object' || Array.isArray(input.config)) {
        throw new UsageError('config 必须是 JSON 对象');
      }
      const account = accountFromConfig(input.config, input.account);
      const stored = this.read(account);
      return { account, raw: { ...(stored || {}), ...input.config, account } };
    }
    return this.get(input.account);
  }

  list(): string[] {
    const text = this.store.get(this.indexKey);
    if (!text) return [];
    try {
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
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
    const existed = Boolean(this.read(account));
    this.store.remove(`config:${account}`);
    const index = this.list().filter((item) => item !== account);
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
  options: { env?: EnvMap; configPath?: string; entryUrl?: string } = {},
): CheckinConfig {
  return new CheckinConfig(raw, {
    account,
    configPath: options.configPath || raw.config_path || '',
    env: options.env || {},
    entryUrl: options.entryUrl || '',
  });
}
