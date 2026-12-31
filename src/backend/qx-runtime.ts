import { errorMessage } from '../core/errors';
import { getRuntimeVersion } from '../core/logger';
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
    return $prefs.valueForKey(PREF_PREFIX + key);
  }

  set(key: string, value: string): void {
    const ok = $prefs.setValueForKey(value, PREF_PREFIX + key);
    if (ok === false) throw new Error(`Quantumult X 持久化失败: ${key}`);
  }

  remove(key: string): void {
    $prefs.removeValueForKey(PREF_PREFIX + key);
  }
}

function normalizeHeaders(raw: Record<string, any> | undefined): HeadersMap {
  const headers: HeadersMap = {};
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
        body: response.body === undefined || response.body === null ? '' : String(response.body),
      }),
      (reason: unknown) => {
        const detail =
          reason && typeof reason === 'object' && 'error' in reason
            ? String((reason as { error?: unknown }).error)
            : errorMessage(reason);
        throw new Error(detail || 'Quantumult X 网络请求失败');
      },
    );
  }
}

function environmentVariables(environment: QxEnvironment): Record<string, string> {
  const variables: Record<string, string> = {};
  const sourcePath = String(environment.sourcePath || '');
  const hashAt = sourcePath.indexOf('#');
  if (hashAt >= 0) {
    for (const pair of sourcePath.slice(hashAt + 1).split('&')) {
      const equals = pair.indexOf('=');
      if (equals <= 0) continue;
      const decode = (value: string): string => {
        try {
          return decodeURIComponent(value);
        } catch {
          return value;
        }
      };
      variables[decode(pair.slice(0, equals))] = decode(pair.slice(equals + 1));
    }
  }
  if (environment.variables && typeof environment.variables === 'object') {
    for (const key of Object.keys(environment.variables)) {
      variables[key] = String(environment.variables[key]);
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

export function currentQxRequest(): QxRequest {
  return $request;
}
