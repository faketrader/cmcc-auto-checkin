import type { JsonObject, PersistentStore } from './types';

export class MemoryStore implements PersistentStore {
  readonly data = new Map<string, string>();

  get(key: string): string | undefined {
    return this.data.get(key);
  }

  set(key: string, value: string): void {
    this.data.set(key, value);
  }

  remove(key: string): void {
    this.data.delete(key);
  }
}

export function isPhone(value: unknown): value is string {
  return typeof value === 'string' && /^1\d{10}$/.test(value);
}

export class StateRepository {
  constructor(readonly store: PersistentStore) {}

  getJson<T = JsonObject>(key: string, fallback: T): T {
    const raw = this.store.get(key);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  setJson(key: string, value: unknown): void {
    this.store.set(key, JSON.stringify(value));
  }

  remove(key: string): void {
    this.store.remove(key);
  }

  getText(key: string, fallback = ''): string {
    return this.store.get(key) ?? fallback;
  }

  setText(key: string, value: string): void {
    this.store.set(key, value);
  }

  profile(tail: string): JsonObject | undefined {
    return this.getJson<JsonObject | undefined>(`profile:${tail}`, undefined);
  }

  saveProfile(profile: JsonObject): string {
    const phone = String(profile.phone || profile.template?.tel || '');
    if (!/^1\d{10}$/.test(phone)) throw new Error(`手机号不合法: ${JSON.stringify(phone)}`);
    profile.phone = phone;
    const tail = phone.slice(-4);
    this.setJson(`profile:${tail}`, profile);
    const index = this.getJson<string[]>('profile-index', []);
    if (!index.includes(tail)) index.push(tail);
    this.setJson('profile-index', index);
    return tail;
  }

  profileTails(): string[] {
    const index = new Set(this.getJson<string[]>('profile-index', []));
    for (const tail of ['0000', 'default']) {
      if (this.store.get(`profile:${tail}`)) index.add(tail);
    }
    return Array.from(index).sort();
  }

  mint(tail: string): JsonObject {
    return this.getJson<JsonObject>(`mint:${tail}`, {});
  }

  saveMint(tail: string, state: JsonObject): void {
    this.setJson(`mint:${tail}`, state);
  }

  jwt(tail: string): JsonObject | undefined {
    return this.getJson<JsonObject | undefined>(`jwt:${tail}`, undefined);
  }

  saveJwt(tail: string, state: JsonObject): void {
    this.setJson(`jwt:${tail}`, state);
  }

  seedState(tail: string): JsonObject {
    return this.getJson<JsonObject>(`seed-state:${tail}`, {});
  }

  saveSeedState(tail: string, state: JsonObject): void {
    this.setJson(`seed-state:${tail}`, state);
  }

  flowState(tail: string): JsonObject {
    return this.getJson<JsonObject>(`flow-state:${tail}`, {
      fail: 0,
      pushes: {},
      daily: [],
    });
  }

  saveFlowState(tail: string, state: JsonObject): void {
    this.setJson(`flow-state:${tail}`, state);
  }
}

export function tailFromPhone(phone: string, fallback = '0000'): string {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.slice(-4) || fallback;
}

export function phoneTail4(value: string): string {
  return tailFromPhone(value, 'default');
}
