import { ConfigRepository } from '../core/config';
import type { Logger } from '../core/logger';
import { StateRepository } from '../core/state';
import type { Runtime } from '../core/types';
import { JwtCache } from './cmcc';
import { SessionService } from './session';

export interface ServiceContext {
  runtime: Runtime;
  logger: Logger;
  store: StateRepository;
  configs: ConfigRepository;
  session: SessionService;
  jwt: JwtCache;
  loginDead: { message: string };
}

export function createContext(runtime: Runtime, logger: Logger): ServiceContext {
  const store = new StateRepository(runtime.store);
  const configs = new ConfigRepository(runtime.store);
  const session = new SessionService(runtime, logger.child('cmcc_session'), store);
  const jwt = new JwtCache(runtime, logger.child('cmcc_sign'), store);
  return { runtime, logger, store, configs, session, jwt, loginDead: { message: '' } };
}
