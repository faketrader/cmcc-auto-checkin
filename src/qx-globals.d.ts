interface QxRequest {
  url?: string;
  path?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  bodyBytes?: ArrayBuffer;
}

interface QxResponse {
  statusCode?: number;
  headers?: Record<string, string | string[]>;
  body?: string;
  bodyBytes?: ArrayBuffer;
}

interface QxTaskRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  opts?: {
    redirection?: boolean;
    'skip-cert-verify'?: boolean;
    'auto-cookie'?: boolean;
    policy?: string;
  };
}

interface QxPrefs {
  valueForKey(key: string): string | undefined;
  setValueForKey(value: string, key: string): boolean;
  removeValueForKey(key: string): boolean;
}

interface QxEnvironment {
  sourcePath?: string;
  executor?: string;
  version?: string;
  variables?: Record<string, string>;
}

declare const $request: QxRequest;
declare const $task: { fetch(request: QxTaskRequest): Promise<QxResponse> };
declare const $prefs: QxPrefs;
declare const $notify: (title: string, subtitle: string, message: string) => void;
declare const $done: (response: { status: string; headers: Record<string, string>; body: string }) => void;
declare const $environment: QxEnvironment | undefined;
