import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  accountFromConfig,
  runtimeConfig,
} from '../core/config';
import { DEAD_CODES } from '../services/session';
import { errorMessage, UsageError } from '../core/errors';
import { getRuntimeVersion, Logger } from '../core/logger';
import { MemoryStore } from '../core/state';
import { createContext } from '../services/context';
import { FeeService } from '../services/fee';
import { FlowService } from '../services/flow';
import { GoldService } from '../services/gold';
import { LiaoningService } from '../services/liaoning';
import { RateService } from '../services/rate';
import { SeckillService } from '../services/seckill';
import { SeedService } from '../services/seed';
import { runSelfTests } from '../services/self-test';
import { SignService } from '../services/sign';
import { WedService } from '../services/wed';
import { notify } from '../services/cmcc';
import { createNodeRuntime } from './node-runtime';

interface ParsedArgs {
  command: string;
  flags: Record<string, string | true>;
  positionals: string[];
  claim?: boolean;
}

const BOOLEAN_FLAGS = new Set([
  'dry-run',
  'claim',
  'no-claim',
  'tasks',
  'games',
  'wed',
  'seed',
  'gold',
  'seckill',
  'once',
  'force',
  'no-sign',
  'check-auth',
  'self-test',
  'install-launchd',
  'refresh',
  'show',
  'print-template',
  'help',
  'version',
]);

const OPTIONAL_VALUE_FLAGS = new Set(['exchange']);
const VALUE_FLAGS = new Set([
  'config',
  'delay',
  'at',
  'lead',
  'interval',
  'max-attempts',
  'timeout',
  'har',
  'phone',
]);
const KNOWN_FLAGS = new Set([
  ...BOOLEAN_FLAGS,
  ...OPTIONAL_VALUE_FLAGS,
  ...VALUE_FLAGS,
]);
const COMMON_FLAGS = new Set(['help', 'version']);
const COMMAND_FLAGS: Record<string, Set<string>> = {
  sign: new Set(['config', 'dry-run', 'claim', 'no-claim', 'tasks', 'games', 'wed', 'seed', 'gold', 'delay']),
  daily: new Set(['config', 'dry-run', 'claim', 'no-claim', 'tasks', 'games', 'wed', 'seed', 'gold', 'delay']),
  wed: new Set([
    'config',
    'dry-run',
    'delay',
    'seckill',
    'at',
    'force',
    'lead',
    'interval',
    'max-attempts',
  ]),
  rate: new Set(['config', 'dry-run', 'exchange']),
  seed: new Set(['config', 'dry-run', 'no-sign', 'no-claim', 'check-auth']),
  gold: new Set(['config', 'dry-run']),
  seckill: new Set(['config', 'dry-run', 'once', 'at', 'interval', 'lead', 'max-attempts']),
  fee: new Set(['config']),
  flow: new Set(['config', 'dry-run', 'force', 'self-test', 'install-launchd']),
  liaoning: new Set(['config', 'dry-run']),
  session: new Set([
    'config',
    'self-test',
    'har',
    'refresh',
    'show',
    'print-template',
    'phone',
    'force',
    'timeout',
  ]),
  'self-test': new Set(),
  version: new Set(),
};

function parseArgs(argv: string[]): ParsedArgs {
  const args = [...argv];
  let command = '';
  if (args.length && !args[0]?.startsWith('-')) command = args.shift() as string;
  const flags: Record<string, string | true> = {};
  const positionals: string[] = [];
  let claim: boolean | undefined;
  while (args.length) {
    const token = args.shift() as string;
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (token === '-v') {
      flags.version = true;
      continue;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const without = token.slice(2);
    const equals = without.indexOf('=');
    const name = equals >= 0 ? without.slice(0, equals) : without;
    const inlineValue = equals >= 0 ? without.slice(equals + 1) : undefined;
    if (!KNOWN_FLAGS.has(name)) {
      throw new UsageError(`未知参数: --${name}`);
    }
    if (BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== undefined) throw new UsageError(`--${name} 不接受参数值`);
      flags[name] = true;
      if (name === 'claim') claim = true;
      if (name === 'no-claim') claim = false;
      continue;
    }
    if (OPTIONAL_VALUE_FLAGS.has(name)) {
      if (inlineValue !== undefined) {
        flags[name] = inlineValue === '' ? true : inlineValue;
        continue;
      }
      const next = args[0];
      if (next !== undefined && !next.startsWith('--')) {
        flags[name] = args.shift() as string;
      } else {
        flags[name] = true;
      }
      continue;
    }
    if (inlineValue !== undefined) {
      if (inlineValue === '') throw new UsageError(`--${name} 需要参数值`);
      flags[name] = inlineValue;
      continue;
    }
    const next = args.shift();
    if (next === undefined || next.startsWith('--')) {
      throw new UsageError(`--${name} 需要参数值`);
    }
    flags[name] = next;
  }
  if (positionals.length) throw new UsageError(`无法识别的参数: ${positionals.join(' ')}`);
  return { command, flags, positionals, claim };
}

function validateCommandArgs(args: ParsedArgs): void {
  const allowed = COMMAND_FLAGS[args.command];
  if (!allowed) throw new UsageError(`未知命令: ${args.command}`);
  for (const name of Object.keys(args.flags)) {
    if (!COMMON_FLAGS.has(name) && !allowed.has(name)) {
      throw new UsageError(`参数 --${name} 不适用于 ${args.command}`);
    }
  }
}

function flagString(args: ParsedArgs, name: string, fallback = ''): string {
  const value = args.flags[name];
  return typeof value === 'string' ? value : fallback;
}

function flagNumber(args: ParsedArgs, name: string, fallback: number): number {
  const value = args.flags[name];
  if (typeof value !== 'string') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new UsageError(`--${name} 需要数字: ${value}`);
  return parsed;
}

function hasFlag(args: ParsedArgs, name: string): boolean {
  return args.flags[name] === true || typeof args.flags[name] === 'string';
}

function readJsonFile(configPath: string, optional: boolean): Record<string, any> {
  const absolute = path.resolve(configPath);
  if (!fs.existsSync(absolute)) {
    if (optional) return {};
    throw new UsageError(`配置文件不存在: ${absolute}`);
  }
  const parsed = JSON.parse(fs.readFileSync(absolute, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UsageError('配置文件必须是 JSON 对象');
  }
  return parsed;
}

function writeConfigToken(configPath: string, phone: string, cookie: string): string {
  const absolute = path.resolve(configPath);
  if (!fs.existsSync(absolute)) return `未回写 app_token：配置文件不存在 ${absolute}`;
  try {
    const raw = readJsonFile(absolute, false);
    if (String(raw.phone || '') !== phone) {
      return `配置文件手机号与续期账号不一致，跳过回写 ${absolute}`;
    }
    raw.app_token = cookie;
    fs.writeFileSync(absolute, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
    return '';
  } catch (error) {
    return `回写 app_token 失败: ${errorMessage(error)}`;
  }
}

function printHelp(): void {
  console.log(`中国移动自动签到 TypeScript CLI ${getRuntimeVersion()}

用法:
  cli sign|daily [--config config.json] [--dry-run] [--claim|--no-claim] [--tasks] [--games] [--seed] [--wed] [--gold] [--delay 600]
  cli wed [--dry-run] [--delay N] [--seckill] [--at HH:MM:SS] [--force] [--lead 0.4] [--interval 0.35] [--max-attempts 120]
  cli rate [--dry-run] [--exchange [PRIZE_ID]]
  cli seed [--dry-run] [--no-sign] [--no-claim] [--check-auth]
  cli gold [--dry-run]
  cli seckill [--dry-run] [--once] [--at HH:MM:SS]
  cli fee
  cli flow [--dry-run] [--force] [--self-test] [--install-launchd]
  cli liaoning [--dry-run]
  cli session --har FILE | --refresh | --show | --print-template [--phone TAIL] [--force] [--timeout 25]
  cli self-test`);
}

async function runSession(
  args: ParsedArgs,
  runtime: ReturnType<typeof createNodeRuntime>,
  logger: Logger,
): Promise<number> {
  const ctx = createContext(runtime, logger);
  const configPath = flagString(args, 'config');
  if (hasFlag(args, 'self-test')) {
    const summary = ctx.session.selfTest(new MemoryStore());
    console.log(summary);
    return 0;
  }
  const har = flagString(args, 'har');
  let profile: Record<string, any> | undefined;
  if (har) {
    profile = ctx.session.loadProfileFromHar(fs.readFileSync(path.resolve(har), 'utf8'));
    const tail = ctx.session.saveProfile(profile);
    logger.info(
      `HAR 解析成功：手机尾号 ${tail}，模板 ${Object.keys(profile.template || {}).length} 字段，profile 已存 .cmcc_session_${tail}.json`,
    );
  } else if (
    hasFlag(args, 'refresh') ||
    hasFlag(args, 'show') ||
    hasFlag(args, 'print-template')
  ) {
    profile = ctx.session.loadProfile(flagString(args, 'phone'));
  } else {
    throw new UsageError('需要 --har <抓包.har> / --refresh / --show / --print-template');
  }
  if (hasFlag(args, 'show') && !hasFlag(args, 'refresh')) {
    console.log(ctx.session.describe(profile));
    return 0;
  }
  if (hasFlag(args, 'print-template')) {
    console.log(JSON.stringify(profile.template || {}, null, 2));
    return 0;
  }
  const result = await ctx.session.refresh(profile, {
    timeout: flagNumber(args, 'timeout', 25),
    force: hasFlag(args, 'force'),
    configPath,
  });
  if (result.ok) {
    if (configPath && result.cookie) {
      const problem = writeConfigToken(configPath, String(profile.phone || ''), String(result.cookie));
      if (problem) logger.warn(problem);
      else logger.info(`已回写 ${path.resolve(configPath)} 的 app_token`);
    }
    logger.info(
      `现签成功：${result.province || ''} ${result.city || ''}，${ctx.session.describe(profile)}`,
    );
    return 0;
  }
  if (result.dead) {
    const entry = DEAD_CODES[String(result.retCode)];
    logger.error(
      `会话不可用（${result.retCode} ${result.retDesc || ''}）：${
        entry ? `${entry[0]}，${entry[1]}` : '未知原因'
      }`,
    );
    return 1;
  }
  logger.error(
    `现签失败：${result.retCode || '-'} ${result.retDesc || result.reason || ''}`,
  );
  return 1;
}

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function installLaunchd(
  args: ParsedArgs,
  runtime: ReturnType<typeof createNodeRuntime>,
  logger: Logger,
): number {
  const configPath = path.resolve(flagString(args, 'config', 'config.json'));
  const raw = readJsonFile(configPath, false);
  const tail = String(raw.phone || '').slice(-4);
  if (!tail) throw new UsageError('config 缺少 phone');
  const home = os.homedir();
  const cloud = runtime.fileStore.iCloudDirectory();
  if (!fs.existsSync(cloud)) {
    logger.error(`找不到 ${cloud}：先在 iPhone 装 Scriptable 并打开一次，再重跑本命令`);
    return 3;
  }
  const cliPath = path.resolve(process.argv[1] || path.join(process.cwd(), 'dist/cli.js'));
  const widgetPath = path.join(path.dirname(cliPath), 'flow-widget.js');
  if (fs.existsSync(widgetPath)) {
    fs.copyFileSync(widgetPath, path.join(cloud, 'flow.js'));
  }
  const label = `com.cmcc.flow.${tail}`;
  const target = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  const cwd = path.dirname(configPath);
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>
    <string>${xmlEscape(process.execPath)}</string><string>${xmlEscape(cliPath)}</string>
    <string>flow</string><string>--config</string><string>${xmlEscape(configPath)}</string>
  </array>
  <key>WorkingDirectory</key><string>${xmlEscape(cwd)}</string>
  <key>StartInterval</key><integer>900</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(path.join(cwd, 'flow.log'))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(path.join(cwd, 'flow.log'))}</string>
</dict></plist>
`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, plist, 'utf8');
  spawnSync('launchctl', ['unload', target], { stdio: 'ignore' });
  const loaded = spawnSync('launchctl', ['load', target], { encoding: 'utf8' });
  if (loaded.status !== 0) {
    logger.error(`launchctl load 失败: ${loaded.stderr || loaded.stdout}`);
    return 1;
  }
  logger.info(`已加载 ${target}（每 900 秒；00:00-07:00 自动跳过）`);
  return 0;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (hasFlag(args, 'version')) {
    console.log(getRuntimeVersion());
    return 0;
  }
  if (!args.command || args.command === 'help' || hasFlag(args, 'help')) {
    printHelp();
    return 0;
  }
  validateCommandArgs(args);
  const runtime = createNodeRuntime();
  const logger = new Logger(runtime, 'cli');
  const ctx = createContext(runtime, logger);
  const defaultConfigPath =
    args.command === 'seed' || args.command === 'liaoning'
      ? path.join(runtime.fileStore.rootDirectory(), 'config.json')
      : 'config.json';
  const configPath = flagString(args, 'config', defaultConfigPath);

  if (args.command === 'session') return runSession(args, runtime, logger);
  if (args.command === 'self-test') {
    const result = await runSelfTests(runtime);
    console.log(result.summary);
    return 0;
  }
  if (args.command === 'version') {
    console.log(getRuntimeVersion());
    return 0;
  }
  if (args.command === 'flow' && hasFlag(args, 'self-test')) {
    const result = await runSelfTests(runtime);
    console.log(result.summary);
    return 0;
  }
  if (args.command === 'flow' && hasFlag(args, 'install-launchd')) {
    return installLaunchd(args, runtime, logger);
  }

  const configOptional = new Set(['sign', 'daily', 'wed', 'rate', 'gold', 'seckill', 'fee']);
  const raw = readJsonFile(configPath, configOptional.has(args.command));
  const account = accountFromConfig(raw);
  const cfg = runtimeConfig(runtime, account, raw, {
    env: process.env,
    configPath,
  });

  if (args.command === 'sign' || args.command === 'daily') {
    if (hasFlag(args, 'delay')) {
      const maxDelay = flagNumber(args, 'delay', 0);
      if (maxDelay > 0) {
        const wait = Math.random() * maxDelay;
        logger.info(`随机延迟 ${Math.round(wait)} 秒后开始...`);
        await runtime.sleep(wait * 1000);
      }
    }
    const validation = cfg.validate();
    if (validation) {
      logger.error(`${validation}\n参考 config.example.json 填写，或设置对应环境变量`);
      return 1;
    }
    try {
      const result = await new SignService(ctx).run(cfg, {
        dryRun: hasFlag(args, 'dry-run'),
        claim: args.claim ?? true,
        tasks: hasFlag(args, 'tasks') || args.command === 'daily',
        games: hasFlag(args, 'games') || args.command === 'daily',
        wed: hasFlag(args, 'wed') || args.command === 'daily',
        seed: hasFlag(args, 'seed') || args.command === 'daily',
        gold: hasFlag(args, 'gold') || args.command === 'daily',
      });
      return result.rc;
    } catch (error) {
      logger.error(`执行失败: ${errorMessage(error)}`);
      await notify(
        ctx,
        cfg,
        '移动签到异常',
        `${errorMessage(error)}\n手机尾号 ${cfg.phone ? cfg.tail() : '????'}`,
      );
      return 1;
    }
  }

  if (args.command === 'wed') {
    if (hasFlag(args, 'delay')) {
      const maxDelay = flagNumber(args, 'delay', 0);
      if (maxDelay > 0) {
        const wait = Math.random() * maxDelay;
        logger.info(`随机延迟 ${Math.round(wait)} 秒后开始...`);
        await runtime.sleep(wait * 1000);
      }
    }
    const validation = cfg.validate();
    if (validation) {
      logger.error(validation);
      return 1;
    }
    try {
      const service = new WedService(ctx);
      const seckill = hasFlag(args, 'seckill');
      const result = seckill
        ? await service.runSeckill(cfg, {
            dryRun: hasFlag(args, 'dry-run'),
            force: hasFlag(args, 'force'),
            at: flagString(args, 'at') || null,
            lead: flagNumber(args, 'lead', 0.4),
            interval: flagNumber(args, 'interval', 0.35),
            maxAttempts: flagNumber(args, 'max-attempts', 120),
          })
        : await service.run(cfg, hasFlag(args, 'dry-run'));
      await notify(
        ctx,
        cfg,
        seckill ? '周三充值日秒杀' : '周三充值日拼图',
        `${result.summary}\n手机尾号 ${cfg.tail()}`,
      );
      return result.rc;
    } catch (error) {
      logger.error(`执行失败: ${errorMessage(error)}`);
      await notify(
        ctx,
        cfg,
        '周三充值日异常',
        `${errorMessage(error)}\n手机尾号 ${cfg.phone ? cfg.tail() : '????'}`,
      );
      return 1;
    }
  }

  if (args.command === 'rate') {
    const validation = cfg.validate();
    if (validation) {
      logger.error(validation);
      return 1;
    }
    const exchangeValue = args.flags.exchange;
    const exchangeId =
      exchangeValue === undefined
        ? null
        : exchangeValue === true
          ? 'auto'
          : String(exchangeValue);
    try {
      return (
        await new RateService(ctx).run(cfg, {
          dryRun: hasFlag(args, 'dry-run'),
          exchangeId,
        })
      ).rc;
    } catch (error) {
      logger.error(`执行失败: ${errorMessage(error)}`);
      await notify(
        ctx,
        cfg,
        '移动评价有礼异常',
        `${errorMessage(error)}\n手机尾号 ${cfg.phone ? cfg.tail() : '????'}`,
      );
      return 1;
    }
  }

  if (args.command === 'seed') {
    try {
      const service = new SeedService(ctx);
      const result = hasFlag(args, 'check-auth')
        ? await service.checkAuth(cfg)
        : await service.run(cfg, {
            dryRun: hasFlag(args, 'dry-run'),
            noSign: hasFlag(args, 'no-sign'),
            noClaim: hasFlag(args, 'no-claim'),
          });
      return result.rc;
    } catch (error) {
      logger.error(`执行失败: ${errorMessage(error)}`);
      return 1;
    }
  }

  if (args.command === 'gold') {
    const validation = cfg.validate();
    if (validation) {
      logger.error(validation);
      return 1;
    }
    try {
      return (await new GoldService(ctx).run(cfg, { dryRun: hasFlag(args, 'dry-run') })).rc;
    } catch (error) {
      logger.error(`执行失败: ${errorMessage(error)}`);
      return 1;
    }
  }

  if (args.command === 'seckill') {
    return (
      await new SeckillService(ctx).run(cfg, {
        dryRun: hasFlag(args, 'dry-run'),
        once: hasFlag(args, 'once'),
        at: flagString(args, 'at') || null,
        interval: flagNumber(args, 'interval', 0.35),
        lead: flagNumber(args, 'lead', 0.4),
        maxAttempts: flagNumber(args, 'max-attempts', 6),
      })
    ).rc;
  }

  if (args.command === 'fee') {
    return (await new FeeService(ctx).run(cfg)).rc;
  }

  if (args.command === 'flow') {
    return (
      await new FlowService(ctx).run(cfg, {
        dryRun: hasFlag(args, 'dry-run'),
        force: hasFlag(args, 'force'),
      })
    ).rc;
  }

  if (args.command === 'liaoning') {
    return (
      await new LiaoningService(ctx).run(cfg, {
        dryRun: hasFlag(args, 'dry-run'),
      })
    ).rc;
  }

  throw new UsageError(`未知命令: ${args.command}`);
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`错误: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
