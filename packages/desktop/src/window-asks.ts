/**
 * What the page of one of Gian's windows asks the page of another (v0.8.8):
 * to take a tab, to bring one to the front, to open Settings. This process
 * carries the question over and the answer back. What it says only the two
 * pages know (web: workbench/this-window.ts).
 */
import type { GianWindow } from './gian-windows.js';

/** How long an answer may take. The page of a new window has to load first. */
const LIMIT_MS = 15_000;

interface Ask<Target> {
  gian: GianWindow<Target>;
  what: string;
  args: readonly unknown[];
  sent: boolean;
  answer(value: unknown): void;
}

export class WindowAsks<Target> {
  private readonly asks = new Map<number, Ask<Target>>();
  private last = 0;

  /**
   * The answer of the window's page. Null: it is gone, it doesn't know the
   * question, or it took too long.
   */
  ask(gian: GianWindow<Target>, what: string, args: readonly unknown[] = [], limit = LIMIT_MS): Promise<unknown> {
    const id = this.last += 1;
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.answer(gian, id, null); }, limit);
      this.asks.set(id, { gian, what, args, sent: false, answer: value => { clearTimeout(timer); resolve(value); } });
      if (gian.listening) this.send(id);
    });
  }

  private send(id: number): void {
    const ask = this.asks.get(id)!;
    ask.sent = true;
    if (!ask.gian.send('desktop:windows:asked', id, ask.what, ask.args)) this.answer(ask.gian, id, null);
  }

  /** The page of this window listens from now on, also to what was asked before. True: something was. */
  listening(gian: GianWindow<Target>): boolean {
    gian.listening = true;
    const waiting = [...this.asks].filter(([, ask]) => ask.gian === gian && !ask.sent);
    for (const [id] of waiting) this.send(id);
    return waiting.length > 0;
  }

  /** Only the window that was asked can answer. */
  answer(gian: GianWindow<Target>, id: unknown, value: unknown): void {
    const ask = this.asks.get(id as number);
    if (ask?.gian !== gian) return;
    this.asks.delete(id as number);
    ask.answer(value ?? null);
  }

  /** What this page has heard it won't answer any more. With `all` there won't be another page either. */
  gone(gian: GianWindow<Target>, all = false): void {
    for (const [id, ask] of this.asks) if (all || ask.sent) this.answer(gian, id, null);
  }
}
