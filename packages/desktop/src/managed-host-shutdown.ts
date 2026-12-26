import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const MANAGED_HOST_SHUTDOWN_TIMEOUT_MS = 15_000;
/** After the Host reports it drained, how long its own exit may take before
 *  the app stops it (Node's exit can hang joining a libuv worker thread). */
export const MANAGED_HOST_DRAINED_GRACE_MS = 1_500;
/** How long a force-stopped Host may take to disappear. */
export const MANAGED_HOST_FORCE_EXIT_WAIT_MS = 3_000;
export const MANAGED_HOST_DRAIN_POLL_MS = 250;

export type ManagedHostDrainedStatus = 'clean' | 'partial';

/**
 * Read the marker a parent-managed Host writes once it has closed its
 * database, server and child processes (`<pid> clean|partial`). Only a
 * marker from this exact Host process counts.
 */
export function readDrainedMarker(
  markerPath: string | null,
  pid: number | undefined,
  read: (path: string) => string = path => readFileSync(path, 'utf8'),
): ManagedHostDrainedStatus | null {
  if (!markerPath || !pid) return null;
  let text: string;
  try { text = read(markerPath); } catch { return null; }
  const match = /^(\d+) (clean|partial)\s*$/.exec(text);
  if (!match || Number(match[1]) !== pid) return null;
  return match[2] as ManagedHostDrainedStatus;
}

/**
 * What the app does around a Host shutdown (0.6.18, owner 2026-12-03:
 * "Gian can no longer exit normally after running a while"). Without hooks
 * the coordinator only waits, as before.
 */
export interface ManagedHostStopHooks {
  /** Once, with the shutdown request: remember the Host's process tree. */
  onStopRequested?(child: ChildProcess): void;
  /** The Host's own report that it finished shutting down, or null. */
  drainedStatus?(child: ChildProcess): ManagedHostDrainedStatus | null;
  /** Stop a Host that drained but cannot exit, or never finished. */
  forceStop?(child: ChildProcess): void;
  /** Once, after the Host is gone: clean up what it left running. */
  afterExit?(child: ChildProcess, outcome: { forced: boolean; drained: ManagedHostDrainedStatus | null }): void;
}

export interface ManagedHostShutdownScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type ManagedHostShutdownResult = 'exited' | 'timed-out';

const defaultScheduler: ManagedHostShutdownScheduler = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Ask the parent-managed Host to close terminals and Provider process trees,
 * then wait a bounded interval for its process to exit. The caller owns the
 * policy after timeout; this helper never sends an unbounded/destructive kill.
 */
export async function stopManagedHostGracefully(
  child: ChildProcess,
  options: {
    timeoutMs?: number;
    scheduler?: ManagedHostShutdownScheduler;
  } = {},
): Promise<ManagedHostShutdownResult> {
  if (child.exitCode !== null || child.signalCode !== null) return 'exited';
  const timeoutMs = options.timeoutMs ?? MANAGED_HOST_SHUTDOWN_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError('timeoutMs must be a finite non-negative number');
  }
  const scheduler = options.scheduler ?? defaultScheduler;

  return new Promise(resolve => {
    let settled = false;
    let timer: unknown = null;
    const finish = (result: 'exited' | 'timed-out') => {
      if (settled) return;
      settled = true;
      child.off('exit', onExit);
      if (timer !== null) scheduler.clearTimeout(timer);
      resolve(result);
    };
    const onExit = () => { finish('exited'); };
    child.once('exit', onExit);
    timer = scheduler.setTimeout(() => { finish('timed-out'); }, timeoutMs);

    try { child.stdin?.end(); } catch {}
    try { child.kill('SIGTERM'); } catch {}

    // A mocked or already-reaped process may update synchronously without an
    // exit event. Observe that state after signalling as a final fast path.
    if (child.exitCode !== null || child.signalCode !== null) finish('exited');
  });
}

/**
 * Reuse one graceful shutdown request per child across competing quit intents.
 * A timeout stops waiting, but the permanent exit observation remains valid so
 * a later retry neither signals twice nor misses a late child exit.
 */
export class ManagedHostDrainCoordinator {
  private readonly exits = new WeakMap<ChildProcess, Promise<void>>();
  private readonly forced = new WeakSet<ChildProcess>();
  private readonly finished = new WeakSet<ChildProcess>();

  constructor(
    private readonly options: {
      timeoutMs?: number;
      drainedGraceMs?: number;
      forceExitWaitMs?: number;
      pollMs?: number;
      scheduler?: ManagedHostShutdownScheduler;
      hooks?: ManagedHostStopHooks;
    } = {},
  ) {}

  /**
   * Ask the Host to shut down and wait for it. When the Host reports it
   * drained but does not exit, or the wait times out, a `forceStop` hook
   * stops it instead of leaving the app unable to quit; `timed-out` then
   * means even that failed.
   */
  stop = async (child: ChildProcess): Promise<ManagedHostShutdownResult> => {
    if (child.exitCode !== null || child.signalCode !== null) {
      this.afterExit(child);
      return 'exited';
    }
    const timeoutMs = this.options.timeoutMs ?? MANAGED_HOST_SHUTDOWN_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new RangeError('timeoutMs must be a finite non-negative number');
    }
    const scheduler = this.options.scheduler ?? defaultScheduler;
    const hooks = this.options.hooks ?? {};
    let exited = this.exits.get(child);
    if (!exited) {
      let observeExit!: () => void;
      exited = new Promise<void>(resolve => { observeExit = resolve; });
      this.exits.set(child, exited);
      // The last waiter can time out before the OS delivers the exit.
      // Cleanup belongs to the child, not to a particular quit attempt.
      void exited.then(() => this.afterExit(child));
      child.once('exit', observeExit);
      try { hooks.onStopRequested?.(child); } catch {}
      try { child.stdin?.end(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
      if (child.exitCode !== null || child.signalCode !== null) observeExit();
    }

    const waited = await this.waitForExitOrDrain(child, exited, timeoutMs, scheduler, hooks);
    if (waited === 'exited') return 'exited';
    if (!hooks.forceStop) return 'timed-out';
    this.forced.add(child);
    try { hooks.forceStop(child); } catch {}
    const gone = await this.waitForExit(
      exited,
      this.options.forceExitWaitMs ?? MANAGED_HOST_FORCE_EXIT_WAIT_MS,
      scheduler,
    );
    return gone ? 'exited' : 'timed-out';
  };

  private afterExit(child: ChildProcess): void {
    if (this.finished.has(child) || !this.exits.has(child)) return;
    this.finished.add(child);
    const hooks = this.options.hooks ?? {};
    let drained: ManagedHostDrainedStatus | null = null;
    try { drained = hooks.drainedStatus?.(child) ?? null; } catch {}
    try { hooks.afterExit?.(child, { forced: this.forced.has(child), drained }); } catch {}
  }

  private waitForExit(
    exited: Promise<void>,
    timeoutMs: number,
    scheduler: ManagedHostShutdownScheduler,
  ): Promise<boolean> {
    return new Promise(resolve => {
      let settled = false;
      const finish = (result: boolean) => {
        if (settled) return;
        settled = true;
        scheduler.clearTimeout(timer);
        resolve(result);
      };
      const timer = scheduler.setTimeout(() => { finish(false); }, timeoutMs);
      void exited.then(() => { finish(true); });
    });
  }

  /** Resolves 'exited', 'drained' (reported done, then did not exit within
   *  the grace period) or 'timed-out'. */
  private waitForExitOrDrain(
    child: ChildProcess,
    exited: Promise<void>,
    timeoutMs: number,
    scheduler: ManagedHostShutdownScheduler,
    hooks: ManagedHostStopHooks,
  ): Promise<'exited' | 'drained' | 'timed-out'> {
    return new Promise(resolve => {
      let settled = false;
      const timers = new Set<unknown>();
      const later = (callback: () => void, delayMs: number) => {
        const handle = scheduler.setTimeout(() => { timers.delete(handle); callback(); }, delayMs);
        timers.add(handle);
      };
      const finish = (result: 'exited' | 'drained' | 'timed-out') => {
        if (settled) return;
        settled = true;
        for (const handle of timers) scheduler.clearTimeout(handle);
        timers.clear();
        resolve(result);
      };
      void exited.then(() => { finish('exited'); });
      later(() => { finish('timed-out'); }, timeoutMs);
      if (!hooks.drainedStatus || !hooks.forceStop) return;
      const pollMs = this.options.pollMs ?? MANAGED_HOST_DRAIN_POLL_MS;
      const graceMs = this.options.drainedGraceMs ?? MANAGED_HOST_DRAINED_GRACE_MS;
      const poll = () => {
        if (settled) return;
        let status: ManagedHostDrainedStatus | null = null;
        try { status = hooks.drainedStatus!(child); } catch {}
        if (status) later(() => { finish('drained'); }, graceMs);
        else later(poll, pollMs);
      };
      later(poll, pollMs);
    });
  }
}

export interface ManagedHostQuitGateCallbacks {
  onReleased(): void;
  onBlocked(): void;
}

export type ManagedHostReplacementResult = 'started' | 'blocked' | 'failed';

/**
 * Drain-first state machine for app.relaunch()/quitAndInstall(). Electron may
 * remember either replacement before before-quit is emitted, so callers must
 * invoke the replacement only from the `exited` branch here.
 */
export class ManagedHostReplacementGate {
  private phase: 'idle' | 'draining' | 'armed' = 'idle';
  private pending: Promise<ManagedHostReplacementResult> | null = null;

  constructor(
    private readonly shutdown: (
      child: ChildProcess,
    ) => Promise<ManagedHostShutdownResult> = stopManagedHostGracefully,
  ) {}

  isDraining(): boolean {
    return this.phase === 'draining';
  }

  isArmed(): boolean {
    return this.phase === 'armed';
  }

  run(
    child: ChildProcess | null,
    startReplacement: () => boolean | Promise<boolean>,
  ): Promise<ManagedHostReplacementResult> {
    if (this.pending) return this.pending;
    if (this.phase === 'armed') return Promise.resolve('started');

    this.phase = 'draining';
    const shutdown = !child
      || child.exitCode !== null
      || child.signalCode !== null
      ? Promise.resolve<ManagedHostShutdownResult>('exited')
      : this.shutdown(child);

    let operation!: Promise<ManagedHostReplacementResult>;
    operation = shutdown.then(
      async result => {
        if (result !== 'exited') {
          this.phase = 'idle';
          return 'blocked' as const;
        }
        this.phase = 'armed';
        try {
          if (await startReplacement()) return 'started' as const;
        } catch {}
        this.phase = 'idle';
        return 'failed' as const;
      },
      () => {
        this.phase = 'idle';
        return 'blocked' as const;
      },
    ).finally(() => {
      if (this.pending === operation) this.pending = null;
    });
    this.pending = operation;
    return operation;
  }
}

/** Electron-independent before-quit state machine. */
export class ManagedHostQuitGate {
  private released = false;
  private pending: Promise<void> | null = null;

  constructor(
    private readonly shutdown: (
      child: ChildProcess,
    ) => Promise<ManagedHostShutdownResult> = stopManagedHostGracefully,
  ) {}

  isDraining(): boolean {
    return this.pending !== null;
  }

  /** Returns true when the current before-quit event must be prevented. */
  intercept(
    child: ChildProcess | null,
    callbacks: ManagedHostQuitGateCallbacks,
  ): boolean {
    if (
      this.released
      || !child
      || child.exitCode !== null
      || child.signalCode !== null
    ) {
      return false;
    }
    if (this.pending) return true;

    const safelyNotify = (callback: () => void) => {
      // Electron callbacks can throw while the app is already tearing down.
      // Their failure must not reverse a successfully released gate or invoke
      // the opposite callback a second time.
      try { callback(); } catch {}
    };
    const operation = this.shutdown(child).then(
      result => {
        if (result === 'exited') {
          this.released = true;
          safelyNotify(callbacks.onReleased);
          return;
        }
        safelyNotify(callbacks.onBlocked);
      },
      () => { safelyNotify(callbacks.onBlocked); },
    ).finally(() => {
      if (this.pending === operation) this.pending = null;
    });
    this.pending = operation;
    return true;
  }
}
