import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_TRANSLATION_PREFERENCES,
  isTranslationConfigured,
  type TranslationRecord,
} from '@gian/shared';
import {
  cancelImTranslation,
  loadImTranslationState,
  setImAutoTranslation,
  translateImText,
  type TranslationState,
} from '../operations/translation.js';
import { useOperationDispatchOptional } from '../operations/use-operations.js';
import { useT } from '../i18n/index.js';
import type { ReadingTranslation } from './use-translation.js';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Channel-scoped translation controller for IM surfaces (Bot DM, Group Channel,
 * and Threads):
 * - Outgoing messages: opt-in auto-translate toggle persisted per channel.
 * - Incoming messages: strictly manual on-demand Translate (never automatic),
 *   with Host-backed caching so re-opening preserves previously translated rows.
 */
export function useImTranslation(scopeId: string | null) {
  const t = useT();
  const dispatch = useOperationDispatchOptional();
  const [state, setState] = useState<TranslationState>({
    enabled: false,
    results: [],
    automatic: {},
    preferences: { ...DEFAULT_TRANSLATION_PREFERENCES },
  });
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reading, setReading] = useState<Record<string, ReadingTranslation>>({});
  const [expandOverride, setExpandOverride] = useState<Record<string, boolean>>({});
  const requests = useRef(new Map<string, AbortController>());
  const alive = useRef(true);
  const refreshSeq = useRef(0);
  const appliedRevision = useRef(-1);
  const appliedConfigRevision = useRef(-1);

  const refresh = useCallback(async () => {
    if (!scopeId) return;
    const seq = ++refreshSeq.current;
    try {
      const next = await loadImTranslationState(scopeId);
      if (!next?.preferences || !Array.isArray(next.results)) return;
      if (!alive.current || seq !== refreshSeq.current) return;
      if (typeof next.revision === 'number' && next.revision < appliedRevision.current) return;
      if (typeof next.configRevision === 'number' && next.configRevision < appliedConfigRevision.current) return;
      if (typeof next.revision === 'number') appliedRevision.current = next.revision;
      if (typeof next.configRevision === 'number') appliedConfigRevision.current = next.configRevision;
      setState(next);
      setReady(true);
      setError(next.enabled && !isTranslationConfigured(next.preferences) ? t('translation.configureFirst') : '');
    } catch {
      // Quietly stay unavailable when IM translation endpoints are not mounted (e.g. fixture harness).
    }
  }, [scopeId, t]);

  useEffect(() => {
    alive.current = true;
    appliedRevision.current = -1;
    appliedConfigRevision.current = -1;
    setReady(false);
    setSaving(false);
    setError('');
    setReading({});
    setExpandOverride({});
    setState({
      enabled: false,
      results: [],
      automatic: {},
      preferences: { ...DEFAULT_TRANSLATION_PREFERENCES },
    });
    if (!scopeId) return () => { alive.current = false; };
    void refresh();
    const expectedNotifyId = `im:${scopeId}`;
    const onHostUpdate = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string }>).detail;
      if (!alive.current) return;
      if (!detail || detail.sessionId === '' || detail.sessionId === expectedNotifyId) void refresh();
    };
    window.addEventListener('gian:translation-updated', onHostUpdate);
    window.addEventListener('gian:translation-settings', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      alive.current = false;
      window.removeEventListener('gian:translation-updated', onHostUpdate);
      window.removeEventListener('gian:translation-settings', refresh);
      window.removeEventListener('focus', refresh);
      for (const [id, controller] of requests.current) {
        controller.abort();
        void cancelImTranslation(scopeId, id, dispatch).catch(() => undefined);
      }
      requests.current.clear();
    };
  }, [scopeId, refresh, dispatch]);

  const toggle = useCallback(async (enabled: boolean) => {
    if (!scopeId || saving) return;
    if (enabled && !isTranslationConfigured(state.preferences)) {
      setError(t('translation.configureFirst'));
      return;
    }
    setSaving(true);
    setError('');
    try {
      await setImAutoTranslation(scopeId, enabled, dispatch);
      await refresh();
    } catch (err) {
      if (alive.current) setError(errorMessage(err));
    } finally {
      if (alive.current) setSaving(false);
    }
  }, [scopeId, saving, state.preferences, t, dispatch, refresh]);

  const translateSend = useCallback(async (text: string, signal?: AbortSignal): Promise<TranslationRecord> => {
    if (!scopeId) throw new Error('Translation is unavailable.');
    if (!isTranslationConfigured(state.preferences)) {
      throw new Error(t('translation.configureFirst'));
    }
    const requestId = crypto.randomUUID();
    const controller = new AbortController();
    const onAbort = () => {
      controller.abort();
      void cancelImTranslation(scopeId, requestId, dispatch).catch(() => undefined);
    };
    if (signal?.aborted) throw new Error('Translation cancelled.');
    signal?.addEventListener('abort', onAbort, { once: true });
    requests.current.set(requestId, controller);
    try {
      return await translateImText(
        scopeId,
        { requestId, text, purpose: 'send' },
        controller.signal,
        dispatch,
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
      requests.current.delete(requestId);
    }
  }, [scopeId, state.preferences, t, dispatch]);

  const matchesCurrent = useCallback((record: TranslationRecord, sourceId: string, text: string): boolean => (
    record.purpose === 'read'
    && record.sourceId === sourceId
    && record.sourceText === text
    && record.targetLanguage === state.preferences.reading_language
    && record.agentId === state.preferences.agent_id
    && record.model === state.preferences.model
  ), [state.preferences]);

  const cachedRecord = useCallback((sourceId: string, text: string): TranslationRecord | undefined => (
    state.results.find(record => matchesCurrent(record, sourceId, text))
  ), [state.results, matchesCurrent]);

  const result = useCallback((sourceId: string, text: string): ReadingTranslation => {
    const local = reading[sourceId];
    if (local) {
      if (local.pending || local.error) return local;
      if (local.record && matchesCurrent(local.record, sourceId, text)) return local;
    }
    const persisted = cachedRecord(sourceId, text);
    return persisted ? { pending: false, record: persisted } : { pending: false };
  }, [reading, matchesCurrent, cachedRecord]);

  const isReadExpanded = useCallback((sourceId: string, text: string): boolean => {
    if (Object.hasOwn(expandOverride, sourceId)) return expandOverride[sourceId] === true;
    // Persisted manual translations reopen visible; untouched messages stay collapsed.
    return Boolean(cachedRecord(sourceId, text));
  }, [expandOverride, cachedRecord]);

  const read = useCallback(async (sourceId: string, text: string) => {
    if (!scopeId || !text.trim()) return;
    if (!isTranslationConfigured(state.preferences)) {
      setExpandOverride(current => ({ ...current, [sourceId]: true }));
      setReading(current => ({ ...current, [sourceId]: { pending: false, error: t('translation.configureFirst') } }));
      return;
    }
    const requestId = crypto.randomUUID();
    const controller = new AbortController();
    requests.current.set(requestId, controller);
    setExpandOverride(current => ({ ...current, [sourceId]: true }));
    setReading(current => ({ ...current, [sourceId]: { pending: true } }));
    try {
      const record = await translateImText(
        scopeId,
        { requestId, text, purpose: 'read', sourceId },
        controller.signal,
        dispatch,
      );
      if (!alive.current) return;
      setReading(current => ({ ...current, [sourceId]: { pending: false, record } }));
      setState(current => ({
        ...current,
        results: [...current.results.filter(item => item.id !== record.id), record],
      }));
    } catch (err) {
      if (!alive.current) return;
      setReading(current => ({ ...current, [sourceId]: { pending: false, error: errorMessage(err) } }));
    } finally {
      requests.current.delete(requestId);
    }
  }, [scopeId, state.preferences, t, dispatch]);

  const toggleRead = useCallback((sourceId: string, text: string) => {
    if (isReadExpanded(sourceId, text)) {
      setExpandOverride(current => ({ ...current, [sourceId]: false }));
      return;
    }
    setExpandOverride(current => ({ ...current, [sourceId]: true }));
    const current = result(sourceId, text);
    if (current.record || current.pending) return;
    void read(sourceId, text);
  }, [isReadExpanded, result, read]);

  return {
    scopeId,
    state,
    ready,
    saving,
    error,
    clearError: useCallback(() => setError(''), []),
    toggle,
    translateSend,
    result,
    isReadExpanded,
    read,
    toggleRead,
  };
}

export type ImTranslationController = ReturnType<typeof useImTranslation>;

export const ImTranslationContext = createContext<ImTranslationController | null>(null);

export function useImTranslationContext(): ImTranslationController | null {
  return useContext(ImTranslationContext);
}
