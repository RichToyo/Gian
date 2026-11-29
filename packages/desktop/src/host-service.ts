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
  maxStartupMs?: number;
  now?: () => number;
}

/** Upper bound for a live but not yet listening Host (first-run Runtime copy). */
export const MAX_HOST_STARTUP_MS = 10 * 60_000;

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
  maxStartupMs = MAX_HOST_STARTUP_MS,
  now = Date.now,
}: EnsureHostAvailableOptions): Promise<HostReadiness> {
  const checks = Math.max(1, maxChecks);
  const deadline = now() + maxStartupMs;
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

    // A Host that already exited will never answer: report it now instead of
    // polling out the budget behind a blank window.
    if (startAttempted && hostExited?.()) {
      return { ready: false, checks: index + 1, startAttempted, exited: true };
    }
    if (index + 1 < checks) continue;
    // Out of quick checks: keep waiting only for a live Host this Desktop
    // started (it may still be preparing Runtimes), never past the deadline.
    if (startAttempted && hostStarting?.() && now() < deadline) continue;
    return { ready: false, checks: index + 1, startAttempted };
  }
}
