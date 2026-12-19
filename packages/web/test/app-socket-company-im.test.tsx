/**
 * Socket wiring & transient-state fallback for Company IM:
 * - Incoming `im:status` and `im:changed` frames invalidate Company IM resources
 *   and update `CompanyImSettingsPage` live (`Connecting` -> `Connected`) without remounting.
 * - `auth_ok` and `state_sync` invalidate Company IM state across WS connect/reconnect.
 * - All other host-go `im:*` broadcast frames invalidate Company IM resources.
 * - `useImStatus` polls transient connection states (`connecting` | `syncing` | `reconnecting`)
 *   as defense-in-depth and cleans up its timer cleanly on transition or unmount.
 */
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import type { ServerToClientMessage } from '@gian/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAppSocket } from '../src/controllers/use-app-socket.js';
import type { GianWs, WsListener, WsStateListener } from '../src/ws.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import { createOperationStore } from '../src/operations/store.js';
import {
  CompanyImProvider,
  TRANSIENT_STATUS_POLL_MS,
  createMockCompanyImApi,
  ok,
  type CompanyImApi,
  type ImConnectionState,
  type ImStatus,
} from '../src/company-im/index.js';
import { CompanyImSettingsPage } from '../src/company-im/settings/CompanyImSettingsPage.js';
import { useCompanyImDirectoryVersion } from '../src/company-im/provider.js';
import { subscribeImLiveRefresh, type ImLiveRefreshEvent } from '../src/conversations/im-live-refresh.js';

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

function enrolledStatus(connectionState: ImConnectionState): ImStatus {
  return {
    state: 'enrolled',
    server_url: 'https://im.acme.example',
    connectionState,
    device_id: 'dev-1',
    device_label: 'Studio MacBook Pro',
    member: { id: 'mem-1', handle: 'ada', display_name: 'Ada Lovelace' },
  };
}

function createMutableStatusApi(initial: ImStatus) {
  const base = createMockCompanyImApi({ scenario: 'enrolled', connectionState: 'connected' });
  let currentStatus: ImStatus = initial;
  const statusSpy = vi.fn(async () => ok(currentStatus));
  const api: CompanyImApi = {
    ...base,
    subscribe: undefined,
    status: statusSpy,
  };
  return {
    api,
    statusSpy,
    setStatus(next: ImStatus) {
      currentStatus = next;
    },
  };
}

describe('useAppSocket Company IM wiring', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('updates CompanyImSettingsPage live from Connecting to Connected on im:status without remounting', async () => {
    const { ws } = setupSocket();
    const { api, statusSpy, setStatus } = createMutableStatusApi(enrolledStatus('connecting'));

    render(
      <CompanyImProvider api={api}>
        <CompanyImSettingsPage />
      </CompanyImProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('coim-connection')).toHaveTextContent('Connecting'));
    const callsBeforePush = statusSpy.mock.calls.length;

    setStatus(enrolledStatus('connected'));
    act(() => {
      ws.emit({
        type: 'im:status',
        status: enrolledStatus('connected'),
      });
    });

    await waitFor(() => expect(screen.getByTestId('coim-connection')).toHaveTextContent('Connected'));
    expect(statusSpy.mock.calls.length).toBeGreaterThan(callsBeforePush);
  });

  it('updates CompanyImSettingsPage live on im:changed without remounting', async () => {
    const { ws } = setupSocket();
    const { api, statusSpy, setStatus } = createMutableStatusApi(enrolledStatus('connecting'));

    render(
      <CompanyImProvider api={api}>
        <CompanyImSettingsPage />
      </CompanyImProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('coim-connection')).toHaveTextContent('Connecting'));
    const callsBeforePush = statusSpy.mock.calls.length;

    setStatus(enrolledStatus('connected'));
    act(() => {
      ws.emit({
        type: 'im:changed',
        scope: 'sync',
        revision: 2,
      });
    });

    await waitFor(() => expect(screen.getByTestId('coim-connection')).toHaveTextContent('Connected'));
    expect(statusSpy.mock.calls.length).toBeGreaterThan(callsBeforePush);
  });

  it('invalidates Company IM state on auth_ok and state_sync', async () => {
    const { ws } = setupSocket();
    const { api, statusSpy, setStatus } = createMutableStatusApi(enrolledStatus('connecting'));

    render(
      <CompanyImProvider api={api}>
        <CompanyImSettingsPage />
      </CompanyImProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('coim-connection')).toHaveTextContent('Connecting'));

    setStatus(enrolledStatus('reconnecting'));
    act(() => ws.emit({ type: 'auth_ok', user: 'tester' } as ServerToClientMessage));
    await waitFor(() => expect(screen.getByTestId('coim-connection')).toHaveTextContent('Reconnecting'));

    const callsBeforeSync = statusSpy.mock.calls.length;
    setStatus(enrolledStatus('connected'));
    act(() => ws.emit(stateSync()));
    await waitFor(() => expect(screen.getByTestId('coim-connection')).toHaveTextContent('Connected'));
    expect(statusSpy.mock.calls.length).toBeGreaterThan(callsBeforeSync);
  });

  it('invalidates Company IM resources on every other host-go im:* broadcast frame', async () => {
    const { ws } = setupSocket();
    const { api, statusSpy } = createMutableStatusApi(enrolledStatus('connected'));

    render(
      <CompanyImProvider api={api}>
        <CompanyImSettingsPage />
      </CompanyImProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('coim-connection')).toHaveTextContent('Connected'));

    const frames: ServerToClientMessage[] = [
      { type: 'im:message', conversation_id: 'c-1', message: {}, delivery: 'sent' },
      { type: 'im:message_updated', conversation_id: 'c-1', message: {} },
      { type: 'im:conversation', conversation: {} },
      { type: 'im:member', member: {}, reason: 'updated' },
      { type: 'im:read', read_cursor: {} },
      { type: 'im:reaction', conversation_id: 'c-1', message_id: 'm-1', reactions: [] },
      { type: 'im:receipt', conversation_id: 'c-1', receipt: {} },
      { type: 'im:working', items: [] },
      { type: 'im:later', items: [] },
      { type: 'im:drafts', drafts: [] },
      { type: 'im:home', items: [] },
    ];

    for (const frame of frames) {
      const before = statusSpy.mock.calls.length;
      act(() => ws.emit(frame));
      await waitFor(() => expect(statusSpy.mock.calls.length).toBeGreaterThan(before));
    }
  });

  it('publishes live conversation refresh events on im:message_updated, im:changed, im:message_failed, and im:message_pending', async () => {
    const { ws, unmountSocket } = setupSocket();
    const { api, statusSpy } = createMutableStatusApi(enrolledStatus('connected'));
    const events: ImLiveRefreshEvent[] = [];
    const unsubscribe = subscribeImLiveRefresh(event => events.push(event));

    render(
      <CompanyImProvider api={api}>
        <CompanyImSettingsPage />
      </CompanyImProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('coim-connection')).toHaveTextContent('Connected'));

    const callsBefore = statusSpy.mock.calls.length;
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

    await waitFor(() => expect(statusSpy.mock.calls.length).toBeGreaterThan(callsBefore));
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
});

describe('useImStatus transient-state fallback poll', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('polls while connecting and stops polling once Connected', async () => {
    vi.useFakeTimers();
    const { api, statusSpy, setStatus } = createMutableStatusApi(enrolledStatus('connecting'));

    render(
      <CompanyImProvider api={api}>
        <CompanyImSettingsPage />
      </CompanyImProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('coim-connection')).toHaveTextContent('Connecting');
    expect(statusSpy).toHaveBeenCalledTimes(1);

    setStatus(enrolledStatus('connected'));
    await act(async () => {
      vi.advanceTimersByTime(TRANSIENT_STATUS_POLL_MS);
      await Promise.resolve();
    });

    expect(screen.getByTestId('coim-connection')).toHaveTextContent('Connected');
    const callsAfterConnected = statusSpy.mock.calls.length;
    expect(callsAfterConnected).toBe(2);

    // Once connected, no further fallback polls should fire.
    await act(async () => {
      vi.advanceTimersByTime(TRANSIENT_STATUS_POLL_MS * 3);
      await Promise.resolve();
    });
    expect(statusSpy).toHaveBeenCalledTimes(callsAfterConnected);
  });

  it('cleans up the fallback timer on unmount while still transient', async () => {
    vi.useFakeTimers();
    const { api, statusSpy } = createMutableStatusApi(enrolledStatus('syncing'));

    const { unmount } = render(
      <CompanyImProvider api={api}>
        <CompanyImSettingsPage />
      </CompanyImProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('coim-connection')).toHaveTextContent('Syncing');
    expect(statusSpy).toHaveBeenCalledTimes(1);

    unmount();

    await act(async () => {
      vi.advanceTimersByTime(TRANSIENT_STATUS_POLL_MS * 3);
      await Promise.resolve();
    });
    expect(statusSpy).toHaveBeenCalledTimes(1);
  });

  it('bumps Company IM directory version only on directory/status frames, not chat messages or reactions (P1-5)', () => {
    const { ws, unmountSocket } = setupSocket();
    const { result, unmount } = renderHook(() => useCompanyImDirectoryVersion());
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

    act(() => { ws.emit({ type: 'im:status', status: enrolledStatus('connected') }); });
    expect(result.current).toBe(initial + 2);

    act(() => { ws.emit({ type: 'im:changed', scope: 'member', revision: 3 }); });
    expect(result.current).toBe(initial + 3);

    act(() => { ws.emit({ type: 'im:changed', scope: 'sync', revision: 4 }); });
    expect(result.current).toBe(initial + 4);

    unmount();
    unmountSocket();
  });
});
