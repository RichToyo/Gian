// A conversation on screen is marked read, but only over a ready Host
// connection. At launch the session list (REST) arrives before the socket is
// ready; a restored tab on an unread conversation used to send the write at
// once, the socket dropped it, the rollback re-ran the effect, and the loop
// ran until React gave up ("Maximum update depth exceeded", a blank window on
// every launch until the conversation was read elsewhere).
import { act, render, screen, waitFor } from '@testing-library/react';
import type { Session, Workspace } from '@gian/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/App.js';
import { IDE_LAYOUT_STORAGE_KEY } from '../src/workbench/use-ide-layout.js';
import { sessionContractFixture, stateSyncFixture } from './fixtures/ws-contract.js';
import { getMockWebSockets, mockFetch } from './setup.js';
import { WHERE_MOVED_SEEN_KEY } from '../src/onboarding/where-things-moved.js';

const workspace: Workspace = {
  id: 'workspace-read',
  name: 'Read workspace',
  path: '/tmp/read-workspace',
  sort_order: 0,
  hidden: 0,
  pinned: 0,
  created_at: '2026-08-08T00:00:00.000Z',
  updated_at: '2026-08-08T00:00:00.000Z',
};

const unreadChat: Session = sessionContractFixture({
  id: 'chat-unread',
  name: 'Finished while away',
  workspace_id: workspace.id,
  status: 'done',
  unread: 1,
  updated_at: '2026-08-09T10:00:00.000Z',
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function restoreTabOn(sessionId: string): void {
  // A stored 0.7 layout would offer "Where things moved" (M8); seen already.
  localStorage.setItem(WHERE_MOVED_SEEN_KEY, '1');
  localStorage.setItem(IDE_LAYOUT_STORAGE_KEY, JSON.stringify({
    workbench: {
      v: 1,
      panes: [{ id: 'pane-1', tabs: [{ ref: { kind: 'chat', sessionId }, preview: false }], active: `chat:${sessionId}` }],
      focused: 'pane-1',
      split: 0.5,
    },
    sidebar: { view: 'messages', collapsed: false, width: 276 },
    right: { view: null, width: 380 },
  }));
}

function serve(sessions: Session[]): { sessionLists: () => number } {
  let lists = 0;
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  mockFetch(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (url === '/api/auth/me') return json({ user: 'fixture-user' });
    if (url === '/api/auth/ws-token') return json({ token: 'fixture-token' });
    if (url === '/api/settings') return json(sync.config);
    if (url === '/api/agents' || url === '/api/agents?refresh=1') return json({ agents: [] });
    if (url === '/api/apps') return json({ apps: [] });
    if (url === '/api/workspaces') return json([workspace]);
    if (url === '/api/sessions' && method === 'GET') { lists += 1; return json(sessions); }
    if (url === '/api/tasks') return json([]);
    if (url.startsWith('/api/working_trees')) return json([]);
    if (url.includes('/events')) return json({ events: [], nextCursor: null, hasMore: false });
    return json({ error: `Unexpected fixture request: ${method} ${url}` }, 404);
  });
  return { sessionLists: () => lists };
}

function setUnreadFrames() {
  return getMockWebSockets()[0]!
    .parsedSent<{ type: string; request_id: string; session_id: string; unread: boolean }>()
    .filter(frame => frame.type === 'session:set_unread');
}

function connect(sessions: Session[]): void {
  const socket = getMockWebSockets()[0]!;
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  sync.workspaces = [workspace];
  sync.sessions = sessions;
  act(() => {
    socket.fakeOpen();
    socket.fakeMessage({ type: 'auth_ok', user: 'fixture-user' });
    socket.fakeMessage(sync);
  });
}

describe('marking the conversation on screen read', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('gian.gettingStarted.hidden', '1');
    restoreTabOn(unreadChat.id);
  });

  it('waits for the Host connection when the app opens on an unread conversation', async () => {
    const host = serve([unreadChat]);
    render(<App />);
    await screen.findByTestId('app-shell');
    await waitFor(() => expect(host.sessionLists()).toBeGreaterThan(0));
    await waitFor(() => expect(getMockWebSockets()).toHaveLength(1));
    // The list is known, the socket is not ready: nothing is sent, nothing loops.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(screen.getByTestId('app-shell')).toBeInTheDocument();
    expect(setUnreadFrames()).toEqual([]);

    connect([unreadChat]);
    await waitFor(() => expect(setUnreadFrames()).toHaveLength(1));
    expect(setUnreadFrames()[0]).toMatchObject({ session_id: unreadChat.id, unread: false });
  });

  it('does not retry in a loop when the Host refuses, and marks again after new activity', async () => {
    serve([unreadChat]);
    render(<App />);
    await screen.findByTestId('app-shell');
    await waitFor(() => expect(getMockWebSockets()).toHaveLength(1));
    connect([unreadChat]);
    await waitFor(() => expect(setUnreadFrames()).toHaveLength(1));
    const socket = getMockWebSockets()[0]!;
    act(() => socket.fakeMessage({
      type: 'operation:result',
      request_id: setUnreadFrames()[0]!.request_id,
      request_type: 'session:set_unread',
      ok: false,
      error: { code: 'SESSION_NOT_FOUND', message: 'refused' },
    }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(setUnreadFrames()).toHaveLength(1);

    // A new turn finished (the Host moves updated_at): marked read again.
    act(() => socket.fakeMessage({
      type: 'session:updated',
      session: { ...unreadChat, updated_at: '2026-08-09T11:00:00.000Z' },
    }));
    await waitFor(() => expect(setUnreadFrames()).toHaveLength(2));
  });

  it('still marks it read again after the Host confirmed and it turned unread', async () => {
    serve([unreadChat]);
    render(<App />);
    await screen.findByTestId('app-shell');
    await waitFor(() => expect(getMockWebSockets()).toHaveLength(1));
    connect([unreadChat]);
    await waitFor(() => expect(setUnreadFrames()).toHaveLength(1));
    const socket = getMockWebSockets()[0]!;
    act(() => {
      socket.fakeMessage({
        type: 'operation:result',
        request_id: setUnreadFrames()[0]!.request_id,
        request_type: 'session:set_unread',
        ok: true,
      });
      socket.fakeMessage({ type: 'session:updated', session: { id: unreadChat.id, unread: 0 } });
    });
    // Marked unread elsewhere without other activity (same updated_at).
    act(() => socket.fakeMessage({ type: 'session:updated', session: { id: unreadChat.id, unread: 1 } }));
    await waitFor(() => expect(setUnreadFrames()).toHaveLength(2));
  });
});
