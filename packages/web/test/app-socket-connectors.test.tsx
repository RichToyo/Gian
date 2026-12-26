/** `connectors:changed` on the socket: the Host says whose connectors to read again. */
import { act, renderHook } from '@testing-library/react';
import type { ServerToClientMessage } from '@gian/shared';
import { expect, it, vi } from 'vitest';
import { onConnectorsChanged } from '../src/bots/connectors-changed.js';
import { useAppSocket } from '../src/controllers/use-app-socket.js';
import type { GianWs, WsListener, WsStateListener } from '../src/ws.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import type { OperationStore } from '../src/operations/store.js';

vi.mock('../src/api.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/api.js')>(),
  loadSessions: vi.fn(async () => []),
  loadWorkspaces: vi.fn(async () => []),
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

it('tells whose connectors changed, and after a reconnect that any may have', () => {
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
  } as unknown as Parameters<typeof useAppSocket>[0]));

  const changed = vi.fn();
  const stop = onConnectorsChanged(changed);
  act(() => ws.emit({ type: 'connectors:changed', bot_id: 'ada' } as unknown as ServerToClientMessage));
  act(() => ws.emit({ type: 'connectors:changed' } as unknown as ServerToClientMessage));
  expect(changed.mock.calls).toEqual([['ada'], [null]]);
  act(() => ws.emit({ type: 'state_sync', workspaces: [], sessions: [], approvals: [], queue: {}, inbox: { items: [], pending_count: 0, inbox_revision: 0 } } as unknown as ServerToClientMessage));
  expect(changed).toHaveBeenLastCalledWith(null);
  expect(changed).toHaveBeenCalledTimes(3);
  stop();
});
