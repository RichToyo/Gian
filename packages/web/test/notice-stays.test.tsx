// A notice about a limit of the plan, and a stopped auto mode, stay in sight in
// the whole app: while the answer runs, when it is over, after a reload, on a
// session's page, on a bot's page, and for a Worker in the right pane.
import { act, screen, waitFor, within } from '@testing-library/react';
import type { PaBotActivityView, ServerToClientMessage } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BotDetail, BotView, BotWorker } from '../src/bots/bots-client.js';
import { __resetBotsStoreForTests } from '../src/bots/bots-store.js';
import { __resetBotWorkersForTest } from '../src/botsv8/bot-worker.js';
import { getMockWebSockets } from './setup.js';
import { bootApp, resetApp, searchRow, type User } from './window-app.js';

const AT = Date.parse('2026-12-20T12:00:00Z');
const bot = {
  id: 'inbox', name: 'Inbox', role: '', icon: 'inbox', color: 'rust', style: 'plain', taskId: 't-inbox', sessionId: 'inbox-session', agentId: 'cc', modelId: null, model: null, effort: null,
  approvalMode: 'ask', agentPlan: 'none', workspaceId: null, unmanaged: false, tools: null, permissions: null, usage: { tokens: 0, costUsd: 0 },
  pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
} as unknown as BotView;
const worker = { id: 'a-helps', sessionId: 'helps', title: 'Work of helps', status: 'completed', agentId: 'cc', jobId: '', modelId: null, model: 'Sonnet', effort: 'high', reason: null, createdAt: AT, updatedAt: AT } as BotWorker;
const detail = { bot, workItems: [], workers: [worker], followups: [], asks: [], interactions: [], events: [], automations: [], history: [] } as unknown as BotDetail;
const quiet: PaBotActivityView = { botId: 'inbox', activity: 'idle', counts: { working: 0, needsYou: 0, watching: 0 }, needsYou: [], working: [], watching: [], done: [], memoryUpdatedAt: null, context: null };

const notices = {
  amber: { event: 'activity.notice', tone: 'warning', words: /82% of your weekly limit/, data: { severity: 'warning', code: 'CLAUDE_USAGE_LIMIT', title: 'Close to a usage limit', message: 'You have used 82% of your weekly limit.' } },
  red: { event: 'activity.notice', tone: 'danger', words: /limit is used up/, data: { severity: 'error', code: 'CLAUDE_USAGE_LIMIT', title: 'Usage limit reached', message: 'Your 5-hour limit is used up.' } },
  stopped: { event: 'activity.circuit-breaker', tone: 'danger', words: /3 consecutive denials/, data: { trigger: 'consecutive', consecutive: 3, total: 3 } },
};
type Notice = (typeof notices)[keyof typeof notices];
/** One turn as the Host keeps it: a step, the notice, another warning, the answer, the end. */
const events = (session: string, notice: Notice) => [
  ['user_message', 'u', { text: 'How many entries?' }],
  ['state.turn-started', 's', { turnId: 't-1' }],
  ['activity.tool', 'tool', { itemId: 'tool', title: 'Read', kind: 'read', status: 'success', output: 'text' }],
  [notice.event, 'notice', notice.data],
  ['activity.notice', 'other', { severity: 'warning', code: 'model/rerouted', title: 'model/rerouted', message: 'Another model answers.' }],
  ['message', 'm', { text: 'Three entries.', delta: false, itemId: 'm' }],
  ['state.turn-completed', 'e', { turnId: 't-1', status: 'completed' }],
].map(([event, call_id, data], index) => ({ session_id: session, turn: 1, call_id, event, ts: AT + index * 1_000, data, display: { type: event, data } }));

const boot = (stored: (session: string) => unknown[]) => bootApp({
  sessions: [{ id: 'alpha', status: 'running' }, { id: 'inbox-session', status: 'done' }, { id: 'helps', status: 'done', created_by_session_id: 'inbox-session' }],
  answer: url => {
    const path = url.split('?')[0]!;
    if (path === '/api/pa/bots') return { bots: [bot], agents: [{ id: 'cc', name: 'Claude Code' }], enabled: true };
    if (path === '/api/pa/bots/inbox') return detail;
    if (path === '/api/pa/bots/inbox/activity') return quiet;
    const session = /^\/api\/sessions\/([^/]+)\/events$/.exec(path);
    return session ? stored(session[1]!) : undefined;
  },
});
const seen = (inside: HTMLElement, notice: Notice) => {
  const bar = within(inside).getByText(notice.words).closest('.cv-decision');
  expect(bar).toHaveAttribute('data-tone', notice.tone);
  const steps = within(inside).getByTestId('turn-work');
  expect(steps).not.toContainElement(bar as HTMLElement);
  // The tool and the other warning, which is a step as before.
  expect(steps).toHaveTextContent('2 steps');
  expect(within(inside).queryByText('Another model answers.')).toBeNull();
};
const alpha = async (user: User) => { await user.click(await searchRow(user, 'Session alpha')); };

beforeEach(() => { localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); __resetBotsStoreForTests(); __resetBotWorkersForTest(); });
afterEach(() => { resetApp(); __resetBotsStoreForTests(); });

describe.each(Object.entries(notices))('a notice with a bar (%s)', (_name, notice) => {
  it('comes into the running answer, and is still there when it is over and after a reload', async () => {
    const all = events('alpha', notice);
    const first = await boot(() => []);
    await alpha(first.user);
    const say = (list: typeof all) => act(() => { for (const event of list) getMockWebSockets().at(-1)!.fakeMessage({ type: 'event', ...event } as unknown as ServerToClientMessage); });
    say(all.slice(0, -1));
    await screen.findByText('Three entries.');
    expect(screen.getByTestId('turn-work')).toHaveAttribute('data-state', 'working');
    seen(document.body, notice);
    say(all.slice(-1));
    await waitFor(() => expect(screen.getByTestId('turn-work')).toHaveAttribute('data-state', 'worked'));
    seen(document.body, notice);
    first.unmount();
    getMockWebSockets().length = 0;

    const again = await boot(session => session === 'alpha' ? all : []);
    await alpha(again.user);
    await screen.findByText('Three entries.');
    seen(document.body, notice);
  });

  it('is on a bot’s page, and for its Worker in the right pane', async () => {
    const { user } = await boot(session => events(session, notice));
    await user.click(await screen.findByTestId('channel:inbox-dm'));
    await user.click(await screen.findByTestId('head-open-in-bot'));
    await screen.findByText('Three entries.');
    seen(document.body, notice);
    await user.click(await screen.findByTestId('bot-side-tab-sessions'));
    await user.click(within(await screen.findByTestId('bot-session-helps')).getByRole('button'));
    const pane = screen.getByTestId('bot-worker');
    await within(pane).findByText('Three entries.');
    seen(pane, notice);
  });
});
