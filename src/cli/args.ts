import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { UsageError } from '../core/errors';
import { validateSeckillTiming } from '../core/time';

const toggle = { type: 'boolean' } as const;
const value = { type: 'string' } as const;
const options = {
  help: { ...toggle, short: 'h' },
  version: { ...toggle, short: 'v' },
  config: value,
  'dry-run': toggle,
  claim: toggle,
  'no-claim': toggle,
  tasks: toggle,
  games: toggle,
  wed: toggle,
  seed: toggle,
  gold: toggle,
  delay: value,
  seckill: toggle,
  once: toggle,
  force: toggle,
  at: value,
  lead: value,
  interval: value,
  'max-attempts': value,
  exchange: value,
  'no-sign': toggle,
  'check-auth': toggle,
  'self-test': toggle,
  'install-launchd': toggle,
  refresh: toggle,
  show: toggle,
  'print-template': toggle,
  timeout: value,
  har: value,
  phone: value,
} as const satisfies ParseArgsOptionsConfig;

const sign = ['config', 'dry-run', 'claim', 'no-claim', 'tasks', 'games', 'wed', 'seed', 'gold', 'delay'] as const;
const timing = ['at', 'lead', 'interval', 'max-attempts'] as const;
type Flag = keyof typeof options;
const allowed = {
  sign,
  daily: sign,
  wed: ['config', 'dry-run', 'delay', 'seckill', 'force', ...timing],
  rate: ['config', 'dry-run', 'exchange'],
  seed: ['config', 'dry-run', 'no-sign', 'no-claim', 'check-auth'],
  gold: ['config', 'dry-run'],
  seckill: ['config', 'dry-run', 'once', ...timing],
  fee: ['config', 'dry-run'],
  flow: ['config', 'dry-run', 'force', 'self-test', 'install-launchd'],
  liaoning: ['config', 'dry-run'],
  session: ['config', 'self-test', 'har', 'refresh', 'show', 'print-template', 'phone', 'force', 'timeout'],
  'self-test': [],
  version: [],
  help: [],
} satisfies Record<string, readonly Flag[]>;

type Command = keyof typeof allowed;

function isCommand(command: string): command is Command {
  return Object.prototype.hasOwnProperty.call(allowed, command);
}

function parseOptions(args: string[]) {
  // argparse accepts --exchange on its own, which requests the default tier.
  const normalized = args.map((arg, i) =>
    arg === '--exchange' && (i + 1 === args.length || args[i + 1]?.startsWith('-'))
      ? '--exchange=auto'
      : arg,
  );
  try {
    return parseArgs({ args: normalized, options, tokens: true, strict: true });
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      const option = /'(-[^']+)'/.exec(error.message)?.[1] ?? '';
      switch (error.code) {
        case 'ERR_PARSE_ARGS_UNKNOWN_OPTION':
          throw new UsageError(`未知参数: ${option}`);
        case 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL':
          throw new UsageError('无法识别的参数，请使用 --help 查看用法');
        case 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE':
          throw new UsageError(error.message.includes('does not take')
            ? `${option} 不接受参数值`
            : `${option} 需要参数值`);
      }
    }
    throw error;
  }
}

function numberOption(name: Flag, text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const parsed = Number(text);
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) || !Number.isFinite(parsed)) {
    throw new UsageError(`--${name} 需要数字（非负）`);
  }
  return parsed;
}

function timerSeconds(name: 'timeout' | 'delay', text: string | undefined, fallback: number): number {
  const seconds = numberOption(name, text) ?? fallback;
  if (!Number.isSafeInteger(seconds) || (name === 'timeout' && !seconds) || seconds * 1000 > 0x7fffffff) {
    throw new UsageError(`--${name} 需要有效的整数秒数`);
  }
  return seconds;
}

export function parseCliArgs(argv: string[]) {
  const first = argv[0];
  const command = first && !first.startsWith('-') ? first : 'help';
  if (!isCommand(command)) throw new UsageError(`未知命令: ${command}`);
  const { values, tokens } = parseOptions(first === command ? argv.slice(1) : argv);
  const accepted = new Set<string>(['help', 'version', ...allowed[command]]);
  let claim = true;
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (!accepted.has(token.name)) {
      throw new UsageError(`参数 --${token.name} 不适用于 ${command}`);
    }
    if (typeof token.value === 'string' && !token.value.trim()) {
      throw new UsageError(`--${token.name} 需要参数值`);
    }
    if (token.name === 'claim' || token.name === 'no-claim') claim = token.name === 'claim';
  }
  if (command === 'wed' && !values.seckill &&
      (values.force || timing.some((key) => values[key] !== undefined))) {
    throw new UsageError('周三场次参数需要同时指定 --seckill');
  }
  if (values['install-launchd'] && (values['dry-run'] || values['self-test'] || values.force)) {
    throw new UsageError('--install-launchd 不能与 --dry-run、--self-test 或 --force 同时使用');
  }
  if (values.phone && !/^(?:\d{4}|1\d{10})$/.test(values.phone)) {
    throw new UsageError('--phone 需要完整手机号或四位尾号');
  }
  const seckillTiming = {
    at: values.at,
    lead: numberOption('lead', values.lead),
    interval: numberOption('interval', values.interval),
    maxAttempts: numberOption('max-attempts', values['max-attempts']),
  };
  validateSeckillTiming(seckillTiming);
  return {
    command,
    flags: values,
    dryRun: values['dry-run'] ?? false,
    claim,
    delay: timerSeconds('delay', values.delay, 0),
    timeout: timerSeconds('timeout', values.timeout, 25),
    seckillTiming,
  };
}

export type CliArgs = ReturnType<typeof parseCliArgs>;
