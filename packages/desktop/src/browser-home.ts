/**
 * Which window has the Browser (v0.8.8): the one that opened it last. Its pages
 * go on while it moves, only the window they lie in changes.
 *
 * The window it leaves says so in the Browser's place, under the page, and only
 * then the new one hears that it has it. So neither is empty for a moment.
 */
import type { BrowserWindow } from 'electron';
import type { GianWindow } from './gian-windows.js';

/** A page that is busy, or gone, doesn't hold the Browser back for longer (ms). */
export const DRAWN_AT_THE_LATEST = 130;

interface MovingBrowser {
  moveTo(window: BrowserWindow | null): void;
  /** Whether one of its pages lies in a window now. */
  onScreen(): boolean;
}

export class BrowserHome<Target> {
  /** The window that has the Browser. Without any it goes on for the agents in it. */
  window: GianWindow<Target> | null = null;
  private leaving: Promise<unknown> = Promise.resolve();
  private readonly drawing = new Map<GianWindow<Target>, () => void>();

  /** @param remember the small window it is in, for the next start. Null: the main one. */
  constructor(private readonly browser: () => MovingBrowser | null, private readonly remember: (id: string | null) => void) {}

  readonly has = (gian: GianWindow<Target>): boolean => gian === this.window;

  /** Who may act on it: the window that has it at that moment. */
  readonly serves = (gian: GianWindow<Target>): boolean => {
    // The window that had it is still to come back, and an older version's page doesn't ask who has it.
    if (!this.window && !gian.small) void this.moveTo(gian);
    return this.has(gian);
  };

  /** True once it is there; false if it went on to another window meanwhile. */
  async moveTo(next: GianWindow<Target> | null): Promise<boolean> {
    const last = this.window;
    if (next === last) return true;
    const seen = !!last?.alive && !!this.browser()?.onScreen();
    this.window = next;
    this.remember(next?.small ? next.id : null);
    this.browser()?.moveTo(next?.window ?? null);
    if (last?.send('desktop:browser:here', false) && seen) this.leaving = Promise.all([this.leaving, this.drawnBy(last)]);
    await this.leaving;
    if (this.window !== next) return false;
    next?.send('desktop:browser:here', true);
    return true;
  }

  /** What this window shows in the Browser's place is on screen. */
  drew(gian: GianWindow<Target>): void {
    this.drawing.get(gian)?.();
  }

  private drawnBy(gian: GianWindow<Target>): Promise<void> {
    return new Promise(done => {
      const drawn = () => {
        clearTimeout(limit);
        if (this.drawing.get(gian) === drawn) this.drawing.delete(gian);
        done();
      };
      const limit = setTimeout(drawn, DRAWN_AT_THE_LATEST);
      this.drawing.set(gian, drawn);
    });
  }
}
