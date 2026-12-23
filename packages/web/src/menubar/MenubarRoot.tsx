import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getSkinEntry } from '@gian/shared';
import type {
  GianMenubarBridge,
  MenubarAppearance,
  MenubarPreferences,
  OfficialQuotaSnapshot,
  UsageSelection,
} from '@gian/shared';
import { MenubarApp } from './MenubarApp.js';
import { quotaRefreshKey } from './quota-row.js';
import type { QuotaLoadState } from './QuotaSection.js';
import {
  canRefreshQuota,
  hasSnapshotV2,
  isRefreshInFlightError,
  usageViewFromV1,
  usageViewFromV2,
  type MenubarBridgeVersion,
  type MenubarUsageView,
} from './v2-types.js';

const DEFAULT_SELECTION: UsageSelection = { mode: 'calendar', period: 'day' };

/** Bridge-bound container: owns all data flow between window.gianMenubar and
 * the purely presentational MenubarApp. Late responses for a superseded
 * selection are discarded. An 0.8.3 bridge (getSnapshotV2) supplies active
 * tokens and the Official Quota cache in one read; an older bridge falls back
 * to the v1 snapshot, mapped into the same view, with quota read-only. The v1
 * Todo fields are ignored. Official Quota owns its loading/error/retry state,
 * independently of local token connectivity. Only an explicit row Refresh
 * queries an account; scheduled refreshes belong to the Host. */
export function MenubarRoot({ bridge }: { bridge: GianMenubarBridge }) {
  const source = useMemo<MenubarBridgeVersion>(() => (hasSnapshotV2(bridge) ? 'v2' : 'v1'), [bridge]);
  const refreshAllowed = useMemo(() => canRefreshQuota(bridge), [bridge]);
  const [appearance, setAppearance] = useState<MenubarAppearance | null>(null);
  const [preferences, setPreferences] = useState<MenubarPreferences | null>(null);
  const [selection, setSelection] = useState<UsageSelection>(DEFAULT_SELECTION);
  const [usage, setUsage] = useState<MenubarUsageView | null>(null);
  const [quota, setQuota] = useState<OfficialQuotaSnapshot | null>(null);
  const [quotaExpanded, setQuotaExpanded] = useState(true);
  const [quotaRefreshing, setQuotaRefreshing] = useState<ReadonlySet<string>>(new Set());
  const [quotaLoadState, setQuotaLoadState] = useState<QuotaLoadState>('idle');
  const [quotaRefreshErrors, setQuotaRefreshErrors] = useState<ReadonlySet<string>>(new Set());
  const [disconnected, setDisconnected] = useState(false);
  const [openedTick, setOpenedTick] = useState(0);

  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const quotaExpandedRef = useRef(quotaExpanded);
  quotaExpandedRef.current = quotaExpanded;
  const usageRef = useRef(usage);
  usageRef.current = usage;
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const snapshotSeq = useRef(0);
  const quotaReadSeq = useRef(0);
  const quotaRef = useRef<OfficialQuotaSnapshot | null>(null);
  const quotaFlights = useRef(new Set<string>());

  const acceptQuota = useCallback((next: OfficialQuotaSnapshot) => {
    if (quotaRef.current && next.asOf < quotaRef.current.asOf) return false;
    quotaRef.current = next;
    setQuota(next);
    const keys = new Set(next.accounts.map(quotaRefreshKey));
    setQuotaRefreshErrors(previous => new Set([...previous].filter(key => keys.has(key))));
    return true;
  }, []);

  useEffect(() => {
    if (!appearance) return;
    const skin = getSkinEntry(appearance.skin);
    // As in the app (theme.ts skinAttributes): the skin's own mode, so the
    // legacy warm palette never mixes into a skin's tokens.
    document.body.dataset.theme = skin.mode;
    document.body.dataset.skin = skin.id;
    document.body.dataset.sidebarKind = skin.kind;
    document.body.dataset.sidebarTranslucency = skin.translucency.adjustable ? 'adjustable' : 'locked';
    document.body.dataset.glass = appearance.glass ? 'on' : 'off';
    document.body.style.setProperty('--frame-opacity', String(appearance.opacity));
  }, [appearance]);

  const fetchSnapshot = useCallback(async (sel: UsageSelection) => {
    const seq = ++snapshotSeq.current;
    try {
      if (hasSnapshotV2(bridge)) {
        const next = await bridge.getSnapshotV2(sel);
        if (seq !== snapshotSeq.current) return;
        setUsage(usageViewFromV2(next));
        // The snapshot carries its own Official Quota cache read; the newer
        // asOf wins against getQuota results.
        if (acceptQuota(next.officialQuota)) setQuotaLoadState(state => (state === 'loading' ? state : 'ready'));
      } else {
        const next = await bridge.getSnapshot(sel);
        if (seq !== snapshotSeq.current) return;
        setUsage(usageViewFromV1(next));
      }
      setDisconnected(false);
    } catch {
      if (seq !== snapshotSeq.current) return;
      setDisconnected(true);
    }
  }, [bridge, acceptQuota]);

  const loadQuota = useCallback(async () => {
    const seq = ++quotaReadSeq.current;
    setQuotaLoadState('loading');
    try {
      const cached = await bridge.getQuota();
      if (seq !== quotaReadSeq.current) return;
      acceptQuota(cached);
      setQuotaLoadState('ready');
    } catch {
      if (seq === quotaReadSeq.current) setQuotaLoadState('error');
    }
  }, [bridge, acceptQuota]);

  /** Explicit owner action only: never called on a timer or a change event.
   * A 409 means the Host already has this refresh in flight; it is not an
   * error, so the panel re-reads the cache once instead of retrying. */
  const refreshAgent = useCallback(async (agentId: string) => {
    if (!refreshAllowed) return;
    const account = quotaRef.current?.accounts.find(item => item.agentIds.includes(agentId));
    if (!account || !['eligible', 'unverified', 'auth_required'].includes(account.eligibility)) return;
    if (quotaFlights.current.has(agentId)) return;
    quotaFlights.current.add(agentId);
    setQuotaRefreshing(prev => new Set(prev).add(agentId));
    const clearError = () => setQuotaRefreshErrors(previous => {
      const nextErrors = new Set(previous); nextErrors.delete(agentId); return nextErrors;
    });
    try {
      const next = await bridge.refreshQuota(agentId);
      acceptQuota(next);
      clearError();
    } catch (error) {
      if (isRefreshInFlightError(error)) {
        clearError();
        void loadQuota();
      } else if (quotaRef.current?.accounts.some(item => quotaRefreshKey(item) === agentId)) {
        setQuotaRefreshErrors(previous => new Set(previous).add(agentId));
      }
    } finally {
      quotaFlights.current.delete(agentId);
      setQuotaRefreshing(prev => {
        const next = new Set(prev);
        next.delete(agentId);
        return next;
      });
    }
  }, [bridge, acceptQuota, loadQuota, refreshAllowed]);

  useEffect(() => { void loadQuota(); }, [loadQuota]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [nextAppearance, nextPreferences] = await Promise.all([
          bridge.getAppearance(),
          bridge.getPreferences(),
        ]);
        if (cancelled) return;
        setAppearance(nextAppearance);
        setPreferences(nextPreferences);
        setSelection(nextPreferences.selection);
        await fetchSnapshot(nextPreferences.selection);
      } catch {
        if (!cancelled) setDisconnected(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge, fetchSnapshot]);

  useEffect(() => bridge.onChanged(change => {
    if (change.type === 'appearance') {
      setAppearance(change.appearance);
    } else if (change.type === 'local') {
      void fetchSnapshot(selectionRef.current);
      if (quotaExpandedRef.current) void loadQuota();
    } else if (change.type === 'quota') {
      if (quotaExpandedRef.current) void loadQuota();
    } else if (change.type === 'opened') {
      setQuotaExpanded(true);
      quotaExpandedRef.current = true;
      quotaReadSeq.current++;
      setQuotaLoadState(quotaRef.current ? 'ready' : 'idle');
      setOpenedTick(tick => tick + 1);
      void fetchSnapshot(selectionRef.current);
      void loadQuota();
    }
  }), [bridge, fetchSnapshot, loadQuota]);

  useEffect(() => () => { quotaReadSeq.current++; }, [bridge]);

  const onSelectSelection = useCallback((next: UsageSelection) => {
    if (next.mode === selectionRef.current.mode && next.period === selectionRef.current.period) return;
    setSelection(next);
    void fetchSnapshot(next);
    const prefs = preferencesRef.current;
    if (prefs) {
      const updated = { ...prefs, selection: next };
      setPreferences(updated);
      void bridge.setPreferences(updated).then(setPreferences, () => {});
    }
  }, [bridge, fetchSnapshot]);

  const onQuotaExpandedChange = useCallback((expanded: boolean) => {
    quotaExpandedRef.current = expanded;
    setQuotaExpanded(expanded);
    if (expanded) void loadQuota();
  }, [loadQuota]);

  // showTodoCount is retired: it passes through unchanged and nothing reads it.
  const onPreferencesChange = useCallback((next: MenubarPreferences) => {
    setPreferences(next);
    void bridge.setPreferences(next).then(setPreferences, () => {});
  }, [bridge]);

  const onClearStats = useCallback(() => {
    const generation = usageRef.current?.today.generation;
    if (generation == null) return;
    void bridge.clearUsage({ generation, idempotencyKey: crypto.randomUUID() })
      .then(() => fetchSnapshot(selectionRef.current), () => setDisconnected(true));
  }, [bridge, fetchSnapshot]);

  const onHide = useCallback(() => {
    void bridge.hide().catch(() => {});
  }, [bridge]);

  return (
    <MenubarApp
      usage={usage}
      source={source}
      selection={selection}
      quota={quota}
      quotaExpanded={quotaExpanded}
      quotaRefreshing={quotaRefreshing}
      quotaLoadState={quotaLoadState}
      quotaRefreshFailed={quotaRefreshErrors.size > 0}
      canRefreshQuota={refreshAllowed}
      preferences={preferences}
      disconnected={disconnected}
      openedTick={openedTick}
      onSelectSelection={onSelectSelection}
      onQuotaExpandedChange={onQuotaExpandedChange}
      onQuotaRefresh={agentId => { void refreshAgent(agentId); }}
      onQuotaRetry={() => { void loadQuota(); }}
      onPreferencesChange={onPreferencesChange}
      onClearStats={onClearStats}
      onHide={onHide}
    />
  );
}
