/// <reference path="../qx-globals.d.ts" />
import { handleBackendRequest, responseJson, type BackendResponse } from './app';
import { createQxRuntime } from './qx-runtime';

async function main(): Promise<void> {
  let response: BackendResponse;
  try {
    response = await handleBackendRequest(createQxRuntime(), $request);
  } catch {
    response = responseJson(500, {
      ok: false,
      error: { code: 'BOOTSTRAP_ERROR', message: 'Quantumult X 环境初始化失败，请检查脚本配置' },
    });
  }
  $done({ status: response.statusLine, headers: response.headers, body: response.body });
}

void main();
