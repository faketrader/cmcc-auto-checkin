import { version } from '../../package.json';
import { errorMessage, safeMessage } from './errors';
import type { LogEntry, Runtime } from './types';
import { formatCnTime } from './time';

export class Logger {
  private readonly maxEntries = 300;

  constructor(
    private readonly runtime: Runtime,
    private readonly name: string,
    private readonly entries: LogEntry[] = [],
  ) {}

  info(message: string): void {
    this.write('INFO', message);
  }

  warn(message: string): void {
    this.write('WARN', message);
  }

  error(message: string): void {
    this.write('ERROR', message);
  }

  debug(message: string): void {
    this.write('DEBUG', message);
  }

  exception(prefix: string, error: unknown): void {
    this.error(`${prefix}: ${errorMessage(error)}`);
  }

  child(name: string): Logger {
    return new Logger(this.runtime, name, this.entries);
  }

  snapshot(): LogEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  private write(level: LogEntry['level'], message: string): void {
    const entry: LogEntry = {
      time: formatCnTime(this.runtime.now(), true),
      level,
      logger: this.name,
      message: safeMessage(String(message)),
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) this.entries.shift();
    this.runtime.log(`[${entry.time}][${entry.level}][${this.name}] ${entry.message}`);
  }
}

export function getRuntimeVersion(): string {
  return typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : version;
}
