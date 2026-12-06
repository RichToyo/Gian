/**
 * The other pane streams live (Host `events:subscribe_set`): the client asks
 * for the set, sends it again after every reconnect, records what the Host
 * follows, and reads a newly followed conversation once more — after a read
 * already in flight — so nothing before the subscription is missed.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { useState } from 'react';
import type { ClientToServerMessage, ServerToClientMessage, Session } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEvents } from '../src/api.js';
import {
  __resetEventSubscriptionsForTests,
  onSessionsFollowed,
  requestFollowedSessions,
  useFollowedSessions,
} from '../src/controllers/event-subscriptions.js';
import { useAppSocket } from '../src/controllers/use-app-socket.js';
import { useTranscriptHydration } from '../src/controllers/use-transcript-hydration.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import { createOperationStore } from '../src/operations/store.js';
import type { PlanLifecycleState } from '../src/transcript/apply.js';
import type { TranscriptItem } from '../src/types.js';
import type { GianWs, WsListener, WsStateListener } from '../src/ws.js';

vi.mock('../src/api.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/api.js')>()),
  loadEvents: vi.fn(),
  loadSessions: vi.fn(async () => []),
  loadTasks: vi.fn(async () => []),
  loadWorkspaces: vi.fn(async () => []),
}));

class FakeWs {
  private listeners = new Set<WsListener>();
  sent: ClientToServerMessage[] = [];
  connect = vi.fn();
  disconnect = vi.fn();
  send = vi.fn((message: ClientToServerMessage) => { this.sent.push(message); });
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

function socket() {
  const ws = new FakeWs();
  renderHook(() => useAppSocket({
    authStatus: 'authenticated',
    ws: ws as unknown as GianWs,
    sessionsRef: { current: [] },
    itemsBySessionRef: { current: {} },
    activeSessionIdRef: { current: 'active' },
    pendingFirstMessageRef: { current: null },
    setWsState: vi.fn(), setWsAttempt: vi.fn(), setAuthed: vi.fn(), setWorkspaces: vi.fn(), setSessions: vi.fn(),
    setSideChats: vi.fn(), sideChatsRef: { current: [] }, setItemsBySidechat: vi.fn(), setPendingBySidechat: vi.fn(),
    setTasks: vi.fn(), setSystemConfig: vi.fn(), setRunner: vi.fn(), setActiveSessionId: vi.fn(),
    setActiveTaskId: vi.fn(), setActiveSubtaskId: vi.fn(), setItemsBySession: vi.fn(), setPendingBySession: vi.fn(),
    setQueueBySession: vi.fn(), setPlanStateBySession: vi.fn(), markSessionHistoryLive: vi.fn(),
    rebuildSessionHistory: vi.fn(), operationStore: createOperationStore(),
    ops: { dispatch: vi.fn() } as unknown as OperationDispatcher,
  }));
  return ws;
}

const subscribed = (sessionIds: string[], added: string[]): ServerToClientMessage => ({
  type: 'events:subscribed', session_ids: sessionIds, primary: 'active', added, removed: [], dropped: [],
});

describe('following the other pane', () => {
  beforeEach(() => __resetEventSubscriptionsForTests());
  afterEach(() => __resetEventSubscriptionsForTests());

  it('asks for the set once per change, and again after a reconnect', () => {
    const ws = socket();
    const send = (frame: ClientToServerMessage) => ws.send(frame);
    requestFollowedSessions(['s2', 's3'], send);
    requestFollowedSessions(['s3', 's2'], send);
    expect(ws.sent.filter(frame => frame.type === 'events:subscribe_set')).toEqual([
      { type: 'events:subscribe_set', op: 'replace', session_ids: ['s2', 's3'] },
    ]);
    ws.sent = [];
    act(() => ws.emit({ type: 'auth_ok', user: 'tester' } as ServerToClientMessage));
    expect(ws.sent).toEqual([
      { type: 'events:subscribe', session_id: 'active' },
      { type: 'events:subscribe_set', op: 'replace', session_ids: ['s2', 's3'] },
    ]);
  });

  it("records what the Host follows and reports the newly followed conversations", () => {
    const ws = socket();
    const added: string[][] = [];
    const off = onSessionsFollowed(ids => added.push(ids));
    const { result } = renderHook(() => useFollowedSessions());
    act(() => ws.emit(subscribed(['s2'], ['s2'])));
    expect([...result.current]).toEqual(['s2']);
    expect(added).toEqual([['s2']]);
    // A reconnect follows nothing until the Host answers again.
    act(() => ws.emit({ type: 'auth_ok', user: 'tester' } as ServerToClientMessage));
    expect(result.current.size).toBe(0);
    off();
  });

  it('reads a newly followed conversation once more after a read in flight', async () => {
    let finishFirst!: (page: Awaited<ReturnType<typeof loadEvents>>) => void;
    vi.mocked(loadEvents).mockReset();
    vi.mocked(loadEvents)
      .mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve; }))
      .mockResolvedValue({ events: [{
        session_id: 's2', turn: 1, call_id: 'late', event: 'user_message', ts: 2, data: { text: 'sent while subscribing' },
      }], nextCursor: null, hasMore: false });
    const { result } = renderHook(() => {
      const [items, setItems] = useState<Record<string, TranscriptItem[]>>({});
      const [, setPlans] = useState<Record<string, PlanLifecycleState>>({});
      const history = useTranscriptHydration({
        activeSessionId: null,
        backgroundSessionIds: ['s2'],
        connectionReady: true,
        sessions: [{ id: 's2', executor: 'codex' } as Session],
        itemsBySession: items,
        setItemsBySession: setItems,
        setPlanStateBySession: setPlans,
      });
      return { ...history, items };
    });
    await waitFor(() => expect(loadEvents).toHaveBeenCalledTimes(1));
    // The Host starts following while the first read is still out.
    act(() => result.current.resync('s2', 'codex'));
    expect(loadEvents).toHaveBeenCalledTimes(1);
    await act(async () => { finishFirst({ events: [], nextCursor: null, hasMore: false }); });
    await waitFor(() => expect(loadEvents).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.items.s2?.map(item => item.id)).toEqual(['late']));
  });
});
