import { isOfficialQuotaData, type OfficialQuotaAccount, type OfficialQuotaSnapshot } from '@gian/shared';
import { isProxyOfficialQuotaReadResult, type ProxyOfficialQuotaReadResult } from '@gian/proxy-protocol';
import type { OfficialQuotaPersistence, PersistedQuotaRecord } from './official-quota-store.js';

export interface OfficialQuotaBinding {
  source?: 'cli';
  agentId: string;
  pluginId: string;
  label: string;
  /** Host-derived nonsecret identity, changes on HOME/Runtime/auth generation. */
  scopeKey: string;
  installed: boolean;
  firstParty: boolean | null;
  eligibility: OfficialQuotaAccount['eligibility'];
  read?: (signal: AbortSignal) => Promise<Pick<OfficialQuotaAccount, 'windows' | 'balances'> | ProxyOfficialQuotaReadResult>;
}

export class QuotaReadError extends Error {
  constructor(
    readonly code: NonNullable<OfficialQuotaAccount['error']>,
    readonly retryAfterMs = 0,
    readonly authRevision?: string | null,
  ) {
    super(code);
  }
}

export type QuotaRefreshTriggerReason =
  | 'high_usage_turn'
  | 'rate_limited'
  | 'config_changed'
  | 'window_reset';

export interface OfficialQuotaServiceOptions {
  store?: OfficialQuotaPersistence;
  concurrency?: number;
  eventDebounceMs?: number;
  highUsageCooldownMs?: number;
}

type Cache = {
  value: OfficialQuotaAccount;
  retryAt: number;
  failures: number;
  authRevision?: string | null;
  excluded?: boolean;
  /** True for entries hydrated from SQLite until refreshed in the current Host lifecycle. */
  hydrated?: boolean;
};

export const OFFICIAL_QUOTA_INTERVAL_MS = 5 * 60_000;
export const OFFICIAL_QUOTA_CONCURRENCY = 3;
export const OFFICIAL_QUOTA_EVENT_DEBOUNCE_MS = 2_000;
export const OFFICIAL_QUOTA_HIGH_USAGE_COOLDOWN_MS = 15_000;
export const OFFICIAL_QUOTA_HIGH_USAGE_TOKEN_THRESHOLD = 20_000;
const RATE_LIMIT_RE = /\b429\b|rate[_\s-]?limit|too many requests|quota[_\s-]?exceeded/i;

export function createSessionQuotaTriggerObserver(options: {
  notify: (agentId: string | null, reason: QuotaRefreshTriggerReason) => void;
  resolveSession: (sessionId: string) => {
    agent_id?: string | null;
    conversation_total_tokens?: number | null;
    context_total_tokens?: number | null;
  } | null;
  highUsageTokenThreshold?: number;
}) {
  const threshold = options.highUsageTokenThreshold ?? OFFICIAL_QUOTA_HIGH_USAGE_TOKEN_THRESHOLD;
  const lastTokensBySession = new Map<string, number>();

  return (event: {
    session_id?: string;
    event?: string;
    data?: Record<string, unknown>;
    display?: { type?: unknown; data?: unknown };
  }): void => {
    const sessionId = event.session_id;
    if (!sessionId) return;
    const displayType = typeof event.display?.type === 'string' ? event.display.type : '';
    const displayData = event.display?.data && typeof event.display.data === 'object'
      ? event.display.data as Record<string, unknown>
      : undefined;

    if (displayType === 'state.error' || event.event === 'runtime.error' || event.event === 'turn.failed') {
      const text = [
        displayData?.code,
        displayData?.message,
        event.data?.code,
        event.data?.message,
        event.data?.error,
      ].filter((part): part is string => typeof part === 'string').join(' ');
      if (RATE_LIMIT_RE.test(text)) {
        const session = options.resolveSession(sessionId);
        if (session?.agent_id) options.notify(session.agent_id, 'rate_limited');
      }
      return;
    }

    if (displayType === 'state.turn-completed' || event.event === 'turn.completed') {
      const session = options.resolveSession(sessionId);
      if (!session?.agent_id) return;
      const total = session.conversation_total_tokens ?? session.context_total_tokens ?? null;
      if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return;
      const prev = lastTokensBySession.get(sessionId) ?? 0;
      lastTokensBySession.set(sessionId, total);
      const delta = total >= prev ? total - prev : total;
      if (delta >= threshold) {
        options.notify(session.agent_id, 'high_usage_turn');
      }
    }
  };
}
const MAX_RESET_TIMER_DELAY_MS = 24 * 60 * 60_000;
const TRIGGER_PRIORITY: Record<QuotaRefreshTriggerReason, number> = {
  high_usage_turn: 1,
  window_reset: 2,
  rate_limited: 3,
  config_changed: 4,
};

/** Snapshot reads are passive. Production explicitly starts the background
 * scheduler after Runtime provisioning; UI visibility never drives queries. */
export class OfficialQuotaService {
  private cache = new Map<string, Cache>();
  private flights = new Map<string, Promise<void>>();
  private active = 0;
  private waiters: Array<() => void> = [];
  private lastAttempt = new Map<string, number>();
  private controllers = new Set<AbortController>();
  private eventTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; reason: QuotaRefreshTriggerReason }>();
  private resetTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sweep: Promise<void> | null = null;
  private started = false;
  private closed = false;
  private readonly store?: OfficialQuotaPersistence;
  private readonly concurrency: number;
  private readonly eventDebounceMs: number;
  private readonly highUsageCooldownMs: number;

  constructor(
    private readonly bindings: () => Promise<OfficialQuotaBinding[]>,
    private readonly now = Date.now,
    private readonly timeoutMs = 8_000,
    options: OfficialQuotaServiceOptions = {},
  ) {
    this.store = options.store;
    this.concurrency = Math.max(1, options.concurrency ?? OFFICIAL_QUOTA_CONCURRENCY);
    this.eventDebounceMs = Math.max(0, options.eventDebounceMs ?? OFFICIAL_QUOTA_EVENT_DEBOUNCE_MS);
    this.highUsageCooldownMs = Math.max(0, options.highUsageCooldownMs ?? OFFICIAL_QUOTA_HIGH_USAGE_COOLDOWN_MS);
    this.hydrateFromStore();
  }

  private hydrateFromStore(): void {
    if (!this.store) return;
    let records: PersistedQuotaRecord[];
    try {
      records = this.store.loadAll();
    } catch {
      return;
    }
    for (const record of records) {
      const emptyOnly = ['unverified', 'not_implemented', 'unsupported', 'auth_required'].includes(record.status);
      const hasData = !emptyOnly && record.fetchedAt !== null && (record.windows.length > 0 || record.balances.length > 0);
      const status: OfficialQuotaAccount['status'] = emptyOnly
        ? record.status
        : hasData
          ? 'stale'
          : record.status === 'ready' || record.status === 'loading'
            ? 'unverified'
            : record.status;
      const value: OfficialQuotaAccount = {
        accountKey: record.scopeKey,
        agentIds: [record.agentId],
        pluginId: record.pluginId,
        ...(record.source ? { source: record.source } : {}),
        label: record.label,
        eligibility: record.eligibility,
        status,
        fetchedAt: hasData ? record.fetchedAt : null,
        freshness: hasData ? 'stale' : 'none',
        error: emptyOnly ? null : record.error,
        windows: hasData ? record.windows : [],
        balances: hasData ? record.balances : [],
      };
      this.cache.set(record.scopeKey, {
        value,
        retryAt: 0,
        failures: 0,
        // Auth revisions are keyed by a per-process random nonce; never compare across restarts.
        authRevision: null,
        excluded: record.excluded,
        hydrated: true,
      });
    }
  }

  private hasHydratedEntries(): boolean {
    for (const entry of this.cache.values()) {
      if (entry.hydrated) return true;
    }
    return false;
  }

  private persistEntry(binding: OfficialQuotaBinding, entry: Cache): void {
    if (!this.store) return;
    try {
      this.store.upsert({
        scopeKey: binding.scopeKey,
        agentId: binding.agentId,
        pluginId: binding.pluginId,
        ...(binding.source ? { source: binding.source } : {}),
        label: binding.label,
        eligibility: entry.value.eligibility,
        status: entry.value.status,
        fetchedAt: entry.value.fetchedAt,
        error: entry.value.error,
        excluded: Boolean(entry.excluded),
        windows: entry.value.windows,
        balances: entry.value.balances,
        updatedAt: this.now(),
      });
    } catch {
      // Persistence errors must never break live quota reads.
    }
  }

  private deletePersisted(scopeKey: string): void {
    if (!this.store) return;
    try {
      this.store.delete(scopeKey);
    } catch {
      // Best-effort cleanup.
    }
  }

  private prunePersisted(validScopeKeys: ReadonlySet<string>): void {
    if (!this.store) return;
    try {
      this.store.pruneExcept(validScopeKeys);
    } catch {
      // Best-effort cleanup.
    }
  }

  private scheduleResetTimer(binding: OfficialQuotaBinding, value: OfficialQuotaAccount): void {
    const existing = this.resetTimers.get(binding.scopeKey);
    if (existing) {
      clearTimeout(existing);
      this.resetTimers.delete(binding.scopeKey);
    }
    if (!this.started || this.closed) return;
    const now = this.now();
    let soonest: number | null = null;
    for (const window of value.windows) {
      if (window.resetAt !== null && window.resetAt > now) {
        if (soonest === null || window.resetAt < soonest) soonest = window.resetAt;
      }
    }
    if (soonest === null) return;
    const delay = soonest - now + 1_000;
    if (delay > MAX_RESET_TIMER_DELAY_MS) return;
    const timer = setTimeout(() => {
      this.resetTimers.delete(binding.scopeKey);
      this.notifyTrigger(binding.agentId, 'window_reset');
    }, Math.max(50, delay));
    timer.unref?.();
    this.resetTimers.set(binding.scopeKey, timer);
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    const schedule = (delay: number) => {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.refreshDue().catch(() => {
          console.warn('[quota] background refresh could not load local accounts');
        }).finally(() => { if (!this.closed) schedule(60_000); });
      }, delay);
      this.timer.unref?.();
    };
    schedule(this.hasHydratedEntries() ? 1_000 : 15_000);
  }

  async stop(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const pending of this.eventTimers.values()) clearTimeout(pending.timer);
    this.eventTimers.clear();
    for (const timer of this.resetTimers.values()) clearTimeout(timer);
    this.resetTimers.clear();
    for (const controller of this.controllers) controller.abort(new QuotaReadError('unavailable'));
    await Promise.allSettled([...this.flights.values(), ...(this.sweep ? [this.sweep] : [])]);
  }

  /** Debounced event-driven refresh trigger (high-usage turn, upstream 429,
   *  agent/model config change, or window resetAt just passed). */
  notifyTrigger(
    agentId: string | null,
    reason: QuotaRefreshTriggerReason,
    options?: { debounceMs?: number },
  ): void {
    if (this.closed) return;
    const key = agentId ?? '*';
    const existing = this.eventTimers.get(key);
    const effectiveReason =
      existing && TRIGGER_PRIORITY[existing.reason] > TRIGGER_PRIORITY[reason]
        ? existing.reason
        : reason;
    if (existing) clearTimeout(existing.timer);
    const delay = Math.max(0, options?.debounceMs ?? this.eventDebounceMs);
    const timer = setTimeout(() => {
      this.eventTimers.delete(key);
      if (this.closed) return;
      if (agentId) {
        void this.refresh(agentId, {
          automatic: true,
          bypassInterval: true,
          reason: effectiveReason,
        }).catch(() => undefined);
      } else {
        void this.refreshDue().catch(() => undefined);
      }
    }, delay);
    timer.unref?.();
    this.eventTimers.set(key, { timer, reason: effectiveReason });
  }

  refreshDue(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.sweep) return this.sweep;
    const sweep = (async () => {
      const bindings = await this.bindings();
      const current = new Set(bindings.map(item => item.scopeKey));
      for (const key of this.lastAttempt.keys()) if (!current.has(key)) this.lastAttempt.delete(key);
      for (const key of this.resetTimers.keys()) {
        if (!current.has(key)) {
          clearTimeout(this.resetTimers.get(key));
          this.resetTimers.delete(key);
        }
      }
      this.prunePersisted(current);
      if (bindings.length === 0) return;
      let index = 0;
      const workerCount = Math.min(this.concurrency, bindings.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (!this.closed) {
          const currentIndex = index++;
          if (currentIndex >= bindings.length) break;
          const binding = bindings[currentIndex]!;
          await this.refresh(binding.agentId, { automatic: true });
        }
      });
      await Promise.allSettled(workers);
    })().finally(() => { if (this.sweep === sweep) this.sweep = null; });
    this.sweep = sweep;
    return sweep;
  }

  async snapshot(): Promise<OfficialQuotaSnapshot> {
    const bindings = (await this.bindings()).filter(item => item.installed && item.firstParty !== false);
    const current = new Set(bindings.map(item => item.scopeKey));
    let removed = false;
    for (const key of this.cache.keys()) {
      if (!current.has(key)) {
        this.cache.delete(key);
        removed = true;
      }
    }
    if (removed) this.prunePersisted(current);
    const asOf = this.now();
    return {
      asOf,
      accounts: bindings.filter(binding => {
        const cache = this.cache.get(binding.scopeKey);
        return !cache?.excluded || this.expired(cache.value, asOf);
      }).map<OfficialQuotaAccount>(binding => {
        const entry = this.cache.get(binding.scopeKey);
        const cached = entry?.excluded ? undefined : entry?.value;
        if (cached && ['eligible', 'unverified'].includes(binding.eligibility)) {
          const hasData = cached.fetchedAt !== null;
          const isStale = Boolean(entry?.hydrated) || this.expired(cached, asOf) || cached.error !== null;
          return {
            ...cached,
            label: binding.label,
            agentIds: [binding.agentId],
            freshness: !hasData ? 'none' : isStale ? 'stale' : 'fresh',
            status: this.flights.has(binding.scopeKey)
              ? 'loading'
              : cached.status === 'auth_required' || cached.status === 'unsupported' || !hasData
                ? cached.status
                : isStale
                  ? 'stale'
                  : cached.status,
          };
        }
        const empty = this.empty(binding);
        return this.flights.has(binding.scopeKey) ? { ...empty, status: 'loading' } : empty;
      }),
    };
  }

  async refresh(
    agentId: string,
    options: { automatic?: boolean; bypassInterval?: boolean; reason?: QuotaRefreshTriggerReason } = {},
  ): Promise<OfficialQuotaSnapshot> {
    if (this.closed) return this.snapshot();
    const binding = (await this.bindings()).find(item => item.agentId === agentId && item.installed && item.firstParty !== false);
    if (this.closed || !binding || !['eligible', 'unverified'].includes(binding.eligibility) || !binding.read) return this.snapshot();
    const existing = this.flights.get(binding.scopeKey);
    if (existing) { await existing; return this.snapshot(); }
    const cache = this.cache.get(binding.scopeKey);
    const now = this.now();
    // Rate limits remain respected. A manual retry otherwise bypasses the
    // ordinary cache/backoff, including after the user signs in natively.
    if (cache?.value.error === 'rate_limited' && now < cache.retryAt) return this.snapshot();
    if (options.automatic) {
      const last = this.lastAttempt.get(binding.scopeKey);
      const configChanged = options.reason === 'config_changed';
      if (!configChanged && (cache?.value.status === 'auth_required' || cache?.value.status === 'unsupported')) {
        return this.snapshot();
      }
      if (!options.bypassInterval && cache && now < cache.retryAt) {
        return this.snapshot();
      }
      const hydrated = Boolean(cache?.hydrated);
      const resetPassed = Boolean(cache && this.hasPassedWindowReset(cache.value, now));
      if (!hydrated && !resetPassed) {
        if (options.bypassInterval) {
          if (options.reason === 'high_usage_turn'
            && last !== undefined && now - last < this.highUsageCooldownMs) {
            return this.snapshot();
          }
        } else if (last !== undefined && now - last < OFFICIAL_QUOTA_INTERVAL_MS) {
          return this.snapshot();
        }
      }
    }
    this.lastAttempt.set(binding.scopeKey, now);
    const flight = this.query(binding).finally(() => this.flights.delete(binding.scopeKey));
    this.flights.set(binding.scopeKey, flight);
    await flight;
    return this.snapshot();
  }

  private async query(binding: OfficialQuotaBinding): Promise<void> {
    const abort = new AbortController();
    this.controllers.add(abort);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled: (() => void) | undefined;
    let release: (() => void) | undefined;
    try {
      const response = await Promise.race([
        (async () => {
          release = await this.acquire(abort.signal);
          abort.signal.throwIfAborted();
          // Uninstall/account switch while queued must not start a stale request.
          const before = await this.bindings();
          abort.signal.throwIfAborted();
          if (!before.some(item => item.agentId === binding.agentId && item.scopeKey === binding.scopeKey
            && item.installed && item.firstParty !== false && ['eligible', 'unverified'].includes(item.eligibility))) return null;
          const value = await binding.read!(abort.signal);
          abort.signal.throwIfAborted();
          const after = await this.bindings();
          abort.signal.throwIfAborted();
          return after.some(item => item.agentId === binding.agentId && item.scopeKey === binding.scopeKey
            && item.installed && item.firstParty !== false) ? { value } : null;
        })(),
        new Promise<never>((_, reject) => {
          cancelled = () => reject(abort.signal.reason);
          abort.signal.addEventListener('abort', cancelled, { once: true });
          timer = setTimeout(() => abort.abort(new QuotaReadError('timeout')), this.timeoutMs);
        }),
      ]);
      if (response === null) return;
      const result = response.value;
      if (!result || typeof result !== 'object') throw new QuotaReadError('invalid_response');
      if ('status' in result) {
        if (!isProxyOfficialQuotaReadResult(result)) throw new QuotaReadError('invalid_response');
        if (result.source !== binding.source) throw new QuotaReadError('invalid_response');
        const prior = this.cache.get(binding.scopeKey);
        // Only wipe prior cache when an explicit account switch is proven by
        // a changed non-null authRevision, or when the account becomes auth_required / excluded.
        if (result.authRevision && prior?.authRevision && result.authRevision !== prior.authRevision) {
          this.cache.delete(binding.scopeKey);
          this.deletePersisted(binding.scopeKey);
        }
        if (result.status === 'error') throw new QuotaReadError(result.error!, 0, result.authRevision);
        const eligibility = result.status === 'ready' ? 'eligible'
          : result.status === 'auth_required' ? 'auth_required' : 'unsupported';
        if (result.status === 'auth_required' || result.status === 'unsupported') {
          console.warn(`[quota] ${binding.pluginId}: ${result.status} (${binding.source ?? 'runtime'})`);
        }
        const entry: Cache = {
          failures: 0,
          retryAt: 0,
          authRevision: result.authRevision,
          excluded: result.status === 'excluded',
          hydrated: false,
          value: {
            ...this.empty(binding),
            eligibility,
            windows: result.windows,
            balances: result.balances,
            status: result.status === 'excluded' ? 'unsupported' : result.status,
            fetchedAt: this.now(),
            freshness: 'fresh',
            error: null,
          },
        };
        this.cache.set(binding.scopeKey, entry);
        this.persistEntry(binding, entry);
        if (result.status === 'ready') this.scheduleResetTimer(binding, entry.value);
        return;
      }
      if (!isOfficialQuotaData(result)) throw new QuotaReadError('invalid_response');
      const entry: Cache = {
        failures: 0,
        retryAt: 0,
        hydrated: false,
        value: {
          ...this.empty(binding),
          ...result,
          status: 'ready',
          fetchedAt: this.now(),
          freshness: 'fresh',
          error: null,
        },
      };
      this.cache.set(binding.scopeKey, entry);
      this.persistEntry(binding, entry);
      this.scheduleResetTimer(binding, entry.value);
    } catch (error) {
      if (this.closed) return;
      const prior = this.cache.get(binding.scopeKey);
      const failures = (prior?.failures ?? 0) + 1;
      const code = error instanceof QuotaReadError ? error.code : 'unavailable';
      console.warn(`[quota] ${binding.pluginId}: ${code} (${binding.source ?? 'runtime'})`);
      const clearPrior = code === 'auth_required';
      const retained = !clearPrior && prior?.value.fetchedAt != null
        && (prior.value.windows.length > 0 || prior.value.balances.length > 0);
      const nextValue: OfficialQuotaAccount = retained
        ? {
            ...prior!.value,
            label: binding.label,
            agentIds: [binding.agentId],
            status: 'stale',
            freshness: 'stale',
            error: code,
          }
        : {
            ...this.empty(binding),
            eligibility: code === 'auth_required' ? 'auth_required' : binding.eligibility,
            status: code === 'auth_required' ? 'auth_required' : 'error',
            error: code,
            freshness: 'none',
          };
      const entry: Cache = {
        failures,
        retryAt: code === 'auth_required'
          ? Number.POSITIVE_INFINITY
          : this.now() + Math.max(
              error instanceof QuotaReadError ? error.retryAfterMs : 0,
              Math.min(300_000, 5_000 * 2 ** Math.min(failures, 6)),
            ),
        authRevision: clearPrior
          ? null
          : (error instanceof QuotaReadError && error.authRevision !== undefined && error.authRevision !== null
            ? error.authRevision
            : prior?.authRevision ?? null),
        hydrated: false,
        value: nextValue,
      };
      this.cache.set(binding.scopeKey, entry);
      this.persistEntry(binding, entry);
    } finally {
      if (timer) clearTimeout(timer);
      if (cancelled) abort.signal.removeEventListener('abort', cancelled);
      this.controllers.delete(abort);
      abort.abort();
      release?.();
    }
  }

  private async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.active < this.concurrency) this.active += 1;
    else await new Promise<void>((resolve, reject) => {
      const ready = () => { signal.removeEventListener('abort', cancelled); resolve(); };
      const cancelled = () => {
        const index = this.waiters.indexOf(ready);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(signal.reason);
      };
      this.waiters.push(ready);
      signal.addEventListener('abort', cancelled, { once: true });
    });
    return () => {
      const next = this.waiters.shift();
      if (next) next();
      else this.active -= 1;
    };
  }

  private empty(binding: OfficialQuotaBinding): OfficialQuotaAccount {
    return {
      accountKey: binding.scopeKey,
      agentIds: [binding.agentId],
      pluginId: binding.pluginId,
      ...(binding.source ? { source: binding.source } : {}),
      label: binding.label,
      eligibility: binding.eligibility,
      status: binding.eligibility === 'eligible' ? 'unverified' : binding.eligibility,
      fetchedAt: null,
      freshness: 'none',
      error: null,
      windows: [],
      balances: [],
    };
  }

  private hasPassedWindowReset(value: OfficialQuotaAccount, now: number): boolean {
    return value.windows.some(
      window => window.resetAt !== null && window.resetAt > 0 && window.resetAt <= now
        && (value.fetchedAt === null || window.resetAt > value.fetchedAt),
    );
  }

  private expired(value: OfficialQuotaAccount, now: number): boolean {
    // A reset at the Unix epoch is a Proxy's "never used" placeholder (agy
    // sends it for untouched buckets), not a reset that has already passed.
    return value.fetchedAt === null || now - value.fetchedAt >= OFFICIAL_QUOTA_INTERVAL_MS
      || value.windows.some(window => window.resetAt !== null && window.resetAt > 0 && window.resetAt <= now);
  }
}
