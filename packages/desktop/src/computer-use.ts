import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, statSync, accessSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, sep } from 'node:path';
import { promisify } from 'node:util';
import type { GianToolError } from '@gian/shared';

export type ComputerUseParams = Record<string, unknown>;
export type ComputerUseMethod = 'computer.status' | 'computer.lease' | 'computer.watch';

export function isComputerUseMethod(method: string): method is ComputerUseMethod {
  return method === 'computer.status' || method === 'computer.lease' || method === 'computer.watch';
}

export class ComputerUseError extends Error {
  constructor(readonly code: GianToolError['code'], message: string, readonly details?: ComputerUseParams) {
    super(message);
  }
}

export function findCuaDriver(env = process.env, platform = process.platform, home = homedir()) {
  const binary = platform === 'win32' ? 'cua-driver.exe' : 'cua-driver';
  const override = env['GIAN_CUA_DRIVER_PATH']?.trim();
  const candidates = override ? [override] : [
    join(home, '.local', 'bin', binary),
    ...(platform === 'darwin' ? [
      '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      '/opt/homebrew/bin/cua-driver', '/usr/local/bin/cua-driver',
    ] : [join(home, 'bin', binary)]),
    ...(env['PATH'] ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, binary)),
  ];
  return candidates.find(path => {
    if (!isAbsolute(path)) return false;
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch { return false; }
  });
}

export async function runDriver(path: string, args: string[], timeout = 3000) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(HOME|PATH|USER|TMPDIR|TMP|TEMP|LANG|USERPROFILE|LOCALAPPDATA|APPDATA|SystemRoot|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|XDG_CONFIG_HOME|DBUS_SESSION_BUS_ADDRESS)$/i.test(key)));
  const { stdout } = await promisify(execFile)(path, args, {
    env, timeout, killSignal: 'SIGKILL', maxBuffer: 65536, windowsHide: true,
  });
  return stdout.trim();
}

export class ComputerUseController {
  private enabled = false;
  private stopped = false;
  private epoch = randomUUID();
  private readonly watchers = new Set<() => void>();

  constructor(private readonly discover = findCuaDriver, private readonly run = runDriver) {}

  setEnabled(enabled: boolean, restore = false) {
    if (restore && this.stopped) throw new ComputerUseError('PERMISSION_DENIED', 'Emergency stop is active.');
    if (enabled && !this.discover()) throw new ComputerUseError('EXECUTOR_NOT_READY', 'Cua Driver is not installed.');
    if (enabled) this.stopped = false;
    this.enabled = enabled;
    this.epoch = randomUUID();
    for (const wake of this.watchers) wake();
  }

  emergencyStop() {
    this.stopped = true;
    this.setEnabled(false);
  }

  private state() {
    return { enabled: this.enabled, emergency_stopped: this.stopped, epoch: this.epoch };
  }

  async call(method: ComputerUseMethod, params: ComputerUseParams) {
    // The private broker lease never crosses the connector HTTP API.
    if (method === 'computer.watch') {
      if (this.enabled && params['epoch'] === this.epoch) {
        await new Promise<void>(resolve => {
          const wake = () => {
            clearTimeout(timer);
            this.watchers.delete(wake);
            resolve();
          };
          const timer = setTimeout(wake, 10000);
          this.watchers.add(wake);
        });
      }
      return this.state();
    }
    const path = this.discover();
    if (method === 'computer.lease') return { ...this.state(), installed: !!path, path };
    const [version, raw] = path ? await Promise.all([
      this.run(path, ['--version']).catch(() => ''),
      this.run(path, ['permissions', 'status', '--json']).catch(() => ''),
    ]) : ['', ''];
    let status: ComputerUseParams = {};
    try { status = JSON.parse(raw) ?? {}; } catch { /* Unknown until the next successful probe. */ }
    const source = status['source'] as ComputerUseParams | undefined;
    const bundle = source?.['responsible_bundle_id'] ?? source?.['bundle_id'];
    return {
      enabled: this.enabled, emergency_stopped: this.stopped, platform: process.platform,
      permission_bundle: typeof bundle === 'string' ? bundle : null,
      installed: !!path, binary_path: path?.replace(homedir() + sep, '~' + sep) ?? null,
      version: version?.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0] ?? null,
      daemon_running: typeof status['daemon_running'] === 'boolean' ? status['daemon_running'] : null,
      permissions: {
        screen_recording: status['screen_recording'] === true ? 'granted' : status['screen_recording'] === false ? 'denied' : 'unknown',
        accessibility: status['accessibility'] === true,
      },
      install_url: 'https://github.com/trycua/cua/releases',
    };
  }
}
