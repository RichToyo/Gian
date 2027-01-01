/**
 * Sessions the Host keeps for itself (v0.8.8, `hidden`), such as a bot's
 * nightly memory review: no list shows them and nothing counts them, they open
 * from their automation as before, and one that waits for the owner is shown.
 * The rule itself is `isHidden` in packages/shared/src/messages-badge.ts.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isHidden, isInLater, isListed, messagesCounts, type Session } from '@gian/shared';
import { NewAutomationDialog } from '../src/automations8/AutomationsV8.js';
import type { BotDetail, BotView, BotWorker } from '../src/bots/bots-client.js';
import { botSessionList } from '../src/botsv8/bot-sessions.js';
import { botsNeedsYouCount } from '../src/botsv8/BotsSidebar.js';
import { SessionReferencePicker } from '../src/components/composer/session-reference-picker.js';
import { coverage } from '../src/connectors8/connectors-adapter.js';
import { applySidebarFilter, buildSidebar, SIDEBAR_FILTERS, type SidebarInput } from '../src/conversations/sidebar-model.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { applySessionUpdate } from '../src/session-routing.js';
import { MenuProvider } from '../src/ui/index.js';
import { frontTab, openTabs } from './front-tab.js';
import { makeRun, makeSchedule } from './schedule-fixtures.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { getMockWebSockets, mockFetch } from './setup.js';
import { bootApp, rail, resetApp, searchRow, workspace } from './window-app.js';

const bot = {
  id: 'scout', name: 'Scout', role: '', icon: 'inbox', color: 'rust', style: 'plain', taskId: 't-scout', sessionId: 'own', agentId: 'cx', modelId: null, model: null, effort: null,
  approvalMode: 'ask', agentPlan: 'none', workspaceId: null, unmanaged: false, tools: null, permissions: null, usage: { tokens: 0, costUsd: 0 },
  pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
} as unknown as BotView;
const session = (id: string, extra: Partial<Session> = {}): Session => sessionContractFixture({ id, name: `Session ${id}`, workspace_id: workspace.id, executor: 'claude', ...extra });
const own = session('own', { type: 'manager', name: 'Scout' });
/** As the Host makes the one of the nightly review. */
const REVIEW: Partial<Session> = { type: 'manager', name: 'Scout (Maintenance)', quiet_for_owner: true, created_by_actor_kind: 'internal_session', created_by_actor_id: 'bot:scout' };
const review = (extra: Partial<Session> = {}) => session('night', { ...REVIEW, hidden: true, ...extra });
/** Every way a session can belong to a bot, and one that belongs to nobody. */
const KINDS: Array<[string, Partial<Session>]> = [
  ['the nightly review', REVIEW],
  ['a Worker of the bot', { created_by_session_id: 'own', created_by_actor_kind: 'internal_session', created_by_actor_id: 'own', quiet_for_owner: true }],
  ['one in the task of the bot', { task_id: 't-scout', type: 'subtask', quiet_for_owner: true }],
  ['one the owner would be told about', { created_by_session_id: 'own' }],
  ['one of no bot', {}],
];
const sidebar = (sessions: Session[], more: Partial<SidebarInput> = {}) => buildSidebar({ bots: [bot], sessions: [own, ...sessions], workspaces: [{ id: workspace.id, name: workspace.name }], ...more });
const shownIn = (model: ReturnType<typeof sidebar>) => [...model.bots.flatMap(row => row.workers.map(worker => worker.sessionId)), ...model.sessions.flatMap(group => group.sessions.map(row => row.session.id))];
const tabOf = (sessions: Session[], extra: Partial<Parameters<typeof botSessionList>[0]> = {}) => botSessionList({ bot, workers: [], sessions: [own, ...sessions], history: [], waiting: new Set(), ...extra });
const worker = (extra: Partial<BotWorker> = {}): BotWorker => ({
  id: 'a-night', sessionId: 'night', title: 'Work', status: 'completed', agentId: 'cx', jobId: '', modelId: null, model: null, effort: null, reason: null, createdAt: 1, updatedAt: 2, ...extra,
} as BotWorker);

describe('the rule', () => {
  it('a hidden session is in no list and no number, one that waits for the owner is in all', () => {
    expect([isHidden({ hidden: true, status: 'done' }), isHidden({ hidden: true }), isHidden({ hidden: false, status: 'done' }), isHidden({ status: 'done' })]).toEqual([true, true, false, false]);
    expect(['new', 'running', 'done', 'error', 'pending'].filter(status => !isHidden({ hidden: true, status }))).toEqual(['pending']);
    // The TypeScript Host sends its column.
    expect([isHidden({ hidden: 1, status: 'done' }), isHidden({ hidden: 0, status: 'done' })]).toEqual([true, false]);
    expect([isListed(session('a')), isListed(session('a', { hidden: true })), isListed(session('a', { hidden: true, status: 'pending' }))]).toEqual([true, false, true]);
    expect([isInLater(session('a', { later_at: 'x' })), isInLater(session('a', { later_at: 'x', hidden: true }))]).toEqual([true, false]);
  });

  it('counts for the Dock and the app alike', () => {
    const all = (hidden?: true) => [session('unread', { unread: 1, hidden }), session('later', { later_at: 'x', hidden }), session('waits', { status: 'pending', hidden })];
    expect(messagesCounts(all())).toEqual({ unread: 1, later: 1, needsYou: 1 });
    expect(messagesCounts(all(true))).toEqual({ unread: 0, later: 0, needsYou: 1 });
  });
});

describe('the news of a session', () => {
  it('the mark comes later and goes away again, for the Host leaves it out when it is false', () => {
    const made = session('night', REVIEW);
    const marked = applySessionUpdate([made], { ...made, hidden: true });
    expect(isHidden(marked[0]!)).toBe(true);
    // A whole session without the mark has none; one that only says what changed doesn't speak of it.
    expect(isHidden(applySessionUpdate(marked, { id: 'night', status: 'running' })[0]!)).toBe(true);
    const plain = applySessionUpdate(marked, { ...made, status: 'running' });
    expect([isHidden(plain[0]!), 'hidden' in plain[0]!, plain[0]!.status]).toEqual([false, false, 'running']);
    expect(isHidden(applySessionUpdate(marked, { ...made, hidden: false })[0]!)).toBe(false);
  });
});

describe('the sidebar', () => {
  it.each(KINDS)('has it neither under its bot nor among the sessions: %s', (_name, extra) => {
    for (const status of ['running', 'done', 'error'] as const) {
      const model = sidebar([session('night', { ...extra, hidden: true, status, unread: 1 }), session('mine')]);
      for (const filter of SIDEBAR_FILTERS) expect(shownIn(applySidebarFilter(model, filter)), `${status} ${filter}`).not.toContain('night');
      expect(shownIn(model)).toEqual(['mine']);
      expect(model.counts).toEqual({ running: 0, unread: 0, needs: 0 });
      expect([model.bots[0]!.busy, model.bots[0]!.workingWorkers]).toEqual([false, 0]);
    }
  });

  it('has it in neither when the tasks name it as a Worker, or its bot is gone', () => {
    const night = session('night', { created_by_session_id: 'own', hidden: true, status: 'running' });
    const workers = [{ sessionId: 'night', botId: 'scout', title: 'Night', status: 'working' }] as unknown as NonNullable<SidebarInput['workers']>;
    expect(shownIn(sidebar([{ ...night, hidden: undefined }], { workers }))).toEqual(['night']);
    const model = sidebar([night], { workers });
    expect([shownIn(model), model.bots[0]!.busy]).toEqual([[], false]);
    expect(shownIn(sidebar([{ ...night, hidden: undefined, archived: 1 }], { workers }))).toEqual([]);
    expect(shownIn(sidebar([night], { bots: [{ ...bot, deletedAt: 5 }] }))).toEqual([]);
  });

  it('shows what waits for the owner, where it would be without the mark', () => {
    for (const [name, extra] of KINDS) {
      const waits = session('night', { ...extra, status: 'pending' });
      const [plain, marked] = [sidebar([waits]), sidebar([{ ...waits, hidden: true }])];
      expect([shownIn(marked), marked.counts], name).toEqual([shownIn(plain), plain.counts]);
      expect(botsNeedsYouCount([bot], [own, { ...waits, hidden: true }]), name).toBe(botsNeedsYouCount([bot], [own, waits]));
    }
    expect(sidebar([session('night', { hidden: true, status: 'pending' })]).counts.needs).toBe(1);
  });
});

describe('the tab Sessions of a bot', () => {
  it.each(KINDS.slice(0, 4))('has it only without the mark: %s', (_name, extra) => {
    const ids = (hidden?: true) => { const list = tabOf([session('night', { ...extra, hidden })]); return [list.workers, list.archived, list.earlier].map(rows => rows.map(row => row.sessionId)); };
    expect([ids(), ids(true)]).toEqual([[['night'], [], []], [[], [], []]]);
  });

  it('shows it while somebody has to do something in it', () => {
    const state = (extra: Partial<Session>, more: Partial<Parameters<typeof botSessionList>[0]> = {}) => tabOf([review(extra)], more).workers.map(row => row.state);
    expect(state({ status: 'pending' })).toEqual(['needs']);
    // The bot asked for it, or a message to it was set aside: its turn is over, and it waits all the same.
    expect(state({}, { waiting: new Set(['night']) })).toEqual(['needs']);
    expect(state({}, { workers: [worker({ waitingForDecision: true } as Partial<BotWorker>)] })).toEqual(['set-aside']);
    expect([state({}, { workers: [worker()] }), state({ status: 'running' }), state({ status: 'error' })]).toEqual([[], [], []]);
  });
});

describe('what offers sessions to pick', () => {
  it('"Reference a conversation" leaves it out', async () => {
    mockFetch(async input => new Response(JSON.stringify(String(input).startsWith('/api/sessions') ? [own, session('mine'), review(), session('night-2', { hidden: true })] : [workspace])));
    render(<LocaleProvider locale="en"><MenuProvider><SessionReferencePicker anchor={document.body} onSelect={vi.fn()} onClose={vi.fn()} /></MenuProvider></LocaleProvider>);
    expect(await screen.findByTestId('session-reference-row-mine')).toBeInTheDocument();
    expect([...document.querySelectorAll('[data-testid^="session-reference-row-"]')].map(row => row.getAttribute('data-testid')!.slice(22)).sort()).toEqual(['mine', 'own']);
  });

  it('a new automation has it as no target', async () => {
    const user = userEvent.setup();
    const shared = { bots: [bot], onClose: () => {}, onCreated: () => {} };
    render(<LocaleProvider locale="en"><MenuProvider><NewAutomationDialog {...shared} sessions={[own, session('night', { hidden: true }), session('mine'), session('other')]} /></MenuProvider></LocaleProvider>);
    await user.click(screen.getByTestId('auto8-new-target-session'));
    expect(screen.getByTestId('auto8-new-session')).toHaveTextContent('Session mine');
    await user.click(screen.getByTestId('auto8-new-session'));
    expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual(['Session mine', 'Session other']);
  });

  it('the connectors don’t count it among those that get their servers', () => {
    expect(coverage([], [], [session('a'), session('b', { hidden: true })]).sessions).toBe(1);
  });
});

describe('in the app', () => {
  const night = makeSchedule({ id: 'nightly', name: 'Nightly memory review', control_session_id: 'own' });
  const quiet = { botId: 'scout', activity: 'idle', counts: { working: 0, needsYou: 0, watching: 0 }, needsYou: [], working: [], watching: [], done: [], memoryUpdatedAt: null, context: null };
  const detail = { bot, workItems: [], workers: [], followups: [], asks: [], interactions: [], events: [], automations: [], history: [] } as unknown as BotDetail;
  const boot = (sessions: Session[], ready = 'channel:build', bots = [own]) => bootApp({
    sessions: [...bots, ...sessions], ready,
    answer: url => {
      const path = url.split('?')[0]!;
      if (path === '/api/pa/bots') return { bots: [bot], agents: [{ id: 'cx', name: 'Codex' }], enabled: true };
      if (path === '/api/pa/bots/scout') return detail;
      if (path === '/api/pa/bots/scout/activity') return quiet;
      if (path === '/api/schedules') return { schedules: [night], next_cursor: null };
      if (path === '/api/schedules/nightly') return night;
      if (path === '/api/schedules/nightly/runs') return { runs: [makeRun({ id: 'r1', schedule_id: 'nightly', execution_mode: 'isolated_session' as never, target_session_id: 'night' })], next_cursor: null };
      const events = /^\/api\/sessions\/([^/]+)\/events$/.exec(path);
      return events ? [{ session_id: events[1]!, turn: 1, call_id: 'u', event: 'user_message', ts: 1, data: { text: `What ${events[1]} was told` } }] : undefined;
    },
  });
  const say = (update: Session) => act(() => getMockWebSockets()[0]!.fakeMessage({ type: 'session:updated', session: update }));
  const sessionsTab = async (user: Awaited<ReturnType<typeof boot>>['user']) => {
    await rail(user, 'bots');
    await user.click(await screen.findByTestId('bots8-bot:scout:open'));
    await user.click(await screen.findByTestId('bot-side-tab-sessions'));
  };

  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); });
  afterEach(() => { resetApp(); vi.restoreAllMocks(); });

  it('the mark takes it off the tab Sessions and brings it back at once, without asking for the list again', async () => {
    const { user, requests } = await boot([session('mine'), session('night', REVIEW)]);
    await sessionsTab(user);
    expect(await screen.findByTestId('bot-session-night')).toHaveTextContent('Scout (Maintenance)');
    const asked = () => requests.filter(({ call }) => call.startsWith('GET /api/sessions') && !call.includes('/events')).length;
    const before = asked();
    say(review());
    expect(screen.queryByTestId('bot-session-night')).toBeNull();
    expect(screen.getByTestId('bots8-sidebar')).not.toHaveTextContent('Maintenance');
    say(review({ status: 'pending' }));
    expect(screen.getByTestId('bot-session-night')).toHaveTextContent('Needs you');
    say(review());
    expect(screen.queryByTestId('bot-session-night')).toBeNull();
    say(session('night', REVIEW));
    expect(screen.getByTestId('bot-session-night')).toBeInTheDocument();
    expect(asked()).toBe(before);
  });

  it('neither the search field nor the keys for the next session lead to it', async () => {
    const { user } = await boot([session('mine'), review({ updated_at: '2026-12-31T00:00:00.000Z' }), session('other')], undefined, []);
    await searchRow(user, 'Session mine');
    expect(document.querySelector('.pal-list')).not.toHaveTextContent('Maintenance');
    await user.keyboard('{Escape}');
    await rail(user, 'bots');
    await user.click(await screen.findByTestId('session-row-mine').catch(async () => { await user.click(screen.getByText(workspace.name)); return screen.findByTestId('session-row-mine'); }));
    await waitFor(() => expect(frontTab()).toBe('chat:mine'));
    await user.keyboard('{Control>}{Tab}{/Control}');
    await waitFor(() => expect(frontTab()).toBe('chat:other'));
    await user.keyboard('{Control>}{Shift>}{Tab}{/Shift}{/Control}');
    await waitFor(() => expect(frontTab()).toBe('chat:mine'));
    // And around the end, in both directions.
    await user.keyboard('{Control>}{Shift>}{Tab}{/Shift}{/Control}');
    await waitFor(() => expect(frontTab()).toBe('chat:other'));
    await user.keyboard('{Control>}{Tab}{/Control}');
    await waitFor(() => expect(frontTab()).toBe('chat:mine'));
    expect(openTabs()).not.toContain('chat:night');
  });

  it('is not among the sessions to go on with, while the sidebar is away and nothing is open', async () => {
    const { user } = await boot([session('mine'), review()]);
    await rail(user, 'bots');
    await user.click(screen.getByTestId('topbar-scope-bots'));
    await waitFor(() => expect(document.querySelector('.recents')).not.toBeNull());
    expect([...document.querySelectorAll('.recents button')].map(row => row.textContent)).toEqual(['SScout', 'Session mine']);
  });

  it('opens from "Open run" with its messages and its name, leads back, and its tab stays open', async () => {
    const { user, unmount } = await boot([session('mine'), review()]);
    await rail(user, 'automations');
    await user.click(await screen.findByTestId('auto8-tab-runs'));
    await user.click(await screen.findByTestId('auto8-open-run-r1'));
    expect(await screen.findByText('What night was told')).toBeInTheDocument();
    expect(frontTab()).toBe('chat:night');
    expect(screen.getByRole('button', { name: /^Actions for Scout \(Maintenance\)|^Scout \(Maintenance\)/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Back/ }));
    expect(await screen.findByTestId('auto8-detail')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Forward/ }));
    expect(await screen.findByText('What night was told')).toBeInTheDocument();
    // News of it, and the whole list again, leave its tab where it is.
    say(review({ status: 'running' })); say(review());
    expect(openTabs()).toContain('chat:night');
    expect(screen.getByTestId('bots8-sidebar')).not.toHaveTextContent('Maintenance');
    await act(async () => { await new Promise(done => setTimeout(done, 400)); });
    unmount();
    getMockWebSockets().length = 0;
    await boot([session('mine'), review()], 'topbar-scope');
    await waitFor(() => expect(openTabs()).toContain('chat:night'));
    expect(await screen.findByText('What night was told')).toBeInTheDocument();
  });
});
