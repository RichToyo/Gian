/**
 * The bots store (0.7 bots): the bot list and the detail of the bots on
 * screen, read once and re-read on the Host's `pa:changed {bot_id}` hint
 * and after a reconnect.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ServerToClientMessage } from '@gian/shared';
import { describe, expect, it, vi } from 'vitest';
import { useBotDetail, useBots } from '../src/bots/bots-store.js';
import { useAppSocket } from '../src/controllers/use-app-socket.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import { createOperationStore } from '../src/operations/store.js';
import type { GianWs, WsListener, WsStateListener } from '../src/ws.js';
import { mockFetch } from './setup.js';

vi.mock('../src/api.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    loadSessions: vi.fn(async () => []),
    loadWorkspaces: vi.fn(async () => []),
  };
});

function bot(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id, name: id, instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: 1,
    sessionId: `${id}-chat`, workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null,
    pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0,
    openWorkItems: 0, ...overrides,
  };
}

/** Counts reads; `state.activity` is what the Host says now. */
function installHost(state: { activity: string; enabled?: boolean }) {
  const reads: string[] = [];
  mockFetch(async input => {
    const url = String(input);
    reads.push(url);
    if (url === '/api/pa/bots') {
      if (state.enabled === false) return new Response(JSON.stringify({ bots: [], agents: [], enabled: false }));
      return new Response(JSON.stringify({
        bots: [bot('lead', { activity: state.activity }), bot('gone', { deletedAt: 9 })],
        agents: [{ id: 'claude', name: 'Claude Code' }],
      }));
    }
    if (url === '/api/pa/bots/lead') {
      return new Response(JSON.stringify({ bot: bot('lead', { activity: state.activity }), events: [], asks: [] }));
    }
    return new Response('{}', { status: 404 });
  });
  return reads;
}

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

function socket() {
  const ws = new FakeWs();
  renderHook(() => useAppSocket({
    authStatus: 'authenticated',
    ws: ws as unknown as GianWs,
    sessionsRef: { current: [] },
    itemsBySessionRef: { current: {} },
    activeSessionIdRef: { current: null },
    pendingFirstMessageRef: { current: null },
    setWsState: vi.fn(), setWsAttempt: vi.fn(), setAuthed: vi.fn(), setWorkspaces: vi.fn(), setSessions: vi.fn(),
    setSideChats: vi.fn(), sideChatsRef: { current: [] }, setItemsBySidechat: vi.fn(), setPendingBySidechat: vi.fn(),
    setSystemConfig: vi.fn(), setRunner: vi.fn(), setActiveSessionId: vi.fn(),
    setItemsBySession: vi.fn(), setPendingBySession: vi.fn(),
    setQueueBySession: vi.fn(), setPlanStateBySession: vi.fn(), markSessionHistoryLive: vi.fn(),
    rebuildSessionHistory: vi.fn(), operationStore: createOperationStore(),
    ops: { dispatch: vi.fn() } as unknown as OperationDispatcher,
  }));
  return ws;
}

describe('bots store', () => {
  it('reads the bots once, without deleted ones', async () => {
    const reads = installHost({ activity: 'idle' });
    const { result } = renderHook(() => useBots());
    await waitFor(() => expect(result.current?.map(b => b.id)).toEqual(['lead']));
    expect(reads.filter(url => url === '/api/pa/bots')).toHaveLength(1);
  });

  it('has no bots when the Host has them turned off', async () => {
    installHost({ activity: 'idle', enabled: false });
    const { result } = renderHook(() => useBots());
    await waitFor(() => expect(result.current).toEqual([]));
  });

  it("re-reads the list and a shown bot's detail on pa:changed", async () => {
    const host = { activity: 'idle' };
    const reads = installHost(host);
    const ws = socket();
    const { result } = renderHook(() => ({ bots: useBots(), detail: useBotDetail('lead') }));
    await waitFor(() => expect(result.current.detail?.bot.activity).toBe('idle'));
    host.activity = 'working';
    act(() => ws.emit({ type: 'pa:changed', bot_id: 'lead' } as ServerToClientMessage));
    await waitFor(() => expect(result.current.detail?.bot.activity).toBe('working'));
    expect(result.current.bots?.[0]?.activity).toBe('working');
    expect(reads.filter(url => url === '/api/pa/bots/lead')).toHaveLength(2);
  });

  it('re-reads everything after a reconnect (state_sync)', async () => {
    const reads = installHost({ activity: 'idle' });
    const ws = socket();
    renderHook(() => useBotDetail('lead'));
    await waitFor(() => expect(reads).toContain('/api/pa/bots/lead'));
    const before = reads.length;
    act(() => ws.emit({
      type: 'state_sync', runner: {}, sessions: [], workspaces: [], tasks: [], approvals: [], config: {},
    } as unknown as ServerToClientMessage));
    await waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(before + 2));
    expect(reads.slice(before)).toEqual(expect.arrayContaining(['/api/pa/bots', '/api/pa/bots/lead']));
  });

  it('a change that comes while the bots are being read is not lost', async () => {
    let asks = 0;
    const answers: (() => void)[] = [];
    mockFetch(async input => {
      if (String(input) !== '/api/pa/bots') return new Response('{}', { status: 404 });
      const said = asks; // what the Host knew when it was asked
      if (answers.length > 0 || said > 0) await new Promise<void>(resolve => { answers.push(resolve); setTimeout(resolve, 20); });
      return new Response(JSON.stringify({ bots: [bot('lead', { openAsks: said })], agents: [] }));
    });
    const ws = socket();
    const { result } = renderHook(() => useBots());
    await waitFor(() => expect(result.current?.[0]?.openAsks).toBe(0));
    asks = 1;
    act(() => ws.emit({ type: 'pa:changed', bot_id: 'lead' } as ServerToClientMessage));
    await waitFor(() => expect(answers).toHaveLength(1));
    asks = 2;
    act(() => ws.emit({ type: 'pa:changed', bot_id: 'lead' } as ServerToClientMessage));
    await waitFor(() => expect(result.current?.[0]?.openAsks).toBe(2));
  });
});
