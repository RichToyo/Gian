import { act, renderHook } from '@testing-library/react';
import type { ServerToClientMessage } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppSocket } from '../src/controllers/use-app-socket.js';
import {
  clearComposerCapabilityCaches,
  fetchCatalogCached,
  getCatalogCached,
} from '../src/components/composer/capabilities.js';
import type { GianWs, WsListener, WsStateListener } from '../src/ws.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import type { OperationStore } from '../src/operations/store.js';

vi.mock('../src/api.js', () => ({
  loadSessions: vi.fn(async () => []),
  loadWorkspaces: vi.fn(async () => []),
  loadInboxPage: vi.fn(async () => ({ items: [], next_cursor: null, pending_count: 0, inbox_revision: 0 })),
  loadProxyCapabilities: vi.fn(async (executor: string, agentId?: string | null) => ({
    catalogRevision: `rev-${executor}-${agentId ?? 'default'}`,
    configOptions: [],
    input: [],
    slashCommands: [],
  })),
}));

class FakeWs {
  private listeners = new Set<WsListener>();
  connect = vi.fn();
  disconnect = vi.fn();
  send = vi.fn();
  onMessage(listener: WsListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onState(listener: WsStateListener): () => void {
    listener('closed', 0);
    return () => {};
  }
  emit(message: ServerToClientMessage): void {
    for (const listener of this.listeners) listener(message);
  }
}

describe('useAppSocket catalog:changed invalidation (RC-4)', () => {
  beforeEach(() => {
    clearComposerCapabilityCaches();
  });

  it('invalidates only the matching catalogCache entry when executor+agentId are supplied', async () => {
    await fetchCatalogCached('antigravity', 'ag-1');
    await fetchCatalogCached('antigravity', 'ag-2');
    await fetchCatalogCached('kimi', 'k-1');
    expect(getCatalogCached('antigravity', 'ag-1')).toBeDefined();
    expect(getCatalogCached('antigravity', 'ag-2')).toBeDefined();
    expect(getCatalogCached('kimi', 'k-1')).toBeDefined();

    const ws = new FakeWs();
    const setter = vi.fn();
    renderHook(() => useAppSocket({
      authStatus: 'authenticated',
      ws: ws as unknown as GianWs,
      sessionsRef: { current: [] },
      itemsBySessionRef: { current: {} },
      activeSessionIdRef: { current: null },
      pendingFirstMessageRef: { current: null },
      setWsState: setter,
      setWsAttempt: setter,
      setAuthed: setter,
      setWorkspaces: setter,
      refreshWorkingTrees: vi.fn(),
      setSessions: setter,
      setSideChats: setter,
      sideChatsRef: { current: [] },
      setItemsBySidechat: setter,
      setPendingBySidechat: setter,
      setSystemConfig: setter,
      setRunner: setter,
      setActiveSessionId: setter,
      setItemsBySession: setter,
      setPendingBySession: setter,
      setQueueBySession: setter,
      setPlanStateBySession: setter,
      markSessionHistoryLive: vi.fn(),
      operationStore: { absorbMatchingOverlays: vi.fn() } as unknown as OperationStore,
      ops: { dispatch: vi.fn() } as unknown as OperationDispatcher,
    }));

    act(() => ws.emit({ type: 'catalog:changed', executor: 'antigravity', agentId: 'ag-1' }));
    expect(getCatalogCached('antigravity', 'ag-1')).toBeUndefined();
    expect(getCatalogCached('antigravity', 'ag-2')).toBeDefined();
    expect(getCatalogCached('kimi', 'k-1')).toBeDefined();

    // Omitting agentId invalidates all entries for that executor.
    act(() => ws.emit({ type: 'catalog:changed', executor: 'antigravity' }));
    expect(getCatalogCached('antigravity', 'ag-2')).toBeUndefined();
    expect(getCatalogCached('kimi', 'k-1')).toBeDefined();

    // Omitting executor invalidates all entries.
    act(() => ws.emit({ type: 'catalog:changed' }));
    expect(getCatalogCached('kimi', 'k-1')).toBeUndefined();
  });
});
