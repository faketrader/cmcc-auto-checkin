import { getRuntimeVersion, Logger } from '../src/core/logger';
import { MemoryStore } from '../src/core/state';
import type {
  RuntimeEnvironment,
  Runtime,
  TransportRequest,
  TransportResponse,
} from '../src/core/types';
import { createContext, type ServiceContext } from '../src/services/context';

export type TransportHandler = (
  request: TransportRequest,
) => TransportResponse | Promise<TransportResponse>;

export class MockRuntime implements Runtime {
  readonly kind = 'test' as const;
  readonly version: string;
  readonly store: MemoryStore;
  readonly transport: {
    calls: TransportRequest[];
    request(request: TransportRequest): Promise<TransportResponse>;
  };
  readonly environment: RuntimeEnvironment = {
    executor: 'test',
    version: 'test',
    variables: {},
  };
  readonly logs: string[] = [];
  readonly notifications: Array<[string, string, string]> = [];
  currentNow: number;
  autoAdvanceSleep: boolean;

  constructor(
    handler: TransportHandler,
    options: {
      version?: string;
      now?: number;
      store?: MemoryStore;
      autoAdvanceSleep?: boolean;
    } = {},
  ) {
    this.version = options.version || getRuntimeVersion();
    this.store = options.store || new MemoryStore();
    this.currentNow = options.now ?? 1798694400;
    this.autoAdvanceSleep = Boolean(options.autoAdvanceSleep);
    const calls: TransportRequest[] = [];
    this.transport = {
      calls,
      async request(request: TransportRequest): Promise<TransportResponse> {
        const recorded = {
          ...request,
          headers: { ...request.headers },
        };
        calls.push(recorded);
        return await handler(request);
      },
    };
  }

  async sleep(ms: number): Promise<void> {
    if (this.autoAdvanceSleep) this.currentNow += ms / 1000;
  }

  now(): number {
    return this.currentNow;
  }

  log(message: string): void {
    this.logs.push(message);
  }

  notify(title: string, subtitle: string, message: string): void {
    this.notifications.push([title, subtitle, message]);
  }
}

export function createTestContext(runtime: MockRuntime, name = 'test'): {
  ctx: ServiceContext;
  logger: Logger;
} {
  const logger = new Logger(runtime, name);
  return { ctx: createContext(runtime, logger), logger };
}

export function response(
  statusCode: number,
  body: unknown = '',
  headers: Record<string, string | string[]> = {},
): TransportResponse {
  return {
    statusCode,
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

export function header(request: TransportRequest, name: string): string {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(request.headers)) {
    if (key.toLowerCase() === wanted) return request.headers[key] || '';
  }
  return '';
}
