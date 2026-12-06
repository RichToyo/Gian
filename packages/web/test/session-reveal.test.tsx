/**
 * Explicit-navigation session reveal (issue #3): a search/Inbox/notification
 * selection opens the conversation in the main pane; the rail that lists the
 * session must expand the owning section/group, raise show-more caps, and
 * scroll the row into the rail's own scroll container. Only an explicit
 * navigation posts the intent — WS refreshes never do. A pending intent
 * carries its nonce: a superseded or retired intent never scrolls back.
 */
import { act, fireEvent, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { Session, Task, Workspace } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { SessionsSidebar } from '../src/components/SessionsSidebar.js';
import { TasksSidebar } from '../src/views/TasksView.js';
import {
  __resetSessionRevealForTest,
  peekSessionReveal,
  requestSessionReveal,
  retireSessionReveal,
} from '../src/presentation/session-reveal.js';
import { __resetScheduleBadgeForTest } from '../src/controllers/use-schedules.js';
import { __resetRemoteEnvironmentsForTest } from '../src/controllers/use-remote-environments.js';
import { createOperationStore } from '../src/operations/store.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import {
  OperationDispatcherProvider,
  OperationStoreProvider,
} from '../src/operations/use-operations.js';
import { mockFetch } from './setup.js';

const COLLAPSE_KEYS = [
  'gian.messages.open',
  'gian.messages.sections.collapsed',
  'gian.messages.filter',
  'gian.messages.view',
  'gian.tasks.sections.collapsed',
  'gian.tasks.collapsed',
  'gian.tasks.completed-hidden',
];

function session(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    name: `Session ${id}`,
    type: 'subtask',
    task_id: null,
    workspace_id: 'ws-1',
    executor: 'codex',
    model: null,
    approval_mode: 'ask',
    executor_config: { schemaVersion: 1, values: {} },
    native_config_options: [],
    thinking_effort: null,
    service_tier: null,
    active_channel: 'web',
    status: 'done',
    archived: 0,
    pinned_at: null,
    unread: 0,
    worktree_path: null,
    branch: null,
    base_branch: null,
    worktree_outcome: null,
    native_session_id: null,
    summary: null,
    completed_at: null,
    created_at: '2026-08-04T00:00:00.000Z',
    updated_at: '2026-08-04T00:00:00.000Z',
    ...overrides,
  } as Session;
}

function workspace(id: string, overrides: Partial<Workspace> = {}): Workspace {
  return {
    id,
    name: `Repo ${id}`,
    path: `/tmp/${id}`,
    sort_order: 0,
    hidden: 0,
    pinned: 0,
    created_at: '2026-08-01T00:00:00.000Z',
    updated_at: '2026-08-01T00:00:00.000Z',
    ...overrides,
  };
}

function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    name: `Task ${id}`,
    description: null,
    status: 'open',
    created_at: '2026-08-01T00:00:00.000Z',
    updated_at: '2026-08-01T00:00:00.000Z',
    pinned_at: null,
    sort_order: null,
    ...overrides,
  };
}

function domRect(top: number, bottom: number): DOMRect {
  return {
    top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

let geometrySpy: { mockRestore: () => void } | null = null;

/** The rail's scroll container is 100px tall (viewport rows 0..100); each
 *  named row sits at its stubbed offset, including rows that render only
 *  after a cap raise. */
function stubGeometry(rows: Record<string, { top: number; bottom: number }>) {
  geometrySpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      const testid = this.getAttribute('data-testid');
      if (testid && rows[testid]) return domRect(rows[testid].top, rows[testid].bottom);
      if (this.classList.contains('sb-scroll')) return domRect(0, 100);
      return domRect(0, 0);
    },
  );
}

function captureScrollTop(container: HTMLElement): () => number {
  let value = 0;
  Object.defineProperty(container, 'scrollTop', {
    configurable: true,
    get: () => value,
    set: (next: number) => { value = next; },
  });
  return () => value;
}

function scrollContainer(): HTMLElement {
  const element = document.querySelector('.sb-scroll');
  if (!(element instanceof HTMLElement)) throw new Error('rail scroll container not rendered');
  return element;
}

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <LocaleProvider locale="en">
      <OperationStoreProvider store={createOperationStore()}>
        <OperationDispatcherProvider dispatcher={{ dispatch: vi.fn() } as unknown as OperationDispatcher}>
          {children}
        </OperationDispatcherProvider>
      </OperationStoreProvider>
    </LocaleProvider>
  );
}

function messagesList(sessions: Session[], tasks: Task[] = [], workspaces: Workspace[] = [workspace('ws-1')], activeSessionId: string | null = null) {
  return (
    <Wrapper>
      <SessionsSidebar
        mode="sessions"
        workspaces={workspaces}
        sessions={sessions}
        tasks={tasks}
        activeSessionId={activeSessionId}
        onPinSession={() => {}}
        onArchiveSession={() => {}}
        onSelect={() => {}}
      />
    </Wrapper>
  );
}

function renderMessages(sessions: Session[], tasks: Task[] = [], workspaces?: Workspace[]) {
  const view = render(messagesList(sessions, tasks, workspaces));
  return {
    ...view,
    update: (next: Session[], nextTasks: Task[] = tasks, activeSessionId: string | null = null) =>
      view.rerender(messagesList(next, nextTasks, workspaces, activeSessionId)),
  };
}

/** All lists newest first: row[0] is the most recent. */
function allRows(prefix: string, count: number, overrides: Partial<Session> = {}): Session[] {
  return Array.from({ length: count }, (_, index) => session(`${prefix}-${index + 1}`, {
    updated_at: new Date(Date.UTC(2026, 7, 4) - index * 60_000).toISOString(),
    ...overrides,
  }));
}

function renderTasksRail(sessions: Session[], tasks: Task[]) {
  return render(
    <Wrapper>
      <TasksSidebar
        mode="tasks"
        onSetMode={() => {}}
        tasks={tasks}
        sessions={sessions}
        workspaces={[]}
        activeSubtaskId={null}
        activeSessionId={null}
        onSelectSubtask={() => {}}
        onSelectSession={() => {}}
        onPinSession={() => {}}
        onArchiveSession={() => {}}
        onNewSession={() => {}}
      />
    </Wrapper>,
  );
}

beforeEach(() => {
  for (const key of COLLAPSE_KEYS) localStorage.removeItem(key);
  __resetSessionRevealForTest();
  __resetScheduleBadgeForTest();
  __resetRemoteEnvironmentsForTest();
  mockFetch(async input => {
    const url = String(input);
    if (url.startsWith('/api/schedules')) {
      return new Response(JSON.stringify({ schedules: [], next_cursor: null }), { status: 200 });
    }
    if (url.startsWith('/api/remote/environments')) {
      return new Response(JSON.stringify({ environments: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
});

afterEach(() => {
  geometrySpy?.mockRestore();
  geometrySpy = null;
  __resetSessionRevealForTest();
});

/** The bots API with one bot, Lead, whose Task is `bot-task`. */
function installBot() {
  mockFetch(async input => {
    const url = String(input);
    if (url === '/api/pa/bots') {
      return new Response(JSON.stringify({
        bots: [{
          id: 'bot-1', name: 'Lead', instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: 1,
          workspaceId: 'ws-1', taskId: 'bot-task', sessionId: 'bot-chat', conversationError: null, homeWorkspaceId: null,
          pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
        }],
        agents: [{ id: 'claude', name: 'Claude Code' }],
      }));
    }
    if (url === '/api/pa/jobs') return new Response(JSON.stringify({ jobs: [] }));
    return new Response(JSON.stringify({ schedules: [], environments: [], next_cursor: null }), { status: 200 });
  });
}

function viewTab(view: 'repos' | 'tasks'): HTMLElement {
  return document.querySelector(`[data-testid="messages-view-${view}"]`) as HTMLElement;
}

describe('Messages reveal', () => {
  it("unfolds a folded Task in the Tasks view and reveals its chat", () => {
    localStorage.setItem('gian.messages.view', 'tasks');
    const rows = [session('sub-1', { task_id: 'task-1' }), session('free')];
    renderMessages(rows, [task('task-1')]);
    expect(document.querySelector('[data-testid="session-row-sub-1"]')).toBeNull();

    act(() => {
      requestSessionReveal({ sessionId: 'sub-1', surface: 'tasks', taskId: 'task-1' });
    });

    expect(document.querySelector('[data-testid="session-row-sub-1"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="task-row-task-1"]')).toHaveAttribute('aria-expanded', 'true');
    expect(peekSessionReveal()).toBeNull();
  });

  it("reveals a Task's chat under its repo in the Repos view, never switching to Tasks", () => {
    const rows = [session('sub-1', { task_id: 'task-1' }), session('free')];
    renderMessages(rows, [task('task-1')]);
    expect(document.querySelector('[data-testid="session-row-sub-1"]')).toBeNull();

    act(() => {
      requestSessionReveal({ sessionId: 'sub-1', surface: 'tasks', taskId: 'task-1' });
    });

    expect(document.querySelector('[data-testid="repo-row-ws-1"]')).toHaveAttribute('aria-expanded', 'true');
    expect(document.querySelector('[data-testid="session-row-sub-1"]')).not.toBeNull();
    expect(viewTab('repos')).toHaveAttribute('aria-selected', 'true');
    expect(peekSessionReveal()).toBeNull();
  });

  it("leaves a finished Task's chat alone in the Repos view: the view is the owner's choice", () => {
    renderMessages([session('sub-1', { task_id: 'task-1' }), session('free')], [task('task-1', { status: 'done' })]);

    act(() => {
      requestSessionReveal({ sessionId: 'sub-1', surface: 'tasks', taskId: 'task-1' });
    });

    expect(peekSessionReveal()).toBeNull();
    expect(document.querySelector('[data-testid="session-row-sub-1"]')).toBeNull();
    expect(viewTab('repos')).toHaveAttribute('aria-selected', 'true');
  });

  it("opens Done and the finished Task to reveal its chat in the Tasks view", () => {
    localStorage.setItem('gian.messages.view', 'tasks');
    localStorage.setItem('gian.messages.sections.collapsed', JSON.stringify(['notask']));
    renderMessages([session('sub-1', { task_id: 'task-1' }), session('free')], [task('task-1', { status: 'done' })]);
    expect(document.querySelector('[data-testid="messages-section-done"]')).toHaveAttribute('aria-expanded', 'false');

    act(() => {
      requestSessionReveal({ sessionId: 'sub-1', surface: 'tasks', taskId: 'task-1' });
    });

    expect(document.querySelector('[data-testid="messages-section-done"]')).toHaveAttribute('aria-expanded', 'true');
    expect(document.querySelector('[data-testid="task-row-task-1"]')).toHaveAttribute('aria-expanded', 'true');
    expect(document.querySelector('[data-testid="session-row-sub-1"]')).not.toBeNull();
    // The other folded group stays folded.
    expect(document.querySelector('[data-testid="messages-section-notask"]')).toHaveAttribute('aria-expanded', 'false');
    expect(peekSessionReveal()).toBeNull();
  });

  it("unfolds the repo of a bot's Worker and raises its cap to reveal one", async () => {
    installBot();
    // Seven Workers: the oldest is beyond the five a repo shows at first.
    const workers = Array.from({ length: 7 }, (_, index) => session(`worker-${index + 1}`, {
      task_id: 'bot-task',
      updated_at: new Date(Date.UTC(2026, 7, 4) - index * 60_000).toISOString(),
    }));
    renderMessages([session('bot-chat', { task_id: 'bot-task' }), ...workers], [task('bot-task')]);
    await vi.waitFor(() => expect(document.querySelector('[data-testid="bot-row-bot-1"]')).not.toBeNull());
    expect(document.querySelector('[data-testid="session-row-worker-1"]')).toBeNull();

    act(() => {
      requestSessionReveal({ sessionId: 'worker-7', surface: 'sessions', taskId: null });
    });

    expect(document.querySelector('[data-testid="session-row-worker-7"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="repo-row-ws-1"]')).toHaveAttribute('aria-expanded', 'true');
    expect(peekSessionReveal()).toBeNull();
  });

  it("opens a folded Bots section to reveal a bot's own conversation", async () => {
    installBot();
    localStorage.setItem('gian.messages.sections.collapsed', JSON.stringify(['bots']));
    renderMessages([session('bot-chat', { task_id: 'bot-task' }), session('free')], [task('bot-task')]);
    await vi.waitFor(() => expect(document.querySelector('[data-testid="messages-section-bots"]')).not.toBeNull());
    expect(document.querySelector('[data-testid="session-row-bot-chat"]')).toBeNull();

    act(() => {
      requestSessionReveal({ sessionId: 'bot-chat', surface: 'sessions', taskId: null });
    });

    expect(document.querySelector('[data-testid="messages-section-bots"]')).toHaveAttribute('aria-expanded', 'true');
    expect(document.querySelector('[data-testid="session-row-bot-chat"]')).not.toBeNull();
    expect(peekSessionReveal()).toBeNull();
  });

  it("unfolds a folded repo, raises its cap and scrolls the row into view", () => {
    const rows = allRows('s', 55);
    stubGeometry({ 'session-row-s-55': { top: 500, bottom: 530 } });
    renderMessages(rows);
    expect(document.querySelector('[data-testid="repo-row-ws-1"]')).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelector('[data-testid="session-row-s-55"]')).toBeNull();
    const scrollTop = captureScrollTop(scrollContainer());

    act(() => {
      requestSessionReveal({ sessionId: 's-55', surface: 'sessions', taskId: null });
    });

    expect(document.querySelector('[data-testid="session-row-s-55"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="repo-row-ws-1"]')).toHaveAttribute('aria-expanded', 'true');
    // Row bottom 530 vs container bottom 100: scroll down by 430 + 8 margin.
    expect(scrollTop()).toBe(438);
    expect(peekSessionReveal()).toBeNull();
  });

  it("raises the Repos view's cap for a chat with no repo", () => {
    // Chats with no repo are rows of their own in the Repos view.
    const rows = allRows('s', 55, { workspace_id: null });
    renderMessages(rows);
    expect(document.querySelector('[data-testid="session-row-s-50"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="session-row-s-55"]')).toBeNull();

    act(() => {
      requestSessionReveal({ sessionId: 's-55', surface: 'sessions', taskId: null });
    });

    expect(document.querySelector('[data-testid="session-row-s-55"]')).not.toBeNull();
    expect(peekSessionReveal()).toBeNull();
  });

  it("opens a collapsed No task group and raises its cap", () => {
    localStorage.setItem('gian.messages.view', 'tasks');
    localStorage.setItem('gian.messages.sections.collapsed', JSON.stringify(['notask']));
    const rows = allRows('s', 12);
    renderMessages(rows);
    expect(document.querySelector('[data-testid="session-row-s-1"]')).toBeNull();

    act(() => {
      requestSessionReveal({ sessionId: 's-12', surface: 'sessions', taskId: null });
    });

    expect(document.querySelector('[data-testid="session-row-s-12"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="messages-section-notask"]')).toHaveAttribute('aria-expanded', 'true');
    expect(peekSessionReveal()).toBeNull();
  });

  it("raises a Task's completed cap inside its fold and scrolls", () => {
    localStorage.setItem('gian.messages.view', 'tasks');
    const open = [session('sub-open', { task_id: 'task-1' })];
    const completed = Array.from({ length: 7 }, (_, index) => session(`sub-c${index + 1}`, {
      task_id: 'task-1',
      completed_at: '2026-08-10T00:00:00.000Z',
      created_at: `2026-08-0${index + 1}T00:00:00.000Z`,
    }));
    stubGeometry({ 'session-row-sub-c7': { top: 500, bottom: 530 } });
    renderMessages([...open, ...completed], [task('task-1')]);
    const scrollTop = captureScrollTop(scrollContainer());

    act(() => {
      requestSessionReveal({ sessionId: 'sub-c7', surface: 'tasks', taskId: 'task-1' });
    });

    expect(document.querySelector('[data-testid="session-row-sub-c7"]')).not.toBeNull();
    expect(scrollTop()).toBe(438);
    expect(peekSessionReveal()).toBeNull();
  });

  it('does not scroll when the target row is already visible', () => {
    const rows = allRows('s', 3);
    stubGeometry({ 'session-row-s-2': { top: 20, bottom: 50 } });
    renderMessages(rows);
    const scrollTop = captureScrollTop(scrollContainer());

    act(() => {
      requestSessionReveal({ sessionId: 's-2', surface: 'sessions', taskId: null });
    });

    expect(scrollTop()).toBe(0);
    expect(peekSessionReveal()).toBeNull();
  });

  it('a WS refresh never unfolds or scrolls; a fold the owner closes on the open chat stays closed', () => {
    localStorage.setItem('gian.messages.view', 'tasks');
    const rows = [session('sub-1', { task_id: 'task-1' })];
    const view = renderMessages(rows, [task('task-1')]);
    view.update(rows.map(row => ({ ...row })), [task('task-1')]);
    expect(document.querySelector('[data-testid="session-row-sub-1"]')).toBeNull();
    // Selected, its Task unfolds; folded again by the owner, a refresh of
    // the same selection leaves it folded.
    view.update(rows, [task('task-1')], 'sub-1');
    expect(document.querySelector('[data-testid="session-row-sub-1"]')).not.toBeNull();
    fireEvent.click(document.querySelector('[data-testid="task-row-task-1"]')!);
    expect(document.querySelector('[data-testid="session-row-sub-1"]')).toBeNull();
    view.update(rows.map(row => ({ ...row, updated_at: '2026-08-05T00:00:00.000Z' })), [task('task-1')], 'sub-1');
    expect(document.querySelector('[data-testid="session-row-sub-1"]')).toBeNull();
  });

  it('a superseded intent never reveals the older target', () => {
    // A targets a chat not loaded yet; B lands before A's data arrives. Only
    // B may reveal — when A's chat later appears, its Task stays folded.
    localStorage.setItem('gian.messages.view', 'tasks');
    const rows = [...allRows('s', 3), session('late-1', { task_id: 'task-1' })];
    const view = renderMessages(rows.filter(row => row.id !== 'late-1'), [task('task-1')]);
    act(() => {
      requestSessionReveal({ sessionId: 'late-1', surface: 'tasks', taskId: 'task-1' });
    });
    act(() => {
      requestSessionReveal({ sessionId: 's-1', surface: 'sessions', taskId: null });
    });
    expect(peekSessionReveal()).toBeNull(); // B consumed

    view.update(rows, [task('task-1')], 's-1');
    expect(document.querySelector('[data-testid="session-row-late-1"]')).toBeNull();
  });

  it('a retired intent (navigation moved on) never reveals later arrivals', () => {
    const rows = [session('sub-2', { task_id: 'task-1' })];
    const view = renderMessages([], [task('task-1')]);
    act(() => {
      requestSessionReveal({ sessionId: 'sub-2', surface: 'tasks', taskId: 'task-1' });
    });
    act(() => {
      retireSessionReveal();
    });
    view.update(rows);
    expect(document.querySelector('[data-testid="session-row-sub-2"]')).toBeNull();
    expect(peekSessionReveal()).toBeNull();
  });

  it('an archived read-only target drops the intent — it has no list row', () => {
    const rows = [session('arch-1', { archived: 1 })];
    renderMessages(rows);
    act(() => {
      requestSessionReveal({ sessionId: 'arch-1', surface: 'sessions', taskId: null });
    });
    expect(peekSessionReveal()).toBeNull();
    expect(document.querySelector('[data-testid="session-row-arch-1"]')).toBeNull();
  });

  it('leaves the filter alone: a row the filter does not list drops the intent', () => {
    localStorage.setItem('gian.messages.filter', 'needs');
    renderMessages([session('quiet'), session('ask', { status: 'pending' })]);
    act(() => {
      requestSessionReveal({ sessionId: 'quiet', surface: 'sessions', taskId: null });
    });
    expect(peekSessionReveal()).toBeNull();
    expect(document.querySelector('[data-testid="session-row-quiet"]')).toBeNull();
    expect(document.querySelector('[data-testid="messages-filter-needs"]')).toHaveAttribute('aria-selected', 'true');
  });
});

describe('Messages: the open chat is never hidden', () => {
  const repos = [workspace('ws-1'), workspace('ws-2')];

  it('shows a new chat inside its folded repo and scrolls to it, leaving every other fold alone', () => {
    localStorage.setItem('gian.messages.open', JSON.stringify(['repo:ws-2']));
    const rows = [
      session('a', { type: 'coding' }),
      session('b', { type: 'coding', workspace_id: 'ws-2' }),
      session('sub-1', { task_id: 'task-1' }),
    ];
    stubGeometry({ 'session-row-new': { top: 500, bottom: 530 } });
    const view = render(messagesList(rows, [task('task-1')], repos));
    const scrollTop = captureScrollTop(scrollContainer());
    expect(document.querySelector('[data-testid="repo-row-ws-1"]')).toHaveAttribute('aria-expanded', 'false');

    // A new chat is created and opened: no reveal intent, just the selection.
    const created = session('new', { type: 'coding', updated_at: '2026-08-05T00:00:00.000Z' });
    view.rerender(messagesList([created, ...rows], [task('task-1')], repos, 'new'));

    expect(document.querySelector('[data-testid="session-row-new"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="repo-row-ws-1"]')).toHaveAttribute('aria-expanded', 'true');
    expect(scrollTop()).toBe(438);
    // Nothing else moved: pa-repo stays open, the view stays Repos.
    expect(document.querySelector('[data-testid="repo-row-ws-2"]')).toHaveAttribute('aria-expanded', 'true');
    expect(viewTab('repos')).toHaveAttribute('aria-selected', 'true');
    expect(JSON.parse(localStorage.getItem('gian.messages.open') ?? '[]').sort()).toEqual(['repo:ws-1', 'repo:ws-2']);
  });

  it("opens the chat's collapsed group when it is selected from elsewhere, leaving the others", () => {
    localStorage.setItem('gian.messages.view', 'tasks');
    localStorage.setItem('gian.messages.sections.collapsed', JSON.stringify(['notask']));
    const rows = [session('free'), session('sub-1', { task_id: 'task-1' }), session('sub-2', { task_id: 'task-2' })];
    const view = renderMessages(rows, [task('task-1', { status: 'done' }), task('task-2')]);
    expect(document.querySelector('[data-testid="task-row-task-1"]')).toBeNull();

    view.update(rows, [task('task-1', { status: 'done' }), task('task-2')], 'sub-1');

    expect(document.querySelector('[data-testid="session-row-sub-1"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="messages-section-done"]')).toHaveAttribute('aria-expanded', 'true');
    // The other folds stay as they were.
    expect(document.querySelector('[data-testid="messages-section-notask"]')).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelector('[data-testid="task-row-task-2"]')).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows the open chat in the view the owner switches to', () => {
    const rows = [session('free'), session('sub-1', { task_id: 'task-1' })];
    const view = renderMessages(rows, [task('task-1')]);
    view.update(rows, [task('task-1')], 'sub-1');
    expect(document.querySelector('[data-testid="repo-row-ws-1"]')).toHaveAttribute('aria-expanded', 'true');
    expect(document.querySelector('[data-testid="task-row-task-1"]')).toBeNull();

    fireEvent.click(viewTab('tasks'));

    expect(document.querySelector('[data-testid="task-row-task-1"]')).toHaveAttribute('aria-expanded', 'true');
    expect(document.querySelector('[data-testid="session-row-sub-1"]')).not.toBeNull();
  });

  it('never switches the view for an open chat the view does not list', () => {
    const rows = [session('free'), session('sub-1', { task_id: 'task-1' })];
    const view = renderMessages(rows, [task('task-1', { status: 'done' })]);

    view.update(rows, [task('task-1', { status: 'done' })], 'sub-1');

    expect(viewTab('repos')).toHaveAttribute('aria-selected', 'true');
    expect(document.querySelector('[data-testid="session-row-sub-1"]')).toBeNull();
  });

  it('shows the open chat when the owner comes back to All from another filter', () => {
    localStorage.setItem('gian.messages.filter', 'unread');
    const rows = [session('read'), session('fresh', { unread: 1 })];
    const view = render(messagesList(rows, [], [workspace('ws-1')], 'fresh'));
    expect(document.querySelector('[data-testid="session-row-fresh"]')).not.toBeNull();
    // Read now; the owner picks All, where its repo was folded.
    view.rerender(messagesList(rows.map(row => ({ ...row, unread: 0 as const })), [], [workspace('ws-1')], 'fresh'));
    fireEvent.click(document.querySelector('[data-testid="messages-filter-all"]')!);
    expect(document.querySelector('[data-testid="repo-row-ws-1"]')).toHaveAttribute('aria-expanded', 'true');
    expect(document.querySelector('[data-testid="session-row-fresh"]')).not.toBeNull();
  });

  it("unfolds the bot's Task for a Worker opened from a link in the Tasks view", async () => {
    installBot();
    localStorage.setItem('gian.messages.view', 'tasks');
    const workers = Array.from({ length: 7 }, (_, index) => session(`worker-${index + 1}`, {
      task_id: 'bot-task',
      updated_at: new Date(Date.UTC(2026, 7, 4) - index * 60_000).toISOString(),
    }));
    const rows = [session('bot-chat', { task_id: 'bot-task' }), ...workers];
    const view = renderMessages(rows, [task('bot-task', { name: 'Lead' })]);
    await vi.waitFor(() => expect(document.querySelector('[data-testid="bot-row-bot-1"]')).not.toBeNull());
    expect(document.querySelector('[data-testid="task-row-bot-task"]')).toHaveAttribute('aria-expanded', 'false');

    view.update(rows, [task('bot-task', { name: 'Lead' })], 'worker-7');

    await vi.waitFor(() => expect(document.querySelector('[data-testid="session-row-worker-7"]')).not.toBeNull());
    expect(document.querySelector('[data-testid="task-row-bot-task"]')).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('Tasks rail reveal', () => {
  it('expands the doing section and the owning task group, then reveals the subtask', () => {
    localStorage.setItem('gian.tasks.sections.collapsed', JSON.stringify(['doing']));
    localStorage.setItem('gian.tasks.collapsed', JSON.stringify(['task-1']));
    const rows = [session('sub-1', { task_id: 'task-1', workspace_id: null })];
    renderTasksRail(rows, [task('task-1')]);
    expect(document.querySelector('[data-testid="session-row-sub-1"]')).toBeNull();

    act(() => {
      requestSessionReveal({ sessionId: 'sub-1', surface: 'tasks', taskId: 'task-1' });
    });

    expect(document.querySelector('[data-testid="session-row-sub-1"]')).not.toBeNull();
    expect(peekSessionReveal()).toBeNull();
  });

  it('raises the completed show-more cap of an already-expanded group and scrolls', () => {
    // Same child-effect gap as the Repos cap case, on the completed tail.
    const open = [session('sub-open', { task_id: 'task-1', workspace_id: null })];
    const completed = Array.from({ length: 7 }, (_, index) => session(`sub-c${index + 1}`, {
      task_id: 'task-1',
      workspace_id: null,
      completed_at: '2026-08-10T00:00:00.000Z',
      created_at: `2026-08-0${index + 1}T00:00:00.000Z`,
    }));
    stubGeometry({ 'session-row-sub-c7': { top: 500, bottom: 530 } });
    renderTasksRail([...open, ...completed], [task('task-1')]);
    expect(document.querySelector('[data-testid="session-row-sub-c7"]')).toBeNull();
    const scrollTop = captureScrollTop(scrollContainer());

    act(() => {
      requestSessionReveal({ sessionId: 'sub-c7', surface: 'tasks', taskId: 'task-1' });
    });

    expect(document.querySelector('[data-testid="session-row-sub-c7"]')).not.toBeNull();
    expect(scrollTop()).toBe(438);
    expect(peekSessionReveal()).toBeNull();
  });

  it('unhides a completed target when the task hides completed sessions', () => {
    localStorage.setItem('gian.tasks.completed-hidden', JSON.stringify(['task-1']));
    const rows = [session('sub-done', {
      task_id: 'task-1',
      workspace_id: null,
      completed_at: '2026-08-10T00:00:00.000Z',
    })];
    renderTasksRail(rows, [task('task-1')]);
    expect(document.querySelector('[data-testid="session-row-sub-done"]')).toBeNull();

    act(() => {
      requestSessionReveal({ sessionId: 'sub-done', surface: 'tasks', taskId: 'task-1' });
    });

    expect(document.querySelector('[data-testid="session-row-sub-done"]')).not.toBeNull();
    expect(peekSessionReveal()).toBeNull();
  });

  it('a standalone session expands the unassigned section', () => {
    localStorage.setItem('gian.tasks.sections.collapsed', JSON.stringify(['unassigned']));
    const rows = [session('free-1', { task_id: null, workspace_id: null })];
    renderTasksRail(rows, []);
    expect(document.querySelector('[data-testid="session-row-free-1"]')).toBeNull();

    act(() => {
      requestSessionReveal({ sessionId: 'free-1', surface: 'tasks', taskId: null });
    });

    expect(document.querySelector('[data-testid="session-row-free-1"]')).not.toBeNull();
    expect(peekSessionReveal()).toBeNull();
  });

  it('a subtask of a done task drops the intent — done tasks render no rows', () => {
    const rows = [session('sub-1', { task_id: 'task-1', workspace_id: null })];
    renderTasksRail(rows, [task('task-1', { status: 'done' })]);
    act(() => {
      requestSessionReveal({ sessionId: 'sub-1', surface: 'tasks', taskId: 'task-1' });
    });
    expect(peekSessionReveal()).toBeNull();
    expect(document.querySelector('[data-testid="session-row-sub-1"]')).toBeNull();
  });
});
