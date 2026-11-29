import type { CatalogSourceClient } from './source-client.js';

export const DEFAULT_CATALOG_REFRESH_MS = 6 * 60 * 60 * 1000;

/**
 * After a failed sync, try again sooner than the regular interval: a new
 * install that is offline at first launch (or hits a GitHub outage) has no
 * Catalog, so no Agent can be set up until a sync succeeds. Each consecutive
 * failure waits the next delay; the last one repeats. One sync costs one
 * GitHub API request, so even the fastest step stays far below GitHub's
 * anonymous 60 requests per hour.
 */
export const DEFAULT_CATALOG_RETRY_DELAYS_MS: readonly number[] = [
  60 * 1000,
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
];

export class CatalogRefreshController {
  private timer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private abort: AbortController | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly options: {
      sourceClient?: Pick<CatalogSourceClient, 'sync'>;
      intervalMs?: number;
      retryDelaysMs?: readonly number[];
    },
  ) {}

  start(): void {
    if (!this.options.sourceClient || this.timer) return;
    this.abort = new AbortController();
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.intervalMs ?? DEFAULT_CATALOG_REFRESH_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.clearRetry();
    this.abort?.abort();
    this.abort = null;
    if (this.inFlight) await this.inFlight.catch(() => undefined);
  }

  private tick(): Promise<void> {
    if (!this.options.sourceClient || this.abort?.signal.aborted) {
      return Promise.resolve();
    }
    if (this.inFlight) return this.inFlight;
    this.clearRetry();
    const client = this.options.sourceClient;
    const abort = this.abort;
    // A failed sync resolves with an `error` (no Catalog yet) or `stale`
    // (older Catalog kept) snapshot rather than rejecting.
    this.inFlight = client.sync(abort?.signal).then(
      (snapshot) => snapshot.state === 'ready',
      () => false,
    ).then((ok) => {
      this.settle(ok, abort);
    }).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private settle(ok: boolean, abort: AbortController | null): void {
    if (ok) {
      this.failures = 0;
      return;
    }
    // Stopped (or restarted) while this sync ran.
    if (!abort || abort !== this.abort || abort.signal.aborted) return;
    this.failures += 1;
    const delays = this.options.retryDelaysMs ?? DEFAULT_CATALOG_RETRY_DELAYS_MS;
    if (delays.length === 0) return;
    const delay = delays[Math.min(this.failures, delays.length) - 1]!;
    // The regular refresh comes sooner anyway.
    if (delay >= (this.options.intervalMs ?? DEFAULT_CATALOG_REFRESH_MS)) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.tick();
    }, delay);
    this.retryTimer.unref();
  }

  private clearRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }
}
