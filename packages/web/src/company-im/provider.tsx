/**
 * The single injection point for company IM. The app uses the HTTP adapter
 * unless `configureCompanyImApi` (harness, dev, tests) or a
 * `<CompanyImProvider api>` picks another. UI code reads through the hooks
 * below and never calls fetch for company IM.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { CompanyImApi } from './api.js';
import type { ImFailure, ImResult } from './errors.js';
import { createHttpCompanyImApi } from './http.js';
import type { ImConnectionState, ImStatus } from './types.js';

let configured: CompanyImApi | null = null;

/** Replace the app-wide implementation (call before the first render). */
export function configureCompanyImApi(api: CompanyImApi | null): void { configured = api; }

/** The app-wide implementation: the configured one, else the Host's HTTP routes. */
export function companyImApi(): CompanyImApi {
  configured ??= createHttpCompanyImApi();
  return configured;
}

const ApiContext = createContext<CompanyImApi | null>(null);

export function CompanyImProvider({ api, children }: { api: CompanyImApi; children: ReactNode }) {
  return <ApiContext.Provider value={api}>{children}</ApiContext.Provider>;
}

export function useCompanyImApi(): CompanyImApi {
  return useContext(ApiContext) ?? companyImApi();
}

// ---- invalidation: every successful mutation and every adapter push bumps it ----
let version = 0;
const versionListeners = new Set<() => void>();
export function invalidateCompanyIm(): void {
  version += 1;
  for (const listener of versionListeners) listener();
}
function subscribeVersion(listener: () => void) {
  versionListeners.add(listener);
  return () => { versionListeners.delete(listener); };
}

// ---- directory-specific invalidation (member/bot/status/sync only, never chat traffic) ----
let directoryVersion = 0;
const directoryListeners = new Set<() => void>();
export function invalidateCompanyImDirectory(): void {
  directoryVersion += 1;
  for (const listener of directoryListeners) listener();
}
function subscribeDirectoryVersion(listener: () => void) {
  directoryListeners.add(listener);
  return () => { directoryListeners.delete(listener); };
}
/** Subscribes to Company IM directory/status invalidations (`im:status`, `im:member`, directory `im:changed`). */
export function useCompanyImDirectoryVersion(): number {
  return useSyncExternalStore(subscribeDirectoryVersion, () => directoryVersion, () => directoryVersion);
}
function useImVersion(api: CompanyImApi): number {
  useEffect(() => api.subscribe?.(invalidateCompanyIm), [api]);
  return useSyncExternalStore(subscribeVersion, () => version, () => version);
}

export interface ImResource<T> {
  data: T | undefined;
  error: ImFailure | undefined;
  loading: boolean;
  reload(): void;
}

/** Load through the adapter; refetches on invalidation and when `key` changes. `key: null` skips. */
export function useImResource<T>(key: string | null, load: (api: CompanyImApi, signal: AbortSignal) => Promise<ImResult<T>>): ImResource<T> {
  const api = useCompanyImApi();
  const v = useImVersion(api);
  const [local, setLocal] = useState(0);
  const [state, setState] = useState<{ key: string | null; data?: T; error?: ImFailure; loading: boolean }>({ key, loading: key !== null });
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (key === null) { setState({ key, loading: false }); return; }
    const controller = new AbortController();
    setState(prev => ({ key, data: prev.key === key ? prev.data : undefined, error: prev.key === key ? prev.error : undefined, loading: true }));
    loadRef.current(api, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setState(result.ok ? { key, data: result.value, loading: false } : { key, error: result.error, loading: false,
        data: undefined });
    }, () => undefined);
    return () => controller.abort();
  }, [api, key, v, local]);
  const reload = useCallback(() => setLocal(n => n + 1), []);
  const same = state.key === key;
  return { data: same ? state.data : undefined, error: same ? state.error : undefined, loading: same ? state.loading : key !== null, reload };
}

/** Load a directory-scoped resource; refetches only on directory/status/sync invalidations, never chat traffic. */
function useImDirectoryResource<T>(key: string | null, load: (api: CompanyImApi, signal: AbortSignal) => Promise<ImResult<T>>): ImResource<T> {
  const api = useCompanyImApi();
  useEffect(() => api.subscribe?.(invalidateCompanyImDirectory), [api]);
  const v = useCompanyImDirectoryVersion();
  const [local, setLocal] = useState(0);
  const [state, setState] = useState<{ key: string | null; data?: T; error?: ImFailure; loading: boolean }>({ key, loading: key !== null });
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (key === null) { setState({ key, loading: false }); return; }
    const controller = new AbortController();
    setState(prev => ({ key, data: prev.key === key ? prev.data : undefined, error: prev.key === key ? prev.error : undefined, loading: true }));
    loadRef.current(api, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setState(result.ok ? { key, data: result.value, loading: false } : { key, error: result.error, loading: false,
        data: undefined });
    }, () => undefined);
    return () => controller.abort();
  }, [api, key, v, local]);
  const reload = useCallback(() => setLocal(n => n + 1), []);
  const same = state.key === key;
  return { data: same ? state.data : undefined, error: same ? state.error : undefined, loading: same ? state.loading : key !== null, reload };
}

/** Run a mutation; on success every resource refetches. */
export function useImAction<A extends unknown[], T>(run: (api: CompanyImApi, ...args: A) => Promise<ImResult<T>>) {
  const api = useCompanyImApi();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ImFailure | undefined>();
  const runRef = useRef(run);
  runRef.current = run;
  const call = useCallback(async (...args: A): Promise<ImResult<T>> => {
    setPending(true);
    setError(undefined);
    try {
      const result = await runRef.current(api, ...args);
      if (result.ok) invalidateCompanyIm(); else setError(result.error);
      return result;
    } finally { setPending(false); }
  }, [api]);
  const clear = useCallback(() => setError(undefined), []);
  return { call, pending, error, clear };
}

// ---- named hooks over the interface ----
const TRANSIENT_CONNECTION_STATES: ReadonlySet<ImConnectionState> = new Set([
  'connecting',
  'syncing',
  'reconnecting',
]);

export const TRANSIENT_STATUS_POLL_MS = 2000;

export function isTransientImStatus(status: ImStatus | undefined): boolean {
  return status?.state === 'enrolled' && TRANSIENT_CONNECTION_STATES.has(status.connectionState);
}

export function useImStatus(): ImResource<ImStatus> {
  const resource = useImResource('status', (api, s) => api.status(s));
  const transient = isTransientImStatus(resource.data);
  const reload = resource.reload;
  useEffect(() => {
    if (!transient) return;
    const timer = globalThis.setInterval(() => {
      reload();
    }, TRANSIENT_STATUS_POLL_MS);
    return () => { globalThis.clearInterval(timer); };
  }, [transient, reload]);
  return resource;
}
export const useImBots = (enabled = true) => useImResource(enabled ? 'bots' : null, (api, s) => api.bots(s));
export const useImMembers = (enabled = true) => useImDirectoryResource(enabled ? 'members' : null, (api, s) => api.members(s));
export const useImConversations = (enabled = true) =>
  useImResource(enabled ? 'conversations' : null, (api, s) => api.conversations({ limit: 100 }, s));
export const useImConversation = (id: string | null) =>
  useImResource(id && `conversation:${id}`, (api, s) => api.conversation(id!, s));
export const useImMessages = (id: string | null, limit = 50) =>
  useImResource(id && `messages:${id}:${limit}`, (api, s) => api.messages(id!, { limit }, s));
export const useImThread = (id: string | null, rootId: string | null) =>
  useImResource(id && rootId ? `thread:${id}:${rootId}` : null, (api, s) => api.thread(id!, rootId!, { limit: 100 }, s));
export const useImHome = (enabled = true) => useImResource(enabled ? 'home' : null, (api, s) => api.home(s));
export const useImReactions = (id: string | null, messageId: string | null) =>
  useImResource(id && messageId ? `reactions:${id}:${messageId}` : null, (api, s) => api.reactions(id!, messageId!, s));
export const useImReceipts = (conversationId: string | null) =>
  useImResource(conversationId && `receipts:${conversationId}`, (api, s) => api.receipts(conversationId!, s));
export const useImLater = (enabled = true) => useImResource(enabled ? 'later' : null, (api, s) => api.later(s));
export const useImDrafts = (enabled = true) => useImResource(enabled ? 'drafts' : null, (api, s) => api.drafts(s));
export const useImBrowseChannels = (enabled = true) =>
  useImResource(enabled ? 'browse-channels' : null, (api, s) => api.browseChannels(s));
export const useImMentionSearch = (query: string | null, conversationId?: string) =>
  useImResource(query === null ? null : `mentions:${conversationId ?? ''}:${query}`, (api, s) => api.searchMentions(query ?? '', conversationId, s));
