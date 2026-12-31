import { decodeUtf8 } from '../core/crypto';
import { errorMessage } from '../core/errors';
import { getRuntimeVersion } from '../core/logger';
import { scriptVariables } from '../core/url';
import type {
  HeadersMap,
  PersistentStore,
  Runtime,
  Transport,
  TransportRequest,
  TransportResponse,
} from '../core/types';

const PREF_PREFIX = 'cmcc-auto-checkin.v1.';

class QxPersistentStore implements PersistentStore {
  get(key: string): string | undefined {
    return $prefs.valueForKey(PREF_PREFIX + key) ?? undefined;
  }

  set(key: string, value: string): void {
    const ok = $prefs.setValueForKey(value, PREF_PREFIX + key);
    if (ok === false) throw new Error('Quantumult X 持久化失败');
  }

  remove(key: string): void {
    if ($prefs.removeValueForKey(PREF_PREFIX + key) === false && this.get(key) !== undefined) {
      throw new Error('Quantumult X 删除数据失败');
    }
  }
}

function normalizeHeaders(raw: Record<string, unknown> | undefined): HeadersMap {
  const headers: HeadersMap = Object.create(null);
  if (!raw || typeof raw !== 'object') return headers;
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (Array.isArray(value)) headers[key] = value.map(String);
    else if (value !== undefined && value !== null) headers[key] = String(value);
  }
  return headers;
}

class QxTransport implements Transport {
  request(request: TransportRequest): Promise<TransportResponse> {
    const opts: NonNullable<QxTaskRequest['opts']> = {
      redirection: false,
      'skip-cert-verify': false,
      'auto-cookie': false,
    };
    if (request.policy) opts.policy = request.policy;
    const payload: QxTaskRequest = {
      url: request.url,
      method: request.method,
      headers: request.headers,
      opts,
    };
    if (request.body !== undefined) payload.body = request.body;
    return $task.fetch(payload).then(
      (response) => ({
        statusCode: Number(response.statusCode || 0),
        headers: normalizeHeaders(response.headers),
        body: response.body || (response.bodyBytes ? decodeUtf8(new Uint8Array(response.bodyBytes)) : ''),
      }),
      (reason: unknown) => {
        const detail =
          reason && typeof reason === 'object' && 'error' in reason
            ? errorMessage(reason.error)
            : errorMessage(reason);
        throw new Error(detail || 'Quantumult X 网络请求失败');
      },
    );
  }
}

function environmentVariables(environment: QxEnvironment): Record<string, string> {
  const sourcePath = String(environment.sourcePath || '');
  const hashAt = sourcePath.indexOf('#');
  const variables = scriptVariables(hashAt >= 0 ? sourcePath.slice(hashAt + 1) : '');
  if (environment.variables && typeof environment.variables === 'object') {
    for (const [key, value] of Object.entries(environment.variables)) {
      if (typeof value === 'string' && value.trim()) variables[key] = value;
    }
  }
  return variables;
}

export function createQxRuntime(): Runtime {
  const environment =
    typeof $environment !== 'undefined' && $environment ? $environment : {};
  return {
    kind: 'qx',
    version: getRuntimeVersion(),
    store: new QxPersistentStore(),
    transport: new QxTransport(),
    environment: {
      executor: environment.executor,
      version: environment.version,
      sourcePath: environment.sourcePath,
      variables: environmentVariables(environment),
    },
    sleep(ms: number): Promise<void> {
      return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
    },
    now(): number {
      return Date.now() / 1000;
    },
    log(message: string): void {
      console.log(String(message));
    },
    notify(title: string, subtitle: string, message: string): void {
      $notify(String(title), String(subtitle), String(message));
    },
  };
}
