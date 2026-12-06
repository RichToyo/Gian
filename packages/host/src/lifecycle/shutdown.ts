import { writeFileSync } from 'node:fs';

/** Per-step budgets for Host shutdown. Together they stay inside the desktop
 *  app's 15 s wait so the Host reports itself drained before the app has to
 *  force-stop it. */
export const SHUTDOWN_STEP_MS = {
  catalog: 2_000,
  toolRpc: 2_000,
  services: 10_000,
} as const;

export type ShutdownStepOutcome = 'done' | 'failed' | 'timed-out';

/**
 * Run one shutdown step with a deadline. A stuck step (a Proxy that never
 * answers, a close that never settles) is logged and skipped so it cannot
 * keep the Host alive; the remaining steps still run.
 */
export async function runShutdownStep(
  name: string,
  run: () => Promise<unknown> | unknown,
  timeoutMs: number,
  log: Pick<Console, 'error'> = console,
): Promise<ShutdownStepOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race<ShutdownStepOutcome>([
    Promise.resolve()
      .then(run)
      .then(
        () => 'done' as const,
        (error: unknown) => {
          log.error(`[gian] shutdown: ${name} failed:`, error instanceof Error ? error.message : error);
          return 'failed' as const;
        },
      ),
    new Promise<'timed-out'>(resolve => { timer = setTimeout(() => resolve('timed-out'), timeoutMs); }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (outcome === 'timed-out') {
    log.error(`[gian] shutdown: ${name} did not finish within ${timeoutMs} ms; continuing`);
  }
  return outcome;
}

/**
 * Tell the parent desktop app that the Host has closed its database, server
 * and child processes. Node's own `process.exit()` can hang afterwards
 * (observed: joining a libuv worker thread forever), so the parent watches
 * this marker and may then stop the process safely instead of refusing to
 * quit. No-op outside a parent-managed Host.
 */
export function markHostDrained(
  markerPath: string | undefined,
  status: 'clean' | 'partial',
  pid = process.pid,
): boolean {
  if (!markerPath) return false;
  try {
    // "partial": a step failed or timed out, so child processes may remain.
    writeFileSync(markerPath, `${pid} ${status}\n`);
    return true;
  } catch {
    return false; // The parent falls back to its own timeout.
  }
}

/**
 * Leave the process after shutdown. A parent-managed Host whose desktop app
 * is gone (force-quit, crash) has nobody to stop it if Node's exit hangs, so
 * once everything is closed it ends itself outright instead of risking a
 * Host that lingers for days holding terminals.
 */
export function exitHost(
  code: number,
  deps: {
    parentManaged: boolean;
    ppid: () => number;
    kill: (pid: number, signal: NodeJS.Signals) => void;
    exit: (code: number) => void;
  } = {
    parentManaged: process.env.GIAN_PARENT_MANAGED === '1',
    ppid: () => process.ppid,
    kill: (pid, signal) => { process.kill(pid, signal); },
    exit: exitCode => { process.exit(exitCode); },
  },
): void {
  if (deps.parentManaged && deps.ppid() === 1) {
    deps.kill(process.pid, 'SIGKILL');
    return;
  }
  deps.exit(code);
}
