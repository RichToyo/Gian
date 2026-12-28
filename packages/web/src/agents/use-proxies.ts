import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProxyCatalogEntry } from '@gian/shared';
import { INTEGRATION_UNINSTALL_BLOCKED_PREFIX, type ProxyCatalogSource, type ProxyItem, type ProxyPluginEntry, type ProxyProgressFrame, type ProxyStatusEvent } from '../api.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatch, useOperationStore, waitForRunSettle } from '../operations/use-operations.js';
import type { GianWs } from '../ws.js';
import { proxiesApi, type ProxiesApi } from './proxy-adapter.js';
import {
  PROXY_POLL_MS,
  eventNeedsRefetch,
  liveFromEvent,
  proxyView,
  shouldPollProxies,
  syncOnOpen,
  type LiveProxyOp,
  type ProxyView,
} from './proxy-model.js';

export type ProxyActionResult = 'ok' | 'failed' | 'unknown';

export interface ProxiesState {
  loaded: boolean;
  /** The list read itself failed (not the catalog source). */
  loadError: string | null;
  source: ProxyCatalogSource | null;
  items: ProxyItem[];
  /** The legacy static kind list (`proxies`), for names and the fallback homepage. */
  legacy: ProxyCatalogEntry[];
  /** The signed catalog's `plugins[]` (homepage links). */
  plugins: ProxyPluginEntry[];
  /** Proxies whose rollback answered 409 ROLLBACK_UNAVAILABLE (Q-PD4). */
  rollbackUnavailable: ReadonlySet<string>;
  view(pluginId: string): ProxyView | null;
  refresh(): Promise<ProxyItem[] | null>;
  sync(options?: { quiet?: boolean; pluginId?: string }): Promise<ProxyItem[] | null>;
  install(pluginId: string, mode: 'install' | 'update'): Promise<ProxyActionResult>;
  rollback(pluginId: string): Promise<ProxyActionResult>;
  uninstall(pluginId: string): Promise<ProxyActionResult>;
}

/** What the page last had of one Host's Proxies: coming back starts from it. */
type LastRead = Pick<ProxiesState, 'source' | 'items' | 'legacy' | 'plugins'>;
const lastReads = new WeakMap<ProxiesApi, LastRead>();

function withError(item: ProxyItem, error: { code: string; message: string } | undefined): ProxyItem {
  if (!error || item.status === 'downloading' || item.status === 'error') return item;
  return { ...item, status: 'error', error };
}

/**
 * The Proxies on the Agents page (agents-page.md §11.4–§11.5): the list,
 * live progress from this window's NDJSON stream and from `proxy:status`,
 * a refetch after every event (Q-PD8), a 2 s poll only while an operation
 * runs and the socket is down, and the `proxy.*` operations with their toasts.
 * Errors stay on the item (banner and detail); only successes toast.
 */
export function useProxies({ ws, onChanged }: { ws?: GianWs | null; onChanged?: () => void }): ProxiesState {
  const t = useT();
  const dispatch = useOperationDispatch();
  const store = useOperationStore();
  const api = proxiesApi(ws);
  const [last] = useState(() => lastReads.get(api));
  const [loaded, setLoaded] = useState(last !== undefined);
  /** The Host has answered this page, not the one before. */
  const [answered, setAnswered] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [source, setSource] = useState<ProxyCatalogSource | null>(last?.source ?? null);
  const [items, setItems] = useState<ProxyItem[]>(last?.items ?? []);
  const [legacy, setLegacy] = useState<ProxyCatalogEntry[]>(last?.legacy ?? []);
  const [plugins, setPlugins] = useState<ProxyPluginEntry[]>(last?.plugins ?? []);
  const [live, setLive] = useState<Record<string, LiveProxyOp>>({});
  const [errors, setErrors] = useState<Record<string, { code: string; message: string }>>({});
  const [rollbackUnavailable, setRollbackUnavailable] = useState<ReadonlySet<string>>(() => new Set());
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const syncedOnOpen = useRef(false);

  const fill = (key: string, values: Record<string, string>) =>
    Object.entries(values).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), t(key));
  const nameOf = (pluginId: string) => itemsRef.current.find(item => item.pluginId === pluginId)?.displayName ?? pluginId;

  const refresh = useCallback(async () => {
    try {
      const body = await api.list();
      setItems(body.catalog.items);
      setSource(body.catalog.source);
      setLegacy(body.proxies);
      setPlugins(body.plugins ?? []);
      setLoadError(null);
      return body.catalog.source.state === 'error' ? null : body.catalog.items;
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
      return null;
    } finally {
      setLoaded(true);
      setAnswered(true);
    }
  }, [api]);

  const refetchItem = useCallback(async (pluginId: string) => {
    try {
      const item = await api.item(pluginId);
      if (!item) { await refresh(); return; }
      setItems(current => current.some(candidate => candidate.pluginId === item.pluginId)
        ? current.map(candidate => candidate.pluginId === item.pluginId ? item : candidate)
        : [...current, item]);
    } catch {
      await refresh();
    }
  }, [api, refresh]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => { if (source) lastReads.set(api, { source, items, legacy, plugins }); }, [api, source, items, legacy, plugins]);

  // Q-PD15: sync on open only on a cold start (catalog `empty`).
  useEffect(() => {
    if (!answered || syncedOnOpen.current || !syncOnOpen(source)) return;
    syncedOnOpen.current = true;
    void (async () => {
      await waitForRunSettle(store, dispatch('proxy.sync', {}).id);
      await refresh();
    })();
  }, [answered, source, dispatch, store, refresh]);

  // `proxy:status` from any window (§11.5).
  useEffect(() => api.subscribe((event: ProxyStatusEvent) => {
    const item = itemsRef.current.find(candidate => candidate.pluginId === event.pluginId) ?? null;
    setLive(current => {
      const next = liveFromEvent(event, current[event.pluginId], item);
      if (!next) {
        if (!(event.pluginId in current)) return current;
        const { [event.pluginId]: _drop, ...rest } = current;
        return rest;
      }
      return { ...current, [event.pluginId]: next };
    });
    if (eventNeedsRefetch(event)) {
      void refetchItem(event.pluginId);
      onChangedRef.current?.();
    }
  }), [api, refetchItem]);

  // Q-PD8: poll only while an operation runs and the socket is down.
  const running = Object.keys(live).length + items.filter(item => item.status === 'downloading').length;
  useEffect(() => {
    if (!shouldPollProxies(running, api.live())) return;
    const timer = setInterval(() => { void refresh(); }, PROXY_POLL_MS);
    return () => clearInterval(timer);
  }, [running, api, refresh]);

  const setLiveOp = (pluginId: string, op: LiveProxyOp | null) => setLive(current => {
    if (!op) {
      if (!(pluginId in current)) return current;
      const { [pluginId]: _drop, ...rest } = current;
      return rest;
    }
    return { ...current, [pluginId]: op };
  });
  const clearError = (pluginId: string) => setErrors(current => {
    if (!(pluginId in current)) return current;
    const { [pluginId]: _drop, ...rest } = current;
    return rest;
  });

  const install = useCallback(async (pluginId: string, mode: 'install' | 'update'): Promise<ProxyActionResult> => {
    clearError(pluginId);
    const target = itemsRef.current.find(item => item.pluginId === pluginId)?.installation.latestVersion ?? undefined;
    setLiveOp(pluginId, { kind: mode, stage: 'downloading', ...(target ? { version: target } : {}) });
    const run = dispatch(mode === 'install' ? 'proxy.install' : 'proxy.update', {
      pluginId,
      onProgress: (frame: ProxyProgressFrame) => setLiveOp(pluginId, {
        kind: mode,
        stage: frame.stage,
        ...(frame.version ?? target ? { version: frame.version ?? target! } : {}),
        ...(frame.bytesDownloaded != null ? { bytesDownloaded: frame.bytesDownloaded } : {}),
        ...(frame.totalBytes != null ? { totalBytes: frame.totalBytes } : {}),
      }),
    });
    const settled = await waitForRunSettle(store, run.id);
    setLiveOp(pluginId, null);
    await refetchItem(pluginId);
    onChangedRef.current?.();
    if (settled.phase === 'confirmed') {
      const version = (settled.result as { plugin?: { version?: string } } | undefined)?.plugin?.version ?? target ?? '';
      if (mode === 'update') {
        setRollbackUnavailable(current => {
          if (!current.has(pluginId)) return current;
          const next = new Set(current);
          next.delete(pluginId);
          return next;
        });
      }
      toast({
        kind: 'success',
        message: mode === 'install'
          ? fill('agents.proxy.toast.installed', { name: nameOf(pluginId) })
          : fill('agents.proxy.toast.updated', { name: nameOf(pluginId), version }),
      });
      return 'ok';
    }
    if (settled.phase === 'timed-out') return 'unknown';
    setErrors(current => ({ ...current, [pluginId]: { code: settled.errorCode ?? 'INSTALL_FAILED', message: settled.error ?? '' } }));
    return 'failed';
  }, [dispatch, store, refetchItem]);

  const sync = useCallback(async (options: { quiet?: boolean; pluginId?: string } = {}): Promise<ProxyItem[] | null> => {
    const settled = await waitForRunSettle(store, dispatch('proxy.sync', {}).id);
    const fresh = await refresh();
    onChangedRef.current?.();
    if (settled.phase !== 'confirmed' || !fresh) return null;
    if (!options.quiet && options.pluginId) {
      const item = fresh.find(candidate => candidate.pluginId === options.pluginId);
      if (item && item.status !== 'update_available') {
        toast({ kind: 'success', message: fill('agents.proxy.toast.upToDate', { name: item.displayName }) });
      }
    }
    return fresh;
  }, [dispatch, store, refresh]);

  const rollback = useCallback(async (pluginId: string): Promise<ProxyActionResult> => {
    const settled = await waitForRunSettle(store, dispatch('proxy.rollback', { pluginId }).id);
    await refetchItem(pluginId);
    onChangedRef.current?.();
    if (settled.phase === 'confirmed') {
      const version = (settled.result as { version?: string | null } | undefined)?.version
        ?? itemsRef.current.find(item => item.pluginId === pluginId)?.installation.installedVersion ?? '';
      toast({ kind: 'success', message: fill('agents.proxy.toast.rolledBack', { name: nameOf(pluginId), version }) });
      return 'ok';
    }
    if (settled.errorCode === 'ROLLBACK_UNAVAILABLE') {
      setRollbackUnavailable(current => new Set(current).add(pluginId));
      toast({ kind: 'info', message: t('agents.proxy.rollback.unavailable') });
      return 'failed';
    }
    if (settled.phase === 'timed-out') return 'unknown';
    setErrors(current => ({ ...current, [pluginId]: { code: settled.errorCode ?? 'ROLLBACK_FAILED', message: settled.error ?? '' } }));
    return 'failed';
  }, [dispatch, store, refetchItem, t]);

  const uninstall = useCallback(async (pluginId: string): Promise<ProxyActionResult> => {
    clearError(pluginId);
    setLiveOp(pluginId, { kind: 'uninstall' });
    const settled = await waitForRunSettle(store, dispatch('proxy.uninstall', { pluginId }).id);
    setLiveOp(pluginId, null);
    await refetchItem(pluginId);
    onChangedRef.current?.();
    if (settled.phase === 'confirmed') {
      toast({ kind: 'success', message: fill('agents.proxy.toast.uninstalled', { name: nameOf(pluginId) }) });
      return 'ok';
    }
    if (settled.phase === 'timed-out') return 'unknown';
    // A refused uninstall leaves the Proxy as the Host reports it (still
    // installed), so it is a toast, not the install-error state.
    toast({ kind: 'error', message: uninstallFailure(settled.error ?? '', nameOf(pluginId)) });
    return 'failed';
  }, [dispatch, store, refetchItem]);

  function uninstallFailure(failure: string, name: string): string {
    if (!failure.startsWith(INTEGRATION_UNINSTALL_BLOCKED_PREFIX)) {
      return fill('agents.proxy.toast.uninstallFailed', { name, reason: failure });
    }
    let detail = '';
    try {
      const conflicts = JSON.parse(failure.slice(INTEGRATION_UNINSTALL_BLOCKED_PREFIX.length)) as Array<{ name: string; runningSessions: number }>;
      detail = conflicts.map(entry => `${entry.name} (${entry.runningSessions})`).join(', ');
    } catch {
      detail = '';
    }
    return t('agents.catalog.uninstallBlocked').replace('{agents}', detail);
  }

  const views = useMemo(() => {
    const map = new Map<string, ProxyView>();
    for (const item of items) map.set(item.pluginId, proxyView(withError(item, errors[item.pluginId]), live[item.pluginId] ?? null));
    return map;
  }, [items, errors, live]);

  return {
    loaded,
    loadError,
    source,
    items,
    legacy,
    plugins,
    rollbackUnavailable,
    view: pluginId => views.get(pluginId) ?? null,
    refresh,
    sync,
    install,
    rollback,
    uninstall,
  };
}
