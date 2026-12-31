import { AppError, UsageError } from './errors';
import { isRecord, type JsonObject, type PersistentStore } from './types';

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

export function ambiguousPhone(): AppError {
  return new AppError('多个号码的尾号相同，请指定账号名或完整手机号', 'AMBIGUOUS_PHONE', 409);
}

function invalidIndex(): AppError {
  return new AppError('账号索引异常，已停止读取该尾号的缓存', 'INVALID_PHONE_INDEX');
}

function parseValue(text: string | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readValue(store: PersistentStore, key: string): unknown {
  return parseValue(store.get(key));
}

function savedPhone(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const number = value.phone || (isRecord(value.template) && value.template.tel);
  return isPhone(number) ? number : undefined;
}

// The first number keeps the original Python filenames and QX keys. Further
// numbers sharing its suffix receive stable slots, e.g. 1234_a2, 1234_a3.
function slotName(tail: string, index: number): string {
  return index === 0 ? tail : `${tail}_a${index + 1}`;
}

export class StateRepository {
  private phone = '';
  private slot = '';

  constructor(readonly store: PersistentStore) {}

  bindPhone(phone: string): void {
    if (phone && !isPhone(phone)) throw new UsageError('手机号格式不正确');
    if (this.phone === phone) return;
    this.phone = phone;
    this.slot = '';
  }

  phonesForTail(tail: string): string[] {
    const key = `phone-index:${tail}`;
    const text = this.store.get(key);
    if (text !== undefined) {
      const index = parseValue(text);
      if (!Array.isArray(index) || !index.every((n) => isPhone(n) && n.endsWith(tail)) ||
          !index.length || new Set(index).size !== index.length) {
        throw invalidIndex();
      }
      return index;
    }
    // Multiple slots cannot predate the ownership index. Never assign a new
    // owner to an orphaned slot after a partial migration or state restore.
    if (this.profileSlots().some((slot) => slot.startsWith(tail + '_a')) ||
        ['jwt', 'mint', 'flow-state', 'seed-state'].some(prefix =>
          this.store.get(`${prefix}:${tail}_a2`) !== undefined)) throw invalidIndex();

    // Existing releases recorded the full number in profiles and JWTs only.
    const owners = new Set<string>();
    for (const prefix of ['profile', 'jwt', 'mint']) {
      const number = savedPhone(readValue(this.store, `${prefix}:${tail}`));
      if (number && !number.endsWith(tail)) throw ambiguousPhone();
      if (number) owners.add(number);
    }
    if (owners.size > 1) throw ambiguousPhone();
    return Array.from(owners);
  }

  // Explicit allocation is needed when the CLI registers a per-phone job.
  slotForPhone(phone: string): string {
    if (!isPhone(phone)) throw new UsageError('手机号格式不正确');
    this.bindPhone(phone);
    return this.resolveSlot(true);
  }

  private resolveSlot(write: boolean): string {
    if (this.slot) return this.slot;
    const tail = this.phone.slice(-4);
    const indexKey = `phone-index:${tail}`;
    const resolve = () => {
      const owners = this.phonesForTail(tail);
      // A later profile/JWT write must not associate an anonymous legacy cookie
      // with whichever phone happens to register first.
      if (write && !owners.length) {
        const key = `mint:${tail}`;
        const legacy = readValue(this.store, key);
        if (isRecord(legacy) && legacy.cookie && !legacy.phone) {
          this.store.set(key, JSON.stringify({ ...legacy, cookie: '' }));
        }
      }
      let index = owners.indexOf(this.phone);
      if (index === -1) index = owners.push(this.phone) - 1;
      const slot = slotName(tail, index);
      const stored = savedPhone(readValue(this.store, `profile:${slot}`));
      if (stored && stored !== this.phone) throw invalidIndex();
      if (write) {
        const serialized = JSON.stringify(owners);
        if (this.store.get(indexKey) !== serialized) this.store.set(indexKey, serialized);
        this.slot = slot;
      }
      return slot;
    };
    return write && this.store.withLock ? this.store.withLock(indexKey, resolve) : resolve();
  }

  private scopedKey(key: string, write: boolean): string {
    const [prefix, tail, stamp] = key.split(':');
    if (!prefix || !tail || !/^(profile|jwt|mint|seed-state|flow-state|flow-latest|flow-snapshot|flow-snapshot-index)$/.test(prefix)) return key;
    if (!this.phone) {
      if (this.phonesForTail(tail).length > 1) throw ambiguousPhone();
      return key;
    }
    if (tail !== this.phone.slice(-4)) throw new UsageError('手机号与缓存尾号不匹配');
    const slot = this.resolveSlot(write);
    return `${prefix}:${slot}${stamp === undefined ? '' : ':' + stamp}`;
  }

  getJson<T = JsonObject>(key: string, fallback: T): T {
    const value = readValue(this.store, this.scopedKey(key, false));
    if (Array.isArray(fallback)) {
      if (!Array.isArray(value)) return fallback;
      if (key.startsWith('flow-snapshot-index:')) {
        return value.filter((stamp) => Number.isSafeInteger(stamp) && stamp > 0) as T;
      }
    } else if (!isRecord(value)) return fallback;
    return value as T;
  }

  setJson(key: string, value: unknown): void {
    this.store.set(this.scopedKey(key, true), JSON.stringify(value));
  }

  remove(key: string): void {
    this.store.remove(this.scopedKey(key, false));
  }

  profile(tail: string): JsonObject | undefined {
    const profile = this.getJson<JsonObject | undefined>(`profile:${tail}`, undefined);
    return !this.phone || savedPhone(profile) === this.phone ? profile : undefined;
  }

  saveProfile(profile: JsonObject): string {
    const phone = savedPhone(profile);
    if (!phone) throw new UsageError('会话模板缺少合法手机号');
    this.bindPhone(phone);
    const tail = phone.slice(-4);
    const key = this.scopedKey(`profile:${tail}`, true);
    this.store.set(key, JSON.stringify({ ...profile, phone }));
    const slots = this.profileSlots();
    if (!slots.includes(this.slot)) this.store.set('profile-index', JSON.stringify([...slots, this.slot]));
    return tail;
  }

  private profileSlots(): string[] {
    const value = readValue(this.store, 'profile-index');
    if (!Array.isArray(value)) return [];
    return value.filter((slot) => typeof slot === 'string' && /^\d{4}(?:_a\d+)?$/.test(slot));
  }

  profiles(hint = ''): JsonObject[] {
    const tail = hint.slice(-4);
    const slots = new Set(this.profileSlots());
    if (tail) {
      slots.add(tail);
      this.phonesForTail(tail).forEach((_, i) => slots.add(slotName(tail, i)));
    }
    const matches: JsonObject[] = [];
    for (const slot of slots) {
      if (tail && slot.slice(0, 4) !== tail) continue;
      const profile = readValue(this.store, `profile:${slot}`);
      const phone = savedPhone(profile);
      if (isRecord(profile) && phone && phone.endsWith(hint)) matches.push(profile);
    }
    return matches;
  }

  mint(tail: string): JsonObject {
    const state = this.getJson<JsonObject>(`mint:${tail}`, {});
    if (!this.phone) return state;
    if (state.phone && state.phone !== this.phone) return {};
    // A legacy cookie without any trustworthy association cannot be reused.
    if (!state.phone && state.cookie && !this.phonesForTail(tail).includes(this.phone)) {
      return { ...state, cookie: '' };
    }
    return state;
  }

  saveMint(tail: string, state: JsonObject): void {
    this.setJson(`mint:${tail}`, { ...state, phone: this.phone || state.phone });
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
    return this.getJson<JsonObject>(`flow-state:${tail}`, { fail: 0, pushes: {}, daily: [] });
  }

  saveFlowState(tail: string, state: JsonObject): void {
    this.setJson(`flow-state:${tail}`, state);
  }
}
