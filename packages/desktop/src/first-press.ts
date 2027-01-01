/**
 * A first press can drag a tab (v0.8.8). macOS keeps the first press on a
 * window that is behind for itself: it brings the window to the front, and its
 * page hears nothing. So it stays, but for a tab: that one can be dragged out
 * of such a window at once. Every other first click still does nothing else,
 * also one on a tab that isn't dragged.
 *
 * It takes three, and each of them can only say no:
 *  1. The page of a window that is behind reports where its tabs can be taken.
 *  2. AppKit asks the page's view whether it wants the press. The addon
 *     (native/first-press.m) says yes on one of those places, else what
 *     Chromium says, which is no.
 *  3. What comes then is kept back here, before Chromium passes it on. The page
 *     is asked about the place, and gets the pointer only if that is one of its
 *     tabs and the pointer has moved like a drag. It never gets the press, so
 *     nothing in it can take that for a click.
 *
 * Without the addon, or when Chromium's view isn't the one it knows, every first
 * press is as it always was, and the log says so once.
 */
import { createRequire } from 'node:module';
import type { MouseInputEvent, Point, Rectangle, Size } from 'electron';
import type { GianWindow } from './gian-windows.js';
import type { WindowAsks } from './window-asks.js';

export interface FirstPressAddon {
  /** From now on AppKit's question is answered here. Throws if that can't be. */
  answer(): void;
  /** Where the tabs of this window are, as x, y, width, height of each. */
  places(handle: Buffer, width: number, height: number, tabs: number[]): void;
  /** Whether the press that its page is to get now is a first one that got a yes. */
  taken(handle: Buffer): boolean;
}

/** A press that has brought its window to the front, and was on a tab as far as is known. */
export interface Press extends Point {
  /** The page says so, too. */
  tab: boolean;
  /** The pointer has moved: the page hears of it from now on. */
  drags: boolean;
}

/** As far as a tab in its row (web: useTabDrag.ts). */
const DRAG_PX = 5;
const LIMIT_MS = 2_000;
const MOST_TABS = 200;

/**
 * What comes of the pointer after such a press. `kept`: the page doesn't get
 * it. `drags`: from here on it gets everything. `over`: the button was let go.
 */
export function afterPress(press: Press, { type, button, x, y }: Pick<MouseInputEvent, 'type' | 'button' | 'x' | 'y'>): { kept: boolean; drags?: boolean; over?: boolean } {
  if (type === 'mouseUp' && button === 'left') return { kept: !press.drags, over: true };
  if (type !== 'mouseMove') return { kept: false };
  // It was let go where nobody heard of it.
  if (button !== 'left') return { kept: false, over: true };
  const drags = press.drags || (press.tab && Math.hypot(x - press.x, y - press.y) >= DRAG_PX);
  return { kept: !drags, drags };
}

/**
 * The places of a page's report in the px of its window, rounded inwards. None
 * if the page wasn't as large as the window is now: then it is about another
 * size, or another zoom.
 */
export function placesIn(report: unknown, content: Size, zoom: number): Rectangle[] {
  const { width, height, tabs } = (report ?? {}) as { width?: unknown; height?: unknown; tabs?: unknown };
  const fills = (px: unknown, whole: number) => typeof px === 'number' && Math.abs(px * zoom - whole) <= zoom;
  if (!fills(width, content.width) || !fills(height, content.height) || !Array.isArray(tabs) || tabs.length > MOST_TABS) return [];
  return (tabs as (Partial<Rectangle> | null)[]).flatMap(tab => {
    const sides = [tab?.x, tab?.y, tab?.width, tab?.height];
    if (!sides.every(Number.isFinite)) return [];
    const [x, y, w, h] = sides as [number, number, number, number];
    const left = Math.ceil(Math.max(0, x * zoom)), top = Math.ceil(Math.max(0, y * zoom));
    const right = Math.floor(Math.min(content.width, (x + w) * zoom)), bottom = Math.floor(Math.min(content.height, (y + h) * zoom));
    return right > left && bottom > top ? [{ x: left, y: top, width: right - left, height: bottom - top }] : [];
  });
}

export interface FirstPressDependencies<Target> {
  asks: Pick<WindowAsks<Target>, 'ask'>;
  /** The addon's file (haptics.ts: there is one). */
  addon: string;
  platform?: NodeJS.Platform;
  load?: (path: string) => unknown;
  log?: (message: string, error: unknown) => void;
}

export class FirstPress<Target> {
  /** Undefined: not loaded yet. Null: there is none. */
  private addon: FirstPressAddon | null | undefined;
  /** Reports from before it was loaded. */
  private early = new Map<GianWindow<Target>, () => void>();
  private readonly presses = new WeakMap<GianWindow<Target>, Press>();

  constructor(private readonly on: FirstPressDependencies<Target>) {
    this.addon = (on.platform ?? process.platform) === 'darwin' ? undefined : null;
  }

  /** Loads the addon, once (haptics.ts says when). */
  prepare(): void {
    if (this.addon !== undefined) return;
    try {
      const addon = ((this.on.load ?? createRequire(import.meta.url))(this.on.addon) as { firstPress?: Partial<FirstPressAddon> } | null)?.firstPress;
      if (!addon || !(['answer', 'places', 'taken'] as const).every(call => typeof addon[call] === 'function')) throw new Error('The addon has no firstPress');
      addon.answer!();
      this.addon = addon as FirstPressAddon;
    } catch (error) {
      this.addon = null;
      (this.on.log ?? console.warn)('[desktop] A tab of a window behind is dragged with the second press, as before', error);
    }
    for (const [gian, report] of this.early) if (gian.alive) report();
    this.early.clear();
  }

  /** A window of Gian's own, as it is made. */
  watch(gian: GianWindow<Target>): void {
    const { window } = gian;
    // What was said before it was in front doesn't count when it is behind again.
    window.on('blur', () => { this.forget(gian); });
    window.on('closed', () => { this.early.delete(gian); });
    window.webContents.on('before-mouse-event', (event, mouse) => { if (this.keeps(gian, mouse)) event.preventDefault(); });
  }

  /** Where in its page the tabs can be taken, in the page's px: said while the window is behind. */
  report(gian: GianWindow<Target>, given: unknown): void {
    if (this.addon === null) return;
    if (this.addon === undefined) { this.early.set(gian, () => { this.report(gian, given); }); return; }
    const { window } = gian, { width, height } = window.getContentBounds();
    const tabs = window.isFocused() ? [] : placesIn(given, { width, height }, window.webContents.getZoomFactor());
    this.addon.places(window.getNativeWindowHandle(), width, height, tabs.flatMap(tab => [tab.x, tab.y, tab.width, tab.height]));
  }

  /** What its page has said doesn't count any more. */
  forget(gian: GianWindow<Target>): void {
    this.early.delete(gian);
    if (this.addon && gian.alive) this.addon.places(gian.window.getNativeWindowHandle(), 0, 0, []);
  }

  /** True: the page doesn't get this. */
  private keeps(gian: GianWindow<Target>, mouse: MouseInputEvent): boolean {
    if (mouse.type === 'mouseDown' && mouse.button === 'left') {
      this.over(gian);
      if (!this.addon?.taken(gian.window.getNativeWindowHandle())) return false;
      this.press(gian, { x: mouse.x, y: mouse.y, tab: false, drags: false });
      return true;
    }
    const press = this.presses.get(gian);
    if (!press) return false;
    const { kept, drags, over } = afterPress(press, mouse);
    if (drags && !press.drags) {
      press.drags = true;
      // The page begins where the press was. The pointer may have left it by now, and Chromium
      // tells a page nothing of that before the page has captured the pointer.
      gian.window.webContents.sendInputEvent({ type: 'mouseMove', x: press.x, y: press.y, button: 'left', modifiers: ['leftbuttondown'] });
    }
    if (over) this.over(gian);
    return kept;
  }

  private press(gian: GianWindow<Target>, press: Press): void {
    this.presses.set(gian, press);
    if (!gian.listening) return;
    const zoom = gian.window.webContents.getZoomFactor();
    void this.on.asks.ask(gian, 'press', [{ x: press.x / zoom, y: press.y / zoom }], LIMIT_MS).then(tab => { press.tab = tab === true; });
  }

  /** The press is over: the page doesn't wait for a drag any more. */
  private over(gian: GianWindow<Target>): void {
    const press = this.presses.get(gian);
    this.presses.delete(gian);
    if (press && !press.drags && gian.listening) void this.on.asks.ask(gian, 'press', [null], LIMIT_MS);
  }
}
