/**
 * Socket wiring for the IM after v0.8.4 removed Company IM:
 * - host-go `im:*` frames publish live conversation refresh events for the
 *   local IM (`im:message_updated`, `im:changed`, `im:message_failed`,
 *   `im:message_pending`);
 * - directory/status frames (and every connect / reconnect) bump the IM
 *   directory version the remote bot directory readers watch; chat traffic
 *   does not;
 * - leftover Company IM enrollment frames from the Host (`im:status`
 *   enrolled, `auth_failed`) are absorbed without throwing.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { useState } from 'react';
import type { ServerToClientMessage } from '@gian/shared';
import { describe, expect, it, vi } from 'vitest';
import { useAppSocket } from '../src/controllers/use-app-socket.js';
import type { GianWs, WsListener, WsStateListener } from '../src/ws.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import { createOperationStore } from '../src/operations/store.js';
import { useImDirectoryVersion } from '../src/conversations/im-directory.js';
import { clearScopeMemory, readDraft } from '../src/conversations/scope-memory.js';
import { subscribeImLiveRefresh, type ImLiveRefreshEvent } from '../src/conversations/im-live-refresh.js';
import { mockFetch } from './setup.js';

vi.mock('../src/api.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    loadSessions: vi.fn(async () => []),
    loadWorkspaces: vi.fn(async () => []),
  };
});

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

function setupSocket() {
  const ws = new FakeWs();
  const operationStore = createOperationStore();
  const ops = { dispatch: vi.fn() } as unknown as OperationDispatcher;
  const hook = renderHook(() => {
    const [pendingBySession, setPendingBySession] = useState<Record<string, boolean>>({});
    useAppSocket({
      authStatus: 'authenticated',
      ws: ws as unknown as GianWs,
      sessionsRef: { current: [] },
      itemsBySessionRef: { current: {} },
      activeSessionIdRef: { current: null },
      pendingFirstMessageRef: { current: null },
      setWsState: vi.fn(),
      setWsAttempt: vi.fn(),
      setAuthed: vi.fn(),
      setWorkspaces: vi.fn(),
      setSessions: vi.fn(),
      setSideChats: vi.fn(),
      sideChatsRef: { current: [] },
      setItemsBySidechat: vi.fn(),
      setPendingBySidechat: vi.fn(),
      setSystemConfig: vi.fn(),
      setRunner: vi.fn(),
      setActiveSessionId: vi.fn(),
      setItemsBySession: vi.fn(),
      setPendingBySession,
      setQueueBySession: vi.fn(),
      setPlanStateBySession: vi.fn(),
      markSessionHistoryLive: vi.fn(),
      rebuildSessionHistory: vi.fn(),
      operationStore,
      ops,
    });
    return pendingBySession;
  });
  return { ws, unmountSocket: hook.unmount };
}

function stateSync(): ServerToClientMessage {
  return {
    type: 'state_sync',
    runner: {},
    sessions: [],
    workspaces: [],
    tasks: [],
    approvals: [],
    config: {},
  } as unknown as ServerToClientMessage;
}

/** What a Host that was enrolled in Company IM before v0.8.4 still reports. */
const LEFTOVER_ENROLLED_STATUS = {
  state: 'enrolled',
  server_url: 'https://im.example.test',
  connectionState: 'connected',
  device_id: 'dev-1',
  device_label: 'Studio',
  member: { id: 'mem-1', handle: 'ada', display_name: 'Ada' },
};

describe('useAppSocket IM wiring (v0.8.4)', () => {
  it('publishes live conversation refresh events on im:message_updated, im:changed, im:message_failed, and im:message_pending', async () => {
    const { ws, unmountSocket } = setupSocket();
    const events: ImLiveRefreshEvent[] = [];
    const unsubscribe = subscribeImLiveRefresh(event => events.push(event));

    act(() => {
      ws.emit({
        type: 'im:message_updated',
        conversation_id: 'c-live',
        message: { id: 'm-1', body: 'Edited live', edited_at: '2026-01-01T00:02:00.000Z' },
      });
      ws.emit({
        type: 'im:changed',
        scope: 'message',
        conversation_id: 'c-live',
        revision: 7,
      });
      ws.emit({
        type: 'im:message_pending',
        conversation_id: 'c-live',
        message_id: 'm-2',
        client_msg_id: 'cm-2',
      } as unknown as ServerToClientMessage);
      ws.emit({
        type: 'im:message_failed',
        conversation_id: 'c-live',
        message_id: 'm-3',
        client_msg_id: 'cm-3',
        error: 'Relay unreachable',
      } as unknown as ServerToClientMessage);
    });

    expect(events).toEqual([
      {
        type: 'im:message_updated',
        conversationId: 'c-live',
        message: { id: 'm-1', body: 'Edited live', edited_at: '2026-01-01T00:02:00.000Z' },
      },
      {
        type: 'im:changed',
        conversationId: 'c-live',
        scope: 'message',
        revision: 7,
      },
      {
        type: 'im:message_pending',
        conversationId: 'c-live',
        messageId: 'm-2',
        clientMsgId: 'cm-2',
      },
      {
        type: 'im:message_failed',
        conversationId: 'c-live',
        messageId: 'm-3',
        clientMsgId: 'cm-3',
        error: 'Relay unreachable',
      },
    ]);

    unsubscribe();
    unmountSocket();
  });

  it('brings a draft that was written in another window (v0.8.5)', async () => {
    const { ws, unmountSocket } = setupSocket();
    const drafts = [{ conversation_id: 'c1', root_id: null, body: 'from the other window', updated_at: '2026-12-20 09:00:00', revision: 3 }];
    mockFetch(async () => Response.json({ drafts }));
    act(() => { ws.emit({ type: 'im:drafts', drafts }); });
    await waitFor(() => expect(readDraft('c1').text).toBe('from the other window'));
    clearScopeMemory();
    unmountSocket();
  });

  it('bumps the IM directory version only on directory/status frames, not chat messages or reactions (P1-5)', () => {
    const { ws, unmountSocket } = setupSocket();
    const { result, unmount } = renderHook(() => useImDirectoryVersion());
    const initial = result.current;

    // Non-directory chat traffic must NOT bump directoryVersion.
    act(() => {
      ws.emit({ type: 'im:message', conversation_id: 'c1', message: {}, delivery: 'sent' });
      ws.emit({ type: 'im:message_updated', conversation_id: 'c1', message: {} });
      ws.emit({ type: 'im:reaction', conversation_id: 'c1', message_id: 'm1', reactions: [] });
      ws.emit({ type: 'im:receipt', conversation_id: 'c1', receipt: {} });
      ws.emit({ type: 'im:working', items: [] });
      ws.emit({ type: 'im:drafts', drafts: [] });
      ws.emit({ type: 'im:read', read_cursor: {} });
      ws.emit({ type: 'im:changed', scope: 'message', conversation_id: 'c1', revision: 1 });
      ws.emit({ type: 'im:changed', scope: 'reaction', conversation_id: 'c1', revision: 2 });
    });
    expect(result.current).toBe(initial);

    // Directory / status / sync events MUST bump directoryVersion.
    act(() => { ws.emit({ type: 'im:member', member: {}, reason: 'onboarded' }); });
    expect(result.current).toBe(initial + 1);

    act(() => { ws.emit({ type: 'im:status', status: LEFTOVER_ENROLLED_STATUS }); });
    expect(result.current).toBe(initial + 2);

    act(() => { ws.emit({ type: 'im:changed', scope: 'member', revision: 3 }); });
    expect(result.current).toBe(initial + 3);

    act(() => { ws.emit({ type: 'im:changed', scope: 'sync', revision: 4 }); });
    expect(result.current).toBe(initial + 4);

    unmount();
    unmountSocket();
  });

  it('absorbs leftover Company IM enrollment frames without throwing', () => {
    const { ws, unmountSocket } = setupSocket();
    const events: ImLiveRefreshEvent[] = [];
    const unsubscribe = subscribeImLiveRefresh(event => events.push(event));
    expect(() => act(() => {
      ws.emit({ type: 'im:status', status: LEFTOVER_ENROLLED_STATUS } as unknown as ServerToClientMessage);
      ws.emit({ type: 'im:status', status: { ...LEFTOVER_ENROLLED_STATUS, connectionState: 'auth_failed' } } as unknown as ServerToClientMessage);
      ws.emit({ type: 'im:changed', scope: 'bots', revision: 9 } as unknown as ServerToClientMessage);
      ws.emit({ type: 'auth_ok', user: 'tester' } as ServerToClientMessage);
      ws.emit(stateSync());
    })).not.toThrow();
    expect(events.map(event => event.type)).toEqual(['im:changed']);
    unsubscribe();
    unmountSocket();
  });

  it('bumps the IM directory version on connect and reconnect', () => {
    const { ws, unmountSocket } = setupSocket();
    const { result, unmount } = renderHook(() => useImDirectoryVersion());
    const initial = result.current;
    act(() => { ws.emit({ type: 'auth_ok', user: 'tester' } as ServerToClientMessage); });
    expect(result.current).toBe(initial + 1);
    act(() => { ws.emit(stateSync()); });
    expect(result.current).toBe(initial + 2);
    unmount();
    unmountSocket();
  });
});
