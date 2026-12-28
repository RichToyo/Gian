/** Another crash in this time after a page was loaded again is one too many. */
export const PAGE_CRASH_WINDOW_MS = 60_000;

export interface PageRecoveryOptions {
  /** False while the app quits or replaces itself, or has no window. */
  allowed(): boolean;
  /** The window has no living page. */
  gone(): boolean;
  /** The local page that says Gian is unavailable is in the window. */
  showsUnavailable(): boolean;
  /** Gian is being loaded already: settles when it is there, or has failed. */
  loading(): Promise<unknown> | null;
  load(): Promise<unknown>;
  showUnavailable(): Promise<unknown>;
  now?(): number;
}

/**
 * Brings back the page of the main window when its process has ended. Gian is
 * loaded again by itself once. If the page ends again within a minute the
 * person decides, with a button. A page that keeps crashing never becomes a
 * loop: nothing is loaded for a crash of that local page itself.
 */
export class PageRecovery {
  private last: number | null = null;
  private missed = false;

  constructor(private readonly options: PageRecoveryOptions) {}

  async crashed(): Promise<void> {
    this.missed = !this.options.allowed();
    if (this.missed) return;
    const again = this.last !== null && this.now() - this.last < PAGE_CRASH_WINDOW_MS;
    this.last = this.now();
    // A load that was under way fails with its page and says so itself, or it
    // was still waiting for the Host and brings the page.
    await this.options.loading()?.catch(() => undefined);
    if (!this.options.allowed()) return;
    const unavailable = this.options.showsUnavailable();
    if (again) {
      if (this.options.gone() && !unavailable) await this.options.showUnavailable();
      return;
    }
    if (!this.options.gone() && !unavailable) return;
    await this.options.load();
    // The Host may have needed minutes: the time counts from when the page was there.
    this.last = this.now();
  }

  /** A quit or a restart was cancelled. The page may have crashed meanwhile. */
  async resume(): Promise<void> {
    if (this.missed) await this.crashed();
  }

  private now(): number {
    return this.options.now?.() ?? performance.now();
  }
}
