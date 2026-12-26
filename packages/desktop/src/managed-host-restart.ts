import type { ManagedHostShutdownScheduler } from './managed-host-shutdown.js';

/** Waiting times before the automatic restarts within one window. */
export const HOST_RESTART_DELAYS_MS: readonly number[] = [1_000, 5_000, 30_000];
/** Not more restarts than there are waiting times, in this time. */
export const HOST_RESTART_WINDOW_MS = 10 * 60_000;

/**
 * How long a Host that was stopped in an orderly way stays without a word. If
 * the app itself is about to quit (macOS ends all processes of a session at
 * once), or starts another Host, no page appears.
 */
export const HOST_STOPPED_PAGE_DELAY_MS = 1_500;

export interface ManagedHostExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** The Host had got as far as answering requests. */
  listened: boolean;
  /** The Host had begun to migrate data in this launch. */
  migrated: boolean;
}

/**
 * - `stopped`: it was asked to. A Host that receives SIGTERM or SIGINT, or
 *   whose stdin closes, shuts down in order, writes its drained marker and
 *   exits with 0; before it can handle a signal, the signal itself ends it.
 * - `refused`: it can't run as things are. It exits with 1 before it listens
 *   when its port is taken, its database is locked, damaged or from a newer
 *   version, or its settings are invalid. The next one would do the same. So
 *   would a program that can't be run at all (neither code nor signal). An end
 *   in the middle of a migration also belongs here: that needs a look.
 * - `crashed`: everything else, such as a Go panic (2), SIGKILL when memory
 *   runs out, or a server that failed later (1, even with a drained marker).
 */
export type ManagedHostExitKind = 'stopped' | 'refused' | 'crashed';

export function classifyManagedHostExit(exit: ManagedHostExit): ManagedHostExitKind {
  if (exit.code === 0 || exit.signal === 'SIGTERM' || exit.signal === 'SIGINT') return 'stopped';
  if (exit.code === null && exit.signal === null) return 'refused';
  if (!exit.listened && (exit.code === 1 || exit.migrated)) return 'refused';
  return 'crashed';
}

export interface ManagedHostRestarterOptions {
  /** False while the app quits, updates or replaces the Host itself. */
  allowed(): boolean;
  /** Start the Host again. The next exit is reported like any other. */
  restart(): void;
  /**
   * No automatic restart: tell the user, who can try again. `stopped`: somebody
   * else stopped the Host in an orderly way, so nothing is wrong with it.
   */
  giveUp(reason: 'exited' | 'stopped'): void;
  log?(message: string): void;
  now?(): number;
  scheduler?: ManagedHostShutdownScheduler;
}

/** Starts a Host that crashed again, a limited number of times. */
export class ManagedHostRestarter {
  private readonly restarts: number[] = [];
  private pending: unknown = null;

  constructor(private readonly options: ManagedHostRestarterOptions) {}

  /** A Host was started, for whatever reason: a planned restart is obsolete. */
  started(): void {
    this.cancel();
  }

  exited(exit: ManagedHostExit): void {
    this.cancel();
    // The app is stopping the Host, or is about to end itself.
    if (!this.options.allowed()) return;
    const kind = classifyManagedHostExit(exit);
    const how = exit.signal ?? (exit.code === null ? 'no process' : `code ${exit.code}`);
    if (kind === 'stopped') {
      this.log(`managed Host was stopped (${how}); not starting it again`);
      this.later(HOST_STOPPED_PAGE_DELAY_MS, () => { this.options.giveUp('stopped'); });
      return;
    }
    if (kind === 'refused') {
      this.log(`managed Host did not start (${how}); not trying again`);
      this.options.giveUp('exited');
      return;
    }
    const now = this.now();
    while (this.restarts.length > 0 && now - this.restarts[0]! >= HOST_RESTART_WINDOW_MS) this.restarts.shift();
    const delay = HOST_RESTART_DELAYS_MS[this.restarts.length];
    if (delay === undefined) {
      this.log(`managed Host crashed again (${how}); no further restarts for now`);
      this.options.giveUp('exited');
      return;
    }
    this.log(`managed Host crashed (${how}); starting it again in ${delay / 1_000} s`);
    this.later(delay, () => {
      this.restarts.push(this.now());
      try {
        this.options.restart();
      } catch (error) {
        this.log(`managed Host could not be started: ${error instanceof Error ? error.message : String(error)}`);
        this.options.giveUp('exited');
      }
    });
  }

  private later(delay: number, act: () => void): void {
    const scheduler = this.options.scheduler ?? defaultScheduler;
    this.pending = scheduler.setTimeout(() => {
      this.pending = null;
      // The user may have asked for a quit or an update in the meantime. If
      // that comes to nothing, the app still needs its Host.
      if (this.options.allowed()) act();
      else this.later(delay, act);
    }, delay);
  }

  private cancel(): void {
    if (this.pending === null) return;
    (this.options.scheduler ?? defaultScheduler).clearTimeout(this.pending);
    this.pending = null;
  }

  private now(): number {
    return this.options.now?.() ?? performance.now();
  }

  private log(message: string): void {
    this.options.log?.(message);
  }
}

const defaultScheduler: ManagedHostShutdownScheduler = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
