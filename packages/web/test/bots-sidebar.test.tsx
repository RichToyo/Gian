/**
 * Bots & Sessions sidebar (0.8 M5, PRD §5.2) — S08. Ports the coverage of the
 * retired 0.7 `SessionsSidebar` (chats-list, session-reveal and
 * sidebar-navigation tests, F2) onto `BotsSidebar`: 20 px bot rows with
 * Paused / Needs you / Running / Failed / unread Done, folded bots and repos
 * whose fold state is kept, 5 then +10 inside a fold and 50 then +50 at the
 * top, the flat Needs you, Unread and Running lists with quick actions,
 * Workers only under their bot (opening through it, M5.10), and the reveal of
 * the open row or an explicit navigation that never fires on a refresh.
 * The bots store is mocked: nothing reaches the network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import type { Session, Workspace } from '@gian/shared';
import type { BotView } from '../src/bots/bots-client.js';
import type { BotsSidebarActions } from '../src/botsv8/BotsSidebar.js';
import type { SidebarFilter } from '../src/conversations/sidebar-model.js';
import type { ChatRowActions } from '../src/components/chat-row-menu.js';
import { ShowsSession, useScreen } from '../src/workbench/on-screen.js';

vi.mock('../src/bots/bots-store.js', () => ({
  useBotAgentName: () => 'Claude Code',
  useBotAgents: () => [{ id: 'claude', name: 'Claude Code', canRunBots: 'yes' }],
  useBotHistory: () => [],
  putBot: vi.fn(),
  refreshBots: vi.fn(async () => {}),
}));

const { LocaleProvider } = await import('../src/i18n/index.js');
const { BotsSidebar, botsNeedsYouCount } = await import('../src/botsv8/BotsSidebar.js');
const { buildSidebar } = await import('../src/conversations/sidebar-model.js');
const { ChatRowActionsContext } = await import('../src/components/chat-row-menu.js');
const { MenuProvider } = await import('../src/ui/index.js');
const { __resetScheduleBadgeForTest } = await import('../src/controllers/use-schedules.js');
const { __resetPendingApprovals, upsertPendingApproval } = await import('../src/controllers/pending-approvals.js');
const { __resetSessionRevealForTest, peekSessionReveal, requestBotReveal, requestSessionReveal, retireSessionReveal } = await import('../src/presentation/session-reveal.js');
const { renderWithOperations } = await import('./operation-test-utils.js');
const { makeSchedule } = await import('./schedule-fixtures.js');
const { delegatedCallerIds } = await import('../src/session-routing.js');
const { mockFetch } = await import('./setup.js');

type Approval = Parameters<typeof upsertPendingApproval>[0];

const workspace = { id: 'ws-1', name: 'Gian-Dev', hidden: 0, pinned_at: null, sort_order: null } as Workspace;
const otherRepo = { id: 'ws-2', name: 'pa-repo', hidden: 0, pinned_at: null, sort_order: null } as Workspace;

function session(overrides: Record<string, unknown>): Session {
  return {
    id: 's', name: 'Chat', workspace_id: workspace.id, task_id: null, type: 'session',
    executor: 'codex', agent_name: 'Codex', status: 'done', unread: 0, archived: 0,
    pinned_at: null, completed_at: null, created_at: '2026-11-01T08:00:00.000Z', updated_at: '2026-12-01T08:00:00.000Z',
    ...overrides,
  } as unknown as Session;
}

function bot(overrides: Partial<BotView> & { id: string; name: string }): BotView {
  return {
    instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: 1, sessionId: `${overrides.id}-chat`, workspaceId: 'ws-1',
    taskId: null, conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null, activity: 'idle',
    unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
    ...overrides,
  } as BotView;
}

interface ListProps {
  bots?: BotView[];
  sessions?: Session[];
  workspaces?: Array<{ id: string; name: string }>;
  history?: Array<{ botId: string; sessionId: string; title: string }>;
  activeKey?: string | null;
  rowActions?: ChatRowActions;
}

function actionsOf(): BotsSidebarActions {
  return { openBot: vi.fn(), openWorker: vi.fn(), openSession: vi.fn(), addBot: vi.fn(), newSession: vi.fn(), pinSession: vi.fn(), archiveSession: vi.fn() };
}

/** The sidebar as the Host feeds it, with its filter held like BotsSidebarHost does. */
function Sidebar({ props, actions }: { props: ListProps; actions: BotsSidebarActions }) {
  const [filter, setFilter] = useState<SidebarFilter>('all');
  const history = props.history ?? [];
  const model = buildSidebar({
    bots: props.bots ?? [], sessions: props.sessions ?? [], workspaces: props.workspaces ?? [workspace, otherRepo],
    botHistory: history, shown: useScreen(),
  });
  return <BotsSidebar model={model} filter={filter} onFilter={setFilter} activeKey={props.activeKey ?? null} history={history} actions={actions}
                      delegatedCallers={delegatedCallerIds(props.sessions ?? [])} />;
}

function tree(props: ListProps, actions: BotsSidebarActions): ReactNode {
  const sidebar = <Sidebar props={props} actions={actions} />;
  return (
    <LocaleProvider locale="en">
      <MenuProvider>
        {props.rowActions ? <ChatRowActionsContext.Provider value={props.rowActions}>{sidebar}</ChatRowActionsContext.Provider> : sidebar}
      </MenuProvider>
    </LocaleProvider>
  );
}

function renderList(props: ListProps) {
  const actions = actionsOf();
  let current = props;
  const view = renderWithOperations(tree(props, actions));
  return {
    ...view,
    actions,
    update: (next: ListProps) => { current = { ...current, ...next }; view.rerender(tree(current, actions)); },
  };
}

/** Row test ids top to bottom (bots, repos, sessions). */
function rowOrder(): string[] {
  return [...screen.getByTestId('bots8-sidebar').querySelectorAll(
    '[data-testid^="session-row-"], [data-testid^="bots8-bot:"][data-testid$=":open"], [data-testid^="bots8-flat-bot:"]:not([data-testid$=":fold"]), [data-testid^="bots8-repo:"]',
  )].map(node => node.getAttribute('data-testid')!);
}

/** The repo folders on show. */
const folders = () => document.querySelectorAll('[data-testid^="bots8-repo:"]');
/** What a row says beyond its name: its tooltip after the first line, and the
 *  same words for a screen reader. */
const more = (row: HTMLElement) => {
  expect(row.getAttribute('data-tip')!.split('\n')[1]).toBe(row.getAttribute('aria-description'));
  return row.getAttribute('aria-description');
};
const signOf = (row: HTMLElement) => within(row).queryByTestId('row-sign');

const pick = (filter: SidebarFilter) => fireEvent.click(screen.getByTestId(`bots8-filter-${filter}`));
const unfold = (...keys: string[]) => localStorage.setItem('gian.v08.botsOpen', JSON.stringify(keys));
const repoToggle = (id: string) => within(screen.getByTestId(`bots8-repo:${id}`)).getAllByRole('button')[0]!;

beforeEach(() => {
  localStorage.clear();
  __resetScheduleBadgeForTest();
  __resetSessionRevealForTest();
  mockFetch(async () => new Response(JSON.stringify({ schedules: [] })));
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('All (PRD §5.2)', () => {
  it('shows a chat under its repo as one line: Agent logo, title, state, age; "Agent · branch" is in the tooltip', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 4, 8) });
    unfold('repo:ws-1');
    renderList({ sessions: [session({ id: 'a', name: 'Fix login', branch: 'fix/login', status: 'error' })] });
    const row = screen.getByTestId('session-row-a');
    expect(row.querySelector('.side-name')).toHaveTextContent(/^Fix login$/);
    expect(row).not.toHaveTextContent('Codex');
    expect(more(row)).toBe('Failed · Codex · fix/login');
    expect(within(row).getByRole('img', { name: 'Failed' })).toBe(screen.getByTestId('session-state-a'));
    expect(row.querySelector('.side-ic > *')).not.toBeNull();
    expect(row.querySelector('.side-end')).toHaveTextContent(/^3d$/);
  });

  it('lists the Bots group, then one folder per repo, each folded by default; the fold state is kept', () => {
    const props = {
      bots: [bot({ id: 'b1', name: 'Inbox' })],
      sessions: [session({ id: 'b1-chat' }), session({ id: 'a', workspace_id: 'ws-1' }), session({ id: 'b', workspace_id: 'ws-2' })],
    };
    const first = renderList(props);
    expect(rowOrder()).toEqual(['bots8-bot:b1:open', 'bots8-repo:ws-1', 'bots8-repo:ws-2']);
    expect(screen.queryByTestId('session-row-a')).toBeNull();
    fireEvent.click(repoToggle('ws-2'));
    expect(screen.getByTestId('session-row-b')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('gian.v08.botsOpen')!)).toEqual(['repo:ws-2']);
    first.unmount();
    renderList(props);
    expect(screen.getByTestId('session-row-b')).toBeInTheDocument();
    expect(screen.queryByTestId('session-row-a')).toBeNull();
  });

  it('calls a session without a name what its tab and its page call it', () => {
    renderList({ sessions: [session({ id: 'a1b2c3d4', name: '' })] });
    fireEvent.click(repoToggle('ws-1'));
    expect(screen.getByTestId('session-row-a1b2c3d4')).toHaveTextContent(/^Untitled/);
  });

  it("shows a repo's most pressing state once, and its name bold while a chat is unread, never Idle", () => {
    renderList({ sessions: [
      session({ id: 'run', status: 'running' }),
      session({ id: 'ask', status: 'pending' }),
      session({ id: 'new', unread: 1 }),
      session({ id: 'idle', workspace_id: 'ws-2' }),
    ] });
    const repo = screen.getByTestId('bots8-repo:ws-1');
    // One sign: how many wait. That something runs or is new is not said next to it.
    expect(within(repo).getAllByRole('img').map(sign => sign.getAttribute('aria-label'))).toEqual(['1 waiting for you']);
    expect(signOf(repo)).toHaveAttribute('data-kind', 'needs');
    expect(repoToggle('ws-1')).toHaveAttribute('data-unread', 'true');
    expect(more(repoToggle('ws-1'))).toBe('Repo · 3 chats');
    expect(signOf(screen.getByTestId('bots8-repo:ws-2'))).toBeNull();
    expect(repoToggle('ws-2')).not.toHaveAttribute('data-unread');
    expect(screen.getByTestId('bots8-sidebar')).not.toHaveTextContent('Idle');
  });

  it('shows 5 chats of an unfolded repo, then each Show more adds 10 (not all)', () => {
    unfold('repo:ws-1');
    renderList({ sessions: Array.from({ length: 22 }, (_, i) => session({ id: `c${i}`, updated_at: `2026-12-01T08:${String(59 - i).padStart(2, '0')}:00.000Z` })) });
    expect(screen.getAllByTestId(/^session-row-c/)).toHaveLength(5);
    expect(screen.getByTestId('bots8-more')).toHaveTextContent('Show more (10 more)');
    fireEvent.click(screen.getByTestId('bots8-more'));
    expect(screen.getAllByTestId(/^session-row-c/)).toHaveLength(15);
    expect(screen.getByTestId('bots8-more')).toHaveTextContent('Show more (7 more)');
    fireEvent.click(screen.getByTestId('bots8-more'));
    expect(screen.getAllByTestId(/^session-row-c/)).toHaveLength(22);
    expect(screen.queryByTestId('bots8-more')).toBeNull();
  });

  it('caps the top level at 50 folders and adds 50 per Show more', () => {
    const repos = Array.from({ length: 60 }, (_, i) => ({ id: `r${i}`, name: `repo-${i}` }));
    renderList({ workspaces: repos, sessions: repos.map((repo, i) => session({ id: `s${i}`, workspace_id: repo.id })) });
    expect(folders()).toHaveLength(50);
    expect(screen.getByTestId('bots8-more')).toHaveTextContent('Show more (10 more)');
    fireEvent.click(screen.getByTestId('bots8-more'));
    expect(folders()).toHaveLength(60);
  });

  it("says a bot's state once at its end: a count or a dot, never a word (M5.1)", () => {
    renderList({
      bots: [
        bot({ id: 'p', name: 'Paused one', pausedAt: 5 }),
        bot({ id: 'n', name: 'Asking', openAsks: 2 }),
        bot({ id: 'r', name: 'Busy', activity: 'working' }),
        bot({ id: 'f', name: 'Broken' }),
        bot({ id: 'd', name: 'Answered' }),
        bot({ id: 'i', name: 'Quiet' }),
      ],
      sessions: [session({ id: 'f-chat', status: 'error' }), session({ id: 'd-chat', unread: 1 }), session({ id: 'i-chat' })],
    });
    const row = (id: string) => screen.getByTestId(`bots8-bot:${id}:open`);
    const signs = (id: string) => within(row(id)).queryAllByRole('img').filter(sign => !sign.closest('.ui-av > :first-child')).map(sign => sign.getAttribute('aria-label'));
    expect(signs('p')).toEqual(['Paused']);
    expect(signs('n')).toEqual(['2 waiting for you']);
    expect(signs('r')).toEqual(['Running']);
    expect(signs('f')).toEqual(['Failed']);
    expect(signs('d')).toEqual(['1 unread']);
    expect(signs('i')).toEqual([]);
    expect(['p', 'n', 'r', 'f', 'd', 'i'].map(id => more(row(id))!.split(' · ')[0])).toEqual(['Paused', 'Claude Code', 'Running', 'Failed', 'Claude Code', 'Claude Code']);
    expect(row('d')).toHaveAttribute('data-unread', 'true');
    expect(row('i').querySelector('.ui-av > :first-child')!.outerHTML).toMatch(/16px|width="16"/);
    for (const id of ['p', 'n', 'r', 'f', 'd', 'i']) expect(row(id).querySelector('.side-end')?.textContent ?? '').toBe({ n: '2', d: '1' }[id] ?? '');
    expect(screen.getByTestId('bots8-sidebar')).not.toHaveTextContent('Idle');
  });

  // v0.8.5: the corner is green for a bot that works and for one that rests, and
  // a ring for one that is paused, away or cannot talk. The end says which.
  it('gives a bot the most urgent sign: what waits, failed, paused, running, why it cannot talk, unread', () => {
    const paused = { pausedAt: 5 }, working = { activity: 'working' as const }, mute = { sessionId: null, conversationError: 'No key' };
    renderList({
      bots: [
        bot({ id: 'wait', name: 'Wait', ...paused }), bot({ id: 'fail', name: 'Fail', ...paused }), bot({ id: 'pause', name: 'Pause', ...paused, ...mute }),
        bot({ id: 'run', name: 'Run', ...working, ...mute }), bot({ id: 'mute', name: 'Mute', ...mute }), bot({ id: 'news', name: 'News' }),
        bot({ id: 'turn', name: 'Turn' }), bot({ id: 'lead', name: 'Lead', activeWorkers: 1 }),
      ],
      sessions: [session({ id: 'wait-chat', status: 'pending' }), session({ id: 'fail-chat', status: 'error' }), session({ id: 'news-chat', unread: 1 }), session({ id: 'turn-chat', status: 'running' })],
    });
    const row = (id: string) => screen.getByTestId(`bots8-bot:${id}:open`);
    const said = (id: string) => within(row(id)).getAllByRole('img').filter(sign => !sign.closest('.ui-av > :first-child')).map(sign => sign.getAttribute('aria-label'));
    expect(Object.fromEntries(['wait', 'fail', 'pause', 'run', 'mute', 'news', 'turn', 'lead'].map(id => [id, said(id)]))).toEqual({
      wait: ['1 waiting for you'], fail: ['Failed'], pause: ['Paused'], run: ['Running'], mute: ['No key'], news: ['1 unread'], turn: ['Running'], lead: ['Running'],
    });
    // The same dot as a Worker or a folder has; the corner is silent beside it.
    expect(signOf(row('run'))).toHaveClass('ui-dot', 'ui-tone-success', 'is-moving');
    expect(signOf(row('pause'))).toHaveClass('ui-dot', 'ui-tone-neutral');
    const corner = (id: string) => row(id).querySelector('.ui-presence')!;
    for (const id of ['wait', 'fail', 'pause', 'mute']) expect(corner(id)).toHaveAttribute('data-presence', 'away');
    for (const id of ['news', 'turn', 'lead']) expect(corner(id)).toHaveAttribute('data-presence', 'here');
    expect(corner('turn')).toHaveAttribute('aria-hidden', 'true');
    // What the one sign leaves out is in the tooltip.
    expect(more(row('wait'))!.split(' · ')[0]).toBe('Paused');
    expect(more(row('fail'))!.split(' · ').slice(0, 2)).toEqual(['Failed', 'Paused']);
  });

  it("folds a bot's Workers under it (5, then +10) and never lists them under a repo", () => {
    const workers = Array.from({ length: 7 }, (_, i) => session({ id: `w${i}`, name: `Worker ${i}`, type: 'subtask', task_id: 'task-1', updated_at: `2026-12-01T08:0${i}:00.000Z` }));
    renderList({ bots: [bot({ id: 'b1', name: 'Lead', taskId: 'task-1' })], sessions: [session({ id: 'b1-chat' }), ...workers] });
    expect(folders()).toHaveLength(0);
    expect(more(screen.getByTestId('bots8-bot:b1:open'))).toBe('Claude Code · 7 Workers');
    fireEvent.click(screen.getByTestId('bots8-bot:b1:fold'));
    expect(JSON.parse(localStorage.getItem('gian.v08.botsOpen')!)).toEqual(['bot:b1']);
    expect(screen.getAllByTestId(/^bots8-worker:/)).toHaveLength(5);
    fireEvent.click(screen.getByTestId('bots8-more'));
    expect(screen.getAllByTestId(/^bots8-worker:/)).toHaveLength(7);
  });

  it("the caret before a bot shows and hides its Workers without opening the bot", () => {
    const workers = [
      session({ id: 'w1', name: 'Worker 1', type: 'subtask', task_id: 'task-1', updated_at: '2026-12-01T08:01:00.000Z' }),
      session({ id: 'w2', name: 'Worker 2', type: 'subtask', task_id: 'task-1', updated_at: '2026-12-01T08:02:00.000Z' }),
    ];
    const { actions } = renderList({
      bots: [bot({ id: 'b1', name: 'Lead', taskId: 'task-1' })],
      sessions: [session({ id: 'b1-chat' }), ...workers],
    });
    const row = screen.getByTestId('bots8-bot:b1:open');
    const fold = screen.getByTestId('bots8-bot:b1:fold');
    expect(fold.tagName).toBe('BUTTON');
    expect(fold).toHaveAttribute('type', 'button');
    expect(fold).toHaveAccessibleName('Show Lead’s Workers');
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    // It stands first in the row, in the space before the avatar.
    expect(row.firstElementChild).toBe(fold);
    expect(more(row)).toBe('Claude Code · 2 Workers');

    fireEvent.click(fold);
    expect(fold).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('bots8-worker:w1')).toBeInTheDocument();
    fireEvent.click(fold.querySelector('svg')!);
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('bots8-worker:w1')).toBeNull();
    fireEvent.click(fold);
    expect(actions.openBot).not.toHaveBeenCalled();

    // Its name opens the bot and leaves the Workers as they are.
    fireEvent.click(within(row).getByText('Lead'));
    expect(actions.openBot).toHaveBeenCalledTimes(1);
    expect(actions.openBot).toHaveBeenCalledWith('b1');
    expect(fold).toHaveAttribute('aria-expanded', 'true');

    // Keyboard activation on the outer row opens the bot; Enter on the fold button does not open the bot.
    fireEvent.keyDown(fold, { key: 'Enter' });
    expect(actions.openBot).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(actions.openBot).toHaveBeenCalledTimes(2);
  });

  it('opens a Worker through its parent bot (M5.10)', () => {
    unfold('bot:b1');
    const { actions } = renderList({ bots: [bot({ id: 'b1', name: 'Lead', taskId: 'task-1' })],
      sessions: [session({ id: 'b1-chat' }), session({ id: 'w1', name: 'Fix', type: 'subtask', task_id: 'task-1' })] });
    fireEvent.click(screen.getByTestId('bots8-worker:w1'));
    expect(actions.openWorker).toHaveBeenCalledWith('w1', 'b1');
    expect(actions.openSession).not.toHaveBeenCalled();
  });

  it("folds a bot's earlier job chats under it as Earlier chats, never under a repo", () => {
    unfold('bot:b1');
    const { actions } = renderList({ bots: [bot({ id: 'b1', name: 'Lead' })], sessions: [session({ id: 'b1-chat' }), session({ id: 'old', name: 'Old job' })],
      history: [{ botId: 'b1', sessionId: 'old', title: 'Old job' }] });
    expect(folders()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Earlier chats' }));
    fireEvent.click(screen.getByTestId('bots8-earlier:old'));
    expect(actions.openSession).toHaveBeenCalledWith('old');
  });

  it('says why a bot has no conversation yet', () => {
    renderList({ bots: [bot({ id: 'b1', name: 'Scout', sessionId: null, conversationError: 'Choose a workspace first' })] });
    const row = screen.getByTestId('bots8-bot:b1:open');
    expect(more(row)).toBe('Choose a workspace first');
    // Seen without the pointer: a ring for not there, and one sign that says it.
    expect(signOf(row)).toHaveAccessibleName('Choose a workspace first');
    expect(signOf(row)).toHaveAttribute('data-state', 'setup');
    expect(row.querySelector('.ui-presence')).toHaveAttribute('data-presence', 'away');
    expect(within(row).queryByTestId('bots8-bot:b1:fold')).toBeNull();
  });

  it('opens a bot and a chat from their rows', () => {
    unfold('repo:ws-1');
    const { actions } = renderList({ bots: [bot({ id: 'b1', name: 'Lead' })], sessions: [session({ id: 'b1-chat' }), session({ id: 'a' })] });
    fireEvent.click(screen.getByTestId('bots8-bot:b1:open'));
    fireEvent.click(screen.getByTestId('session-row-a'));
    expect(actions.openBot).toHaveBeenCalledWith('b1');
    expect(actions.openSession).toHaveBeenCalledWith('a');
  });

  it('marks a chat owning a live schedule with a row-end timer badge', async () => {
    mockFetch(async input => String(input).startsWith('/api/schedules')
      ? new Response(JSON.stringify({ schedules: [makeSchedule({ control_session_id: 'timed' })], next_cursor: null }))
      : new Response('{}'));
    unfold('repo:ws-1');
    renderList({ sessions: [session({ id: 'timed' }), session({ id: 'plain' })] });
    const badge = await screen.findByTestId('session-schedule-timed');
    expect(badge.querySelector('svg')).not.toBeNull();
    expect(badge).toHaveAttribute('aria-label', 'Has scheduled tasks');
    expect(badge.parentElement).toBe(screen.getByTestId('session-row-timed').querySelector('.side-end'));
    expect(screen.queryByTestId('session-schedule-plain')).toBeNull();
  });

  it('marks a chat that started another through Gian MCP with the compass badge, the child without', () => {
    unfold('repo:ws-1');
    renderList({ sessions: [session({ id: 'caller' }), session({ id: 'child', created_by_session_id: 'caller' }), session({ id: 'plain' })] });
    expect(screen.getByTestId('session-delegated-caller').parentElement).toBe(screen.getByTestId('session-row-caller').querySelector('.side-end'));
    expect(screen.queryByTestId('session-delegated-child')).toBeNull();
    expect(screen.queryByTestId('session-delegated-plain')).toBeNull();
  });

  it('shows no hover card or hover buttons; the row menu holds pin and archive', async () => {
    unfold('repo:ws-1');
    const { actions } = renderList({ sessions: [session({ id: 'a', name: 'Another chat' })] });
    const row = screen.getByTestId('session-row-a');
    fireEvent.mouseEnter(row);
    expect(document.querySelector('.session-hover-card')).toBeNull();
    expect(row.querySelector('button')).toBeNull();
    expect(row).toHaveAttribute('data-tip', 'Another chat\nCodex');
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByTestId('ctx-pin'));
    expect(actions.pinSession).toHaveBeenCalledWith('a', true);
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByTestId('ctx-archive'));
    expect(actions.archiveSession).toHaveBeenCalledWith('a');
  });

  it('a chat that shows does not count as unread; one under its side pane does', () => {
    unfold('repo:ws-1');
    renderList({ sessions: [session({ id: 'a', unread: 1 })], activeKey: 'session:a' });
    const row = () => screen.getByTestId('session-row-a');
    expect(row()).toHaveAttribute('data-unread', 'true');
    expect(screen.getByTestId('bots8-filter-unread')).toHaveTextContent('1');
    render(<ShowsSession sessionId="a" />);
    expect(row()).not.toHaveAttribute('data-unread');
    expect(screen.getByTestId('bots8-filter-unread')).toHaveTextContent(/^Unread$/);
  });
});

describe('Needs you, Unread and Running: flat lists', () => {
  it('shows the chips with a count only above 0', () => {
    renderList({ sessions: [session({ id: 'u', unread: 1 }), session({ id: 'n', status: 'pending' })] });
    expect(screen.getByTestId('bots8-filter-all')).toHaveTextContent(/^All$/);
    expect(screen.getByTestId('bots8-filter-unread')).toHaveTextContent('Unread1');
    expect(screen.queryByTestId('bots8-filter-later')).toBeNull();
    expect(screen.getByTestId('bots8-filter-running')).toHaveTextContent(/^Running$/);
    expect(screen.getByTestId('bots8-filter-needs')).toHaveTextContent('Needs you1');
  });

  it('lists unread Done chats flat with their repo, and keeps a just-read row until the filter changes', () => {
    const sessions = [
      session({ id: 'fresh', name: 'Fresh', unread: 1, updated_at: '2026-12-02T08:00:00.000Z' }),
      session({ id: 'fresher', name: 'Fresher', unread: 1, workspace_id: 'ws-2', updated_at: '2026-12-03T08:00:00.000Z' }),
      session({ id: 'read', name: 'Read' }),
    ];
    const view = renderList({ sessions });
    pick('unread');
    expect(screen.getByTestId('bots8-flat')).toBeInTheDocument();
    expect(rowOrder()).toEqual(['session-row-fresher', 'session-row-fresh']);
    expect(more(screen.getByTestId('session-row-fresher'))).toBe('Done · Codex · pa-repo');
    view.update({ sessions: sessions.map(entry => entry.id === 'fresh' ? { ...entry, unread: 0 as const } : entry) });
    expect(rowOrder()).toEqual(['session-row-fresher', 'session-row-fresh']);
    pick('all');
    pick('unread');
    expect(rowOrder()).toEqual(['session-row-fresher']);
  });

  it('shows busy bots with nested running workers and running owner sessions', () => {
    const running = (id: string, fields = {}) => session({ id, status: 'running', ...fields });
    const { actions } = renderList({
      bots: [bot({ id: 'a', name: 'Primary' }), bot({ id: 'b', name: 'Busy', activity: 'working' })],
      sessions: [
        running('a-chat'), running('mine'), running('quiet', { quiet_for_owner: true }),
        running('child', { type: 'subtask' }),
        running('delegated', { created_by_actor_kind: 'internal_session', quiet_for_owner: false }),
        running('worker', { name: 'Active worker', created_by_session_id: 'b-chat' }),
        session({ id: 'done-worker', name: 'Done worker', status: 'done', created_by_session_id: 'b-chat' }),
        session({ id: 'idle' }),
      ],
    });
    expect(screen.getByTestId('bots8-filter-running')).toHaveTextContent('Running3');
    pick('running');
    expect(rowOrder()).toEqual(['bots8-flat-bot:a', 'bots8-flat-bot:b', 'session-row-mine']);
    // Running worker stays visible and clickable beneath its parent bot; done worker is omitted.
    expect(screen.getByTestId('bots8-worker:worker')).toHaveTextContent('Active worker');
    expect(screen.queryByTestId('bots8-worker:done-worker')).toBeNull();
    const flatFold = screen.getByTestId('bots8-flat-bot:b:fold');
    expect(flatFold.tagName).toBe('BUTTON');
    expect(more(screen.getByTestId('bots8-flat-bot:b'))).toBe('Running · Local bot · Claude Code · 1 Worker');
    expect(flatFold).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(flatFold);
    expect(flatFold).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('bots8-worker:worker')).toBeNull();
    expect(actions.openBot).not.toHaveBeenCalled();
    fireEvent.click(flatFold);
    expect(flatFold).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('bots8-worker:worker')).toBeInTheDocument();
    expect(actions.openBot).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('bots8-worker:worker'));
    expect(actions.openWorker).toHaveBeenCalledWith('worker', 'b');
  });

  it('rolls up running status from a child session matched by created_by_actor_id and supports ArrowRight/ArrowLeft folding', () => {
    renderList({
      bots: [bot({ id: 'b1', name: 'Lead', activity: 'idle', activeWorkers: 0 })],
      sessions: [
        session({ id: 'b1-chat', status: 'done' }),
        session({ id: 'w-act', name: 'Subtask', status: 'running', type: 'subtask', quiet_for_owner: false, created_by_actor_kind: 'internal_session', created_by_actor_id: 'b1-chat' }),
      ],
    });
    const botBtn = screen.getByTestId('bots8-bot:b1:open');
    expect(within(botBtn).getByRole('img', { name: 'Running' })).toHaveClass('ui-dot');
    expect(screen.getByTestId('bots8-filter-running')).toHaveTextContent('Running1');
    expect(folders()).toHaveLength(0);
    expect(screen.queryByTestId('bots8-worker:w-act')).toBeNull();
    fireEvent.keyDown(botBtn, { key: 'ArrowRight' });
    expect(screen.getByTestId('bots8-worker:w-act')).toBeInTheDocument();
    fireEvent.keyDown(botBtn, { key: 'ArrowLeft' });
    expect(screen.queryByTestId('bots8-worker:w-act')).toBeNull();
  });

  it('ignores IM activity and quiet workers but keeps real approvals in the toolbar', () => {
    const bots = [bot({ id: 'b', name: 'Bot', unseenMessages: 5 })];
    const sessions = [session({ id: 'b-chat', unread: 0 }), session({ id: 'quiet', unread: 1, quiet_for_owner: true })];
    renderList({ bots, sessions });
    expect(screen.getByTestId('bots8-filter-unread')).toHaveTextContent(/^Unread$/);
    expect(botsNeedsYouCount(bots, sessions)).toBe(0);
    expect(botsNeedsYouCount(bots, [session({ id: 'b-chat', status: 'pending' })])).toBe(1);
  });

  it('lists pending chats and bots asking something in Needs you, with Allow / Deny on a decidable row', () => {
    __resetPendingApprovals();
    upsertPendingApproval({ id: 'apr-1', session_id: 'ask', status: 'pending', category: 'command', title: 'Bash', command: 'git push origin main' } as Approval);
    const { transport } = renderList({
      bots: [bot({ id: 'b1', name: 'Inbox', openAsks: 2 })],
      sessions: [session({ id: 'ask', name: 'Ship it', agent_name: 'Kimi Code', status: 'pending' }), session({ id: 'broken', status: 'error' }), session({ id: 'b1-chat' })],
    });
    expect(screen.getByTestId('bots8-filter-needs')).toHaveTextContent('Needs you2');
    pick('needs');
    expect(rowOrder()).toEqual(['bots8-flat-bot:b1', 'session-row-ask']);
    expect(screen.getByTestId('session-sub-ask')).toHaveTextContent('Kimi Code · git push origin main');
    // The way "Needs you" leads here, so the count is here as well.
    expect(screen.getByTestId('session-state-ask')).toHaveAccessibleName('1 waiting for you');
    fireEvent.click(screen.getByTestId('session-allow-ask'));
    expect(transport.sent).toContainEqual(expect.objectContaining({ type: 'approval:resolve', session_id: 'ask', approval_id: 'apr-1', decision: 'allow_once' }));
    act(() => upsertPendingApproval({ id: 'apr-1', session_id: 'ask', status: 'pending', category: 'question', title: 'Which?', command: '' } as Approval));
    expect(screen.queryByTestId('session-allow-ask')).toBeNull();
    expect(screen.getByTestId('session-state-ask')).toHaveAttribute('data-kind', 'needs');
    __resetPendingApprovals();
  });

  it('says so when a filter has nothing', () => {
    renderList({ sessions: [session({ id: 'a' })] });
    pick('running');
    expect(screen.getByTestId('bots8-empty')).toHaveTextContent('No bot or session is working right now.');
  });
});

// ── Reveal (ported from session-reveal.test.tsx) ─────────────────────────
function rect(top: number, bottom: number): DOMRect {
  return { top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}
/** The list's scroll box is 0..100; rows named here sit at their offsets. */
function stubGeometry(rows: Record<string, number>) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const key = this.getAttribute('data-b8-key');
    if (key && rows[key] !== undefined) return rect(rows[key], rows[key] + 30);
    if (this.classList.contains('side-scroll')) return rect(0, 100);
    return rect(0, 0);
  });
}
function captureScrollTop(): () => number {
  const box = document.querySelector('.side-scroll') as HTMLElement;
  let value = 0;
  Object.defineProperty(box, 'scrollTop', { configurable: true, get: () => value, set: next => { value = next; } });
  return () => value;
}

describe('Reveal / locate (PRD §5.2)', () => {
  const many = Array.from({ length: 9 }, (_, i) => session({ id: `c${i}`, updated_at: `2026-12-01T08:0${9 - i}:00.000Z` }));

  it('unfolds the open chat’s repo, raises its cap and scrolls to it', () => {
    stubGeometry({ 'session:c8': 400 });
    const view = renderList({ sessions: many });
    const top = captureScrollTop();
    view.update({ activeKey: 'session:c8' });
    expect(screen.getByTestId('session-row-c8')).toBeInTheDocument();
    expect(screen.getAllByTestId(/^session-row-c/)).toHaveLength(9);
    expect(top()).toBeGreaterThan(0);
  });

  it('does not scroll when the row is already in view', () => {
    stubGeometry({ 'session:c1': 20 });
    const view = renderList({ sessions: many });
    const top = captureScrollTop();
    view.update({ activeKey: 'session:c1' });
    expect(screen.getByTestId('session-row-c1')).toBeInTheDocument();
    expect(top()).toBe(0);
  });

  it('a refresh never unfolds: a fold the owner closes on the open chat stays closed', () => {
    const view = renderList({ sessions: many, activeKey: 'session:c0' });
    expect(screen.getByTestId('session-row-c0')).toBeInTheDocument();
    fireEvent.click(repoToggle('ws-1'));
    expect(screen.queryByTestId('session-row-c0')).toBeNull();
    view.update({ sessions: [...many, session({ id: 'new' })] });
    expect(screen.queryByTestId('session-row-c0')).toBeNull();
  });

  it('opening a Worker reveals it under its bot, unfolding a folded Bots group', () => {
    const workers = Array.from({ length: 7 }, (_, i) => session({ id: `w${i}`, type: 'subtask', task_id: 't', updated_at: `2026-12-01T08:0${i}:00.000Z` }));
    const view = renderList({ bots: [bot({ id: 'b1', name: 'Lead', taskId: 't' })], sessions: [session({ id: 'b1-chat' }), ...workers] });
    fireEvent.click(screen.getByTestId('bots8-bots-toggle'));
    expect(screen.queryByTestId('bots8-bot:b1:open')).toBeNull();
    view.update({ activeKey: 'worker:w0' });
    expect(screen.getByTestId('bots8-worker:w0')).toHaveAttribute('aria-current', 'page');
    expect(screen.getAllByTestId(/^bots8-worker:/)).toHaveLength(7);
  });

  it('an explicit navigation to a session reveals it and is consumed', () => {
    renderList({ sessions: many });
    act(() => { requestSessionReveal({ sessionId: 'c7' }); });
    expect(screen.getByTestId('session-row-c7')).toBeInTheDocument();
    expect(peekSessionReveal()).toBeNull();
  });

  it('reveals a bot from another view (Open in Bot)', () => {
    renderList({ bots: [bot({ id: 'b1', name: 'Lead' })], sessions: [session({ id: 'b1-chat' })] });
    fireEvent.click(screen.getByTestId('bots8-bots-toggle'));
    expect(screen.queryByTestId('bots8-bot:b1:open')).toBeNull();
    act(() => { requestBotReveal('b1'); });
    expect(screen.getByTestId('bots8-bot:b1:open')).toBeInTheDocument();
    expect(peekSessionReveal()).toBeNull();
  });

  it('a superseded intent never reveals the older target', () => {
    renderList({ sessions: [...many, session({ id: 'x', workspace_id: 'ws-2' })] });
    act(() => {
      requestSessionReveal({ sessionId: 'c8' });
      requestSessionReveal({ sessionId: 'x' });
    });
    expect(screen.getByTestId('session-row-x')).toBeInTheDocument();
    expect(screen.queryByTestId('session-row-c8')).toBeNull();
  });

  it('leaves the filter alone: a row the filter does not list drops the intent', () => {
    renderList({ sessions: [...many, session({ id: 'u', unread: 1 })] });
    pick('unread');
    act(() => { requestSessionReveal({ sessionId: 'c2' }); });
    expect(screen.getByTestId('bots8-filter-unread')).toHaveAttribute('aria-selected', 'true');
    expect(peekSessionReveal()).toBeNull();
  });

  it('a retired intent (navigation moved on) never reveals later arrivals', () => {
    const view = renderList({ sessions: [] });
    act(() => { requestSessionReveal({ sessionId: 'late' }); });
    act(() => { retireSessionReveal(); });
    view.update({ sessions: [session({ id: 'late' })] });
    expect(screen.queryByTestId('session-row-late')).toBeNull();
  });

  it('an archived target drops the intent: it has no list row', () => {
    renderList({ sessions: [session({ id: 'a' }), session({ id: 'arch', archived: 1 })] });
    act(() => { requestSessionReveal({ sessionId: 'arch' }); });
    expect(peekSessionReveal()).toBeNull();
    expect(screen.queryByTestId('session-row-arch')).toBeNull();
  });

  it("raises the top level's cap for a chat in the 51st folder", () => {
    const repos = Array.from({ length: 55 }, (_, i) => ({ id: `r${i}`, name: `repo-${i}` }));
    const view = renderList({ workspaces: repos, sessions: repos.map((repo, i) => session({ id: `s${i}`, workspace_id: repo.id, updated_at: `2026-12-01T08:${String(59 - i).padStart(2, '0')}:00.000Z` })) });
    expect(folders()).toHaveLength(50);
    view.update({ activeKey: 'session:s52' });
    expect(screen.getByTestId('session-row-s52')).toBeInTheDocument();
  });

  it('shows a new chat inside its folded repo, leaving every other fold alone', () => {
    unfold('repo:ws-2');
    const rows = [session({ id: 'a' }), session({ id: 'b', workspace_id: 'ws-2' })];
    const view = renderList({ sessions: rows });
    view.update({ sessions: [session({ id: 'new', updated_at: '2026-12-05T08:00:00.000Z' }), ...rows], activeKey: 'session:new' });
    expect(screen.getByTestId('session-row-new')).toBeInTheDocument();
    expect(screen.getByTestId('session-row-b')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('gian.v08.botsOpen')!).sort()).toEqual(['repo:ws-1', 'repo:ws-2']);
  });

  it('shows the open chat when the owner comes back to All from another filter', () => {
    const rows = [session({ id: 'read' }), session({ id: 'fresh', unread: 1 })];
    const view = renderList({ sessions: rows });
    pick('unread');
    view.update({ activeKey: 'session:fresh', sessions: rows.map(row => ({ ...row, unread: 0 as const })) });
    pick('all');
    expect(screen.getByTestId('session-row-fresh')).toBeInTheDocument();
  });

  it('an intent for a session not loaded yet waits for the list', async () => {
    const view = renderList({ sessions: [] });
    act(() => { requestSessionReveal({ sessionId: 'late' }); });
    expect(peekSessionReveal()).not.toBeNull();
    view.update({ sessions: [session({ id: 'late' })] });
    await waitFor(() => expect(screen.getByTestId('session-row-late')).toBeInTheDocument());
  });
});

describe('what waits for the owner, as the first row', () => {
  const sessions = [session({ id: 'ask', status: 'pending', updated_at: '2026-12-02T08:00:00.000Z' }), session({ id: 'late', status: 'pending', workspace_id: 'ws-2' }), session({ id: 'b1-chat' }), session({ id: 'new', unread: 1 })];
  const bots = [bot({ id: 'b1', name: 'Lead', openAsks: 1 })];

  it('opens the next of them, bots first, as Needs you lists them; the filter stays as it is', () => {
    const view = renderList({ bots, sessions });
    const go = () => fireEvent.click(screen.getByTestId('side-needs'));
    expect(screen.getByTestId('side-needs-count')).toHaveTextContent('3');
    go();
    expect(view.actions.openBot).toHaveBeenLastCalledWith('b1');
    view.update({ activeKey: 'bot:b1' });
    go();
    const first = vi.mocked(view.actions.openSession).mock.lastCall![0];
    view.update({ activeKey: `session:${first}` });
    go();
    const second = vi.mocked(view.actions.openSession).mock.lastCall![0];
    expect([first, second].sort()).toEqual(['ask', 'late']);
    view.update({ activeKey: `session:${second}` });
    go();
    expect(view.actions.openBot).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('bots8-filter-all')).toHaveAttribute('aria-selected', 'true');
  });

  it('leads only to rows that show their count, a paused bot too; from Running or Unread it goes back to All for that', () => {
    const paused = [bot({ id: 'b1', name: 'Lead', pausedAt: 5 })];
    const chats = sessions.map(chat => (chat.id === 'b1-chat' ? session({ id: 'b1-chat', status: 'pending' }) : chat));
    const view = renderList({ bots: paused, sessions: chats });
    const rows: Record<string, () => HTMLElement> = { 'bot:b1': () => screen.getByTestId('bots8-bot:b1:open'), 'session:ask': () => screen.getByTestId('session-row-ask'), 'session:late': () => screen.getByTestId('session-row-late') };
    const seen = new Set<string>();
    for (const filter of ['all', 'running', 'unread'] as const) {
      pick(filter);
      vi.mocked(view.actions.openBot).mockClear(); vi.mocked(view.actions.openSession).mockClear();
      fireEvent.click(screen.getByTestId('side-needs'));
      const bot = vi.mocked(view.actions.openBot).mock.lastCall?.[0];
      const activeKey = bot ? `bot:${bot}` : `session:${vi.mocked(view.actions.openSession).mock.lastCall![0]}`;
      view.update({ activeKey });
      seen.add(activeKey);
      expect(screen.getByTestId('bots8-filter-all')).toHaveAttribute('aria-selected', 'true');
      expect(rows[activeKey]!()).toHaveAttribute('aria-current', 'page');
      expect(rows[activeKey]!().querySelector('.ui-count[data-kind="needs"]')).toHaveTextContent('1');
    }
    expect([...seen].sort()).toEqual(['bot:b1', 'session:ask', 'session:late']);
    // In the list of what waits too, beside Allow and Deny.
    pick('needs');
    for (const chat of screen.getAllByTestId(/^session-row-/)) expect(chat.querySelector('.ui-count[data-kind="needs"]')).not.toBeNull();
  });

  it('is not above the list of them, and goes when nothing waits', () => {
    const view = renderList({ bots, sessions });
    pick('needs');
    expect(screen.queryByTestId('side-needs')).toBeNull();
    pick('unread');
    expect(screen.getByTestId('side-needs')).toBeInTheDocument();
    view.update({ bots: [], sessions: [session({ id: 'new', unread: 1 })] });
    expect(screen.queryByTestId('side-needs')).toBeNull();
  });
});

describe('a closed section', () => {
  it('Bots keeps the open one and those with news, counts these, and ends with how many it left out', () => {
    renderList({ bots: [bot({ id: 'a', name: 'Asks', openAsks: 1 }), bot({ id: 'n', name: 'New' }), bot({ id: 'o', name: 'Open' }), bot({ id: 'q', name: 'Quiet' }), bot({ id: 'r', name: 'Rests' })],
      sessions: [session({ id: 'n-chat', unread: 1 })], activeKey: 'bot:o' });
    fireEvent.click(screen.getByTestId('bots8-bots-toggle'));
    expect(rowOrder()).toEqual(['bots8-bot:a:open', 'bots8-bot:n:open', 'bots8-bot:o:open']);
    expect(within(screen.getByTestId('bots8-bots-toggle')).getByRole('img', { name: '2 unread conversations' })).toHaveTextContent('2');
    expect(screen.queryByTestId('bots8-add-row')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '2 more' }));
    expect(rowOrder()).toHaveLength(5);
  });

  it('Sessions does the same with its folders', () => {
    const repos = ['one', 'two', 'three'].map(id => ({ id, name: id }));
    renderList({ workspaces: repos, sessions: [session({ id: 'u', unread: 1, workspace_id: 'two' }), session({ id: 'x', workspace_id: 'one' }), session({ id: 'y', workspace_id: 'three' })] });
    fireEvent.click(screen.getByTestId('bots8-sessions-toggle'));
    expect(rowOrder()).toEqual(['bots8-repo:two']);
    expect(within(screen.getByTestId('bots8-sessions-toggle')).getByRole('img', { name: '1 unread conversation' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('bots8-sessions-more'));
    expect(rowOrder()).toHaveLength(3);
  });
});

describe('a folder of sessions', () => {
  it('open, it leaves state, news and age to its rows, and speaks for those it does not show', () => {
    unfold('repo:ws-1', 'repo:ws-2');
    renderList({ sessions: [session({ id: 'ask', status: 'pending' }), session({ id: 'new', unread: 1 }), ...Array.from({ length: 6 }, (_, i) => session({ id: `c${i}`, workspace_id: 'ws-2', updated_at: `2026-12-01T08:0${9 - i}:00.000Z`, ...(i === 5 ? { status: 'pending' } : {}) }))] });
    expect(repoToggle('ws-1').querySelector('.side-end')).toHaveTextContent('');
    expect(signOf(repoToggle('ws-1'))).toBeNull();
    expect(repoToggle('ws-1')).not.toHaveAttribute('data-unread');
    // The sixth waits, and only five are on show.
    expect(signOf(repoToggle('ws-2'))).toHaveTextContent('1');
    fireEvent.click(repoToggle('ws-1'));
    expect(signOf(repoToggle('ws-1'))).toHaveTextContent('1');
    expect(repoToggle('ws-1')).toHaveAttribute('data-unread', 'true');
  });
});

describe('the last row of a section', () => {
  it('adds one more of what it lists', () => {
    const { actions } = renderList({ bots: [bot({ id: 'b1', name: 'Lead' })], sessions: [session({ id: 'a' })] });
    fireEvent.click(screen.getByTestId('bots8-add-row'));
    fireEvent.click(screen.getByTestId('bots8-add-session-row'));
    expect(actions.addBot).toHaveBeenCalledTimes(1);
    expect(actions.newSession).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('bots8-sessions-section').lastElementChild).toBe(screen.getByTestId('bots8-add-session-row'));
  });
});

describe('a menu without the mouse', () => {
  it.each([['a session', 'session-row-a', 'ctx-pin'], ['a bot', 'bots8-bot:b1:open', 'ctx-new-tab'], ['a Worker', 'bots8-worker:w1', 'ctx-new-tab']])('⇧F10 on %s opens it', async (_what, id, entry) => {
    unfold('repo:ws-1', 'bot:b1');
    renderList({ bots: [bot({ id: 'b1', name: 'Lead', taskId: 't' })], sessions: [session({ id: 'a' }), session({ id: 'b1-chat' }), session({ id: 'w1', type: 'subtask', task_id: 't' })] });
    const row = screen.getByTestId(id);
    expect(row).toHaveAttribute('aria-keyshortcuts', 'Shift+F10');
    fireEvent.keyDown(row, { key: 'F10', shiftKey: true });
    expect(await screen.findByTestId(entry)).toBeInTheDocument();
  });
});

describe('the "+" at Sessions', () => {
  const plus = () => screen.getByTestId('bots8-add-session');

  it('looks like the one at Bots, says New session and opens the page', () => {
    const { actions } = renderList({ sessions: [session({ id: 'a' })] });
    expect(plus()).toHaveAccessibleName('New session');
    expect(plus()).toHaveAttribute('data-tip', 'New session');
    expect(plus().className).toBe(screen.getByTestId('bots8-add').className);
    expect(plus().parentElement!.className).toBe(screen.getByTestId('bots8-add').parentElement!.className);
    fireEvent.click(plus());
    expect(actions.newSession).toHaveBeenCalledTimes(1);
  });

  it('works while the section is closed, and leaves it closed', () => {
    const { actions } = renderList({ sessions: [session({ id: 'a' })] });
    const toggle = screen.getByTestId('bots8-sessions-toggle');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(plus());
    expect(actions.newSession).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    fireEvent.click(plus());
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });

  it('is there with no session yet', () => {
    const { actions } = renderList({ sessions: [] });
    fireEvent.click(plus());
    expect(actions.newSession).toHaveBeenCalledTimes(1);
  });
});
