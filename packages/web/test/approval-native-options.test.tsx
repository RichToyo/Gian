/**
 * The canonical pending-approvals store (issue #1): it keys on (session,
 * approval id) — interaction ids are unique only per session — and
 * distinguishes "known record, no native options" from "not synced".
 */
import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import type { Approval, NativeApprovalOption, ServerToClientMessage } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppSocket } from '../src/controllers/use-app-socket.js';
import {
  __resetPendingApprovals,
  syncPendingApprovals,
  upsertPendingApproval,
  usePendingApprovalFor,
} from '../src/controllers/pending-approvals.js';
import type { GianWs, WsListener, WsStateListener } from '../src/ws.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import { createOperationStore } from '../src/operations/store.js';

vi.mock('../src/api.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    loadSessions: vi.fn(async () => []),
    loadWorkspaces: vi.fn(async () => []),
  };
});

const OPTIONS: NativeApprovalOption[] = [
  { optionId: 'opt-allow', label: 'Yes', kind: 'allow_once' },
  { optionId: 'opt-always', label: 'Always', kind: 'allow_always' },
  { optionId: 'opt-reject', label: 'No', kind: 'reject_once' },
];

function makeApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: 'ap-1',
    session_id: 's-1',
    turn_id: 'turn-1',
    turn_number: 2,
    category: 'command',
    title: 'Write to /tmp/x',
    command: 'write /tmp/x',
    reason: null,
    status: 'pending',
    native_options: OPTIONS,
    resolved_by: null,
    resolved_at: null,
    created_at: '2026-10-12T01:00:00.000Z',
    ...overrides,
  };
}

/** What a card of this approval reads. */
const waiting = (sessionId: string, approvalId: string) =>
  renderHook(() => usePendingApprovalFor(sessionId, approvalId)).result.current;

describe('pending approvals store', () => {
  beforeEach(() => __resetPendingApprovals());
  afterEach(() => __resetPendingApprovals());

  it('keys by (session, id): two sessions with the same interaction id stay distinct', () => {
    syncPendingApprovals([
      makeApproval({ id: 'ap-1', session_id: 's-1' }),
      makeApproval({ id: 'ap-1', session_id: 's-2', native_options: undefined }),
      makeApproval({ id: 'ap-9', session_id: 's-3', status: 'approved' }),
    ]);
    expect(waiting('s-1', 'ap-1')?.native_options).toEqual(OPTIONS);
    expect(waiting('s-2', 'ap-1')?.native_options).toBeUndefined();
    expect(waiting('s-3', 'ap-9')).toBeUndefined();
  });

  it('a record without native options is NOT "not synced"', () => {
    upsertPendingApproval(makeApproval({ native_options: undefined }));
    const record = waiting('s-1', 'ap-1');
    expect(record).toBeDefined();
    expect(record?.native_options).toBeUndefined();
    expect(record?.status).toBe('pending');
  });

  it('leaving pending removes the record', () => {
    upsertPendingApproval(makeApproval());
    upsertPendingApproval(makeApproval({ status: 'rejected' }));
    expect(waiting('s-1', 'ap-1')).toBeUndefined();
  });

  it('the composite key never collides across session/id boundaries', () => {
    // 'a'+'bc' vs 'ab'+'c' — plain concatenation would alias the two.
    upsertPendingApproval(makeApproval({ id: 'bc', session_id: 'a' }));
    expect(waiting('a', 'bc')).toBeDefined();
    expect(waiting('ab', 'c')).toBeUndefined();
  });

  it('suppresses quiet worker approvals from owner-facing pending state', () => {
    syncPendingApprovals([
      makeApproval({ id: 'owner-approval', session_id: 'owner-session' }),
      makeApproval({ id: 'worker-approval', session_id: 'quiet-worker' }),
    ], new Set(['quiet-worker']));
    expect(waiting('owner-session', 'owner-approval')).toBeDefined();
    expect(waiting('quiet-worker', 'worker-approval')).toBeUndefined();

    upsertPendingApproval(makeApproval({ id: 'live-worker-approval', session_id: 'quiet-worker' }), true);
    expect(waiting('quiet-worker', 'live-worker-approval')).toBeUndefined();
  });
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

function setup() {
  const ws = new FakeWs();
  const operationStore = createOperationStore();
  const ops = { dispatch: vi.fn() } as unknown as OperationDispatcher;
  renderHook(() => {
    const [, setPendingBySession] = useState<Record<string, boolean>>({});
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
  });
  return { ws };
}

describe('pending approvals WS wiring', () => {
  beforeEach(() => __resetPendingApprovals());
  afterEach(() => __resetPendingApprovals());

  it('state_sync seeds, approval:created upserts, approval:updated removes', () => {
    const { ws } = setup();
    act(() => ws.emit({
      type: 'state_sync',
      runner: {},
      sessions: [],
      workspaces: [],
      tasks: [],
      approvals: [makeApproval()],
      config: {},
    } as unknown as ServerToClientMessage));
    expect(waiting('s-1', 'ap-1')?.native_options).toEqual(OPTIONS);
    act(() => ws.emit({
      type: 'approval:created',
      approval: makeApproval({ id: 'ap-3', session_id: 's-2' }),
    }));
    expect(waiting('s-2', 'ap-3')?.native_options).toEqual(OPTIONS);
    act(() => ws.emit({
      type: 'approval:updated',
      approval: makeApproval({ status: 'approved', resolved_by: 'web', resolved_at: '2026-10-12T02:00:00.000Z' }),
    }));
    expect(waiting('s-1', 'ap-1')).toBeUndefined();
  });
});
