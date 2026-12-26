/** `settings:appearance` on the socket: another window changed the theme, and this one shows it at once. */
import { act, renderHook } from '@testing-library/react';
import type { ServerToClientMessage, SystemConfig } from '@gian/shared';
import { expect, it, vi } from 'vitest';
import { useAppSocket } from '../src/controllers/use-app-socket.js';
import { readAppearance } from '../src/theme.js';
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

it('takes the theme, the saved themes and the note over, but never an older change after a newer one', () => {
  const ws = new FakeWs();
  const setter = vi.fn();
  let config = { density: 'cozy', appearance_mode: 'light', app_theme: 'harbor', saved_themes: [], theme_rev: 4, window_gradient: true, theme_note: { light: 'harbor', dark: 'mulberry' } } as unknown as SystemConfig;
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
    setSystemConfig: (update: (current: SystemConfig) => SystemConfig) => { config = update(config); },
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

  const change = (appearance: Record<string, unknown>) => act(() => ws.emit({ type: 'settings:appearance', appearance } as unknown as ServerToClientMessage));
  const rose = { id: 'a', name: 'Rose', kind: 'slack', value: 'slack-surprise-rose-10-jade-lagoon-tomato', created_at: 1 };
  change({ app_theme: 'saved-a', saved_themes: [rose], theme_rev: 6, window_gradient: null, theme_note: null });
  expect(config).toMatchObject({ density: 'cozy', app_theme: 'saved-a', theme_rev: 6, window_gradient: null });
  expect(readAppearance(config)).toMatchObject({ appearance_mode: 'light', theme: { id: 'saved-a', saved: { name: 'Rose' } } });
  expect(readAppearance(config)).not.toHaveProperty('note');
  change({ app_theme: 'spruce', saved_themes: [], theme_rev: 5 });
  expect(readAppearance(config).theme.id).toBe('saved-a');
});
