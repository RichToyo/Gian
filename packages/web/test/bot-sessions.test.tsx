// The tab "Sessions" of a bot (v0.8.5): its own session, every Worker once, what
// is archived, and its chats from before 0.7; on its page and beside its DM.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaBotActivityView, Session } from '@gian/shared';
import type { BotDetail, BotView, BotWorker } from '../src/bots/bots-client.js';
import * as botsStore from '../src/bots/bots-store.js';
import { BotPage } from '../src/botsv8/BotPage.js';
import { BotSessions } from '../src/botsv8/BotSessions.js';
import { botSessionList, sessionWord } from '../src/botsv8/bot-sessions.js';
import { setBotSide } from '../src/botsv8/bot-side.js';
import { __resetBotWorkersForTest } from '../src/botsv8/bot-worker.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { MenuProvider } from '../src/ui/index.js';
import { watchOpenGestures } from '../src/workbench/open-gesture.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { bootApp, here, rail, resetApp } from './window-app.js';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const ago = (minutes: number) => NOW - minutes * 60_000;
const bot = {
  id: 'inbox', name: 'Inbox', role: '', icon: 'inbox', color: 'rust', style: 'plain', taskId: 't-inbox', sessionId: 'inbox-session', agentId: 'cc', modelId: null, model: null, effort: null,
  approvalMode: 'ask', agentPlan: 'none', workspaceId: null, unmanaged: false, tools: null, permissions: null, usage: { tokens: 0, costUsd: 0 },
  pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
} as unknown as BotView;
const worker = (id: string, status: BotWorker['status'], minutes: number, extra: Partial<BotWorker> = {}): BotWorker => ({
  id: `a-${id}`, sessionId: id, title: `Work of ${id}`, status, agentId: 'cx', jobId: '', modelId: null, model: 'GPT-5.1 Codex', effort: 'high', reason: null,
  createdAt: ago(minutes + 18), updatedAt: ago(minutes), ...extra,
} as BotWorker);
const session = (id: string, status: Session['status'], minutes: number, extra: Partial<Session> = {}): Session =>
  sessionContractFixture({ id, name: `Session ${id}`, status, updated_at: new Date(ago(minutes)).toISOString(), created_by_session_id: 'inbox-session', ...extra });
const own = session('inbox-session', 'done', 2, { created_by_session_id: null });

const workers = [
  worker('ends', 'completed', 60, { jobId: 'j-1' }), worker('fails', 'failed', 50), worker('runs-old', 'active', 30), worker('runs', 'active', 5),
  worker('aside', 'completed', 90, { waitingForDecision: true } as Partial<BotWorker>), worker('asks', 'pending', 80), worker('stopped', 'stopped', 55),
  worker('kept', 'completed', 9_000), worker('kept-new', 'failed', 8_000),
];
const listed = [own, ...workers.filter(item => !item.sessionId.startsWith('kept')).map(item => session(item.sessionId, item.status === 'active' ? 'running' : item.status === 'pending' ? 'pending' : item.status === 'failed' ? 'error' : 'done', (NOW - Number(item.updatedAt)) / 60_000))];
const history = [{ botId: 'inbox', jobId: 'j-0', title: 'Weekly list', sessionId: 'h-1' }, { botId: 'other', jobId: 'j-9', title: 'Not its own', sessionId: 'h-9' }];
const model = (over: Partial<Parameters<typeof botSessionList>[0]> = {}) =>
  botSessionList({ bot, workers, sessions: listed, history, waiting: new Set(), ...over });
const ids = (rows: Array<{ sessionId: string }>) => rows.map(row => row.sessionId);

describe('which sessions a bot has', () => {
  it('what waits for somebody, then what runs, then what is over, the newest first; what is archived at the end', () => {
    const list = model();
    expect(ids(list.workers)).toEqual(['asks', 'aside', 'runs', 'runs-old', 'fails', 'stopped', 'ends']);
    expect(list.workers.map(row => row.state)).toEqual(['needs', 'set-aside', 'working', 'working', 'failed', 'stopped', 'done']);
    expect(ids(list.archived)).toEqual(['kept-new', 'kept']);
    expect(ids(list.earlier)).toEqual(['h-1']);
  });

  it('several times work for one session is one row, and the newest counts', () => {
    const again = [worker('links', 'failed', 400, { id: 'first', title: 'Collect the links' }), worker('links', 'completed', 20, { id: 'second', title: 'Check the links' }), worker('links', 'failed', 300, { id: 'middle' })];
    for (const order of [again, [...again].reverse()]) {
      const { workers: rows, archived } = model({ workers: order, sessions: [own, session('links', 'done', 20)] });
      expect([rows.map(row => [row.title, row.state]), archived]).toEqual([[['Check the links', 'done']], []]);
    }
  });

  it('a question the owner has not answered counts, wherever it came from', () => {
    const list = model({ waiting: new Set(['ends', 'inbox-session']) });
    expect(ids(list.workers).slice(0, 3)).toEqual(['ends', 'asks', 'aside']);
    expect(sessionWord(null, session('x', 'pending', 1), false)).toBe('needs');
  });

  it('a session it made without giving it work is there too, its own session and other bots’ never are', () => {
    const list = model({ workers: [], sessions: [own, session('made', 'running', 3), session('mine', 'done', 3, { created_by_session_id: null })] });
    expect(ids(list.workers)).toEqual(['made']);
    expect(ids(model({ workers: [worker('inbox-session', 'active', 1), worker('h-1', 'completed', 1)], sessions: [own] }).workers)).toEqual([]);
  });

  it('nothing is called archived before the app knows its sessions, nor one that has just begun', () => {
    expect(model({ sessions: [] }).archived).toEqual([]);
    const list = model({ workers: [worker('new', 'active', 0)], sessions: [own] });
    expect([ids(list.workers), list.archived]).toEqual([['new'], []]);
    expect(ids(model({ workers: [worker('put-away', 'completed', 4)], sessions: [own, session('put-away', 'done', 4, { archived: 1 })] }).archived)).toEqual(['put-away']);
  });

  it('what runs again after it was done, runs', () => {
    expect(sessionWord(worker('x', 'completed', 1), session('x', 'running', 1), false)).toBe('working');
    expect(sessionWord(worker('x', 'active', 1), session('x', 'done', 1), false)).toBe('working');
    expect(sessionWord(worker('x', 'completed', 1), null, false)).toBe('done');
  });

  it('one whose last turn failed says so, whatever its work says', () => {
    expect(sessionWord(null, session('x', 'error', 1), false)).toBe('failed');
    expect(sessionWord(worker('x', 'completed', 1), session('x', 'error', 1), false)).toBe('failed');
  });
});

const detail = (list: BotWorker[]): BotDetail => ({ bot, workItems: [{ id: 'j-1', title: 'Ship the beta' }], workers: list, followups: [], asks: [], interactions: [], events: [], automations: [], history: [] } as unknown as BotDetail);
const quiet: PaBotActivityView = { botId: 'inbox', activity: 'idle', counts: { working: 0, needsYou: 0, watching: 0 }, needsYou: [], working: [], watching: [], done: [], memoryUpdatedAt: null, context: null };
const rows = () => [...document.querySelectorAll('[data-testid^="bot-session-"]')].map(row => row.getAttribute('data-testid')!.slice('bot-session-'.length));
const open = (id: string) => within(screen.getByTestId(`bot-session-${id}`)).getByRole('button');

let stop = () => {};
let scrolled: { mock: { contexts: unknown[] } };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.spyOn(botsStore, 'useBotAgents').mockReturnValue([{ id: 'cx', name: 'Codex', pluginId: 'codex' }]);
  vi.spyOn(botsStore, 'useBotHistory').mockReturnValue(history);
  __resetBotWorkersForTest();
  scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
  stop = watchOpenGestures(window);
});
afterEach(() => { stop(); vi.useRealTimers(); vi.restoreAllMocks(); resetApp(); });

function list(given = workers, sessions = listed) {
  const go = { own: vi.fn(), open: vi.fn(), tab: vi.fn() };
  const view = render(
    <LocaleProvider locale="en"><MenuProvider>
      <BotSessions bot={bot} detail={detail(given)} activity={quiet} sessions={sessions} onOpenMessages={go.own} onOpen={go.open} onOpenTab={go.tab} />
    </MenuProvider></LocaleProvider>,
  );
  return { go, ...view };
}

describe('the list', () => {
  it('begins with the bot’s own session, which leads to its messages', async () => {
    const { go } = list();
    expect(rows()).toEqual(['own', 'asks', 'aside', 'runs', 'runs-old', 'fails', 'stopped', 'ends', 'kept-new', 'kept', 'h-1']);
    expect(open('own')).toHaveTextContent(/Inbox.*The bot’s own session/);
    expect(open('own')).toHaveAccessibleDescription('Its messages, here');
    await userEvent.click(open('own'));
    expect(go.own).toHaveBeenCalledTimes(1);
  });

  it('a row has its Agent, its name, its state and its time; the rest is in its tooltip', () => {
    list();
    expect(open('asks')).toHaveTextContent('Work of asksNeeds you1h');
    expect(open('ends')).toHaveTextContent(/^Work of ends1h$/);
    expect(open('stopped')).toHaveTextContent(/^Work of stoppedStopped55m$/);
    expect(open('ends')).toHaveAttribute('data-tip', 'Work of ends\nDone · Codex · GPT-5.1 Codex · high · 18m\nShip the beta');
    expect(open('runs')).toHaveAttribute('data-tip', 'Work of runs\nRunning · Codex · GPT-5.1 Codex · high · 23m');
    expect(open('ends').querySelector('img, .agent-logo, [class*="logo"]')).not.toBeNull();
  });

  it('says of what is archived that it is', () => {
    list();
    const section = screen.getByTestId('bot-sessions-archived');
    expect(within(section).getByRole('heading')).toHaveTextContent('Archived');
    expect(section).toHaveTextContent('Nothing more can be sent to them.');
    expect(within(screen.getByTestId('bot-sessions-earlier')).getByRole('heading')).toHaveTextContent('Earlier chats');
  });

  it('a click opens it beside; ⌘-click, a middle click and its menu open a tab', async () => {
    const user = userEvent.setup();
    const { go } = list();
    await user.click(open('runs'));
    expect([go.open.mock.calls, go.tab.mock.calls]).toEqual([[['runs', 'Work of runs']], []]);
    await user.keyboard('{Control>}'); await user.click(open('ends')); await user.keyboard('{/Control}');
    fireEvent(open('kept'), new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    fireEvent.contextMenu(open('h-1'));
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Open in new tab']);
    await user.click(screen.getByRole('menuitem', { name: 'Open in new tab' }));
    expect(go.tab.mock.calls).toEqual([['ends'], ['kept'], ['h-1']]);
    expect(go.open).toHaveBeenCalledTimes(1);
    // The keyboard has the same menu.
    open('fails').focus();
    await user.keyboard('{Shift>}{F10}{/Shift}');
    expect(screen.getByRole('menuitem', { name: 'Open in new tab' })).toBeInTheDocument();
  });

  it('300 Workers: 50, then 50 more, what is archived after the last; Back finds the same place', async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 300 }, (_, index) => worker(`n${index}`, 'completed', index + 1));
    const sessions = [own, ...many.slice(0, 280).map((item, index) => session(item.sessionId, 'done', index + 1))];
    const { go, unmount } = list(many, sessions);
    expect([rows().length, rows().at(-1), screen.queryByTestId('bot-sessions-archived')]).toEqual([51, 'n49', null]);
    expect(screen.getByTestId('bot-sessions-more')).toHaveTextContent('Show more (50 more)');
    await user.click(screen.getByTestId('bot-sessions-more'));
    expect(rows()).toHaveLength(101);
    await user.click(open('n70'));
    expect(go.open).toHaveBeenCalledWith('n70', 'Work of n70');
    unmount();
    list(many, sessions);
    expect(rows()).toHaveLength(101);
    expect(scrolled.mock.contexts).toEqual([screen.getByTestId('bot-session-n70')]);
    for (let more = 0; more < 4; more += 1) await user.click(screen.getByTestId('bot-sessions-more'));
    expect(rows()).toHaveLength(301);
    expect(screen.getByTestId('bot-sessions-more')).toHaveTextContent('Show more (1 more)');
    await user.click(screen.getByTestId('bot-sessions-more'));
    expect([rows().length, rows().at(-1), screen.queryByTestId('bot-sessions-more')]).toEqual([302, 'h-1', null]);
    expect(within(screen.getByTestId('bot-sessions-archived')).getAllByRole('button')).toHaveLength(20);
  });

  it('a bot that has given no work says so', () => {
    vi.spyOn(botsStore, 'useBotHistory').mockReturnValue([]);
    list([], [own]);
    expect(rows()).toEqual(['own']);
    expect(screen.getByTestId('bot-sessions-workers')).toHaveTextContent('No Workers yet.');
  });
});

describe('on the bot’s page', () => {
  function page(given = workers) {
    const actions = { openDm: vi.fn(), openMemory: vi.fn(), openSession: vi.fn(), editInstructions: vi.fn(), pause: vi.fn(), delete: vi.fn() };
    vi.spyOn(botsStore, 'useBotActivity').mockReturnValue(quiet);
    act(() => setBotSide('inbox', null));
    render(
      <LocaleProvider locale="en"><MenuProvider>
        <BotPage bot={bot} detail={detail(given)} sessions={listed} workspaceName={null} waiting={2} activity={<p>Its messages</p>} actions={actions}
                 renderWorker={id => <p data-testid="worker-chat">{id}</p>} />
      </MenuProvider></LocaleProvider>,
    );
    return actions;
  }

  it('comes after Tasks, without a number, and Back leads to it', async () => {
    const user = userEvent.setup();
    const actions = page();
    const tabs = within(screen.getByTestId('bot-side-tabs')).getAllByRole('button');
    expect(tabs.map(tab => tab.textContent)).toEqual(['Messages', 'Tasks2', 'Sessions', 'Plugins', 'Memory', 'Settings']);
    await user.click(screen.getByTestId('bot-side-tab-sessions'));
    expect(screen.getByTestId('bot-side-title')).toHaveTextContent('Sessions');
    await user.click(open('fails'));
    expect(screen.getByTestId('bot-worker-title')).toHaveTextContent('Work of fails');
    // The same state as its row had.
    expect(screen.getByTestId('bot-worker-status')).toHaveTextContent('Failed');
    expect(screen.getByTestId('worker-chat')).toHaveTextContent('fails');
    await user.click(screen.getByRole('button', { name: 'Open in a tab' }));
    expect(actions.openSession).toHaveBeenCalledWith('fails');
    await user.click(screen.getByRole('button', { name: 'Back to Sessions' }));
    expect(screen.getByTestId('bot-side-title')).toHaveTextContent('Sessions');
    // An old chat says its name too.
    await user.click(open('h-1'));
    expect(screen.getByTestId('bot-worker-title')).toHaveTextContent('Weekly list');
    await user.click(screen.getByTestId('bot-side-tab-sessions'));
    await user.click(open('own'));
    expect([screen.queryByTestId('bot-side'), screen.getByTestId('bot-side-tab-messages').getAttribute('aria-pressed')]).toEqual([null, 'true']);
  });
});

describe('on its page, in the app', () => {
  const said = (id: string) => [{ session_id: id, turn: 1, call_id: 'u', event: 'user_message', ts: ago(3), data: { text: `The task of ${id}` } }];
  const boot = () => bootApp({
    sessions: [{ id: 'alpha' }, own, ...listed.slice(1)],
    answer: url => {
      const path = url.split('?')[0]!;
      if (path === '/api/pa/bots') return { bots: [bot], agents: [{ id: 'cx', name: 'Codex' }], enabled: true };
      if (path === '/api/pa/bots/inbox') return detail([...workers, worker('gone', 'completed', 9_500)]);
      if (path === '/api/pa/bots/inbox/activity') return quiet;
      if (path === '/api/sessions/kept') return session('kept', 'done', 9_000, { archived: 1 });
      const events = /^\/api\/sessions\/([^/]+)\/events$/.exec(path);
      return events ? said(events[1]!) : undefined;
    },
  });

  it('a Worker opened there shows what it said, an archived one too; its own session closes the list over its messages', async () => {
    vi.useRealTimers();
    localStorage.setItem('gian.gettingStarted.hidden', '1');
    const { user } = await boot();
    await user.click(await screen.findByTestId('channel:inbox-dm'));
    // The DM has no such tab; its page does.
    expect(within(await screen.findByTestId('conversation-tabs')).getAllByRole('button').map(tab => tab.textContent)).toEqual(['Messages', 'Threads']);
    await user.click(await screen.findByTestId('head-open-in-bot'));
    await user.click(await screen.findByTestId('bot-side-tab-sessions'));
    await user.click(within(await screen.findByTestId('bot-session-runs')).getByRole('button'));
    expect(screen.getByTestId('bot-worker-title')).toHaveTextContent('Work of runs');
    expect(await within(screen.getByTestId('bot-worker')).findByText('The task of runs')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Back to Sessions' }));
    // The app's list does not have this one: it is read by itself.
    await user.click(within(screen.getByTestId('bot-session-kept')).getByRole('button'));
    expect(await within(screen.getByTestId('bot-worker')).findByText('The task of kept')).toBeInTheDocument();
    expect(screen.getByTestId('archived-readonly-banner')).toHaveTextContent(/^This Worker is archived\.$/);
    await user.click(screen.getByRole('button', { name: 'Back to Sessions' }));
    await user.click(within(screen.getByTestId('bot-session-gone')).getByRole('button'));
    await waitFor(() => expect(screen.getByTestId('worker-gone')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Back to Sessions' }));
    await user.click(within(screen.getByTestId('bot-session-own')).getByRole('button'));
    expect(screen.queryByTestId('bot-side')).toBeNull();
    expect(here()).toEqual(['bots', ['bot:inbox'], 'bot:inbox']);
  });
});
