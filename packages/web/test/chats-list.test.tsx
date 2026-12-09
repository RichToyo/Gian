// Messages list (Panel 1, 0.7.0; IM inbox, owner 2026-12-05): the All ·
// Unread · Later · Needs you filters over two-line rows with the Agent,
// state and age on every row; All lists Bots, then the chats by repo (owner
// 2026-12-06; the Tasks view is gone, owner 2026-12-07).
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { Session, Workspace } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { SessionsSidebar } from '../src/components/SessionsSidebar.js';
import { ChatRowActionsContext, type ChatRowActions } from '../src/components/chat-row-menu.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { MESSAGES_FILTER_KEY } from '../src/presentation/messages-inbox.js';
import { RemindAtDialog } from '../src/components/RemindAtDialog.js';
import { __resetScheduleBadgeForTest } from '../src/controllers/use-schedules.js';
import { __resetPendingApprovals, upsertPendingApproval } from '../src/controllers/pending-approvals.js';
import { mockFetch } from './setup.js';
import { renderWithOperations } from './operation-test-utils.js';

const workspace = { id: 'ws-1', name: 'Gian-Dev', hidden: 0, pinned_at: null, sort_order: null } as Workspace;
const otherRepo = { id: 'ws-2', name: 'pa-repo', hidden: 0, pinned_at: null, sort_order: null } as Workspace;

function session(overrides: Partial<Session>): Session {
  return {
    id: 's', name: 'Chat', workspace_id: workspace.id, task_id: null, type: 'session',
    executor: 'codex', agent_name: 'Codex', status: 'done', unread: 0, archived: 0,
    pinned_at: null, completed_at: null, created_at: '2026-11-01T08:00:00.000Z', updated_at: '2026-12-01T08:00:00.000Z',
    ...overrides,
  } as Session;
}

interface BotFixture {
  id: string;
  name: string;
  sessionId: string | null;
  taskId?: string | null;
  activity?: 'idle' | 'working' | 'needs_you' | 'paused';
  openAsks?: number;
  conversationError?: string | null;
  workersAwaitingReply?: number;
}

function botView(bot: BotFixture) {
  return {
    instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: 1, workspaceId: 'ws-1',
    taskId: null, conversationError: null, homeWorkspaceId: null, pausedAt: bot.activity === 'paused' ? 5 : null,
    deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
    ...bot,
  };
}

/** The bots API: the list, and each bot's detail (`workers` by bot). */
function installPa(
  bots: BotFixture[] = [],
  details: Record<string, { workers?: unknown[]; events?: unknown[] }> = {},
  jobs: Array<{ id: string; botId: string; title: string; historySessionId: string | null }> = [],
) {
  mockFetch(async input => {
    const url = String(input);
    if (url === '/api/pa/jobs') return new Response(JSON.stringify({ jobs }));
    if (url === '/api/pa/bots') {
      return new Response(JSON.stringify({ bots: bots.map(botView), agents: [{ id: 'claude', name: 'Claude Code' }] }));
    }
    const detail = /^\/api\/pa\/bots\/([^/]+)$/.exec(url);
    if (detail) {
      const bot = bots.find(candidate => candidate.id === decodeURIComponent(detail[1]!));
      if (!bot) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify({ bot: botView(bot), workItems: [], followups: [], asks: [], interactions: [], automations: [], history: [], workers: [], events: [], ...details[bot.id] }));
    }
    if (url.startsWith('/api/schedules')) return new Response(JSON.stringify({ schedules: [] }));
    return new Response('{}', { status: 404 });
  });
}

function list(sessions: Session[], extra: {
  onSelect?: (id: string) => void;
  onPinSession?: (sessionId: string, pinned: boolean) => void;
  activeSessionId?: string | null;
  actions?: ChatRowActions | null;
} = {}): ReactNode {
  const sidebar = (
    <SessionsSidebar
      mode="sessions"
      workspaces={[workspace, otherRepo]}
      sessions={sessions}
      activeSessionId={extra.activeSessionId ?? null}
      onPinSession={extra.onPinSession ?? vi.fn()}
      onArchiveSession={vi.fn()}
      onSelect={extra.onSelect ?? vi.fn()}
      onNewChat={vi.fn()}
      onNewWorkspace={vi.fn()}
    />
  );
  return (
    <LocaleProvider locale="en">
      <ContextMenuProvider>
        {extra.actions ? <ChatRowActionsContext.Provider value={extra.actions}>{sidebar}</ChatRowActionsContext.Provider> : sidebar}
      </ContextMenuProvider>
    </LocaleProvider>
  );
}

function renderList(sessions: Session[], extra: Parameters<typeof list>[1] = {}) {
  const view = renderWithOperations(list(sessions, extra));
  return { ...view, update: (next: Session[], more: Parameters<typeof list>[1] = extra) => view.rerender(list(next, more)) };
}

/** The section headers and the row test ids of the list, top to bottom
 *  (folded children are not listed). */
function rowOrder(): string[] {
  return [...screen.getByTestId('messages-list').querySelectorAll(
    '[data-testid^="messages-section-"], [data-testid^="session-row-"], [data-testid^="repo-row-"]',
  )].map(node => node.getAttribute('data-testid')!);
}

/** Unfold these bots and repos before the list renders. */
function unfold(...keys: string[]) {
  localStorage.setItem('gian.messages.open', JSON.stringify(keys));
}

function pickFilter(id: 'all' | 'unread' | 'later' | 'needs') {
  fireEvent.click(screen.getByTestId(`messages-filter-${id}`));
}

describe('Messages list', () => {
  beforeEach(() => {
    __resetScheduleBadgeForTest();
    installPa([]);
    localStorage.clear();
  });

  it('shows each chat as the mockup row: Agent logo, title over "Agent · branch" under its repo, state and age', () => {
    unfold('repo:ws-1');
    renderList([
      session({ id: 'a', name: 'Fix login', executor: 'claude', agent_name: 'Claude Code', thinking_effort: 'high', branch: 'fix/login', status: 'running' }),
      session({ id: 'b', name: 'Write docs', executor: 'codex', agent_name: 'Codex', unread: 1 }),
      session({ id: 'c', name: 'Broken', executor: 'codex', agent_name: 'Codex', status: 'error' }),
    ]);
    const claude = screen.getByTestId('session-agent-a');
    expect(claude).toHaveAttribute('title', 'Claude Code');
    const row = screen.getByTestId('session-row-a');
    expect(row.firstElementChild).toBe(claude);
    expect(within(row).getByText('Fix login')).toHaveClass('ri-title');
    // Under its repo the row leaves the repo's name out.
    expect(screen.getByTestId('session-sub-a')).toHaveTextContent(/^Claude Code · fix\/login$/);
    expect(screen.getByTestId('session-state-a')).toHaveTextContent('Running');
    expect(screen.getByTestId('session-state-b')).toHaveTextContent('Done');
    expect(screen.getByTestId('session-row-b')).toHaveClass('unread');
    expect(screen.getByTestId('session-state-c')).toHaveTextContent('Failed');
    expect(row.querySelector('.ri-age')).not.toBeNull();
  });

  it('shows the filters with a count only above 0, Needs you in its own tone, and remembers the last one', () => {
    const sessions = [
      session({ id: 'quiet', name: 'Quiet' }),
      session({ id: 'new', name: 'New answer', unread: 1 }),
      session({ id: 'set-aside', name: 'Set aside', later_at: '2026-12-01T09:00:00.000Z' }),
      session({ id: 'ask', name: 'Approve deploy', status: 'pending' }),
      session({ id: 'ask-2', name: 'Approve push', status: 'pending' }),
    ];
    const view = renderList(sessions);
    const filters = screen.getByTestId('messages-filters');
    expect(within(filters).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['All', 'Unread1', 'Later1', 'Needs you2', 'Active']);
    expect(screen.getByTestId('messages-filter-all')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('messages-filter-count-all')).toBeNull();
    expect(screen.getByTestId('messages-filter-count-needs')).toHaveClass('need');
    expect(screen.getByTestId('messages-filter-count-unread')).not.toHaveClass('need');

    pickFilter('later');
    expect(localStorage.getItem(MESSAGES_FILTER_KEY)).toBe('later');
    view.unmount();
    renderList(sessions.map(entry => ({ ...entry, unread: 0, status: 'done' as const, later_at: null })));
    expect(screen.getByTestId('messages-filter-later')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('messages-filter-count-unread')).toBeNull();
    expect(screen.queryByTestId('messages-filter-count-later')).toBeNull();
    expect(screen.queryByTestId('messages-filter-count-needs')).toBeNull();
    expect(screen.getByTestId('messages-empty')).toHaveTextContent('Nothing set aside');
  });

  it('lists All: pinned chats first, then repos by their newest chat, each folded; no Repos | Tasks switch', () => {
    // A Tasks view saved before 2026-12-07 reads as the chats by repo, and
    // the stale choice is forgotten.
    localStorage.setItem('gian.messages.view', 'tasks');
    renderList([
      session({ id: 'old', name: 'Old', updated_at: '2026-12-01T08:00:00.000Z' }),
      session({ id: 'newest', name: 'Newest', updated_at: '2026-12-03T08:00:00.000Z' }),
      session({ id: 'pinned-old', name: 'Pinned long ago', updated_at: '2026-11-01T08:00:00.000Z', pinned_at: '2026-11-02T08:00:00.000Z' }),
      session({ id: 'pinned-new', name: 'Pinned lately', updated_at: '2026-11-01T09:00:00.000Z', pinned_at: '2026-11-20T08:00:00.000Z' }),
      session({ id: 'middle', name: 'Middle', workspace_id: 'ws-2', updated_at: '2026-12-02T08:00:00.000Z' }),
      session({ id: 'no-repo', name: 'No repo', workspace_id: null, updated_at: '2026-12-04T08:00:00.000Z' }),
      session({ id: 'gone', name: 'Archived', archived: 1, updated_at: '2026-12-04T08:00:00.000Z' }),
    ]);
    expect(rowOrder()).toEqual([
      'messages-section-sessions',
      'session-row-pinned-new',
      'session-row-pinned-old',
      'repo-row-ws-1',
      'repo-row-ws-2',
      'session-row-no-repo',
    ]);
    expect(screen.queryByTestId('messages-views')).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Tasks' })).toBeNull();
    expect(screen.getByTestId('messages-list')).not.toHaveAttribute('data-view');
    expect(localStorage.getItem('gian.messages.view')).toBeNull();
    // No Bots section while there is none, and no Pinned section at all.
    expect(screen.queryByTestId('messages-section-bots')).toBeNull();
    expect(screen.queryByTestId('messages-section-pinned')).toBeNull();
    // A pinned row says so after its title.
    expect(screen.getByTestId('session-pinned-pinned-new')).toBeInTheDocument();
    const repo = screen.getByTestId('repo-row-ws-1');
    expect(repo).toHaveTextContent('Gian-Dev');
    expect(screen.getByTestId('repo-sub-ws-1')).toHaveTextContent('Repo · 2 chats');
    expect(repo).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(repo);
    expect(repo).toHaveAttribute('aria-expanded', 'true');
    expect(rowOrder().slice(3, 6)).toEqual(['repo-row-ws-1', 'session-row-newest', 'session-row-old']);
    expect(screen.getByTestId('session-row-newest')).toHaveClass('child');
    // Nothing drags: there is no Task to drop a chat on.
    expect(screen.getByTestId('session-row-newest')).not.toHaveAttribute('draggable');
    // A pinned chat is not repeated under its repo; the fold is kept on this device.
    expect(screen.getAllByTestId('session-row-pinned-new')).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem('gian.messages.open') ?? '[]')).toContain('repo:ws-1');
    // Outside its repo a row says where it lives.
    expect(screen.getByTestId('session-sub-pinned-new')).toHaveTextContent('Codex · Gian-Dev');
  });

  it("lists a Task's chats under their repos, a finished Task's too, naming no Task", () => {
    unfold('repo:ws-1', 'repo:ws-2');
    renderList([
      session({ id: 'in-open', name: 'In an open Task', type: 'subtask', task_id: 'task-open', updated_at: '2026-12-03T08:00:00.000Z' }),
      session({ id: 'in-done', name: 'In a finished Task', type: 'subtask', task_id: 'task-done', workspace_id: 'ws-2', updated_at: '2026-12-02T08:00:00.000Z' }),
      session({ id: 'plain', name: 'Plain', updated_at: '2026-12-01T08:00:00.000Z' }),
    ]);
    expect(rowOrder()).toEqual([
      'messages-section-sessions',
      'repo-row-ws-1',
      'session-row-in-open',
      'session-row-plain',
      'repo-row-ws-2',
      'session-row-in-done',
    ]);
    expect(screen.getByTestId('session-sub-in-done')).toHaveTextContent(/^Codex$/);
    expect(screen.queryByTestId('messages-section-notask')).toBeNull();
    expect(screen.queryByTestId('messages-section-done')).toBeNull();
  });

  it("shows a repo's most pressing state, an unread dot and its latest activity, never Idle", () => {
    const view = renderList([
      session({ id: 'quiet', name: 'Quiet', updated_at: '2026-12-03T08:00:00.000Z' }),
      session({ id: 'broken', name: 'Broken', status: 'error', updated_at: '2026-12-01T08:00:00.000Z' }),
      session({ id: 'busy', name: 'Busy', status: 'running', updated_at: '2026-12-02T08:00:00.000Z' }),
      session({ id: 'calm', name: 'Calm', workspace_id: 'ws-2' }),
    ]);
    expect(screen.getByTestId('repo-state-ws-1')).toHaveTextContent('Running');
    expect(screen.getByTestId('repo-row-ws-1')).not.toHaveClass('unread');
    expect(screen.getByTestId('repo-row-ws-1').querySelector('.ri-age')).not.toBeNull();
    // Nothing to say: no word at all.
    expect(screen.queryByTestId('repo-state-ws-2')).toBeNull();
    view.update([
      session({ id: 'quiet', name: 'Quiet', unread: 1, updated_at: '2026-12-03T08:00:00.000Z' }),
      session({ id: 'broken', name: 'Broken', status: 'error', updated_at: '2026-12-01T08:00:00.000Z' }),
      session({ id: 'ask', name: 'Ask', status: 'pending', workspace_id: 'ws-2' }),
    ]);
    expect(screen.getByTestId('repo-state-ws-1')).toHaveTextContent('Failed');
    expect(screen.getByTestId('repo-row-ws-1')).toHaveClass('unread');
    expect(screen.getByTestId('repo-state-ws-2')).toHaveTextContent('Needs you');
    view.update([session({ id: 'quiet', name: 'Quiet', unread: 1 })]);
    expect(screen.getByTestId('repo-state-ws-1')).toHaveTextContent('Done');
    // The chat open now is read.
    view.update([session({ id: 'quiet', name: 'Quiet', unread: 1 })], { activeSessionId: 'quiet' });
    expect(screen.queryByTestId('repo-state-ws-1')).toBeNull();
    expect(screen.getByTestId('repo-row-ws-1')).not.toHaveClass('unread');
  });

  it('shows 5 chats of an unfolded repo, then Show more', () => {
    unfold('repo:ws-1');
    renderList(Array.from({ length: 7 }, (_, index) => session({
      id: `c-${index + 1}`,
      name: `Chat ${index + 1}`,
      updated_at: new Date(Date.UTC(2026, 11, 1) - index * 60_000).toISOString(),
    })));
    expect(screen.getByTestId('session-row-c-5')).toBeInTheDocument();
    expect(screen.queryByTestId('session-row-c-6')).toBeNull();
    fireEvent.click(screen.getByTestId('repo-more-ws-1'));
    expect(screen.getByTestId('session-row-c-7')).toBeInTheDocument();
  });

  it('lists one row per bot above the switch, opening its one conversation', async () => {
    installPa([{ id: 'bot-1', name: 'Release bot', sessionId: 'bot-chat', taskId: 'bot-task' }]);
    const onSelect = vi.fn();
    renderList([
      session({ id: 'bot-chat', name: 'Release bot', executor: 'claude', agent_name: 'Claude Code', task_id: 'bot-task', updated_at: '2026-12-02T08:00:00.000Z' }),
      session({ id: 'older', name: 'Older chat', updated_at: '2026-12-01T08:00:00.000Z' }),
      session({ id: 'newer', name: 'Newer chat', updated_at: '2026-12-03T08:00:00.000Z' }),
    ], { onSelect });
    const bot = await screen.findByTestId('bot-row-bot-1');
    const row = within(bot).getByTestId('session-row-bot-chat');
    expect(rowOrder()).toEqual(['messages-section-bots', 'session-row-bot-chat', 'messages-section-sessions', 'repo-row-ws-1']);
    expect(screen.getByTestId('session-sub-bot-chat')).toHaveTextContent(/^Claude Code$/);
    // Idle shows nothing (owner 2026-12-05): only Running, Needs you, Failed, Done.
    expect(screen.queryByTestId('session-state-bot-chat')).toBeNull();
    expect(screen.getAllByTestId('session-row-bot-chat')).toHaveLength(1);
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith('bot-chat');
  });

  it('folds Sessions and Bots independently and remembers each; Later stays offered when empty (0.7.4)', async () => {
    installPa([{ id: 'bot-1', name: 'Release bot', sessionId: 'bot-chat', taskId: 'bot-task' }]);
    const sessions = [
      session({ id: 'bot-chat', name: 'Release bot', task_id: 'bot-task', updated_at: '2026-12-02T08:00:00.000Z' }),
      session({ id: 'older', name: 'Older chat', updated_at: '2026-12-01T08:00:00.000Z' }),
    ];
    const view = renderList(sessions);
    await screen.findByTestId('bot-row-bot-1');
    expect(screen.getByTestId('messages-filter-later')).toHaveTextContent(/^Later$/);
    fireEvent.click(screen.getByTestId('messages-section-sessions'));
    expect(screen.getByTestId('messages-section-sessions')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('repo-row-ws-1')).toBeNull();
    expect(screen.getByTestId('session-row-bot-chat')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('gian.messages.sections.collapsed') ?? '[]')).toEqual(['repos']);
    view.unmount();
    renderList(sessions);
    await screen.findByTestId('bot-row-bot-1');
    expect(screen.getByTestId('messages-section-sessions')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('messages-section-bots')).toHaveAttribute('aria-expanded', 'true');
  });

  it('pins a bot from its row menu; pinned bots lead Bots, latest pin first, then by activity', async () => {
    installPa([
      { id: 'bot-1', name: 'Busy bot', sessionId: 'busy-chat' },
      { id: 'bot-2', name: 'Pinned first', sessionId: 'pin-old-chat' },
      { id: 'bot-3', name: 'Pinned last', sessionId: 'pin-new-chat' },
      { id: 'bot-4', name: 'Quiet bot', sessionId: 'quiet-chat' },
    ]);
    const onPinSession = vi.fn();
    renderList([
      session({ id: 'busy-chat', name: 'Busy bot', updated_at: '2026-12-05T08:00:00.000Z' }),
      session({ id: 'pin-old-chat', name: 'Pinned first', updated_at: '2026-11-01T08:00:00.000Z', pinned_at: '2026-11-10T08:00:00.000Z' }),
      session({ id: 'pin-new-chat', name: 'Pinned last', updated_at: '2026-10-01T08:00:00.000Z', pinned_at: '2026-11-20T08:00:00.000Z' }),
      session({ id: 'quiet-chat', name: 'Quiet bot', updated_at: '2026-12-01T08:00:00.000Z' }),
    ], { onPinSession });
    await screen.findByTestId('bot-row-bot-4');
    expect(rowOrder()).toEqual([
      'messages-section-bots',
      'session-row-pin-new-chat',
      'session-row-pin-old-chat',
      'session-row-busy-chat',
      'session-row-quiet-chat',
    ]);
    expect(screen.getByTestId('session-pinned-pin-new-chat')).toBeInTheDocument();
    fireEvent.contextMenu(screen.getByTestId('session-row-quiet-chat'));
    fireEvent.click(await screen.findByTestId('ctx-pin'));
    expect(onPinSession).toHaveBeenCalledWith('quiet-chat', true);
    fireEvent.contextMenu(screen.getByTestId('session-row-pin-new-chat'));
    fireEvent.click(await screen.findByTestId('ctx-unpin'));
    expect(onPinSession).toHaveBeenCalledWith('pin-new-chat', false);
    // The section folds away and stays folded.
    fireEvent.click(screen.getByTestId('messages-section-bots'));
    expect(screen.queryByTestId('session-row-busy-chat')).toBeNull();
    expect(JSON.parse(localStorage.getItem('gian.messages.sections.collapsed') ?? '[]')).toEqual(['bots']);
  });

  it("folds a bot's Workers under it; the Worker count opens them", async () => {
    installPa([{ id: 'bot-1', name: 'Release bot', sessionId: 'bot-chat', taskId: 'bot-task', activity: 'working' }]);
    const onSelect = vi.fn();
    renderList([
      session({ id: 'bot-chat', name: 'Release bot', type: 'subtask', task_id: 'bot-task', updated_at: '2026-12-01T08:00:00.000Z' }),
      session({ id: 'w-1', name: 'Fix the flaky test', agent_name: 'Kimi Code', type: 'subtask', status: 'running', task_id: 'bot-task', branch: 'fix/flaky', updated_at: '2026-12-05T08:00:00.000Z' }),
      session({ id: 'w-2', name: 'Spawned by the bot', created_by_session_id: 'bot-chat', workspace_id: otherRepo.id, updated_at: '2026-12-01T09:00:00.000Z' }),
      session({ id: 'plain', name: 'Plain chat', updated_at: '2026-12-03T08:00:00.000Z' }),
    ], { onSelect });
    const bot = await screen.findByTestId('bot-row-bot-1');
    expect(screen.getByTestId('session-sub-bot-chat')).toHaveTextContent(/^Claude Code · 2 Workers$/);
    expect(screen.getByTestId('session-state-bot-chat')).toHaveTextContent('Running');
    // Folded until opened.
    const toggle = screen.getByTestId('bot-workers-toggle-bot-1');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('session-row-w-1')).toBeNull();
    fireEvent.click(toggle);
    // The count folds; it does not open the bot's conversation.
    expect(onSelect).not.toHaveBeenCalled();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(rowOrder()).toEqual([
      'messages-section-bots', 'session-row-bot-chat', 'session-row-w-1', 'session-row-w-2',
      // 0.7.4: Sessions lists only the owner's own sessions; w-2's repo has none left.
      'messages-section-sessions', 'repo-row-ws-1',
    ]);
    // Indented, Agent · repo · branch, the state and the age.
    const worker = within(bot).getByTestId('session-row-w-1');
    expect(worker).toHaveClass('child');
    expect(within(bot).getByTestId('session-sub-w-1')).toHaveTextContent(/^Kimi Code · Gian-Dev · fix\/flaky$/);
    expect(within(bot).getByTestId('session-sub-w-2')).toHaveTextContent(/^Codex · pa-repo$/);
    expect(within(bot).getByTestId('session-state-w-1')).toHaveTextContent('Running');
    expect(worker.querySelector('.ri-meta .ri-age')).toHaveTextContent(/\S/);
    fireEvent.click(worker);
    expect(onSelect).toHaveBeenCalledWith('w-1');
    fireEvent.click(within(bot).getByTestId('session-row-w-2'));
    expect(onSelect).toHaveBeenCalledWith('w-2');
    // The fold is kept on this device, and the count closes it again.
    expect(JSON.parse(localStorage.getItem('gian.messages.open') ?? '[]')).toContain('bot:bot-1');
    fireEvent.click(toggle);
    expect(screen.queryByTestId('session-row-w-1')).toBeNull();
    expect(JSON.parse(localStorage.getItem('gian.messages.open') ?? '[]')).not.toContain('bot:bot-1');
    // From the keyboard too, without opening the conversation.
    fireEvent.keyDown(toggle, { key: 'Enter' });
    expect(within(bot).getByTestId('session-row-w-1')).toBeInTheDocument();
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it("lists a bot's Workers only under the bot, never under Sessions (0.7.4)", async () => {
    installPa([{ id: 'bot-1', name: 'Release bot', sessionId: 'bot-chat', taskId: 'bot-task', activity: 'working' }]);
    const onSelect = vi.fn();
    const view = renderList([
      session({ id: 'bot-chat', name: 'Release bot', type: 'subtask', task_id: 'bot-task', updated_at: '2026-12-01T08:00:00.000Z' }),
      session({ id: 'w-1', name: 'Fix the flaky test', agent_name: 'Kimi Code', type: 'subtask', status: 'running', task_id: 'bot-task', updated_at: '2026-12-05T08:00:00.000Z' }),
      session({ id: 'w-2', name: 'Spawned by the bot', created_by_session_id: 'bot-chat', updated_at: '2026-12-01T09:00:00.000Z' }),
      session({ id: 'plain', name: 'Plain chat', updated_at: '2026-12-03T08:00:00.000Z' }),
    ], { onSelect });
    await screen.findByTestId('bot-row-bot-1');
    expect(screen.getByTestId('session-sub-bot-chat')).toHaveTextContent(/^Claude Code · 2 Workers$/);
    expect(screen.getByTestId('session-state-bot-chat')).toHaveTextContent('Running');
    expect(rowOrder()).toEqual(['messages-section-bots', 'session-row-bot-chat', 'messages-section-sessions', 'repo-row-ws-1']);
    expect(screen.getByTestId('repo-sub-ws-1')).toHaveTextContent('Repo · 1 chat');
    fireEvent.click(screen.getByTestId('repo-row-ws-1'));
    expect(rowOrder().slice(4)).toEqual(['session-row-plain']);
    expect(screen.queryByTestId('session-row-w-1')).toBeNull();
    expect(screen.getByTestId('session-sub-plain')).toHaveTextContent(/^Codex$/);
    expect(screen.getAllByTestId('session-row-bot-chat')).toHaveLength(1);
    // Unfolding the bot lists its Workers there, once each.
    fireEvent.click(screen.getByTestId('bot-workers-toggle-bot-1'));
    expect(within(screen.getByTestId('bot-row-bot-1')).getAllByTestId(/^session-row-w-/)).toHaveLength(2);
    expect(screen.getAllByTestId('session-row-w-1')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('session-row-w-1'));
    expect(onSelect).toHaveBeenCalledWith('w-1');
    // With nothing but its conversation the bot has no Worker count.
    view.update([
      session({ id: 'bot-chat', name: 'Release bot', type: 'subtask', task_id: 'bot-task' }),
      session({ id: 'plain', name: 'Plain chat' }),
    ]);
    expect(screen.queryByTestId('bot-workers-toggle-bot-1')).toBeNull();
    expect(screen.getByTestId('session-sub-bot-chat')).toHaveTextContent(/^Claude Code$/);
  });

  it("shows 5 Workers of an unfolded bot, then Show more", async () => {
    installPa([{ id: 'bot-1', name: 'Release bot', sessionId: 'bot-chat', taskId: 'bot-task' }]);
    unfold('bot:bot-1');
    renderList([
      session({ id: 'bot-chat', name: 'Release bot', type: 'subtask', task_id: 'bot-task' }),
      ...Array.from({ length: 7 }, (_, index) => session({
        id: `w-${index + 1}`, type: 'subtask', task_id: 'bot-task', updated_at: `2026-12-0${7 - index}T08:00:00.000Z`,
      })),
    ]);
    await screen.findByTestId('bot-row-bot-1');
    expect(screen.getByTestId('session-sub-bot-chat')).toHaveTextContent('7 Workers');
    expect(screen.getByTestId('session-row-w-5')).toBeInTheDocument();
    expect(screen.queryByTestId('session-row-w-6')).toBeNull();
    const more = screen.getByTestId('bot-workers-more-bot-1');
    expect(more).toHaveTextContent('2');
    fireEvent.click(more);
    expect(screen.getByTestId('session-row-w-7')).toBeInTheDocument();
    expect(screen.queryByTestId('bot-workers-more-bot-1')).toBeNull();
  });

  it("folds a bot's pre-0.7 job chats under it as earlier chats, never under Sessions", async () => {
    installPa(
      [{ id: 'bot-1', name: 'Release bot', sessionId: 'bot-chat', taskId: 'bot-task', activity: 'idle' }],
      {},
      [
        { id: 'job-old', botId: 'bot-1', title: 'Ship 0.6.17', historySessionId: 'old-job-chat' },
        { id: 'job-new', botId: 'bot-1', title: 'Get #231 green', historySessionId: null },
      ],
    );
    renderList([
      session({ id: 'bot-chat', name: 'Release bot', task_id: 'bot-task' }),
      session({ id: 'old-job-chat', name: 'Ship 0.6.17' }),
      session({ id: 'plain', name: 'Plain chat' }),
    ]);
    await screen.findByTestId('bot-row-bot-1');
    expect(screen.queryByTestId('bot-history-bot-1')).toBeNull();
    // No Workers: the count says Earlier chats and opens them.
    await waitFor(() => expect(screen.getByTestId('session-sub-bot-chat')).toHaveTextContent(/^Claude Code · Earlier chats$/));
    fireEvent.click(screen.getByTestId('bot-workers-toggle-bot-1'));
    const history = screen.getByTestId('bot-history-bot-1');
    expect(history).toHaveTextContent('Earlier chats');
    expect(within(history).getByTestId('session-row-old-job-chat')).toHaveClass('child');
    expect(within(history).getByTestId('session-sub-old-job-chat')).toHaveTextContent(/^Codex · Gian-Dev$/);
    fireEvent.click(screen.getByTestId('bot-workers-toggle-bot-1'));
    expect(screen.queryByTestId('bot-history-bot-1')).toBeNull();
    expect(screen.getByTestId('repo-sub-ws-1')).toHaveTextContent('Repo · 1 chat');
    fireEvent.click(screen.getByTestId('repo-row-ws-1'));
    expect(screen.queryByTestId('session-row-old-job-chat')).toBeNull();
  });

  it('lists unread Done chats in Unread and keeps a just-read row until the filter changes', () => {
    const sessions = [
      session({ id: 'fresh', name: 'Fresh answer', unread: 1, updated_at: '2026-12-02T08:00:00.000Z' }),
      session({ id: 'fresher', name: 'Fresher answer', unread: 1, updated_at: '2026-12-03T08:00:00.000Z' }),
      session({ id: 'read', name: 'Read already' }),
      session({ id: 'busy', name: 'Still running', status: 'running', unread: 1 }),
    ];
    const view = renderList(sessions);
    pickFilter('unread');
    expect(rowOrder()).toEqual(['session-row-fresher', 'session-row-fresh']);
    // Opening it reads it; the row stays put while Unread is on.
    const read = sessions.map(entry => (entry.id === 'fresh' ? { ...entry, unread: 0 as const } : entry));
    view.update(read);
    expect(rowOrder()).toEqual(['session-row-fresher', 'session-row-fresh']);
    expect(screen.getByTestId('session-row-fresh')).not.toHaveClass('unread');
    expect(screen.getByTestId('messages-filter-count-unread')).toHaveTextContent('1');
    pickFilter('all');
    pickFilter('unread');
    expect(rowOrder()).toEqual(['session-row-fresher']);
  });

  it('lists Later by when it was set aside, with its reminder, and ✓ takes it out', () => {
    const now = new Date();
    const inAnHour = new Date(now.getTime() + 60 * 60 * 1000);
    const { transport } = renderList([
      session({ id: 'first', name: 'Set aside first', later_at: '2026-12-01T08:00:00.000Z' }),
      session({ id: 'second', name: 'Set aside second', later_at: '2026-12-02T08:00:00.000Z', later_remind_at: inAnHour.toISOString() }),
      session({ id: 'plain', name: 'Plain' }),
    ]);
    pickFilter('later');
    expect(rowOrder()).toEqual(['session-row-second', 'session-row-first']);
    const pad = (value: number) => String(value).padStart(2, '0');
    const time = `${pad(inAnHour.getHours())}:${pad(inAnHour.getMinutes())}`;
    expect(screen.getByTestId('session-remind-second')).toHaveTextContent(time);
    // The reminder leads the second line, before where the chat lives.
    expect(screen.getByTestId('session-sub-second')).toHaveTextContent(`${time} · Codex · Gian-Dev`);
    expect(screen.queryByTestId('session-remind-first')).toBeNull();
    expect(screen.getByTestId('session-row-second')).toHaveClass('later-row');
    fireEvent.click(screen.getByTestId('session-later-done-first'));
    expect(transport.sent).toContainEqual(expect.objectContaining({
      type: 'session:set_later', session_id: 'first', later: false,
    }));
  });

  it('puts a Done chat in Later from its row menu, with a reminder, and offers nothing for one still running', async () => {
    const setLater = vi.fn();
    const actions: ChatRowActions = {
      open: vi.fn(), splitSide: () => 'right', rename: vi.fn(), markUnread: vi.fn(), setLater, pickRemindTime: vi.fn(),
    };
    unfold('repo:ws-1');
    renderList([
      session({ id: 'done', name: 'Finished' }),
      session({ id: 'busy', name: 'Busy', status: 'running' }),
    ], { actions });
    fireEvent.contextMenu(screen.getByTestId('session-row-busy'));
    expect(screen.queryByTestId('ctx-later-add')).toBeNull();
    expect(screen.queryByTestId('ctx-later-remind')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });

    fireEvent.contextMenu(screen.getByTestId('session-row-done'));
    fireEvent.click(await screen.findByTestId('ctx-later-add'));
    expect(setLater).toHaveBeenCalledWith('done', { later: true, remindAt: null, since: null });

    fireEvent.contextMenu(screen.getByTestId('session-row-done'));
    fireEvent.mouseEnter(await screen.findByTestId('ctx-later-remind'));
    const submenu = await screen.findByTestId('context-submenu');
    expect(within(submenu).getByTestId('ctx-remind-hour')).toHaveTextContent('In 1 hour');
    expect(within(submenu).getByTestId('ctx-remind-tomorrow').querySelector('.ctx-hint')).toHaveTextContent(/^09:00$/);
    expect(within(submenu).getByTestId('ctx-remind-pick')).toBeInTheDocument();
    fireEvent.click(within(submenu).getByTestId('ctx-remind-tomorrow'));
    const call = setLater.mock.calls.at(-1)!;
    expect(call[0]).toBe('done');
    expect(new Date(call[1].remindAt).getHours()).toBe(9);
  });

  it('offers Remove from Later on a row in Later', async () => {
    const setLater = vi.fn();
    const actions: ChatRowActions = { open: vi.fn(), splitSide: () => 'right', rename: vi.fn(), markUnread: vi.fn(), setLater };
    renderList([session({ id: 'aside', name: 'Aside', later_at: '2026-12-01T08:00:00.000Z', later_remind_at: '2026-12-09T09:00:00.000Z' })], { actions });
    pickFilter('later');
    fireEvent.contextMenu(screen.getByTestId('session-row-aside'));
    expect(screen.queryByTestId('ctx-later-add')).toBeNull();
    fireEvent.click(await screen.findByTestId('ctx-later-remove'));
    expect(setLater).toHaveBeenCalledWith('aside', { later: false });
  });

  it('lists only pending chats and bots asking something in Needs you, with Allow / Deny on the row', async () => {
    __resetPendingApprovals();
    installPa([{ id: 'bot-1', name: 'Inbox', sessionId: 'inbox-chat', activity: 'needs_you', openAsks: 2 }]);
    upsertPendingApproval({
      id: 'apr-1', session_id: 'ask', status: 'pending', category: 'command', title: 'Bash', command: 'git push origin main',
    });
    const { transport } = renderList([
      session({ id: 'ask', name: 'Ship it', agent_name: 'Kimi Code', status: 'pending' }),
      session({ id: 'broken', name: 'Broken', status: 'error' }),
      session({ id: 'quiet', name: 'Quiet' }),
      session({ id: 'inbox-chat', name: 'Inbox', agent_name: 'Claude Code' }),
    ]);
    await waitFor(() => expect(screen.getByTestId('messages-filter-count-needs')).toHaveTextContent('2'));
    pickFilter('needs');
    expect(rowOrder().sort()).toEqual(['session-row-ask', 'session-row-inbox-chat']);
    expect(screen.queryByTestId('session-row-broken')).toBeNull();
    expect(screen.getByTestId('session-sub-inbox-chat')).toHaveTextContent('Claude Code · asks 2 questions');
    expect(screen.getByTestId('session-sub-ask')).toHaveTextContent('Kimi Code · git push origin main');
    fireEvent.click(screen.getByTestId('session-allow-ask'));
    expect(transport.sent).toContainEqual(expect.objectContaining({
      type: 'approval:resolve', session_id: 'ask', approval_id: 'apr-1', decision: 'allow_once',
    }));
    // A question cannot be answered from the list: it shows Needs you.
    act(() => upsertPendingApproval({ id: 'apr-1', session_id: 'ask', status: 'pending', category: 'question', title: 'Which?', command: '' }));
    expect(screen.queryByTestId('session-allow-ask')).toBeNull();
    expect(screen.getByTestId('session-state-ask')).toHaveTextContent('Needs you');
    __resetPendingApprovals();
  });

  it('shows a paused bot as Paused', async () => {
    installPa([{ id: 'bot-2', name: 'Scout', sessionId: 'scout-chat', activity: 'paused' }]);
    renderList([session({ id: 'scout-chat', name: 'Scout' })]);
    await waitFor(() => expect(screen.getByTestId('session-state-scout-chat')).toHaveTextContent('Paused'));
  });

  it('marks a Worker that finished by asking something as waiting for a reply, under its bot', async () => {
    installPa(
      [{ id: 'bot-1', name: 'Lead', sessionId: 'bot-chat', taskId: 'bot-task', workersAwaitingReply: 1 }],
      {
        'bot-1': {
          workers: [{ id: 'as-1', jobId: 'j', sessionId: 'w-1', title: 'Fix', agentId: null, modelId: null, effort: null, reason: null, status: 'completed', createdAt: 1, updatedAt: 2 }],
          events: [{ id: 'e-1', botId: 'bot-1', jobId: 'j', source: 'worker', kind: 'worker.completed', key: 'settled:as-1', payload: { assignmentId: 'as-1', sessionId: 'w-1', awaitingReply: true }, wake: true, state: 'delivered', error: null, createdAt: 3, seenAt: 4, delivery: 'seen' }],
        },
      },
    );
    unfold('repo:ws-1');
    renderList([
      session({ id: 'bot-chat', name: 'Lead', type: 'subtask', task_id: 'bot-task' }),
      session({ id: 'w-1', name: 'Fix', type: 'subtask', task_id: 'bot-task' }),
    ]);
    await screen.findByTestId('bot-row-bot-1');
    // 0.7.4: a Worker is listed only under its bot.
    fireEvent.click(screen.getByTestId('bot-workers-toggle-bot-1'));
    await waitFor(() => expect(within(screen.getByTestId('bot-row-bot-1')).getByTestId('session-state-w-1')).toHaveTextContent('Waits for a reply'));
    expect(screen.getAllByTestId('session-state-w-1')).toHaveLength(1);
  });

  it('says why a bot has no conversation yet', async () => {
    installPa([{ id: 'bot-1', name: 'Scout', sessionId: null, conversationError: 'Choose a workspace for the bot before it can talk' }]);
    renderList([session({ id: 'plain', name: 'Plain chat' })]);
    const row = await screen.findByTestId('bot-row-bot-1');
    expect(row).toHaveTextContent('Scout');
    expect(row).toHaveTextContent('Choose a workspace for the bot before it can talk');
  });

  it('starts a bot or a repo from the header menu, never a task', async () => {
    installPa([]);
    renderList([session({ id: 'plain', name: 'Plain chat' })]);
    fireEvent.click(screen.getByTestId('messages-more'));
    expect(screen.queryByTestId('ctx-new-task')).toBeNull();
    fireEvent.click(await screen.findByTestId('ctx-new-repo'));
    // The old "New task" event opens nothing.
    act(() => { window.dispatchEvent(new CustomEvent('gian:new-task')); });
    expect(screen.queryByLabelText('Task name')).toBeNull();
    fireEvent.click(screen.getByTestId('messages-more'));
    fireEvent.click(await screen.findByTestId('ctx-new-bot'));
    expect(await screen.findByTestId('new-assistant-form')).toBeInTheDocument();
  });

  it('drags nothing: a chat has no Task to be filed into', () => {
    unfold('repo:ws-1');
    const { transport } = renderList([
      session({ id: 'in-task', name: 'Task chat', type: 'subtask', task_id: 'task-1' }),
      session({ id: 'plain', name: 'Plain chat', type: 'coding', pinned_at: '2026-11-01T08:00:00.000Z' }),
    ]);
    expect(screen.getByTestId('session-row-in-task')).not.toHaveAttribute('draggable');
    expect(screen.getByTestId('session-row-plain')).not.toHaveAttribute('draggable');
    expect(document.querySelector('.dnd-assign-target')).toBeNull();
    expect(transport.sent.some(message => (message as { type?: string }).type === 'session:assign_task')).toBe(false);
  });

  it('picks a reminder time in the future only', () => {
    const now = () => new Date(2026, 11, 5, 10, 0);
    const onSet = vi.fn();
    const onClose = vi.fn();
    render(<LocaleProvider locale="en"><RemindAtDialog now={now} onSet={onSet} onClose={onClose} /></LocaleProvider>);
    const input = screen.getByTestId('remind-at-input') as HTMLInputElement;
    expect(input.value).toBe('2026-12-05T11:00');
    fireEvent.change(input, { target: { value: '2026-12-05T09:00' } });
    fireEvent.click(screen.getByTestId('remind-at-set'));
    expect(screen.getByRole('alert')).toHaveTextContent('Pick a time in the future.');
    expect(onSet).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '2026-12-07T08:30' } });
    fireEvent.click(screen.getByTestId('remind-at-set'));
    expect(onSet).toHaveBeenCalledWith(new Date(2026, 11, 7, 8, 30).toISOString());
    expect(onClose).toHaveBeenCalled();
  });
});
