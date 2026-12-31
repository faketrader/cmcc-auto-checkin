import type {
  TransportRequest,
  TransportResponse,
} from '../src/core/types';
import { parseQuery, parseUrl } from '../src/core/url';
import { header, MockRuntime, response, type TransportHandler } from './helpers';

/**
 * Simulates the SSO exchange and delegates business APIs to a test handler.
 */
export class MockCloud {
  private readonly sidToActUrl = new Map<string, string>();
  private sequence = 0;
  readonly exchanges: Array<{ sid: string; actUrl: string; tokenName: string }> = [];
  readonly businessRequests: TransportRequest[] = [];

  constructor(
    private readonly business: TransportHandler,
    private readonly expectedAppToken?: string,
  ) {}

  async handle(request: TransportRequest): Promise<TransportResponse> {
    const url = parseUrl(request.url);
    if (
      request.method === 'GET' &&
      url.hostname === 'wx.10086.cn' &&
      url.pathname === '/qwhdsso/login'
    ) {
      const query = parseQuery(url.search);
      const sid = `sid-${++this.sequence}`;
      this.sidToActUrl.set(sid, query.actUrl || '');
      return response(
        200,
        `<script>var loginPath = '/appTokenLogin?sid=${sid}';</script>`,
      );
    }
    if (
      request.method === 'POST' &&
      url.hostname === 'wx.10086.cn' &&
      url.pathname === '/qwhdsso/appTokenLogin'
    ) {
      const sid = parseQuery(url.search).sid || '';
      const actUrl = this.sidToActUrl.get(sid) || '';
      const body = JSON.parse(request.body || '{}');
      if (this.expectedAppToken !== undefined) {
        const activeToken = body.jwtToken ? '' : String(body.token || '');
        if (!body.jwtToken && activeToken !== this.expectedAppToken) {
          return response(200, { code: 'FAILED', msg: 'bad token' });
        }
      }
      return response(200, {
        code: 'SUCCESS',
        data: {
          jwt: 'cloud-jwt',
          url: `https://wx.10086.cn/session?sid=${sid}&act=${encodeURIComponent(actUrl)}`,
        },
      });
    }
    if (
      request.method === 'GET' &&
      url.hostname === 'wx.10086.cn' &&
      url.pathname === '/session'
    ) {
      const sid = parseQuery(url.search).sid || '';
      const actUrl = this.sidToActUrl.get(sid) || '';
      const hlw = actUrl.includes('/hlwyxhdhub/');
      const tokenName = hlw ? 'HLWHD_SESSION_TOKEN' : 'QWHD_SESSION_TOKEN';
      const tokenValue = `${hlw ? 'hlw' : 'qwhd'}-session-token`;
      this.exchanges.push({ sid, actUrl, tokenName });
      return response(200, '', {
        'set-cookie': `${tokenName}=${tokenValue}; Path=/; Secure; HttpOnly`,
      });
    }
    this.businessRequests.push(request);
    return await this.business(request);
  }
}

export function createCloudRuntime(
  cloud: MockCloud,
  options: { now?: number; appToken?: string } = {},
): MockRuntime {
  const runtime = new MockRuntime((request) => cloud.handle(request), {
    now: options.now,
  });
  return runtime;
}

export function bearerCookie(request: TransportRequest): string {
  const value = header(request, 'cookie');
  if (!value) throw new Error(`missing Cookie header for ${request.url}`);
  return value;
}
