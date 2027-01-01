/**
 * A tab that is dragged out of its window (v0.8.8). Its page knows the pointer
 * only in its own window's px. So outside the pointer is followed here, where
 * all displays have one system of coordinates: a small picture of the tab goes
 * with it, or the whole window if that has no other tab, and the page of the
 * window under it says whether the tab would go into its row there.
 *
 * Nothing runs while nobody drags outside, and nothing stays on the screen when
 * a drag loses its page: every end is `finish`, and the pointer moving on
 * without a word of the page is one.
 */
import type { Point, Rectangle } from 'electron';
import type { GianWindow, GianWindows } from './gian-windows.js';
import type { WindowAsks } from './window-asks.js';

export interface TabPicture {
  place(x: number, y: number): void;
  show(): void;
  hide(): void;
  destroy(): void;
}

/** What the page says as a drag begins, in its px. */
interface Held {
  /** The window has only this tab, and moves as a whole. */
  whole: boolean;
  /** Where in the window the pointer took hold of the tab, and where on the tab. */
  hold: Point;
  grip: Point;
  width: number;
  /** What the tab shows (web: `TabRef`), for the page it comes to. */
  ref: unknown;
}

interface Drag<Target> extends Held {
  gian: GianWindow<Target>;
  /** Where the window was. */
  from: Point;
  /** The pointer is outside, or the window moves. */
  out: boolean;
  at: Point;
  picture: TabPicture | null;
  /** What can be seen of it now. */
  shown: boolean;
  faded: boolean;
  /** The window under the pointer, and the place in its row that its page has said. */
  over: GianWindow<Target> | null;
  place: unknown;
  asking: boolean;
  dropped: boolean;
  /** Since when the pointer has moved without a word of the page. */
  unheard: number | null;
  /** Since when it stands still. */
  still: number;
}

export interface TabDragDependencies<Target> {
  windows: Pick<GianWindows<Target>, 'open'>;
  asks: Pick<WindowAsks<Target>, 'ask'>;
  pointer(): Point;
  /** The free area of the display there. */
  areaAt(point: Point): Rectangle;
  /** A photo of this part of the window's page, in a window that nobody sees yet. */
  openPicture(gian: GianWindow<Target>, part: Rectangle & { radius: number }): Promise<TabPicture | null>;
  /** A whole window stands where it is now. */
  stands(gian: GianWindow<Target>): void;
  now?: () => number;
}

const FOLLOW_MS = 8;
/** The page hears of every move. If it doesn't, the button was let go where nobody could tell it. */
const UNHEARD_MS = 2_000;
const STILL_MS = 60_000;
/** For the tab to arrive after the drop: longer than any question between two pages. */
const ARRIVE_MS = 20_000;
/** The picture bridges the moment until the tab is there. */
const PICTURE_MS = 2_000;
/** A whole window over another one's tabs: what is under it has to be seen. */
const FADED = 0.2;

const isPoint = (value: unknown): value is Point =>
  Number.isFinite((value as Point | null)?.x) && Number.isFinite((value as Point | null)?.y);
const contains = (area: Rectangle, { x, y }: Point): boolean =>
  x >= area.x && y >= area.y && x < area.x + area.width && y < area.y + area.height;

export class TabDrag<Target> {
  private drag: Drag<Target> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private limits: Array<ReturnType<typeof setTimeout>> = [];

  constructor(private readonly on: TabDragDependencies<Target>) {}

  private now(): number { return (this.on.now ?? Date.now)(); }
  private of(gian: GianWindow<Target>): Drag<Target> | null { return this.drag?.gian === gian ? this.drag : null; }

  /** A whole window that moves has no place to be kept until it stands. */
  moves(gian: GianWindow<Target>): boolean { return this.of(gian)?.whole === true; }

  /** Where the tab was dropped, for the window that is made for it. */
  dropped(gian: GianWindow<Target>): { at: Point; grip: Point; area: Rectangle } | null {
    const drag = this.of(gian);
    return drag?.dropped ? { at: drag.at, grip: drag.grip, area: this.on.areaAt(drag.at) } : null;
  }

  /** The pointer is outside the window, or the window begins to move. False: this one can't. */
  start(gian: GianWindow<Target>, held: unknown): boolean {
    const { whole, hold, grip, width, ref } = (held ?? {}) as Partial<Held>;
    if (!isPoint(hold) || !isPoint(grip) || typeof width !== 'number' || !Number.isFinite(width)) return false;
    if (whole && (!gian.small || gian.window.isFullScreen())) return false;
    const before = this.of(gian);
    if (before && !before.dropped) {
      before.out = true;
      before.unheard = null;
      this.carry(before, this.on.pointer());
      this.look(before);
      this.follow(before);
      return true;
    }
    this.lose();
    const zoom = gian.window.webContents.getZoomFactor(), { x, y } = gian.window.getBounds();
    this.drag = {
      gian, whole: whole === true, width, ref,
      hold: { x: hold.x * zoom, y: hold.y * zoom }, grip: { x: grip.x * zoom, y: grip.y * zoom },
      from: { x, y }, out: true, at: this.on.pointer(), picture: null, shown: false, faded: false,
      over: null, place: null, asking: false, dropped: false, unheard: null, still: this.now(),
    };
    this.follow(this.drag);
    return true;
  }

  /** The tab as it is drawn there in the page. True once its picture goes with the pointer. */
  async picture(gian: GianWindow<Target>, part: unknown): Promise<boolean> {
    const drag = this.of(gian), { width, height, radius } = (part ?? {}) as Partial<Rectangle & { radius: number }>;
    if (!drag || !isPoint(part) || !(width! > 0) || !(height! > 0)) return false;
    if (drag.picture) return true;
    const zoom = gian.window.webContents.getZoomFactor(), px = (value: number) => Math.round(value * zoom);
    const picture = await this.on.openPicture(gian, { x: px(part.x), y: px(part.y), width: px(width!), height: px(height!), radius: px(Number(radius) || 0) }).catch(() => null);
    // It was let go meanwhile.
    if (this.drag !== drag || drag.dropped) { picture?.destroy(); return false; }
    drag.picture = picture;
    this.carry(drag);
    this.look(drag);
    return picture !== null;
  }

  /** The page has heard of the pointer. */
  sign(gian: GianWindow<Target>): void {
    const drag = this.of(gian);
    if (drag) drag.unheard = null;
  }

  /** The pointer is in its own window again: that is its page's business. */
  back(gian: GianWindow<Target>): void {
    const drag = this.of(gian);
    if (!drag || drag.dropped) return;
    drag.out = false;
    this.stop();
    this.leave(drag);
    this.look(drag);
  }

  /** The button was let go. Where the tab goes; null: nowhere, or its window stands there now. */
  async drop(gian: GianWindow<Target>): Promise<{ to: string; at?: unknown } | null> {
    const drag = this.of(gian);
    if (!drag || !drag.out || drag.dropped) return null;
    this.stop();
    this.carry(drag, this.on.pointer());
    drag.dropped = true;
    const under = this.windowAt(drag);
    if (under !== drag.over) this.leave(drag);
    drag.over = under;
    const place = under ? await this.visit(drag, under) : null;
    if (this.drag !== drag) return null;
    if (drag.whole && place === null) { this.finish(drag, true); return null; }
    this.limits = [setTimeout(() => { drag.picture?.hide(); }, PICTURE_MS), setTimeout(() => { this.lose(); }, ARRIVE_MS)];
    for (const limit of this.limits) limit.unref?.();
    return under && place !== null ? { to: under.id, at: place } : { to: 'new' };
  }

  /** The page is done with it. `moved`: the tab is in another window now. */
  end(gian: GianWindow<Target>, moved = false): void {
    const drag = this.of(gian);
    if (drag) this.finish(drag, false, moved);
  }

  /** This window's page is gone, or the window. */
  gone(gian: GianWindow<Target>): void {
    if (this.drag?.over === gian) { this.drag.over = null; this.drag.place = null; this.look(this.drag); }
    this.end(gian);
  }

  /** The drag is over, for a reason that its page doesn't know. */
  lose(): void {
    const drag = this.drag;
    if (!drag) return;
    this.finish(drag);
    if (drag.gian.alive && drag.gian.listening) void this.on.asks.ask(drag.gian, 'dragLost');
  }

  private follow(drag: Drag<Target>): void {
    this.stop();
    drag.still = this.now();
    this.lookUnder(drag);
    this.timer = setInterval(() => {
      const at = this.on.pointer(), now = this.now();
      if (at.x === drag.at.x && at.y === drag.at.y) {
        if (now - drag.still > STILL_MS) this.lose();
        return;
      }
      drag.still = now;
      drag.unheard ??= now;
      if (now - drag.unheard > UNHEARD_MS) { this.lose(); return; }
      this.carry(drag, at);
      this.lookUnder(drag);
    }, FOLLOW_MS);
    this.timer.unref?.();
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The picture and the window are where the pointer is. */
  private carry(drag: Drag<Target>, at = drag.at): void {
    drag.at = at;
    drag.picture?.place(Math.round(at.x - drag.grip.x), Math.round(at.y - drag.grip.y));
    // Not under the menu bar, as macOS has it.
    if (drag.whole && drag.gian.alive) drag.gian.window.setPosition(Math.round(at.x - drag.hold.x), Math.max(this.on.areaAt(at).y, Math.round(at.y - drag.hold.y)));
  }

  /** The topmost of Gian's windows there: what other apps have over it, nobody says. */
  private windowAt({ at, gian, from, whole }: Drag<Target>): GianWindow<Target> | null {
    return this.on.windows.open().find(other => {
      const { window } = other;
      if (other === gian && whole) return false;
      if (!window.isVisible() || window.isMinimized() || !contains(window.getBounds(), at)) return false;
      // One in full screen has a space of its own: not the one that this window is in.
      return !(window.isFullScreen() && other !== gian && contains(window.getBounds(), from));
    }) ?? null;
  }

  private lookUnder(drag: Drag<Target>): void {
    const under = this.windowAt(drag);
    if (under !== drag.over) {
      this.leave(drag);
      drag.over = under;
      this.look(drag);
    }
    // One question at a time: the next one is about where the pointer is then.
    if (!under || drag.asking) return;
    const { at } = drag;
    drag.asking = true;
    void this.visit(drag, under).then(place => {
      drag.asking = false;
      if (this.drag !== drag || drag.dropped || !drag.out) return;
      if (drag.over === under) { drag.place = place; this.look(drag); }
      if (drag.at !== at) this.lookUnder(drag);
    });
  }

  /** Where in this window's row the tab would go: its page draws the gap. Null: nowhere. */
  private async visit({ gian, at, width, ref }: Drag<Target>, under: GianWindow<Target>): Promise<unknown> {
    if (under === gian || !under.listening) return null;
    const { x, y } = under.window.getContentBounds(), zoom = under.window.webContents.getZoomFactor();
    return this.on.asks.ask(under, 'visit', [{ x: (at.x - x) / zoom, y: (at.y - y) / zoom, width, ref }], 1_000);
  }

  /** The gap closes. */
  private leave(drag: Drag<Target>): void {
    const { over } = drag;
    drag.over = null;
    drag.place = null;
    if (over && over !== drag.gian && over.alive && over.listening) void this.on.asks.ask(over, 'visit', [null]);
  }

  /** What is to be seen: the picture, or the window, and over a row of tabs both. */
  private look(drag: Drag<Target>): void {
    const onRow = drag.place !== null;
    if (drag.whole && drag.faded !== onRow && drag.gian.alive) drag.gian.window.setOpacity(onRow ? FADED : 1);
    drag.faded = onRow;
    const shown = drag.picture !== null && drag.out && (!drag.whole || onRow);
    if (shown !== drag.shown) { if (shown) drag.picture?.show(); else drag.picture?.hide(); }
    drag.shown = shown;
  }

  private finish(drag: Drag<Target>, stands = false, moved = false): void {
    if (this.drag !== drag) return;
    this.drag = null;
    this.stop();
    for (const limit of this.limits) clearTimeout(limit);
    this.limits = [];
    drag.picture?.destroy();
    this.leave(drag);
    const { gian, whole, from } = drag;
    if (!whole) return;
    const stay = () => {
      if (!gian.alive || gian.leaving) return;
      if (!stands) gian.window.setPosition(from.x, from.y);
      gian.window.setOpacity(1);
      this.on.stands(gian);
    };
    // It closes now that its tab is gone.
    if (moved && gian.alive) { gian.window.setOpacity(0); setTimeout(stay, 1_000).unref?.(); } else stay();
  }
}
