import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { accountFromConfig, CheckinConfig } from '../core/config';
import { errorMessage, UsageError } from '../core/errors';
import { getRuntimeVersion, Logger } from '../core/logger';
import { isPhone, MemoryStore } from '../core/state';
import { createContext, type ServiceContext } from '../services/context';
import { FeeService } from '../services/fee';
import { FlowService } from '../services/flow';
import { GoldService } from '../services/gold';
import { LiaoningService } from '../services/liaoning';
import { notify } from '../services/notifications';
import type { SessionProfile } from '../services/profile';
import { RateService } from '../services/rate';
import { SeckillService } from '../services/seckill';
import { SeedService } from '../services/seed';
import { runSelfTests } from '../services/self-test';
import { DEAD_CODES } from '../services/session';
import { SignService } from '../services/sign';
import { WedService } from '../services/wed';
import { parseCliArgs, type CliArgs } from './args';
import { readConfig, writeConfigToken } from './config-file';
import { installLaunchd } from './launchd';
import { createNodeRuntime } from './node-runtime';

function printHelp(): void {
  console.log(`中国移动自动签到 TypeScript CLI ${getRuntimeVersion()}

用法（各业务命令可用 --config 指定配置文件）
  cli sign|daily [--config config.json] [--dry-run] [--claim|--no-claim] [--tasks] [--games] [--seed] [--wed] [--gold] [--delay 600]
  cli wed [--dry-run] [--delay N] [--seckill] [--at HH:MM:SS] [--force] [--lead 0.4] [--interval 0.35] [--max-attempts 120]
  cli rate [--dry-run] [--exchange [PRIZE_ID]]
  cli seed [--dry-run] [--no-sign] [--no-claim] [--check-auth]
  cli gold [--dry-run]
  cli seckill [--dry-run] [--once] [--at HH:MM:SS] [--lead 0.4] [--interval 0.35] [--max-attempts 6]
  cli fee [--dry-run]
  cli flow [--dry-run] [--force] [--self-test] [--install-launchd]
  cli liaoning [--dry-run]
  cli session --har FILE | --refresh | --show | --print-template | --self-test
    [--phone PHONE_OR_TAIL] [--config config.json] [--force] [--timeout 25]
  cli self-test`);
}

async function runSession({ flags, timeout }: CliArgs, ctx: ServiceContext): Promise<number> {
  const { session, logger } = ctx;
  if (flags['self-test']) {
    console.log(session.selfTest(new MemoryStore()));
    return 0;
  }

  const refreshing = !flags['print-template'] && (!flags.show || flags.refresh);
  const target = refreshing && flags.config ? readConfig(flags.config) : undefined;
  if (target && !isPhone(target.phone)) throw new UsageError('回写需要配置文件中的合法手机号');
  if (target?.phone && flags.phone && !target.phone.endsWith(flags.phone)) {
    throw new UsageError('指定手机号与回写配置不一致');
  }
  const phone = target?.phone || flags.phone;
  let profile: SessionProfile;
  if (flags.har) {
    profile = session.loadProfileFromHar(fs.readFileSync(flags.har, 'utf8'), phone);
    const tail = session.saveProfile(profile);
    logger.info(`HAR 导入成功，已保存手机尾号 ${tail} 的会话模板`);
  } else if (flags.refresh || flags.show || flags['print-template']) {
    profile = session.loadProfile(phone);
  } else {
    throw new UsageError('需要 --har <抓包.har> / --refresh / --show / --print-template');
  }
  if (flags.show && !flags.refresh) {
    console.log(session.describe(profile));
    return 0;
  }
  if (flags['print-template']) {
    console.log(JSON.stringify(profile.template, null, 2));
    return 0;
  }
  const result = await session.refresh(profile, { timeout, force: flags.force });
  if (result.ok) {
    if (flags.config) {
      try {
        writeConfigToken(flags.config, profile.phone, result.cookie);
      } catch (error) {
        logger.error(`会话续期成功，回写配置失败: ${errorMessage(error)}`);
        return 1;
      }
      logger.info(`已回写 ${path.resolve(flags.config)} 的 app_token`);
    }
    logger.info(`现签成功：${result.province || ''} ${result.city || ''}，${session.describe(profile)}`);
    return 0;
  }
  const hint = result.dead && result.retCode ? DEAD_CODES[result.retCode] : undefined;
  logger.error(hint ? `${result.reason}。\n${hint.join('，')}` : result.reason);
  return 1;
}

const failureTitles = new Map([
  ['sign', '移动签到异常'],
  ['daily', '移动签到异常'],
  ['wed', '周三充值日异常'],
  ['rate', '移动评价有礼异常'],
]);

async function runTask(args: CliArgs, cfg: CheckinConfig, ctx: ServiceContext): Promise<number> {
  const { command, flags, dryRun, seckillTiming } = args;
  if (['sign', 'daily', 'wed', 'rate', 'gold', 'seckill'].includes(command)) {
    const problem = cfg.validate();
    if (problem) throw new UsageError(problem);
  }
  if (args.delay > 0) {
    const wait = Math.random() * args.delay;
    ctx.logger.info(`随机延迟 ${Math.round(wait)} 秒后开始...`);
    await ctx.runtime.sleep(wait * 1000);
  }
  switch (command) {
    case 'sign':
    case 'daily': {
      const daily = command === 'daily';
      return (await new SignService(ctx).run(cfg, {
        dryRun,
        claim: args.claim,
        tasks: daily || flags.tasks,
        games: daily || flags.games,
        wed: daily || flags.wed,
        seed: daily || flags.seed,
        gold: daily || flags.gold,
      })).rc;
    }
    case 'wed': {
      const service = new WedService(ctx);
      const result = flags.seckill
        ? await service.runSeckill(cfg, { ...seckillTiming, dryRun, force: flags.force })
        : await service.run(cfg, dryRun);
      if (!dryRun) {
        const title = flags.seckill ? '周三充值日秒杀' : '周三充值日拼图';
        await notify(ctx, cfg, title, `${result.summary}\n手机尾号 ${cfg.tail()}`);
      }
      return result.rc;
    }
    case 'rate':
      return (await new RateService(ctx).run(cfg, { dryRun, exchangeId: flags.exchange ?? null })).rc;
    case 'seed': {
      const service = new SeedService(ctx);
      const result = flags['check-auth']
        ? await service.checkAuth(cfg)
        : await service.run(cfg, { dryRun, noSign: flags['no-sign'], noClaim: flags['no-claim'] });
      return result.rc;
    }
    case 'gold':
      return (await new GoldService(ctx).run(cfg, { dryRun })).rc;
    case 'seckill':
      return (await new SeckillService(ctx).run(cfg, { ...seckillTiming, dryRun, once: flags.once })).rc;
    case 'fee':
      return (await new FeeService(ctx).run(cfg, { dryRun })).rc;
    case 'flow':
      return (await new FlowService(ctx).run(cfg, { dryRun, force: flags.force })).rc;
    case 'liaoning':
      return (await new LiaoningService(ctx).run(cfg, { dryRun })).rc;
    default:
      throw new UsageError(`命令不支持执行任务: ${command}`);
  }
}

const envCommands = new Set(['sign', 'daily', 'wed', 'rate', 'gold', 'seckill', 'fee']);

async function main(): Promise<number> {
  const args = parseCliArgs(process.argv.slice(2));
  const { command, flags } = args;
  if (command === 'version' || flags.version) {
    console.log(getRuntimeVersion());
    return 0;
  }
  if (command === 'help' || flags.help) {
    printHelp();
    return 0;
  }
  const runtime = createNodeRuntime();
  const logger = new Logger(runtime, 'cli');
  const ctx = createContext(runtime, logger);
  if (command === 'session') return runSession(args, ctx);
  if (command === 'self-test' || (command === 'flow' && flags['self-test'])) {
    const result = await runSelfTests(runtime);
    console.log(result.summary);
    return 0;
  }
  const configPath = flags.config || (command === 'seed' || command === 'liaoning'
    ? path.join(runtime.fileStore.rootDirectory(), 'config.json')
    : 'config.json');
  if (command === 'flow' && flags['install-launchd']) return installLaunchd(runtime, ctx, configPath);

  const raw = readConfig(configPath, !flags.config && envCommands.has(command));
  const cfg = new CheckinConfig(raw, { account: accountFromConfig(raw), env: process.env, configPath });
  if (raw.phone && cfg.phone && raw.phone !== cfg.phone) {
    const inherited = (cfg.app_token && cfg.app_token === raw.app_token) ||
      (cfg.coc3_ticket && cfg.coc3_ticket === raw.coc3_ticket) ||
      (cfg.fee_session_cookie && cfg.fee_session_cookie === raw.fee_session_cookie) ||
      cfg.jwt || (cfg.session_template.tel && String(cfg.session_template.tel) !== cfg.phone);
    if (inherited) throw new UsageError('环境变量手机号与配置文件不一致，已停止使用原账号凭证');
  }
  ctx.store.bindPhone(cfg.phone);
  try {
    return await runTask(args, cfg, ctx);
  } catch (error) {
    const message = errorMessage(error);
    logger.error(`执行失败: ${message}`);
    const title = failureTitles.get(command);
    if (title && !args.dryRun && !(error instanceof UsageError)) {
      await notify(ctx, cfg, title, `${message}\n手机尾号 ${cfg.tail()}`);
    }
    return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`错误: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
