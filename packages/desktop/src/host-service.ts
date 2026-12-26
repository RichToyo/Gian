export interface HealthResponse {
  ok: boolean;
  json(): Promise<unknown>;
}

export type HealthRequest = (
  url: string,
  init: {
    headers: Readonly<Record<string, string>>;
    signal: AbortSignal;
  },
) => Promise<HealthResponse>;

export interface HostReadiness {
  ready: boolean;
  checks: number;
  startAttempted: boolean;
  /** Set when the Host this Desktop started exited before it became ready. */
  exited?: true;
}

export interface EnsureHostAvailableOptions {
  healthUrl: string;
  manageHost: boolean;
  startHost?: () => Promise<void> | void;
  requestHeaders?: Readonly<Record<string, string>>;
  /** Identity generated for a Host this Desktop owns. Custom Hosts do not share it. */
  managedInstanceId?: string;
  /** An explicit external identity pin remains strict regardless of ownership. */
  expectedInstanceId?: string;
  expectedVersion?: string;
  request?: HealthRequest;
  sleep?: (delayMs: number) => Promise<void>;
  maxChecks?: number;
  intervalMs?: number;
  requestTimeoutMs?: number;
  /**
   * True while the Host process this Desktop started is still alive. A first
   * launch can spend minutes preparing bundled Runtimes before it listens, so
   * polling continues past `maxChecks` while the process lives, up to
   * `maxStartupMs`. Without it, `maxChecks` is the whole budget.
   */
  hostStarting?: () => boolean;
  /** True once the Host process this Desktop started has exited: stop at once. */
  hostExited?: () => boolean;
  /** Optional hook run on every readiness poll (e.g. to advance startup log progress). */
  onPoll?: () => void;
  /** True while the started Host is actively running a legacy database migration. */
  migrationActive?: () => boolean;
  /** Timestamp (same clock as `now`) of the latest observed legacy-import progress/heartbeat. */
  lastMigrationActivityAt?: () => number | null;
  /** Inactivity timeout while legacy migration is active; reset on each fresh heartbeat. */
  migrationInactivityMs?: number;
  maxStartupMs?: number;
  now?: () => number;
}

/** Upper bound for a live but not yet listening Host (first-run Runtime copy). */
export const MAX_HOST_STARTUP_MS = 10 * 60_000;
/**
 * Upper bound with zero legacy-import heartbeat progress before treating migration as stalled.
 * Matches MAX_HOST_STARTUP_MS (600s) so legitimate silent operations never time out sooner.
 */
export const DEFAULT_MIGRATION_INACTIVITY_MS = MAX_HOST_STARTUP_MS;

const defaultSleep = (delayMs: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, delayMs));

export async function isHostHealthy(
  healthUrl: string,
  request: HealthRequest = fetch,
  timeoutMs = 1_500,
  requestHeaders: Readonly<Record<string, string>> = {},
  expectedInstanceId?: string,
  expectedVersion?: string,
): Promise<boolean> {
  try {
    const response = await request(healthUrl, {
      headers: { accept: 'application/json', ...requestHeaders },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return false;
    const body = await response.json();
    const healthy = (
      typeof body === 'object' &&
      body !== null &&
      'ok' in body &&
      body.ok === true
    );
    if (!healthy) return false;
    if (expectedVersion) {
      if (!('version' in body) || body.version !== expectedVersion) return false;
    }
    if (!expectedInstanceId) return true;
    return (
      'instanceId' in body &&
      body.instanceId === expectedInstanceId
    );
  } catch {
    return false;
  }
}

/**
 * Resolves with true as soon as a Host that was just started answers, and with
 * false when it is gone or doesn't answer in `maxStartupMs`.
 */
export async function whenHostHealthy({ healthy, alive, sleep = defaultSleep, intervalMs = 500, maxStartupMs = MAX_HOST_STARTUP_MS, now = Date.now }: {
  healthy: () => Promise<boolean>;
  alive: () => boolean;
  sleep?: (delayMs: number) => Promise<void>;
  intervalMs?: number;
  maxStartupMs?: number;
  now?: () => number;
}): Promise<boolean> {
  const deadline = now() + maxStartupMs;
  while (alive() && now() < deadline) {
    if (await healthy()) return alive();
    await sleep(intervalMs);
  }
  return false;
}

export async function ensureHostAvailable({
  healthUrl,
  manageHost,
  startHost,
  requestHeaders = {},
  managedInstanceId,
  expectedInstanceId = manageHost ? managedInstanceId : undefined,
  expectedVersion,
  request = fetch,
  sleep = defaultSleep,
  maxChecks = 16,
  intervalMs = 500,
  requestTimeoutMs = 1_500,
  hostStarting,
  hostExited,
  onPoll,
  migrationActive,
  lastMigrationActivityAt,
  migrationInactivityMs = DEFAULT_MIGRATION_INACTIVITY_MS,
  maxStartupMs = MAX_HOST_STARTUP_MS,
  now = Date.now,
}: EnsureHostAvailableOptions): Promise<HostReadiness> {
  const checks = Math.max(1, maxChecks);
  let deadline = now() + maxStartupMs;
  let lastObservedMigrationAt: number | null = null;
  let startAttempted = false;

  for (let index = 0; ; index += 1) {
    if (index > 0) await sleep(intervalMs);
    if (await isHostHealthy(
      healthUrl,
      request,
      requestTimeoutMs,
      requestHeaders,
      expectedInstanceId,
      expectedVersion,
    )) {
      return { ready: true, checks: index + 1, startAttempted };
    }

    if (index === 0 && manageHost && startHost) {
      startAttempted = true;
      try {
        await startHost();
      } catch {
        // Poll anyway: the child may have started despite a noisy spawn hook.
      }
    }

    onPoll?.();
    const observedMigrationAt = lastMigrationActivityAt?.() ?? null;
    if (
      observedMigrationAt !== null &&
      (lastObservedMigrationAt === null || observedMigrationAt > lastObservedMigrationAt)
    ) {
      lastObservedMigrationAt = observedMigrationAt;
      deadline = Math.max(deadline, observedMigrationAt + migrationInactivityMs);
    }

    // A Host that already exited will never answer: report it now instead of
    // polling out the budget behind a blank window.
    if (startAttempted && hostExited?.()) {
      return { ready: false, checks: index + 1, startAttempted, exited: true };
    }
    if (index + 1 < checks) continue;
    // Out of quick checks: keep waiting only for a live Host this Desktop started.
    // While legacy migration is emitting progress/heartbeats, use an inactivity deadline
    // reset on each heartbeat so large-DB upgrades do not prematurely time out at 600s.
    if (startAttempted && hostStarting?.()) {
      const currentNow = now();
      if (migrationActive?.() && lastObservedMigrationAt !== null) {
        if (currentNow < lastObservedMigrationAt + migrationInactivityMs) continue;
      } else if (currentNow < deadline) {
        continue;
      }
    }
    return { ready: false, checks: index + 1, startAttempted };
  }
}
