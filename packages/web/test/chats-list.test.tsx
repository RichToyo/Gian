// Messages list (Panel 1, 0.7.0; IM inbox, owner 2026-12-05): the All ·
// Unread · Later · Needs you filters over two-line rows with the Agent,
// state and age on every row; All lists Bots, then the chats by Repos or by
// Tasks (owner 2026-12-06).
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { Session, Task, Workspace } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { SessionsSidebar } from '../src/components/SessionsSidebar.js';
import { ChatRowActionsContext, type ChatRowActions } from '../src/components/chat-row-menu.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { MESSAGES_FILTER_KEY } from '../src/presentation/messages-inbox.js';
import { TasksSidebar } from '../src/views/TasksView.js';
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

function task(overrides: Partial<Task>): Task {
  return {
    id: 'task-1', name: 'Ship 0.7', description: null, status: 'open', pinned_at: null,
    created_at: '2026-11-01T08:00:00.000Z', updated_at: '2026-11-01T08:00:00.000Z',
    ...overrides,
  } as Task;
}

function list(sessions: Session[], extra: {
  tasks?: Task[];
  onSelect?: (id: string) => void;
  onSelectSubtask?: (taskId: string, sessionId: string) => void;
  onPinSession?: (sessionId: string, pinned: boolean) => void;
  activeSessionId?: string | null;
  actions?: ChatRowActions | null;
} = {}): ReactNode {
  const sidebar = (
    <SessionsSidebar
      mode="sessions"
      workspaces={[workspace, otherRepo]}
      sessions={sessions}
      tasks={extra.tasks ?? []}
      activeSessionId={extra.activeSessionId ?? null}
      onPinSession={extra.onPinSession ?? vi.fn()}
      onArchiveSession={vi.fn()}
      onSelect={extra.onSelect ?? vi.fn()}
      {...(extra.onSelectSubtask ? { onSelectSubtask: extra.onSelectSubtask } : {})}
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

/** The section headers, the Repos | Tasks switch and the row test ids of
 *  the list, top to bottom (folded children are not listed). */
function rowOrder(): string[] {
  return [...screen.getByTestId('messages-list').querySelectorAll(
    '[data-testid^="messages-section-"], [data-testid="messages-views"], [data-testid^="session-row-"], [data-testid^="task-row-"], [data-testid^="repo-row-"]',
  )].map(node => node.getAttribute('data-testid')!);
}

/** Unfold these repos and Tasks (and `group:done`) before the list renders. */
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
    expect(within(filters).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['All', 'Unread1', 'Later1', 'Needs you2']);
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

  it('lists All: the Repos | Tasks switch, Repos first, leading with pinned chats, then repos by their newest chat, each folded', () => {
    const view = renderList([
      session({ id: 'old', name: 'Old', updated_at: '2026-12-01T08:00:00.000Z' }),
      session({ id: 'newest', name: 'Newest', updated_at: '2026-12-03T08:00:00.000Z' }),
      session({ id: 'pinned-old', name: 'Pinned long ago', updated_at: '2026-11-01T08:00:00.000Z', pinned_at: '2026-11-02T08:00:00.000Z' }),
      session({ id: 'pinned-new', name: 'Pinned lately', updated_at: '2026-11-01T09:00:00.000Z', pinned_at: '2026-11-20T08:00:00.000Z' }),
      session({ id: 'middle', name: 'Middle', workspace_id: 'ws-2', updated_at: '2026-12-02T08:00:00.000Z' }),
      session({ id: 'no-repo', name: 'No repo', workspace_id: null, updated_at: '2026-12-04T08:00:00.000Z' }),
      session({ id: 'gone', name: 'Archived', archived: 1, updated_at: '2026-12-04T08:00:00.000Z' }),
    ]);
    expect(rowOrder()).toEqual([
      'messages-views',
      'session-row-pinned-new',
      'session-row-pinned-old',
      'repo-row-ws-1',
      'repo-row-ws-2',
      'session-row-no-repo',
    ]);
    // No Bots section while there is none, and no Pinned section at all.
    expect(screen.queryByTestId('messages-section-bots')).toBeNull();
    expect(screen.queryByTestId('messages-section-pinned')).toBeNull();
    const views = screen.getByTestId('messages-views');
    expect(within(views).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Repos', 'Tasks']);
    expect(screen.getByTestId('messages-view-repos')).toHaveAttribute('aria-selected', 'true');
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
    // Nothing drags in the Repos view: there is no Task row to drop on.
    expect(screen.getByTestId('session-row-newest')).not.toHaveAttribute('draggable');
    // A pinned chat is not repeated under its repo; the fold is kept on this device.
    expect(screen.getAllByTestId('session-row-pinned-new')).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem('gian.messages.open') ?? '[]')).toContain('repo:ws-1');

    // The same chats by Task: none is in one. The choice is kept.
    fireEvent.click(screen.getByTestId('messages-view-tasks'));
    expect(localStorage.getItem('gian.messages.view')).toBe('tasks');
    expect(screen.getByTestId('messages-view-tasks')).toHaveAttribute('aria-selected', 'true');
    expect(rowOrder()).toEqual([
      'messages-views',
      'session-row-pinned-new',
      'session-row-pinned-old',
      'messages-section-notask',
      'session-row-no-repo',
      'session-row-newest',
      'session-row-middle',
      'session-row-old',
    ]);
    expect(screen.getByTestId('messages-section-notask')).toHaveTextContent('No task');
    // Here it says where it lives.
    expect(screen.getByTestId('session-sub-newest')).toHaveTextContent('Codex · Gian-Dev');
    // A group folds away and stays folded; pinned rows stay.
    fireEvent.click(screen.getByTestId('messages-section-notask'));
    expect(screen.queryByTestId('session-row-newest')).toBeNull();
    expect(screen.getByTestId('session-row-pinned-new')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('gian.messages.sections.collapsed') ?? '[]')).toEqual(['notask']);
    view.unmount();
    renderList([session({ id: 'one', name: 'One' })]);
    expect(screen.getByTestId('messages-view-tasks')).toHaveAttribute('aria-selected', 'true');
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
    expect(rowOrder()).toEqual(['messages-section-bots', 'session-row-bot-chat', 'messages-views', 'repo-row-ws-1']);
    expect(screen.getByTestId('session-sub-bot-chat')).toHaveTextContent(/^Claude Code$/);
    // Idle shows nothing (owner 2026-12-05): only Running, Needs you, Failed, Done.
    expect(screen.queryByTestId('session-state-bot-chat')).toBeNull();
    expect(screen.getAllByTestId('session-row-bot-chat')).toHaveLength(1);
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith('bot-chat');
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

  it("lists a bot's Workers with the other chats: under their repo, and under the bot's Task, never its conversation", async () => {
    installPa([{ id: 'bot-1', name: 'Release bot', sessionId: 'bot-chat', taskId: 'bot-task', activity: 'working' }]);
    const onSelectSubtask = vi.fn();
    const view = renderList([
      session({ id: 'bot-chat', name: 'Release bot', type: 'subtask', task_id: 'bot-task', updated_at: '2026-12-01T08:00:00.000Z' }),
      session({ id: 'w-1', name: 'Fix the flaky test', agent_name: 'Kimi Code', type: 'subtask', status: 'running', task_id: 'bot-task', updated_at: '2026-12-05T08:00:00.000Z' }),
      session({ id: 'w-2', name: 'Spawned by the bot', created_by_session_id: 'bot-chat', updated_at: '2026-12-01T09:00:00.000Z' }),
      session({ id: 'plain', name: 'Plain chat', updated_at: '2026-12-03T08:00:00.000Z' }),
    ], { tasks: [task({ id: 'bot-task', name: 'Release bot' })], onSelectSubtask });
    await screen.findByTestId('bot-row-bot-1');
    // Nothing under the bot: no Worker count to open.
    expect(screen.getByTestId('session-sub-bot-chat')).toHaveTextContent(/^Claude Code$/);
    expect(screen.queryByTestId('bot-workers-toggle-bot-1')).toBeNull();
    expect(screen.getByTestId('session-state-bot-chat')).toHaveTextContent('Running');
    expect(rowOrder()).toEqual(['messages-section-bots', 'session-row-bot-chat', 'messages-views', 'repo-row-ws-1']);
    expect(screen.getByTestId('repo-sub-ws-1')).toHaveTextContent('Repo · 3 chats');
    fireEvent.click(screen.getByTestId('repo-row-ws-1'));
    expect(rowOrder().slice(4)).toEqual(['session-row-w-1', 'session-row-plain', 'session-row-w-2']);
    // Under its repo a Worker names its bot.
    expect(screen.getByTestId('session-sub-w-1')).toHaveTextContent(/^Kimi Code · Release bot$/);
    expect(screen.getByTestId('session-sub-plain')).toHaveTextContent(/^Codex$/);
    fireEvent.click(screen.getByTestId('session-row-w-1'));
    expect(onSelectSubtask).toHaveBeenCalledWith('bot-task', 'w-1');

    // By Task: the bot's Task holds its Workers, not its conversation.
    fireEvent.click(screen.getByTestId('messages-view-tasks'));
    expect(rowOrder()).toEqual([
      'messages-section-bots', 'session-row-bot-chat', 'messages-views',
      'task-row-bot-task', 'messages-section-notask', 'session-row-plain',
    ]);
    const botTask = screen.getByTestId('task-row-bot-task');
    expect(botTask).toHaveTextContent('Task · 2 chats');
    fireEvent.click(botTask);
    expect(rowOrder().slice(4, 6)).toEqual(['session-row-w-1', 'session-row-w-2']);
    expect(screen.getAllByTestId('session-row-bot-chat')).toHaveLength(1);
    // A bot's Task with nothing but its conversation is left out.
    view.update([
      session({ id: 'bot-chat', name: 'Release bot', type: 'subtask', task_id: 'bot-task' }),
      session({ id: 'plain', name: 'Plain chat' }),
    ]);
    expect(screen.queryByTestId('task-row-bot-task')).toBeNull();
  });

  it("lists a bot's pre-0.7 job chats under their repo and the bot's Task, not under the bot", async () => {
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
    ], { tasks: [task({ id: 'bot-task', name: 'Release bot' })] });
    await screen.findByTestId('bot-row-bot-1');
    expect(screen.queryByTestId('bot-history-bot-1')).toBeNull();
    expect(screen.getByTestId('repo-sub-ws-1')).toHaveTextContent('Repo · 2 chats');
    fireEvent.click(screen.getByTestId('messages-view-tasks'));
    await waitFor(() => expect(screen.getByTestId('task-row-bot-task')).toHaveTextContent('Task · 1 chat'));
    fireEvent.click(screen.getByTestId('task-row-bot-task'));
    expect(screen.getByTestId('session-row-old-job-chat')).toHaveClass('child');
    expect(screen.getAllByTestId('session-row-old-job-chat')).toHaveLength(1);
    expect(rowOrder().slice(-2)).toEqual(['messages-section-notask', 'session-row-plain']);
  });

  it("lists the Tasks view: open Tasks with their chats folded, newest first, then No task, then Done folded", () => {
    localStorage.setItem('gian.messages.view', 'tasks');
    const onSelectSubtask = vi.fn();
    renderList([
      session({ id: 'in-task-old', name: 'Older task chat', type: 'subtask', task_id: 'task-1', updated_at: '2026-11-04T08:00:00.000Z', created_at: '2026-10-01T08:00:00.000Z' }),
      session({ id: 'in-task', name: 'Task chat', type: 'subtask', task_id: 'task-1', updated_at: '2026-12-04T08:00:00.000Z', status: 'error' }),
      session({ id: 'free', name: 'Free chat', updated_at: '2026-12-03T08:00:00.000Z' }),
      session({ id: 'other', name: 'Other task chat', type: 'subtask', task_id: 'task-2', updated_at: '2026-12-05T08:00:00.000Z' }),
    ], { tasks: [task({ updated_at: '2026-11-01T08:00:00.000Z' }), task({ id: 'task-2', name: 'Docs', status: 'done' })], onSelectSubtask });
    expect(rowOrder()).toEqual(['messages-views', 'task-row-task-1', 'messages-section-notask', 'session-row-free', 'messages-section-done']);
    // Done is folded at first and says how many it holds.
    const done = screen.getByTestId('messages-section-done');
    expect(done).toHaveTextContent('Done1');
    expect(done).toHaveAttribute('aria-expanded', 'false');
    const header = screen.getByTestId('task-row-task-1');
    expect(header).toHaveTextContent('Task · 2 chats');
    expect(header).toHaveTextContent('Failed');
    expect(header).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');
    // Its chats by latest activity, not by when they were made.
    expect(rowOrder().slice(2, 4)).toEqual(['session-row-in-task', 'session-row-in-task-old']);
    expect(screen.getByTestId('session-row-in-task')).toHaveClass('child');
    expect(screen.getByTestId('session-row-in-task').textContent).toContain('Codex · Gian-Dev');
    fireEvent.click(screen.getByTestId('session-row-in-task'));
    expect(onSelectSubtask).toHaveBeenCalledWith('task-1', 'in-task');
    // The folds are kept on this device.
    expect(JSON.parse(localStorage.getItem('gian.messages.open') ?? '[]')).toContain('task:task-1');
    // A finished Task opens to its chats.
    fireEvent.click(done);
    expect(JSON.parse(localStorage.getItem('gian.messages.open') ?? '[]')).toContain('group:done');
    const finished = screen.getByTestId('task-row-task-2');
    expect(finished).toHaveClass('task-closed');
    fireEvent.click(finished);
    expect(screen.getByTestId('session-row-other')).toHaveClass('child');
    // A finished Task's chat is left out of the Repos view.
    fireEvent.click(screen.getByTestId('messages-view-repos'));
    fireEvent.click(screen.getByTestId('repo-row-ws-1'));
    expect(screen.queryByTestId('session-row-other')).toBeNull();
    expect(screen.getByTestId('repo-sub-ws-1')).toHaveTextContent('Repo · 3 chats');
  });

  it('shows 5 finished Tasks, most recently updated first, then Show more', () => {
    localStorage.setItem('gian.messages.view', 'tasks');
    unfold('group:done');
    renderList([session({ id: 'free', name: 'Free chat' })], {
      tasks: Array.from({ length: 7 }, (_, index) => task({
        id: `done-${index + 1}`,
        name: `Done ${index + 1}`,
        status: 'done',
        updated_at: new Date(Date.UTC(2026, 11, 1) - index * 60_000).toISOString(),
      })),
    });
    expect(rowOrder().filter(id => id.startsWith('task-row-'))).toEqual([
      'task-row-done-1', 'task-row-done-2', 'task-row-done-3', 'task-row-done-4', 'task-row-done-5',
    ]);
    fireEvent.click(screen.getByTestId('messages-show-more-done'));
    expect(screen.getByTestId('task-row-done-7')).toBeInTheDocument();
  });

  it('leads the Tasks view with pinned Tasks and chats, latest pin first; a pinned chat is not repeated and shows while its group is folded', async () => {
    localStorage.setItem('gian.messages.view', 'tasks');
    const onPinSession = vi.fn();
    unfold('task:task-1');
    const { transport } = renderList([
      session({ id: 'in-task', name: 'Task chat', type: 'subtask', task_id: 'task-1', updated_at: '2026-12-04T08:00:00.000Z' }),
      session({ id: 'pinned-in-task', name: 'Pinned task chat', type: 'subtask', task_id: 'task-1', pinned_at: '2026-11-03T08:00:00.000Z' }),
      session({ id: 'pinned-done', name: 'Pinned in a finished Task', type: 'subtask', task_id: 'task-done', pinned_at: '2026-11-05T08:00:00.000Z' }),
      session({ id: 'free', name: 'Free chat' }),
    ], {
      onPinSession,
      tasks: [
        task({ pinned_at: '2026-11-04T08:00:00.000Z' }),
        task({ id: 'task-2', name: 'Docs' }),
        task({ id: 'task-done', name: 'Shipped', status: 'done' }),
      ],
    });
    expect(rowOrder()).toEqual([
      'messages-views',
      'session-row-pinned-done',
      'task-row-task-1',
      'session-row-in-task',
      'session-row-pinned-in-task',
      'task-row-task-2',
      'messages-section-notask',
      'session-row-free',
      'messages-section-done',
    ]);
    // The pinned chat is not repeated under its Task.
    expect(screen.getByTestId('task-row-task-1')).toHaveTextContent('Task · 1 chat');
    expect(screen.getByTestId('task-pinned-task-1')).toBeInTheDocument();
    expect(screen.queryByTestId('task-pinned-task-2')).toBeNull();
    expect(screen.getByTestId('session-sub-pinned-done')).toHaveTextContent('Codex · Shipped');
    // A Task pins and unpins from its menu.
    fireEvent.click(screen.getByTestId('task-menu-task-2'));
    fireEvent.click(screen.getByTestId('task-pin-task-2'));
    expect(transport.sent).toContainEqual(expect.objectContaining({ type: 'task:update', task_id: 'task-2', pinned: true }));
    fireEvent.click(screen.getByTestId('task-menu-task-1'));
    expect(screen.getByTestId('task-pin-task-1')).toHaveTextContent('Unpin task');
    fireEvent.click(screen.getByTestId('task-pin-task-1'));
    expect(transport.sent).toContainEqual(expect.objectContaining({ type: 'task:update', task_id: 'task-1', pinned: false }));
    // A Task's chat pins from its row menu.
    fireEvent.contextMenu(screen.getByTestId('session-row-in-task'));
    fireEvent.click(await screen.findByTestId('ctx-pin'));
    expect(onPinSession).toHaveBeenCalledWith('in-task', true);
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

  it('marks a Worker that finished by asking something as waiting for a reply, under its repo and its Task', async () => {
    installPa(
      [{ id: 'bot-1', name: 'Lead', sessionId: 'bot-chat', taskId: 'bot-task', workersAwaitingReply: 1 }],
      {
        'bot-1': {
          workers: [{ id: 'as-1', jobId: 'j', sessionId: 'w-1', title: 'Fix', agentId: null, modelId: null, effort: null, reason: null, status: 'completed', createdAt: 1, updatedAt: 2 }],
          events: [{ id: 'e-1', botId: 'bot-1', jobId: 'j', source: 'worker', kind: 'worker.completed', key: 'settled:as-1', payload: { assignmentId: 'as-1', sessionId: 'w-1', awaitingReply: true }, wake: true, state: 'delivered', error: null, createdAt: 3, seenAt: 4, delivery: 'seen' }],
        },
      },
    );
    unfold('repo:ws-1', 'task:bot-task');
    renderList([
      session({ id: 'bot-chat', name: 'Lead', type: 'subtask', task_id: 'bot-task' }),
      session({ id: 'w-1', name: 'Fix', type: 'subtask', task_id: 'bot-task' }),
    ], { tasks: [task({ id: 'bot-task', name: 'Lead' })] });
    await waitFor(() => expect(screen.getByTestId('session-state-w-1')).toHaveTextContent('Waits for a reply'));
    fireEvent.click(screen.getByTestId('messages-view-tasks'));
    await waitFor(() => expect(screen.getByTestId('session-state-w-1')).toHaveTextContent('Waits for a reply'));
  });

  it('says why a bot has no conversation yet', async () => {
    installPa([{ id: 'bot-1', name: 'Scout', sessionId: null, conversationError: 'Choose a workspace for the bot before it can talk' }]);
    renderList([session({ id: 'plain', name: 'Plain chat' })]);
    const row = await screen.findByTestId('bot-row-bot-1');
    expect(row).toHaveTextContent('Scout');
    expect(row).toHaveTextContent('Choose a workspace for the bot before it can talk');
  });

  it('starts a task, a bot or a repo from the header menu', async () => {
    installPa([]);
    renderList([session({ id: 'plain', name: 'Plain chat' })]);
    pickFilter('unread');
    fireEvent.click(screen.getByTestId('messages-more'));
    fireEvent.click(await screen.findByTestId('ctx-new-task'));
    // A new Task is a row of the Tasks view, so the form opens there.
    expect(screen.getByTestId('messages-filter-all')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('messages-view-tasks')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText('Task name')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('messages-more'));
    fireEvent.click(await screen.findByTestId('ctx-new-bot'));
    expect(await screen.findByTestId('new-assistant-form')).toBeInTheDocument();
  });

  it('takes a dragged task chat out of its task on the No task header, even while No task is empty', () => {
    localStorage.setItem('gian.messages.view', 'tasks');
    unfold('task:task-1');
    const { transport } = renderList([
      session({ id: 'in-task', name: 'Task chat', type: 'subtask', task_id: 'task-1' }),
    ], { tasks: [task({})] });
    expect(screen.queryByTestId('messages-section-notask')).toBeNull();
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: () => {} };
    fireEvent.dragStart(screen.getByTestId('session-row-in-task'), { dataTransfer });
    const header = screen.getByTestId('messages-section-notask');
    expect(header).toHaveClass('dnd-assign-target');
    fireEvent.dragOver(header, { dataTransfer });
    fireEvent.drop(header, { dataTransfer });
    expect(transport.sent).toContainEqual(expect.objectContaining({ type: 'session:assign_task', session_id: 'in-task', task_id: null }));
    expect(screen.queryByTestId('messages-section-notask')).toBeNull();
  });

  it("files a chat into a Task by dropping it on the Task's row, a pinned one too", () => {
    localStorage.setItem('gian.messages.view', 'tasks');
    const { transport } = renderList([
      session({ id: 'plain', name: 'Plain chat', type: 'coding' }),
      session({ id: 'pinned', name: 'Pinned chat', type: 'coding', pinned_at: '2026-11-01T08:00:00.000Z' }),
    ], { tasks: [task({})] });
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: () => {} };
    fireEvent.dragStart(screen.getByTestId('session-row-plain'), { dataTransfer });
    // Not a drop target for a chat that is in no task.
    expect(screen.getByTestId('messages-section-notask')).not.toHaveClass('dnd-assign-target');
    const target = screen.getByTestId('task-row-task-1');
    expect(target).toHaveClass('dnd-assign-target');
    fireEvent.dragOver(target, { dataTransfer });
    fireEvent.drop(target, { dataTransfer });
    expect(transport.sent).toContainEqual(expect.objectContaining({ type: 'session:assign_task', session_id: 'plain', task_id: 'task-1' }));
    fireEvent.dragStart(screen.getByTestId('session-row-pinned'), { dataTransfer });
    fireEvent.drop(screen.getByTestId('task-row-task-1'), { dataTransfer });
    expect(transport.sent).toContainEqual(expect.objectContaining({ type: 'session:assign_task', session_id: 'pinned', task_id: 'task-1' }));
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

  it("leaves a bot's Task out of the Tasks list and its conversation out of Untasked", async () => {
    installPa([{ id: 'bot-1', name: 'Release bot', sessionId: 'bot-chat', taskId: 'bot-task' }]);
    renderWithOperations(
      <LocaleProvider locale="en">
        <TasksSidebar
          mode="tasks"
          tasks={[
            { id: 'bot-task', name: 'Release bot', status: 'open', sort_order: 1, created_at: '2026-12-01T08:00:00.000Z', updated_at: '2026-12-01T08:00:00.000Z' } as never,
            { id: 'real-task', name: 'Ship 0.7', status: 'open', sort_order: 2, created_at: '2026-12-01T08:00:00.000Z', updated_at: '2026-12-01T08:00:00.000Z' } as never,
          ]}
          sessions={[
            session({ id: 'bot-chat', name: 'Release bot', task_id: 'bot-task' }),
            session({ id: 'solo', name: 'Solo chat' }),
          ]}
          workspaces={[workspace]}
          activeSubtaskId={null}
          activeSessionId={null}
          onSelectSubtask={vi.fn()}
          onSelectSession={vi.fn()}
          onPinSession={vi.fn()}
          onArchiveSession={vi.fn()}
          onNewSession={vi.fn()}
        />
      </LocaleProvider>,
    );
    expect(await screen.findByText('Ship 0.7')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Release bot')).toBeNull());
    expect(screen.getByTestId('session-row-solo')).toBeInTheDocument();
    // No Needs you group in the Tasks view.
    expect(screen.queryByTestId('sb-section-needs-you')).toBeNull();
  });
});
