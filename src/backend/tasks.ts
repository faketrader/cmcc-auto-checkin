import { UsageError, errorMessage, safeMessage } from '../core/errors';
import { validateSeckillTiming } from '../core/time';
import { isRecord, type OperationResult, type TaskResult } from '../core/types';
import type { ServiceContext } from '../services/context';
import { FeeService } from '../services/fee';
import { FlowService } from '../services/flow';
import { GoldService } from '../services/gold';
import { LiaoningService } from '../services/liaoning';
import { notify } from '../services/notifications';
import { RateService } from '../services/rate';
import { SeckillService } from '../services/seckill';
import { SeedService } from '../services/seed';
import { runSelfTests } from '../services/self-test';
import { SignService } from '../services/sign';
import { WedService } from '../services/wed';
import { refreshSession, taskConfig } from './accounts';
import { flag, notFound, numeric, onlyFields, option, requiredText, type Params } from './request';

const base = ['account', 'config', 'dryRun', 'dry_run'];
const sign = [...base, 'claim', 'noClaim', 'no_claim', 'tasks', 'games', 'wed', 'seed', 'gold',
  'delay', 'delaySeconds', 'delay_seconds'];
const timing = ['at', 'interval', 'lead', 'maxAttempts', 'max_attempts'];
const refresh = ['account', 'config', 'tail', 'phone', 'profile', 'har', 'har_json', 'log', 'timeout', 'force'];
const taskOptions = {
  sign, daily: sign,
  wed: [...base, 'seckill', 'force', ...timing],
  seckill: [...base, 'once', ...timing],
  rate: [...base, 'exchange', 'exchangeId', 'exchange_id'],
  seed: [...base, 'checkAuth', 'check_auth', 'noSign', 'no_sign', 'noClaim', 'no_claim'],
  gold: base, fee: base, liaoning: base,
  flow: [...base, 'force'], 'flow/refresh': [...base, 'force'],
  refresh, 'session/refresh': refresh, 'self-test': [],
};
type TaskName = keyof typeof taskOptions;

export function taskName(route: string, params: Params): TaskName {
  let name = route;
  if (route === 'run') {
    name = requiredText(option(params, 'task', 'action'), 'task');
    delete params.task;
    delete params.action;
  } else if (route.startsWith('run/')) {
    name = route.slice(4);
  }
  if (!isTaskName(name)) throw notFound();
  return name;
}

function isTaskName(value: string): value is TaskName {
  return Object.prototype.hasOwnProperty.call(taskOptions, value);
}

function timingOptions(params: Params, defaultAttempts: number) {
  const options = {
    at: params.at === undefined ? undefined : requiredText(params.at, 'at'),
    lead: numeric(params.lead, 'lead', 0.4),
    interval: numeric(params.interval, 'interval', 0.35),
    maxAttempts: numeric(option(params, 'maxAttempts', 'max_attempts'), 'max_attempts', defaultAttempts),
  };
  validateSeckillTiming(options);
  return options;
}

function exchangeOption(value: unknown): string | null {
  if (value === undefined || value === null || value === false || value === 'false') return null;
  if (value === true || value === 'true') return 'auto';
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return requiredText(value, 'exchange');
}

type TaskOutcome = OperationResult<unknown> & { account?: string };

async function execute(ctx: ServiceContext, task: TaskName, params: Params): Promise<TaskOutcome> {
  onlyFields(params, taskOptions[task]);
  if (task === 'self-test') {
    const { summary, total } = await runSelfTests(ctx.runtime);
    return { rc: 0, summary, lines: [summary], data: { version: ctx.runtime.version, total } };
  }
  if (task === 'refresh' || task === 'session/refresh') return refreshSession(ctx, params);

  const dryRun = flag(option(params, 'dryRun', 'dry_run'), 'dry_run');
  const cfg = taskConfig(ctx, params);
  if (['sign', 'daily', 'wed', 'seckill', 'gold', 'rate'].includes(task)) {
    const problem = cfg.validate();
    if (problem) throw new UsageError(problem);
  }
  let result: OperationResult<unknown>;
  switch (task) {
    case 'sign':
    case 'daily': {
      const daily = task === 'daily';
      const noClaim = option(params, 'noClaim', 'no_claim');
      if (noClaim !== undefined && params.claim !== undefined) throw new UsageError('请只指定一种领奖开关');
      const delaySeconds = numeric(option(params, 'delay', 'delaySeconds', 'delay_seconds'), 'delay', 0);
      if (delaySeconds * 1000 > 0x7fffffff) throw new UsageError('delay 超出定时器范围');
      result = await new SignService(ctx).run(cfg, {
        dryRun, delaySeconds,
        claim: noClaim === undefined ? flag(params.claim, 'claim', true) : !flag(noClaim, 'no_claim'),
        tasks: flag(params.tasks, 'tasks', daily),
        games: flag(params.games, 'games', daily),
        wed: flag(params.wed, 'wed', daily),
        seed: flag(params.seed, 'seed', daily),
        gold: flag(params.gold, 'gold', daily),
      });
      break;
    }
    case 'wed': {
      const service = new WedService(ctx);
      const seckill = flag(params.seckill, 'seckill');
      if (!seckill && [...timing, 'force'].some((key) => params[key] !== undefined)) {
        throw new UsageError('周三场次参数需要同时指定 seckill=true');
      }
      const options = seckill ? {
        ...timingOptions(params, 120), dryRun, force: flag(params.force, 'force'),
      } : undefined;
      try {
        result = options ? await service.runSeckill(cfg, options) : await service.run(cfg, dryRun);
        if (!dryRun) await notify(ctx, cfg, seckill ? '周三充值日秒杀' : '周三充值日拼图',
          `${result.summary}\n手机尾号 ${cfg.tail()}`);
      } catch (error) {
        if (!dryRun && !(error instanceof UsageError)) {
          await notify(ctx, cfg, '周三充值日异常', `${errorMessage(error)}\n手机尾号 ${cfg.tail()}`);
        }
        throw error;
      }
      break;
    }
    case 'seckill':
      result = await new SeckillService(ctx).run(cfg, {
        ...timingOptions(params, 6), dryRun, once: flag(params.once, 'once'),
      });
      break;
    case 'rate':
      result = await new RateService(ctx).run(cfg, {
        dryRun, exchangeId: exchangeOption(option(params, 'exchange', 'exchangeId', 'exchange_id')),
      });
      break;
    case 'seed': {
      const service = new SeedService(ctx);
      const checkAuth = flag(option(params, 'checkAuth', 'check_auth'), 'check_auth');
      result = checkAuth ? await service.checkAuth(cfg) : await service.run(cfg, {
        dryRun,
        noSign: flag(option(params, 'noSign', 'no_sign'), 'no_sign'),
        noClaim: flag(option(params, 'noClaim', 'no_claim'), 'no_claim'),
      });
      break;
    }
    case 'gold': result = await new GoldService(ctx).run(cfg, { dryRun }); break;
    case 'fee': result = await new FeeService(ctx).run(cfg, { dryRun }); break;
    case 'flow':
    case 'flow/refresh':
      result = await new FlowService(ctx).run(cfg, { dryRun, force: flag(params.force, 'force') });
      break;
    case 'liaoning': result = await new LiaoningService(ctx).run(cfg, { dryRun }); break;
  }
  return { ...result, account: cfg.account };
}

const CREDENTIAL_FIELD = /^(?:[\w-]*token|jwt|xk|xs|x-sign|uid|jsessionid|ticketid|ticket|cookie|set-cookie|authorization|session_template|bark_url|serverchan_sendkey|fee_session_cookie|coc3_ticket|phone|tel|secret)$/i;

function publicData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicData);
  if (!isRecord(value)) return typeof value === 'string' ? safeMessage(value) : value;
  const output: Params = Object.create(null);
  for (const [key, field] of Object.entries(value)) {
    if (!CREDENTIAL_FIELD.test(key)) output[key] = publicData(field);
  }
  return output;
}

export async function dispatch(ctx: ServiceContext, task: TaskName, params: Params): Promise<TaskResult> {
  const started = Date.now();
  const result = await execute(ctx, task, params);
  const duration = Date.now() - started;
  return {
    ok: result.rc === 0, rc: result.rc, task, account: result.account,
    summary: safeMessage(result.summary), lines: result.lines.map(safeMessage),
    data: publicData(result.data ?? null), logs: ctx.logger.snapshot(),
    duration_ms: duration, durationMs: duration,
  };
}
