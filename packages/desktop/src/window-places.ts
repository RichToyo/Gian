/**
 * Where Gian's windows stand on the screen, and which small ones come back
 * (v0.8.8). What a window shows its page keeps itself, under the window's id;
 * here are only the ids and the places, the window used last first, and which
 * of them has the Browser. The main window has a place of its own: it comes
 * back there, but not by itself.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BrowserWindow, Point, Rectangle } from 'electron';

export interface WindowPlace {
  id: string;
  /** Of one that fills the screen, where it goes back to. */
  bounds: Rectangle;
  /** It fills the screen (a double click on the title bar, or dragged as large). */
  maximized?: boolean;
}
type PlacedWindow = Pick<BrowserWindow, 'isDestroyed' | 'isMinimized' | 'isFullScreen' | 'isMaximized' | 'getBounds'>;

/** Room for a conversation and its message box. */
export const SMALLEST_WINDOW = { width: 480, height: 400 } as const;
/** Room for the rail and the sidebar, too. */
export const SMALLEST_MAIN = { width: 960, height: 640 } as const;
/** Each main window has an id of its own; its place is kept under this one. */
export const MAIN_PLACE = 'main';
/** A new window lies a little lower and further right than the one it comes from. */
const STEP = 24;
/** So much of the top edge has to be on a display that somebody can take hold of it. */
const GRIP = { width: 120, height: 24 };

const isWindowId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

const between = (value: number, least: number, most: number): number => Math.max(least, Math.min(value, most));
const shared = (a: Rectangle, b: Rectangle): number =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

const sameBounds = (a: Rectangle, b: Rectangle): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** Wholly inside one display's free area, and no larger than it. */
function inside(bounds: Rectangle, area: Rectangle): Rectangle {
  const width = Math.min(bounds.width, area.width), height = Math.min(bounds.height, area.height);
  return { width, height, x: between(bounds.x, area.x, area.x + area.width - width), y: between(bounds.y, area.y, area.y + area.height - height) };
}

/**
 * Where a window comes back: where it was, or on a display that is there when
 * its own is gone or has become smaller. `areas`: the free area of each display,
 * the main one first.
 */
export function onScreen(bounds: Rectangle, areas: readonly Rectangle[]): Rectangle {
  const held = areas.some(area => bounds.y >= area.y && bounds.y + GRIP.height <= area.y + area.height
    && Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x) >= GRIP.width);
  if (held || areas.length === 0) return bounds;
  const nearest = areas.reduce((best, area) => (shared(bounds, area) > shared(bounds, best) ? area : best));
  return inside(bounds, nearest);
}

/**
 * Where a new window goes: a little beside the corner of the one it comes from,
 * wholly on that one's display, and not exactly on another (`others`).
 */
export function besideWindow(from: Rectangle, size: { width: number; height: number }, areas: readonly Rectangle[], others: readonly Rectangle[] = []): Rectangle {
  const area = areas.reduce<Rectangle | null>((best, next) => (shared(from, next) > (best ? shared(from, best) : 0) ? next : best), null) ?? areas[0];
  let next: Rectangle = { width: Math.max(SMALLEST_WINDOW.width, Math.round(size.width)), height: Math.max(SMALLEST_WINDOW.height, Math.round(size.height)), x: from.x, y: from.y };
  for (let step = 0; step <= others.length; step += 1) {
    next = { ...next, x: next.x + STEP, y: next.y + STEP };
    if (area) next = inside(next, area);
    if (!others.some(({ x, y }) => x === next.x && y === next.y)) break;
  }
  return next;
}

/**
 * Where a window goes whose tab was dropped there: with the pointer over its
 * tab at the same spot as on the old one, wholly on that display (`area`).
 * `tab`: where the tab stands in the window, `grip`: where on the tab.
 */
export function underPointer(
  at: Point, grip: Point, tab: Point & { width: number }, size: { width: number; height: number }, area: Rectangle,
): Rectangle {
  return inside({
    width: Math.max(SMALLEST_WINDOW.width, Math.round(size.width)), height: Math.max(SMALLEST_WINDOW.height, Math.round(size.height)),
    x: Math.round(at.x - tab.x - Math.min(grip.x, tab.width)), y: Math.round(at.y - tab.y - grip.y),
  }, area);
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < 100_000;

function readBounds(value: unknown, least: { width: number; height: number } = SMALLEST_WINDOW): Rectangle | null {
  const { x, y, width, height } = (value ?? {}) as Partial<Rectangle>;
  if (!isNumber(x) || !isNumber(y) || !isNumber(width) || !isNumber(height)) return null;
  return { x: Math.round(x), y: Math.round(y), width: Math.max(least.width, Math.round(width)), height: Math.max(least.height, Math.round(height)) };
}

function read(path: string): { places: WindowPlace[]; main: WindowPlace | null; browser: string | null } {
  let stored: { windows?: unknown; main?: unknown; browser?: unknown } | null;
  try { stored = JSON.parse(readFileSync(path, 'utf8')) as typeof stored; } catch { stored = null; }
  const { bounds, maximized } = (stored?.main ?? {}) as { bounds?: unknown; maximized?: unknown }, place = readBounds(bounds, SMALLEST_MAIN);
  return {
    places: readPlaces(stored?.windows), browser: isWindowId(stored?.browser) ? stored.browser : null,
    main: place && { id: MAIN_PLACE, bounds: place, ...(maximized === true ? { maximized } : {}) },
  };
}

function readPlaces(list: unknown): WindowPlace[] {
  if (!Array.isArray(list)) return [];
  const places = list.flatMap((item): WindowPlace[] => {
    const { id, bounds, maximized } = (item ?? {}) as { id?: unknown; bounds?: unknown; maximized?: unknown };
    const place = readBounds(bounds);
    return isWindowId(id) && place ? [{ id, bounds: place, ...(maximized === true ? { maximized } : {}) }] : [];
  });
  return places.filter((place, index) => places.findIndex(other => other.id === place.id) === index);
}

export class WindowPlaces {
  private places: WindowPlace[];
  private browser: string | null;
  private main: WindowPlace | null;
  /** Where the main window opened that nobody has placed yet. */
  private mainBegan: Rectangle | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private moving: { id: string; window: PlacedWindow } | null = null;
  private resting: ReturnType<typeof setTimeout> | null = null;

  /**
   * @param later how long to wait for more before it is written, in ms.
   * @param rest how long a window has to stand still.
   */
  constructor(private readonly path: string, private readonly later = 400, private readonly rest = 200) {
    ({ places: this.places, main: this.main, browser: this.browser } = read(path));
  }

  /** Where the main window was last, also while there is none. Null: nobody has ever moved it. */
  mainPlace(): WindowPlace | null {
    return this.main;
  }

  /** A main window is there, or has come onto the screen, where macOS may have made it smaller. That is no place somebody gave it, but the one it goes back to when it fills the screen. */
  mainOpens(window: Pick<PlacedWindow, 'getBounds'>): void {
    this.mainBegan = window.getBounds();
  }

  /** The small windows that are open, and those that are still to come back. */
  all(): readonly WindowPlace[] {
    return this.places;
  }

  /** The small window that has the Browser, also while it is still to come back. Null: the main one has it. */
  browserWindow(): string | null {
    return this.places.some(({ id }) => id === this.browser) ? this.browser : null;
  }

  putBrowser(id: string | null): void {
    if (this.browser === id) return;
    this.browser = id;
    this.save();
  }

  /** A window is there. Known at once: what it shows is nowhere else any more. */
  open(place: WindowPlace): void {
    this.places = [place, ...this.places.filter(({ id }) => id !== place.id)];
    this.save();
    this.flush();
  }

  private put(place: WindowPlace): void {
    if (place.id === MAIN_PLACE) this.main = place;
    else this.places = this.places.map(known => (known.id === place.id ? place : known));
    this.save();
  }

  /**
   * A window moves or gets another size. It is looked at once it stands still:
   * on its way to the whole screen it has sizes that nobody has chosen.
   */
  moved(id: string, window: PlacedWindow): void {
    if (this.moving && this.moving.id !== id) this.settle();
    this.moving = { id, window };
    if (this.resting) clearTimeout(this.resting);
    this.resting = setTimeout(() => { this.settle(); }, this.rest);
  }

  /** What moved last stands still, or is about to be closed. */
  settle(): void {
    if (this.resting) clearTimeout(this.resting);
    this.resting = null;
    const { id, window } = this.moving ?? {};
    this.moving = null;
    const place = id === MAIN_PLACE ? this.main ?? (this.mainBegan && { id, bounds: this.mainBegan }) : this.places.find(known => known.id === id);
    // Small or in full screen it keeps the place it had before.
    if (!place || !window || window.isDestroyed() || window.isMinimized() || window.isFullScreen()) return;
    const bounds = window.getBounds(), maximized = window.isMaximized();
    if (place.bounds === this.mainBegan && !maximized && sameBounds(bounds, this.mainBegan)) return;
    // macOS knows the size to go back to only from its own zoom. It has to be on the display that the window fills.
    this.put({ id: place.id, bounds: maximized ? inside(place.bounds, bounds) : bounds, ...(maximized ? { maximized } : {}) });
  }

  /** Somebody turned to this window. */
  used(id: string): void {
    const place = this.places.find(known => known.id === id);
    if (!place || this.places[0] === place) return;
    this.places = [place, ...this.places.filter(other => other !== place)];
    this.save();
  }

  /** It is closed, and doesn't come back. */
  close(id: string): void {
    if (!this.places.some(place => place.id === id)) return;
    this.places = this.places.filter(place => place.id !== id);
    this.save();
    this.flush();
  }

  private save(): void {
    this.timer ??= setTimeout(() => { this.flush(); }, this.later);
  }

  /** Writes what is waiting. */
  flush(): void {
    this.settle();
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    const part = `${this.path}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      writeFileSync(part, `${JSON.stringify({ version: 1, windows: this.places, ...(this.main ? { main: { ...this.main, id: undefined } } : {}), browser: this.browser }, null, 2)}\n`, { mode: 0o600 });
      renameSync(part, this.path);
    } catch (error) {
      rmSync(part, { force: true });
      console.warn('[desktop] the places of the windows were not saved', error);
    }
  }
}
