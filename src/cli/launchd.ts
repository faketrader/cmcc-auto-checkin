import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { errorMessage, UsageError } from '../core/errors';
import { isPhone } from '../core/state';
import type { ServiceContext } from '../services/context';
import { readConfig } from './config-file';
import { cliEntryPath, writePrivateFile, type NodeRuntime } from './node-runtime';

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function launchAgent(runtime: NodeRuntime, configPath: string, slot: string) {
  const label = `com.cmcc.flow.${slot}`;
  const directory = runtime.fileStore.rootDirectory();
  const log = xml(path.join(directory, 'flow.log'));
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(process.execPath)}</string><string>${xml(cliEntryPath())}</string>
    <string>flow</string><string>--config</string><string>${xml(path.resolve(configPath))}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(directory)}</string>
  <key>EnvironmentVariables</key><dict>
    <key>CMCC_STATE_DIR</key><string>${xml(directory)}</string>
    <key>CMCC_ICLOUD_DIR</key><string>${xml(runtime.fileStore.iCloudDirectory())}</string>
    <key>CMCC_WIDGET_SOURCE</key><string>${xml(runtime.widgetSource)}</string>
  </dict>
  <key>StartInterval</key><integer>900</integer>
  <key>RunAtLoad</key><true/>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict></plist>
`;
  return { label, plist };
}

function launchctl(...args: string[]) {
  const result = spawnSync('/bin/launchctl', args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0 && args[0] !== 'print') {
    throw new Error(`launchctl ${args[0]} 失败: ${result.stderr || result.stdout || result.status}`);
  }
  return result.status === 0;
}

export function installLaunchd(runtime: NodeRuntime, ctx: ServiceContext, configPath: string): number {
  if (process.platform !== 'darwin' || !process.getuid) {
    throw new UsageError('--install-launchd 仅适用于 macOS');
  }
  const { phone } = readConfig(configPath);
  if (!isPhone(phone)) throw new UsageError('配置文件缺少合法手机号');
  const storageIssue = runtime.flowStorageIssue?.();
  if (storageIssue) {
    ctx.logger.error(storageIssue);
    return 3;
  }
  if (!fs.statSync(runtime.widgetSource, { throwIfNoEntry: false })?.isFile()) {
    throw new UsageError(`找不到组件脚本: ${runtime.widgetSource}`);
  }
  const slot = ctx.store.slotForPhone(phone);
  const { label, plist } = launchAgent(runtime, configPath, slot);
  const target = path.join(os.homedir(), 'Library', 'LaunchAgents', label + '.plist');
  const domain = `gui/${process.getuid()}`;
  const service = `${domain}/${label}`;
  const previous = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : undefined;
  const loaded = launchctl('print', service);
  if (loaded && previous === undefined) throw new UsageError('同名任务已由其他路径加载');
  fs.copyFileSync(runtime.widgetSource, path.join(runtime.fileStore.iCloudDirectory(), 'flow.js'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writePrivateFile(target, plist);
  let removed = false;
  try {
    if (loaded) removed = launchctl('bootout', service);
    launchctl('bootstrap', domain, target);
  } catch (error) {
    if (previous === undefined) fs.unlinkSync(target);
    else writePrivateFile(target, previous);
    if (removed) {
      try {
        launchctl('bootstrap', domain, target);
      } catch (restoreError) {
        ctx.logger.error(`旧任务恢复失败: ${errorMessage(restoreError)}`);
      }
    }
    throw error;
  }
  if (!launchctl('print', service)) throw new Error('无法确认定时任务已加载');
  ctx.logger.info(`已加载 ${target}，每 900 秒运行，北京时间 00:00-07:00 跳过`);
  return 0;
}
