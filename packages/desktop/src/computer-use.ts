import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { desktopCapturer, screen, systemPreferences } from 'electron';
import type { GianToolErrorCode } from '@gian/shared';

const execFileAsync = promisify(execFile);

export const COMPUTER_USE_METHODS = [
  'computer.status',
  'computer.screenshot',
  'computer.mouse',
  'computer.keyboard',
  'computer.windows',
  'computer.wait',
] as const;

export type ComputerUseMethod = (typeof COMPUTER_USE_METHODS)[number];
export type ComputerUseParams = Record<string, unknown>;

export function isComputerUseMethod(value: string): value is ComputerUseMethod {
  return (COMPUTER_USE_METHODS as readonly string[]).includes(value);
}

export class ComputerUseError extends Error {
  constructor(
    readonly code: GianToolErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ComputerUseError';
  }
}

interface ComputerDisplay {
  id: number;
  width: number;
  height: number;
  scale_factor: number;
  primary: boolean;
  bounds: Electron.Rectangle;
}

interface ComputerUseControllerOptions {
  artifactDirectory: string;
  electron: {
    desktopCapturer: typeof desktopCapturer;
    screen: typeof screen;
    systemPreferences: typeof systemPreferences;
  };
  platform?: NodeJS.Platform;
  runNative?: (operation: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
}

export class ComputerUseController {
  private enabled = false;
  private emergencyStopped = false;
  private active = new Set<AbortController>();

  constructor(private readonly options: ComputerUseControllerOptions) {}

  get isEnabled(): boolean { return this.enabled; }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled) this.emergencyStopped = false;
    else this.abortActive();
  }

  emergencyStop(): void {
    this.emergencyStopped = true;
    this.enabled = false;
    this.abortActive();
  }

  async call(method: ComputerUseMethod, params: ComputerUseParams): Promise<unknown> {
    this.assertMethodParams(method, params);
    if (method === 'computer.status') return this.status();
    if (this.options.platform && this.options.platform !== 'darwin') {
      throw new ComputerUseError('CAPABILITY_NOT_SUPPORTED', 'Computer Use is currently supported on macOS');
    }
    if (!this.enabled || this.emergencyStopped) {
      throw new ComputerUseError('PERMISSION_DENIED', this.emergencyStopped
        ? 'Computer Use is emergency stopped. Re-enable it in Settings to continue.'
        : 'Computer Use is disabled. Enable it in Settings before using computer tools.');
    }
    this.assertPermissions(method);
    const controller = new AbortController();
    this.active.add(controller);
    try {
      switch (method) {
        case 'computer.screenshot': return await this.screenshot(params);
        case 'computer.mouse': return await this.native('mouse', params, controller.signal);
        case 'computer.keyboard': return await this.native('keyboard', params, controller.signal);
        case 'computer.windows': return await this.native('windows', params, controller.signal);
        case 'computer.wait': {
          const ms = params['ms'] as number;
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, ms);
            controller.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new ComputerUseError('PERMISSION_DENIED', 'Computer Use action was aborted by emergency stop'));
            }, { once: true });
          });
          return { waited_ms: ms };
        }
        default: throw new ComputerUseError('INVALID_ARGUMENT', 'Unsupported Computer Use method');
      }
    } finally {
      this.active.delete(controller);
    }
  }

  private status(): unknown {
    const supported = (this.options.platform ?? process.platform) === 'darwin';
    return {
      enabled: this.enabled,
      emergency_stopped: this.emergencyStopped,
      platform: this.options.platform ?? process.platform,
      permissions: {
        screen_recording: supported ? this.options.electron.systemPreferences.getMediaAccessStatus('screen') : 'not-supported',
        accessibility: supported ? this.options.electron.systemPreferences.isTrustedAccessibilityClient(false) : false,
      },
      permission_instructions: supported
        ? 'Open System Settings > Privacy & Security > Screen Recording and Accessibility, then allow Gian and restart it.'
        : 'Computer Use is currently supported on macOS',
      displays: supported ? this.displays().map(({ bounds: _bounds, ...display }) => display) : [],
    };
  }

  private displays(): ComputerDisplay[] {
    const primaryId = this.options.electron.screen.getPrimaryDisplay().id;
    return this.options.electron.screen.getAllDisplays().map(display => ({
      id: display.id,
      width: display.bounds.width,
      height: display.bounds.height,
      scale_factor: display.scaleFactor,
      primary: display.id === primaryId,
      bounds: display.bounds,
    }));
  }

  private assertPermissions(method: ComputerUseMethod): void {
    if ((this.options.platform ?? process.platform) !== 'darwin') {
      throw new ComputerUseError('CAPABILITY_NOT_SUPPORTED', 'Computer Use is currently supported on macOS');
    }
    if (method === 'computer.screenshot' && this.options.electron.systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
      throw new ComputerUseError('PERMISSION_DENIED', 'Screen Recording permission is required. Open System Settings > Privacy & Security > Screen Recording, allow Gian, and restart it.');
    }
    if (method !== 'computer.screenshot' && method !== 'computer.wait' && !this.options.electron.systemPreferences.isTrustedAccessibilityClient(false)) {
      throw new ComputerUseError('PERMISSION_DENIED', 'Accessibility permission is required. Open System Settings > Privacy & Security > Accessibility and allow Gian.');
    }
  }

  private async screenshot(params: ComputerUseParams): Promise<unknown> {
    const displays = this.displays();
    const requestedId = params['display_id'];
    const display = requestedId === undefined
      ? displays.find(item => item.primary) ?? displays[0]
      : displays.find(item => item.id === requestedId);
    if (!display) throw new ComputerUseError('INVALID_ARGUMENT', 'Requested display is not available');
    const sources = await this.options.electron.desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: display.bounds.width * display.scale_factor, height: display.bounds.height * display.scale_factor },
    });
    const source = sources.find(item => item.display_id === String(display.id));
    if (!source || source.thumbnail.isEmpty()) throw new ComputerUseError('INTERNAL_ERROR', 'Desktop screen capture failed');
    let image = source.thumbnail;
    const region = params['region'] as { x: number; y: number; width: number; height: number } | undefined;
    if (region) {
      const rectangle = {
        x: display.bounds.x + region.x,
        y: display.bounds.y + region.y,
        width: region.width,
        height: region.height,
      };
      this.assertRectangle(display, rectangle);
      image = image.crop({
        x: Math.round(region.x * display.scale_factor),
        y: Math.round(region.y * display.scale_factor),
        width: Math.round(region.width * display.scale_factor),
        height: Math.round(region.height * display.scale_factor),
      });
    }
    await mkdir(this.options.artifactDirectory, { recursive: true, mode: 0o700 });
    const path = join(this.options.artifactDirectory, `${randomUUID()}.png`);
    await writeFile(path, image.toPNG(), { mode: 0o600 });
    const size = image.getSize();
    return { path, width: size.width, height: size.height, scale_factor: display.scale_factor, mime: 'image/png' };
  }

  private assertRectangle(display: ComputerDisplay, rectangle: Electron.Rectangle): void {
    if (rectangle.x < display.bounds.x || rectangle.y < display.bounds.y
      || rectangle.x + rectangle.width > display.bounds.x + display.bounds.width
      || rectangle.y + rectangle.height > display.bounds.y + display.bounds.height) {
      throw new ComputerUseError('INVALID_ARGUMENT', 'Requested region is outside the selected display bounds');
    }
  }

  private assertPoint(x: number, y: number): void {
    if (!this.displays().some(display => x >= display.bounds.x && y >= display.bounds.y
      && x < display.bounds.x + display.bounds.width && y < display.bounds.y + display.bounds.height)) {
      throw new ComputerUseError('INVALID_ARGUMENT', 'Mouse coordinates are outside all display bounds');
    }
  }

  private async native(operation: string, params: ComputerUseParams, signal: AbortSignal): Promise<unknown> {
    if (operation === 'mouse') {
      this.assertPoint(params['x'] as number, params['y'] as number);
      if (params['action'] === 'drag') this.assertPoint(params['to_x'] as number, params['to_y'] as number);
    }
    const run = this.options.runNative ?? runMacOSNative;
    return await run(operation, params, signal);
  }

  private abortActive(): void {
    for (const controller of this.active) controller.abort();
  }

  private assertMethodParams(method: ComputerUseMethod, params: ComputerUseParams): void {
    const allowed: Record<ComputerUseMethod, string[]> = {
      'computer.status': [],
      'computer.screenshot': ['display_id', 'region'],
      'computer.mouse': ['action', 'x', 'y', 'to_x', 'to_y', 'delta_x', 'delta_y', 'display_id'],
      'computer.keyboard': ['action', 'text', 'keys'],
      'computer.windows': ['action', 'app_name', 'window_title'],
      'computer.wait': ['ms'],
    };
    if (!params || typeof params !== 'object' || Array.isArray(params)
      || Object.keys(params).some(key => !allowed[method].includes(key))) {
      throw new ComputerUseError('INVALID_ARGUMENT', 'Invalid Computer Use parameters');
    }
    const finite = (key: string, required = false) => {
      const value = params[key];
      if (value === undefined && !required) return;
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new ComputerUseError('INVALID_ARGUMENT', `${key} must be a finite number`);
    };
    switch (method) {
      case 'computer.wait':
        finite('ms', true);
        if ((params['ms'] as number) < 0 || (params['ms'] as number) > 10000) throw new ComputerUseError('INVALID_ARGUMENT', 'ms must be between 0 and 10000');
        break;
      case 'computer.mouse': {
        if (!['move', 'click', 'double_click', 'right_click', 'drag', 'scroll'].includes(String(params['action']))) throw new ComputerUseError('INVALID_ARGUMENT', 'Invalid mouse action');
        finite('x', true); finite('y', true); finite('to_x'); finite('to_y'); finite('delta_x'); finite('delta_y'); finite('display_id');
        if (params['action'] === 'drag' && (params['to_x'] === undefined || params['to_y'] === undefined)) throw new ComputerUseError('INVALID_ARGUMENT', 'drag requires to_x and to_y');
        break;
      }
      case 'computer.keyboard':
        if (params['action'] === 'type') {
          if (typeof params['text'] !== 'string' || params['text'].length > 100000 || params['keys'] !== undefined) throw new ComputerUseError('INVALID_ARGUMENT', 'type requires text only');
        } else if (params['action'] === 'key_combo') {
          if (!Array.isArray(params['keys']) || params['keys'].length < 1 || params['keys'].length > 8
            || params['keys'].some(key => typeof key !== 'string' || !key.trim()) || params['text'] !== undefined) throw new ComputerUseError('INVALID_ARGUMENT', 'key_combo requires 1..8 non-empty keys');
        } else throw new ComputerUseError('INVALID_ARGUMENT', 'Invalid keyboard action');
        break;
      case 'computer.windows':
        if (!['list', 'focus'].includes(String(params['action']))) throw new ComputerUseError('INVALID_ARGUMENT', 'Invalid windows action');
        for (const key of ['app_name', 'window_title']) if (params[key] !== undefined && (typeof params[key] !== 'string' || !params[key].trim() || params[key].length > 512)) throw new ComputerUseError('INVALID_ARGUMENT', `${key} must be a non-empty string`);
        if (params['action'] === 'focus' && params['app_name'] === undefined && params['window_title'] === undefined) throw new ComputerUseError('INVALID_ARGUMENT', 'focus requires app_name or window_title');
        break;
      case 'computer.screenshot': {
        finite('display_id');
        const region = params['region'];
        if (region !== undefined) {
          if (!region || typeof region !== 'object' || Array.isArray(region)) throw new ComputerUseError('INVALID_ARGUMENT', 'region must be an object');
          const record = region as Record<string, unknown>;
          if (Object.keys(record).some(key => !['x', 'y', 'width', 'height'].includes(key))) throw new ComputerUseError('INVALID_ARGUMENT', 'Invalid screenshot region');
          for (const key of ['x', 'y', 'width', 'height']) if (typeof record[key] !== 'number' || !Number.isFinite(record[key])) throw new ComputerUseError('INVALID_ARGUMENT', `region.${key} must be a finite number`);
          if ((record['width'] as number) <= 0 || (record['height'] as number) <= 0 || (record['x'] as number) < 0 || (record['y'] as number) < 0) throw new ComputerUseError('INVALID_ARGUMENT', 'Screenshot region is invalid');
        }
        break;
      }
      default: break;
    }
  }
}

async function runMacOSNative(operation: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  const result = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', NATIVE_JXA, operation, JSON.stringify(params)], {
    signal,
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const output = result.stdout.trim();
  if (!output) return { ok: true };
  try {
    return JSON.parse(output) as unknown;
  } catch {
    throw new ComputerUseError('INTERNAL_ERROR', 'macOS Computer Use helper returned invalid output');
  }
}

const NATIVE_JXA = String.raw`
ObjC.import('CoreGraphics');
ObjC.import('ApplicationServices');
const operation = $.NSProcessInfo.processInfo.arguments.objectAtIndex(5).js;
const input = JSON.parse($.NSProcessInfo.processInfo.arguments.objectAtIndex(6).js);
const point = (x, y) => $.CGPointMake(x, y);
const post = (type, x, y, button, clickState = 1) => {
  const event = $.CGEventCreateMouseEvent(null, type, point(x, y), button);
  $.CGEventSetIntegerValueField(event, $.kCGMouseEventClickState, clickState);
  $.CGEventPost($.kCGHIDEventTap, event);
  $.CFRelease(event);
};
const keyCodes = { enter:36, return:36, tab:48, escape:53, esc:53, space:49, delete:51, backspace:51, left:123, right:124, down:125, up:126, a:0,b:11,c:8,d:2,e:14,f:3,g:5,h:4,i:34,j:38,k:40,l:37,m:46,n:45,o:31,p:35,q:12,r:15,s:1,t:17,u:32,v:9,w:13,x:7,y:16,z:6 };
const flags = { command:$.kCGEventFlagMaskCommand, cmd:$.kCGEventFlagMaskCommand, control:$.kCGEventFlagMaskControl, ctrl:$.kCGEventFlagMaskControl, option:$.kCGEventFlagMaskAlternate, alt:$.kCGEventFlagMaskAlternate, shift:$.kCGEventFlagMaskShift };
if (operation === 'mouse') {
  const a = input.action;
  if (a === 'move') post($.kCGEventMouseMoved, input.x, input.y, $.kCGMouseButtonLeft);
  else if (a === 'scroll') {
    const event = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, -(input.delta_y || 0), input.delta_x || 0);
    $.CGEventPost($.kCGHIDEventTap, event); $.CFRelease(event);
  } else if (a === 'click' || a === 'double_click' || a === 'right_click') {
    const right = a === 'right_click';
    const down = right ? $.kCGEventRightMouseDown : $.kCGEventLeftMouseDown;
    const up = right ? $.kCGEventRightMouseUp : $.kCGEventLeftMouseUp;
    const button = right ? $.kCGMouseButtonRight : $.kCGMouseButtonLeft;
    post($.kCGEventMouseMoved, input.x, input.y, button); post(down, input.x, input.y, button); post(up, input.x, input.y, button);
    if (a === 'double_click') { post(down, input.x, input.y, button, 2); post(up, input.x, input.y, button, 2); }
  } else if (a === 'drag') {
    post($.kCGEventMouseMoved, input.x, input.y, $.kCGMouseButtonLeft); post($.kCGEventLeftMouseDown, input.x, input.y, $.kCGMouseButtonLeft);
    post($.kCGEventLeftMouseDragged, input.to_x, input.to_y, $.kCGMouseButtonLeft); post($.kCGEventLeftMouseUp, input.to_x, input.to_y, $.kCGMouseButtonLeft);
  }
  JSON.stringify({ok:true});
} else if (operation === 'keyboard') {
  if (input.action === 'type') {
    const down = $.CGEventCreateKeyboardEvent(null, 0, true);
    $.CGEventKeyboardSetUnicodeString(down, input.text.length, input.text);
    $.CGEventPost($.kCGHIDEventTap, down);
    const up = $.CGEventCreateKeyboardEvent(null, 0, false);
    $.CGEventKeyboardSetUnicodeString(up, input.text.length, input.text);
    $.CGEventPost($.kCGHIDEventTap, up);
    $.CFRelease(down); $.CFRelease(up);
  } else {
    let mask = 0;
    const regular = [];
    for (const raw of input.keys) {
      const key = raw.toLowerCase();
      if (flags[key] !== undefined) mask |= flags[key];
      else if (keyCodes[key] !== undefined) regular.push(keyCodes[key]);
      else throw new Error('Unsupported key: ' + raw);
    }
    if (regular.length !== 1) throw new Error('key_combo requires exactly one non-modifier key');
    const down = $.CGEventCreateKeyboardEvent(null, regular[0], true); $.CGEventSetFlags(down, mask); $.CGEventPost($.kCGHIDEventTap, down);
    const up = $.CGEventCreateKeyboardEvent(null, regular[0], false); $.CGEventSetFlags(up, mask); $.CGEventPost($.kCGHIDEventTap, up);
    $.CFRelease(down); $.CFRelease(up);
  }
  JSON.stringify({ok:true});
} else if (operation === 'windows') {
  const app = Application('System Events');
  const processes = app.processes.whose({backgroundOnly:false})();
  const windows = [];
  for (const process of processes) {
    const appName = process.name();
    for (const window of process.windows()) {
      const title = window.name();
      const position = window.position(); const size = window.size();
      windows.push({app_name:appName, window_title:title, x:position[0], y:position[1], width:size[0], height:size[1], focused:window.valueOfAttribute('AXMain')});
    }
  }
  if (input.action === 'list') {
    const filtered = windows.filter(w => (!input.app_name || w.app_name.toLowerCase().includes(input.app_name.toLowerCase())) && (!input.window_title || w.window_title.toLowerCase().includes(input.window_title.toLowerCase())));
    JSON.stringify({windows:filtered});
  } else {
    const match = windows.find(w => (!input.app_name || w.app_name.toLowerCase().includes(input.app_name.toLowerCase())) && (!input.window_title || w.window_title.toLowerCase().includes(input.window_title.toLowerCase())));
    if (!match) throw new Error('No matching visible window');
    Application(match.app_name).activate();
    for (const process of processes) if (process.name() === match.app_name) {
      process.frontmost = true;
      for (const window of process.windows()) if (window.name() === match.window_title) { window.attributes['AXMain'].value = true; window.attributes['AXFocused'].value = true; window.performAction('AXRaise'); }
    }
    JSON.stringify({ok:true, window:match});
  }
}
`;
