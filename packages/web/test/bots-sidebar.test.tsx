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

vi.mock('../src/bots/bots-store.js', () => ({
  useBotAgentName: () => 'Claude Code',
  useBotAgents: () => [{ id: 'claude', name: 'Claude Code', canRunBots: 'yes' }],
  useBotHistory: () => [],
  putBot: vi.fn(),
  refreshBots: vi.fn(async () => {}),
}));

const { LocaleProvider } = await import('../src/i18n/index.js');
const { BotsSidebar, BOT_AVATAR, botsNeedsYouCount } = await import('../src/botsv8/BotsSidebar.js');
const { buildSidebar } = await import('../src/conversations/sidebar-model.js');
const { ChatRowActionsContext } = await import('../src/components/chat-row-menu.js');
const { ContextMenuProvider } = await import('../src/components/ContextMenu.js');
const { RemindAtDialog } = await import('../src/components/RemindAtDialog.js');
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
    botHistory: history, activeKey: props.activeKey ?? null,
  });
  return <BotsSidebar model={model} filter={filter} onFilter={setFilter} activeKey={props.activeKey ?? null} history={history} actions={actions}
                      delegatedCallers={delegatedCallerIds(props.sessions ?? [])} />;
}

function tree(props: ListProps, actions: BotsSidebarActions): ReactNode {
  const sidebar = <Sidebar props={props} actions={actions} />;
  return (
    <LocaleProvider locale="en">
      <ContextMenuProvider>
        {props.rowActions ? <ChatRowActionsContext.Provider value={props.rowActions}>{sidebar}</ChatRowActionsContext.Provider> : sidebar}
      </ContextMenuProvider>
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
    '[data-testid^="session-row-"], [data-testid^="bots8-bot:"][data-testid$=":open"], [data-testid^="bots8-flat-bot:"]:not([data-testid$=":fold"]), .b8-repo',
  )].map(node => node.getAttribute('data-testid')!);
}

const pick = (filter: SidebarFilter) => fireEvent.click(screen.getByTestId(`bots8-filter-${filter}`));
const unfold = (...keys: string[]) => localStorage.setItem('gian.v08.botsOpen', JSON.stringify(keys));
const repoToggle = (id: string) => within(screen.getByTestId(`bots8-repo:${id}`)).getAllByRole('button')[0]!;

beforeEach(() => {
  localStorage.clear();
  __resetScheduleBadgeForTest();
  __resetSessionRevealForTest();
  mockFetch(async () => new Response(JSON.stringify({ schedules: [] })));
});
afterEach(() => { vi.restoreAllMocks(); });

describe('All (PRD §5.2)', () => {
  it('shows a chat under its repo as the 0.7.2 row: Agent logo, title, "Agent · branch", state', () => {
    unfold('repo:ws-1');
    renderList({ sessions: [session({ id: 'a', name: 'Fix login', branch: 'fix/login', status: 'error' })] });
    expect(screen.getByTestId('session-row-a')).toHaveTextContent('Fix login');
    expect(screen.getByTestId('session-sub-a')).toHaveTextContent('Codex · fix/login');
    expect(screen.getByTestId('session-state-a')).toHaveTextContent('Failed');
    expect(screen.getByTestId('session-agent-a')).toBeInTheDocument();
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

  it("shows a repo's most pressing state and an unread dot, never Idle", () => {
    renderList({ sessions: [
      session({ id: 'run', status: 'running' }),
      session({ id: 'ask', status: 'pending' }),
      session({ id: 'new', unread: 1 }),
      session({ id: 'idle', workspace_id: 'ws-2' }),
    ] });
    const repo = screen.getByTestId('bots8-repo:ws-1');
    expect(within(repo).getByTestId('status-pill')).toHaveTextContent('Needs you');
    expect(within(repo).getByRole('img', { name: 'Unread' })).toBeInTheDocument();
    expect(repo).toHaveTextContent('Repo · 3 chats');
    expect(within(screen.getByTestId('bots8-repo:ws-2')).queryByTestId('status-pill')).toBeNull();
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
    expect(document.querySelectorAll('.b8-repo')).toHaveLength(50);
    expect(screen.getByTestId('bots8-more')).toHaveTextContent('Show more (10 more)');
    fireEvent.click(screen.getByTestId('bots8-more'));
    expect(document.querySelectorAll('.b8-repo')).toHaveLength(60);
  });

  it('uses 20 px bot avatars and the five status words, never Idle (M5.1)', () => {
    renderList({
      bots: [
        bot({ id: 'p', name: 'Paused one', pausedAt: 5 }),
        bot({ id: 'n', name: 'Asking', openAsks: 1 }),
        bot({ id: 'r', name: 'Busy', activity: 'working' }),
        bot({ id: 'f', name: 'Broken' }),
        bot({ id: 'd', name: 'Answered' }),
        bot({ id: 'i', name: 'Quiet' }),
      ],
      sessions: [session({ id: 'f-chat', status: 'error' }), session({ id: 'd-chat', unread: 1 }), session({ id: 'i-chat' })],
    });
    const pill = (id: string) => within(screen.getByTestId(`bots8-bot:${id}:open`)).queryByTestId('status-pill')?.textContent ?? null;
    expect(['p', 'n', 'r', 'f', 'd', 'i'].map(pill)).toEqual(['Paused', 'Needs you', 'Running', 'Failed', 'Done', null]);
    expect(BOT_AVATAR).toBe(20);
    const avatar = screen.getByTestId('bots8-bot:i:open').querySelector('.b8-av > :first-child') as HTMLElement;
    expect(avatar.outerHTML).toMatch(/20px|width="20"/);
    expect(screen.getByTestId('bots8-sidebar')).not.toHaveTextContent('Idle');
  });

  it("folds a bot's Workers under it (5, then +10) and never lists them under a repo", () => {
    const workers = Array.from({ length: 7 }, (_, i) => session({ id: `w${i}`, name: `Worker ${i}`, type: 'subtask', task_id: 'task-1', updated_at: `2026-12-01T08:0${i}:00.000Z` }));
    renderList({ bots: [bot({ id: 'b1', name: 'Lead', taskId: 'task-1' })], sessions: [session({ id: 'b1-chat' }), ...workers] });
    expect(document.querySelector('.b8-repo')).toBeNull();
    expect(screen.getByTestId('bots8-bot:b1:open')).toHaveTextContent('7 Workers');
    fireEvent.click(screen.getByTestId('bots8-bot:b1:fold'));
    expect(JSON.parse(localStorage.getItem('gian.v08.botsOpen')!)).toEqual(['bot:b1']);
    expect(screen.getAllByTestId(/^bots8-worker:/)).toHaveLength(5);
    fireEvent.click(screen.getByTestId('bots8-more'));
    expect(screen.getAllByTestId(/^bots8-worker:/)).toHaveLength(7);
  });

  it('makes the entire "N Workers" label and chevron a single toggle button without selecting the bot row', () => {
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
    const label = within(fold).getByText('2 Workers');
    const chevron = fold.querySelector('svg');
    expect(fold.tagName).toBe('BUTTON');
    expect(fold).toHaveAttribute('type', 'button');
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(chevron).not.toBeNull();
    expect(row).toHaveTextContent('Claude Code · 2 Workers');

    // Clicking the "2 Workers" text expands workers without opening the bot.
    fireEvent.click(label);
    expect(fold).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('bots8-worker:w1')).toBeInTheDocument();
    expect(actions.openBot).not.toHaveBeenCalled();

    // Clicking the "2 Workers" text again collapses workers without opening the bot.
    fireEvent.click(label);
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('bots8-worker:w1')).toBeNull();
    expect(actions.openBot).not.toHaveBeenCalled();

    // Clicking the chevron inside the same button toggles expansion too.
    fireEvent.click(fold.querySelector('svg')!);
    expect(fold).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('bots8-worker:w1')).toBeInTheDocument();
    expect(actions.openBot).not.toHaveBeenCalled();

    // Clicking the agent prefix outside the fold button opens the bot without folding.
    fireEvent.click(within(row).getByText('Claude Code'));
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
    expect(document.querySelector('.b8-repo')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Earlier chats' }));
    fireEvent.click(screen.getByTestId('bots8-earlier:old'));
    expect(actions.openSession).toHaveBeenCalledWith('old');
  });

  it('says why a bot has no conversation yet', () => {
    renderList({ bots: [bot({ id: 'b1', name: 'Scout', sessionId: null, conversationError: 'Choose a workspace first' })] });
    const row = screen.getByTestId('bots8-bot:b1:open');
    expect(row).toHaveTextContent('Choose a workspace first');
    expect(row).toHaveAttribute('title', 'Choose a workspace first');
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
    expect(badge.parentElement).toHaveClass('ri-row1');
    expect(screen.queryByTestId('session-schedule-plain')).toBeNull();
  });

  it('marks a chat that started another through Gian MCP with the compass badge, the child without', () => {
    unfold('repo:ws-1');
    renderList({ sessions: [session({ id: 'caller' }), session({ id: 'child', created_by_session_id: 'caller' }), session({ id: 'plain' })] });
    expect(screen.getByTestId('session-delegated-caller')).toHaveClass('ri-delegate-badge');
    expect(screen.queryByTestId('session-delegated-child')).toBeNull();
    expect(screen.queryByTestId('session-delegated-plain')).toBeNull();
  });

  it('shows no hover card or hover buttons; the row menu holds pin and archive', async () => {
    unfold('repo:ws-1');
    const { actions } = renderList({ sessions: [session({ id: 'a', name: 'Another chat' })] });
    const row = screen.getByTestId('session-row-a');
    fireEvent.mouseEnter(row);
    expect(document.querySelector('.session-hover-card')).toBeNull();
    expect(row.querySelector('.ri-acts')).toBeNull();
    expect(row).toHaveAttribute('title', 'Another chat');
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByTestId('ctx-pin'));
    expect(actions.pinSession).toHaveBeenCalledWith('a', true);
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByTestId('ctx-archive'));
    expect(actions.archiveSession).toHaveBeenCalledWith('a');
  });

  it('an open chat does not count as unread', () => {
    unfold('repo:ws-1');
    renderList({ sessions: [session({ id: 'a', unread: 1 })], activeKey: 'session:a' });
    expect(screen.getByTestId('bots8-filter-unread')).toHaveTextContent(/^Unread$/);
  });

  it('puts a Done chat in Later from its row menu, with a reminder, and offers nothing for one still running', async () => {
    const setLater = vi.fn();
    unfold('repo:ws-1');
    renderList({
      sessions: [session({ id: 'done', name: 'Finished' }), session({ id: 'busy', name: 'Busy', status: 'running' })],
      rowActions: { open: vi.fn(), splitSide: () => 'right', rename: vi.fn(), markUnread: vi.fn(), setLater, pickRemindTime: vi.fn() },
    });
    fireEvent.contextMenu(screen.getByTestId('session-row-busy'));
    expect(screen.queryByTestId('ctx-later-add')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.contextMenu(screen.getByTestId('session-row-done'));
    fireEvent.click(await screen.findByTestId('ctx-later-add'));
    expect(setLater).toHaveBeenCalledWith('done', { later: true, remindAt: null, since: null });
    fireEvent.contextMenu(screen.getByTestId('session-row-done'));
    fireEvent.mouseEnter(await screen.findByTestId('ctx-later-remind'));
    const submenu = await screen.findByTestId('context-submenu');
    fireEvent.click(within(submenu).getByTestId('ctx-remind-tomorrow'));
    expect(new Date(setLater.mock.calls.at(-1)![1].remindAt).getHours()).toBe(9);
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
    expect(screen.getByTestId('session-sub-fresher')).toHaveTextContent('Codex · pa-repo');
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
    expect(flatFold).toHaveAttribute('type', 'button');
    expect(flatFold).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(within(flatFold).getByText('1 Worker'));
    expect(flatFold).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('bots8-worker:worker')).toBeNull();
    expect(actions.openBot).not.toHaveBeenCalled();
    fireEvent.click(within(flatFold).getByText('1 Worker'));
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
    expect(within(botBtn).getByTestId('status-pill')).toHaveTextContent('Running');
    expect(screen.getByTestId('bots8-filter-running')).toHaveTextContent('Running1');
    expect(document.querySelector('.b8-repo')).toBeNull();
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

  it('still offers Remove from Later on a saved row in All', async () => {
    unfold('repo:ws-1');
    const setLater = vi.fn();
    renderList({ sessions: [session({ id: 'aside', later_at: '2026-12-01T08:00:00.000Z' })],
      rowActions: { open: vi.fn(), splitSide: () => 'right', rename: vi.fn(), markUnread: vi.fn(), setLater } });
    fireEvent.contextMenu(screen.getByTestId('session-row-aside'));
    fireEvent.click(await screen.findByTestId('ctx-later-remove'));
    expect(setLater).toHaveBeenCalledWith('aside', { later: false });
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
    fireEvent.click(screen.getByTestId('session-allow-ask'));
    expect(transport.sent).toContainEqual(expect.objectContaining({ type: 'approval:resolve', session_id: 'ask', approval_id: 'apr-1', decision: 'allow_once' }));
    act(() => upsertPendingApproval({ id: 'apr-1', session_id: 'ask', status: 'pending', category: 'question', title: 'Which?', command: '' } as Approval));
    expect(screen.queryByTestId('session-allow-ask')).toBeNull();
    expect(screen.getByTestId('session-state-ask')).toHaveTextContent('Needs you');
    __resetPendingApprovals();
  });

  it('says so when a filter has nothing', () => {
    renderList({ sessions: [session({ id: 'a' })] });
    pick('running');
    expect(screen.getByTestId('bots8-empty')).toHaveTextContent('No bot or session is working right now.');
  });

  it('picks a reminder time in the future only', () => {
    const now = () => new Date(2026, 11, 5, 10, 0);
    const onSet = vi.fn();
    render(<LocaleProvider locale="en"><RemindAtDialog now={now} onSet={onSet} onClose={vi.fn()} /></LocaleProvider>);
    const input = screen.getByTestId('remind-at-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '2026-12-05T09:00' } });
    fireEvent.click(screen.getByTestId('remind-at-set'));
    expect(screen.getByRole('alert')).toHaveTextContent('Pick a time in the future.');
    fireEvent.change(input, { target: { value: '2026-12-07T08:30' } });
    fireEvent.click(screen.getByTestId('remind-at-set'));
    expect(onSet).toHaveBeenCalledWith(new Date(2026, 11, 7, 8, 30).toISOString());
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
    if (this.classList.contains('b8-scroll')) return rect(0, 100);
    return rect(0, 0);
  });
}
function captureScrollTop(): () => number {
  const box = document.querySelector('.b8-scroll') as HTMLElement;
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

  it('reveals a bot from another view (Open in Bots & Sessions)', () => {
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
    expect(document.querySelectorAll('.b8-repo')).toHaveLength(50);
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

describe('the "+" at Sessions', () => {
  const plus = () => screen.getByTestId('bots8-add-session');

  it('looks like the one at Bots, says New session and opens the page', () => {
    const { actions } = renderList({ sessions: [session({ id: 'a' })] });
    expect(plus()).toHaveAccessibleName('New session');
    expect(plus()).toHaveAttribute('title', 'New session');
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
