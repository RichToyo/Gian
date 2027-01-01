/**
 * Which window the terminals of Panel 2 belong to while there is no page that
 * shows them (v0.8.8). Their shells run in the Host, whatever becomes of a
 * window; a page only draws them and says which ones it has
 * (`GianWindow.terminals`).
 *
 * - A page that is loaded again gets back what its window had.
 * - What the main window had waits for the next main window.
 * - What a small window had goes to the main one.
 * - A terminal is in one window. And a shell ends with its Host: then there is
 *   nothing to bring back.
 */
import type { GianTerminal } from '@gian/shared';
import type { GianWindow, GianWindows } from './gian-windows.js';
import type { WindowAsks } from './window-asks.js';

export class WindowTerminals<Target> {
  /** For the main window, the next one or its next page: first its own, in their order. */
  private left: GianTerminal[] = [];
  private readonly ended = new Set<string>();

  constructor(
    private readonly windows: Pick<GianWindows<Target>, 'open' | 'main'>,
    private readonly asks: Pick<WindowAsks<Target>, 'ask'>,
  ) {}

  /** The window's page has just been loaded: these are its terminals. They stay with the window until the page says itself what it has. */
  of(gian: GianWindow<Target>): GianTerminal[] {
    const left = gian.small ? [] : this.left.splice(0);
    gian.terminals = this.only(gian, [...gian.terminals, ...left]);
    return gian.terminals;
  }

  /** The window goes. What runs in its terminals goes on. */
  passOn(gian: GianWindow<Target>): void {
    const terminals = this.only(gian, gian.terminals.splice(0));
    if (!gian.small) {
      this.left.unshift(...terminals);
      return;
    }
    // In the main window they are behind what is in front there.
    this.left.push(...terminals.map(({ front: _front, ...terminal }) => terminal));
    const main = this.windows.main();
    if (!main?.listening || this.left.length === 0) return;
    const given = this.left.splice(0);
    void this.asks.ask(main, 'terminals', [given, false]).then(taken => { if (taken !== true) this.left.push(...given); });
  }

  /** The Host has ended, and all its shells. */
  hostGone(): void {
    for (const { id } of [...this.left.splice(0), ...this.windows.open().flatMap(({ terminals }) => terminals)]) this.ended.add(id);
  }

  /** Without what another window has: a page may go between taking one and the other page's letting go of it. */
  private only(gian: GianWindow<Target>, terminals: readonly GianTerminal[]): GianTerminal[] {
    const not = new Set([...this.ended, ...this.windows.open().filter(other => other !== gian).flatMap(other => other.terminals.map(({ id }) => id))]);
    return terminals.filter(({ id }) => !not.has(id) && not.add(id));
  }
}
