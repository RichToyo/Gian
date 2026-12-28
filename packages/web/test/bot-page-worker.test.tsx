// v0.8.5: the line a Worker's event is in its bot's conversation leads to the
// Worker, in the right pane of the bot's page and not in a second pane of the
// window. The words of the event are the Go Host's.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { App } from '../src/App.js';
import { __resetBotWorkersForTest } from '../src/botsv8/bot-worker.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { __resetFeedback } from '../src/feedback.js';
import { fixtureHost } from './fixtures/conversation-host.js';
import { frontTab } from './front-tab.js';
import { sessionContractFixture, stateSyncFixture } from './fixtures/ws-contract.js';
import { getMockWebSockets, mockFetch } from './setup.js';

const bot = {
  id: 'bot-1', name: 'Scout', instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: 1, sessionId: 's-bot',
  workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null, activity: 'idle',
  unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0, color: 'green', icon: null, look: null,
};
const said = (session: string, turn: number, event: string, text: string) =>
  ({ session_id: session, turn, call_id: `${event}-${turn}`, event, ts: 1_766_800_000_000 + turn, data: { text, itemId: `${event}-${turn}` } });
const events: Record<string, unknown[]> = {
  's-bot': [
    said('s-bot', 1, 'user_message', 'Owner: hand it to a Worker'),
    said('s-bot', 2, 'user_message', '[Gian event / worker / worker.completed / ev-1]\nWorker "Tidy the importer" (session s-worker, assignment a-1) completed.\nReport:\nIt has one job now.'),
  ],
  's-worker': [said('s-worker', 1, 'user_message', '[Supervised Gian Worker] Rules.\n\nClean up the importer'), said('s-worker', 1, 'assistant_text', 'Both callers use it.')],
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => { localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); __resetFeedback(); __resetBotWorkersForTest(); });
afterEach(() => { clearScopeMemory(); __resetFeedback(); __resetBotWorkersForTest(); });

it('a Worker’s line opens it beside its bot, and "Open in a tab" gives it the page', async () => {
  const host = fixtureHost({ followed: true });
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  sync.sessions = [
    sessionContractFixture({ id: 's-bot', name: 'Scout', executor: 'claude' }),
    sessionContractFixture({ id: 's-worker', name: 'Tidy the importer', executor: 'claude', created_by_session_id: 's-bot', created_by_actor_kind: 'internal_session' }),
  ];
  mockFetch(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const session = /^\/api\/sessions\/([^/?]+)\/events/.exec(url)?.[1];
    if (session) return json({ events: events[session] ?? [], hasMore: false, nextCursor: null });
    if (url === '/api/pa/bots') return json({ bots: [bot], agents: [] });
    if (url === '/api/pa/jobs') return json({ jobs: [] });
    if (url === '/api/pa/bots/bot-1/detail') return json({ bot, workItems: [], workers: [], asks: [], followups: [], events: [], automations: [], connectors: [] });
    if (url.startsWith('/api/pa/')) return host.fn(input, init);
    if (url === '/api/auth/me') return json({ user: 'fixture-user' });
    if (url === '/api/auth/ws-token') return json({ token: 'fixture-token' });
    if (url === '/api/settings') return json(sync.config);
    if (url === '/api/agents' || url === '/api/agents?refresh=1') return json({ agents: [] });
    if (url === '/api/apps') return json({ apps: [] });
    if (url === '/api/sessions') return json(sync.sessions);
    if (['/api/workspaces', '/api/tasks', '/api/working_trees'].includes(url)) return json([]);
    if (url.startsWith('/api/schedules')) return json({ schedules: [] });
    return json({ error: `Unexpected fixture request: ${url}` }, 404);
  });
  render(<App />);
  await waitFor(() => expect(getMockWebSockets()).toHaveLength(1));
  const socket = getMockWebSockets()[0]!;
  act(() => { socket.fakeOpen(); socket.fakeMessage({ type: 'auth_ok', user: 'fixture-user' }); });
  act(() => socket.fakeMessage(sync));
  await screen.findByTestId('host-conversations-sidebar');
  const user = userEvent.setup();
  await user.click(screen.getByTestId('topbar-scope-bots'));
  await user.click(await screen.findByTestId('bots8-bot:bot-1:open'));
  const page = await screen.findByTestId('bot-page');

  const line = await within(page).findByText('Tidy the importer finished: It has one job now.');
  await user.click(line);
  const beside = await within(page).findByTestId('bot-worker');
  expect(await within(beside).findByText('Both callers use it.')).toBeInTheDocument();
  expect(document.querySelectorAll('.pane')).toHaveLength(1);
  expect(frontTab()).toBe('bot:bot-1');
  // The conversation it came from is still there.
  expect(line).toBeInTheDocument();

  await user.click(within(beside).getByRole('button', { name: 'Open in a tab' }));
  await waitFor(() => expect(frontTab()).toBe('chat:s-worker'));
});
