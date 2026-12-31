/// <reference path="../qx-globals.d.ts" />
import { handleBackendRequest, responseJson } from './app';
import { createQxRuntime, currentQxRequest } from './qx-runtime';

async function main(): Promise<void> {
  try {
    const runtime = createQxRuntime();
    const request = currentQxRequest();
    const response = await handleBackendRequest(runtime, {
      method: request.method,
      url: request.url,
      path: request.path,
      headers: request.headers || {},
      body: request.body,
    });
    $done({
      status: response.statusLine,
      headers: response.headers,
      body: response.body,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const response = responseJson(500, {
      ok: false,
      error: { code: 'BOOTSTRAP_ERROR', message: detail },
    });
    $done({
      status: response.statusLine,
      headers: response.headers,
      body: response.body,
    });
  }
}

void main();
