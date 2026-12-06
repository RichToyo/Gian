import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Compass, Ellipsis, ListChecks, Pin, Plus } from 'lucide-react';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import type { ProductExecutor, Session, Task, Workspace } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { showGettingStarted } from '../getting-started/state.js';
import { useResizableWidth, RailSplitter } from '../components/RailLayout.js';
import type { RailLayoutController } from '../components/RailLayout.js';
import {
  GROUP_INITIAL_SHOWN,
  GROUP_SHOW_MORE_STEP,
  SidebarSection,
} from '../components/SidebarChrome.js';
import type { Mode } from '../components/Topbar.js';
import {
  SessionRow,
  sessionRowState,
  sessionRowSubtitle,
  type RowState,
} from '../components/SessionsSidebar.js';
import { useChatRowMenu } from '../components/chat-row-menu.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { useBots } from '../bots/bots-store.js';
import { clearNewSessionDraft, NewSessionView } from './new-session-view.js';
import type { CreateSessionInput } from './new-session-view.js';
import { confirm as confirmDialog, toast } from '../feedback.js';
import { sessionEntityKey } from '../operations/session.js';
import { taskEntityKey } from '../operations/task.js';
import { sessionNeedsAttention, orderByIds, delegatedCallerIds } from '../session-routing.js';
import { moveById, useDragReorder } from '../dnd-reorder.js';
import { setAssignDrag, useAssignDrag } from '../presentation/assign-drag.js';
import type { RowDragProps } from '../dnd-reorder.js';
import {
  useOperationDispatch,
  useOperationPending,
  useOperationRun,
  usePendingOperations,
  useSessionOrderOverlay,
  useTaskOrderOverlay,
} from '../operations/use-operations.js';
import type { PendingFirstMessage } from '../pending-first-message.js';
import { byActivityDesc } from '../presentation/messages-inbox.js';
import {
  consumeSessionReveal,
  notifyRevealRowReady,
  peekSessionReveal,
  scrollRowIntoContainerView,
  subscribeRevealRowReady,
  subscribeSessionReveal,
} from '../presentation/session-reveal.js';

/** A Subtask is a Session with type==='subtask' and a matching task_id.
 *  Order (2026-09-06 owner call): open subtasks follow the manual drag order
 *  (migration 067 `task_order`; NULL = never dragged — those keep creation
 *  order (created_at ASC) ABOVE the manual range); user-completed subtasks
 *  (`completed_at`) sink to the bottom. There is NO pin concept in the Tasks
 *  rail — a session pinned in Projects keeps its pinned_at data but it does
 *  not reorder this list. ISO-8601 strings compare lexicographically in time
 *  order. */
export function subtasksFor(sessions: Session[], taskId: string): Session[] {
  return sessions
    .filter(s => s.task_id === taskId && s.type === 'subtask')
    .sort((a, b) => {
      const ad = a.completed_at != null ? 1 : 0;
      const bd = b.completed_at != null ? 1 : 0;
      if (ad !== bd) return ad - bd;
      if (!ad) {
        const am = a.task_order != null ? 1 : 0;
        const bm = b.task_order != null ? 1 : 0;
        if (am !== bm) return am - bm;
        if (am && bm) return a.task_order! - b.task_order!;
      }
      return a.created_at.localeCompare(b.created_at);
    });
}

/** The subtask rows the user can drag (2026-08-29): every open row; completed
 *  rows stay sunk at the bottom. The `session.reorder` overlay/endpoint
 *  covers exactly this subset. */
export function reorderableSubtasks(sessions: Session[], taskId: string): Session[] {
  return subtasksFor(sessions, taskId)
    .filter(s => s.completed_at == null);
}

/** Task ordering: manual drag order (migration 067 `sort_order`) wins; tasks
 *  never dragged (NULL) keep the automatic creation-time order (created_at
 *  DESC) ABOVE the manual range, so a fresh task still lands on top. The same
 *  order applies in both the open and done groups (2026-08-03: task pin no
 *  longer affects ordering). Exported for the unit tests. */
export function compareTasks(a: Task, b: Task): number {
  const am = a.sort_order != null ? 1 : 0;
  const bm = b.sort_order != null ? 1 : 0;
  if (am !== bm) return am - bm;
  if (am && bm) return a.sort_order! - b.sort_order!;
  return b.created_at.localeCompare(a.created_at);
}

/** Done group: most recently updated first (2026-09-15 owner). The
 *  open group keeps compareTasks — it is the manual drag-reorder range. */
export function compareTasksByUpdatedDesc(a: Task, b: Task): number {
  return b.updated_at.localeCompare(a.updated_at);
}

/** Untasked (untasked) sessions: most recently updated first (2026-09-15 owner). */
export function compareSessionsByUpdatedDesc(a: Session, b: Session): number {
  return b.updated_at.localeCompare(a.updated_at);
}


export function TasksView({
  mode,
  tasks,
  sessions,
  workspaces,
  activeTaskId,
  activeSubtaskId,
  activeSessionId,
  onSelectSession,
  onPinSession,
  onArchiveSession,
  subtaskMain,
  onSelectSubtask,
  onNewWorkspace,
  onSetPendingFirstMessage,
  openNewForTaskId,
  onConsumeOpenNewForTaskId,
  railLayout,
  emptyMain,
  sidebar,
  layout = 'rail',
  onCancelNew,
}: {
  /** 'tab': the Task page alone, as a workbench tab (0.7.0 IDE shell). */
  layout?: 'rail' | 'tab';
  /** The new-subtask form's Cancel in the tab layout. */
  onCancelNew?: () => void;
  /** The shared Chats list (App-owned); omitted, the view shows its own. */
  sidebar?: React.ReactNode;
  /** Top-level app mode — the persistent sidebar navigation reads/drives this. */
  mode: Mode;
  onSetMode: (mode: Mode) => void;
  tasks: Task[];
  sessions: Session[];
  workspaces: Workspace[];
  activeTaskId: string | null;
  activeSubtaskId: string | null;
  /** The Untasked (untasked) Sessions group selects/pins/archives through the
   *  same App handlers the Project rail uses (2026-09-06). */
  activeSessionId: string | null;
  onSelectSession: (id: string) => void;
  onPinSession: (sessionId: string, pinned: boolean) => void;
  onArchiveSession: (sessionId: string) => void;
  /** A Subtask IS a Session: when one is selected, App builds the full
   *  <SessionSurface> element (the same one CodingView renders in Sessions
   *  mode, wired to the same App-level handlers rebound to the subtask's id)
   *  and hands it down here. It already renders its own `.main`, so
   *  TaskDetail drops it in place of the task placeholder. Null when no
   *  subtask is selected. */
  subtaskMain: React.ReactNode;
  onSelectSubtask: (taskId: string, subtaskId: string) => void;
  /** Open the New Repo dialog (the task-context new-session page's workspace
   *  drop "+ New Repo" row). */
  onNewWorkspace: () => void;
  /** App-owned pendingFirstMessage channel: the first composer message is
   *  stashed before create and auto-sent by the session:created socket
   *  handler. Pass null to clear a stashed message after a failed create. */
  onSetPendingFirstMessage: (pending: PendingFirstMessage | null) => void;
  /** App request from a Tasks sidebar shown beside another primary page. */
  openNewForTaskId?: string | null;
  onConsumeOpenNewForTaskId?: () => void;
  /** App-owned four-panel layout. Optional for isolated component renders. */
  railLayout?: RailLayoutController;
  /** Main page content when nothing is selected (the getting-started guide). */
  emptyMain?: React.ReactNode;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const fallbackRail = useResizableWidth('rail.w', 272, 200, 480, 'left');
  const rail = railLayout ?? fallbackRail;

  // Task-context new-session form (sidebar task-row "+" and the ⌘J/⌘K
  // "new subtask" shortcut open it): the shared NewSessionView with the task
  // shown read-only; submit dispatches `task.createSubtask` (REST
  // POST /api/tasks/:id/subtasks) through the operation layer. The pending
  // run drives the form's creating state; the created Session arrives as the
  // run's result and is selected on confirm.
  const [newForTaskId, setNewForTaskId] = useState<string | null>(null);
  const [newForAgentId, setNewForAgentId] = useState<string | undefined>(undefined);
  const [subtaskRun, setSubtaskRun] = useState<{
    runId: string;
    taskId: string;
    preserveDraftUntilUpload: boolean;
  } | null>(null);
  const subtaskCreateRun = useOperationRun(subtaskRun?.runId);
  const creatingSubtask = subtaskCreateRun?.phase === 'pending';

  useEffect(() => {
    if (!subtaskRun || !subtaskCreateRun) return;
    if (subtaskCreateRun.phase === 'confirmed') {
      const session = subtaskCreateRun.result as Session | undefined;
      const taskId = subtaskRun.taskId;
      if (!subtaskRun.preserveDraftUntilUpload) {
        clearNewSessionDraft({ kind: 'task', id: taskId });
      }
      setSubtaskRun(null);
      setNewForTaskId(null);
      if (session) onSelectSubtask(taskId, session.id);
    } else if (subtaskCreateRun.phase === 'failed') {
      setSubtaskRun(null);
      onSetPendingFirstMessage(null);
      toast({ kind: 'error', message: t('tasks.newSubtask.createFailed') });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subtaskCreateRun?.phase]);

  // The top-left "Gian" brand button broadcasts `gian.toggle-rail` (Topbar);
  // each view collapses its own rail. Sessions (CodingView) already listens —
  // Tasks was missing this, so the brand button did nothing here.
  useEffect(() => {
    if (railLayout) return;
    const onToggle = () => rail.setCollapsed(!rail.collapsed);
    window.addEventListener('gian.toggle-rail', onToggle);
    return () => window.removeEventListener('gian.toggle-rail', onToggle);
  }, [rail.collapsed, rail.setCollapsed, railLayout]);

  // ⌘J / ⌘K (use-app-shortcuts) opens the new-session form for the selected
  // task with the chosen agent preselected — same form the task-row "+" opens.
  useEffect(() => {
    const open = (event: Event) => {
      if (!activeTaskId || activeSubtaskId) return;
      const agentId = (event as CustomEvent<{ agentId?: string }>).detail?.agentId;
      setNewForAgentId(agentId);
      setNewForTaskId(activeTaskId);
    };
    window.addEventListener('gian:new-subtask', open);
    return () => window.removeEventListener('gian:new-subtask', open);
  }, [activeTaskId, activeSubtaskId]);

  const activeTask = tasks.find(task => task.id === activeTaskId) ?? null;
  const activeSubtask = activeSubtaskId
    ? sessions.find(s => s.id === activeSubtaskId) ?? null
    : null;
  const newForTask = newForTaskId
    ? tasks.find(task => task.id === newForTaskId) ?? null
    : null;

  function openNewForTask(taskId: string) {
    setNewForAgentId(undefined);
    setNewForTaskId(taskId);
  }

  useEffect(() => {
    if (!openNewForTaskId) return;
    openNewForTask(openNewForTaskId);
    onConsumeOpenNewForTaskId?.();
  }, [openNewForTaskId, onConsumeOpenNewForTaskId]);

  function selectSubtask(taskId: string, subtaskId: string) {
    // A draft is background state, never a navigation lock. Hide the form
    // immediately and let the selected Session surface take over; reopening
    // the Task's "+" restores this Task's own persisted draft.
    setNewForTaskId(null);
    setNewForAgentId(undefined);
    onSelectSubtask(taskId, subtaskId);
  }

  function submitNewSubtask(taskId: string, input: CreateSessionInput) {
    if (!input.agentId) return;
    // Stash the first message before dispatching: the session:created socket
    // frame (origin 'task-create') consumes it and auto-sends once the
    // subtask session exists — same channel as the plain session create.
    onSetPendingFirstMessage(input.remoteSessionId ? null : {
      scope: { kind: 'task', id: taskId,
        ...(input.executionEnvironmentId ? { environmentId: input.executionEnvironmentId } : {}) },
      text: input.firstMessage,
      ...(input.autoTranslate ? { autoTranslate: true } : {}),
      attachments: input.firstAttachments ?? [],
      ...(input.contextItems && input.contextItems.length > 0
        ? { contextItems: input.contextItems }
        : {}),
      ...(input.composerDocument ? { composerDocument: input.composerDocument } : {}),
    });
    const run = dispatch('task.createSubtask', {
      executionEnvironmentId: input.executionEnvironmentId,
      remoteSessionId: input.remoteSessionId,
      sessionConfig: input.sessionConfig,
      turnConfig: input.turnConfig,
      taskId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      executor: input.executor,
      ...(input.name ? { name: input.name } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.approvalMode ? { approvalMode: input.approvalMode } : {}),
      ...(input.thinkingEffort ? { thinkingEffort: input.thinkingEffort } : {}),
      ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
    });
    setSubtaskRun({
      runId: run.id,
      taskId,
      preserveDraftUntilUpload: (input.firstAttachments?.length ?? 0) > 0,
    });
  }

  const detail = newForTask ? (
    <NewSessionView
      key={`task:${newForTask.id}`}
      workspaces={workspaces}
      initialAgentId={newForAgentId}
      draftScope={{ kind: 'task', id: newForTask.id }}
      draftLabel={newForTask.name}
      onNewWorkspace={onNewWorkspace}
      creating={creatingSubtask}
      onCancel={() => {
        setNewForTaskId(null);
        setNewForAgentId(undefined);
        onCancelNew?.();
      }}
      onCreate={input => { submitNewSubtask(newForTask.id, input); }}
    />
  ) : (
    <TaskDetail
      emptyMain={emptyMain}
      task={activeTask}
      subtask={activeSubtask}
      subtaskMain={subtaskMain}
    />
  );

  if (layout === 'tab') {
    return <div className="view view-tab" data-testid="task-tab">{detail}</div>;
  }

  return (
    <div
      className={`view${rail.collapsed ? ' rail-collapsed' : ''}`}
      style={{ '--rail-w': `${rail.width}px` } as React.CSSProperties}
    >
      {!rail.collapsed && (sidebar ?? (
        <TasksSidebar
          mode={mode}
          tasks={tasks}
          sessions={sessions}
          workspaces={workspaces}
          activeSubtaskId={activeSubtaskId}
          activeSessionId={activeSessionId}
          onSelectSubtask={selectSubtask}
          onSelectSession={onSelectSession}
          onPinSession={onPinSession}
          onArchiveSession={onArchiveSession}
          onNewSession={openNewForTask}
        />
      ))}
      <RailSplitter onMouseDown={rail.onMouseDown} ariaLabel="Resize tasks list" />
      {detail}
    </div>
  );
}

/** Inline new-task form — a small single-field card under the sidebar head. */
export function NewTaskForm({
  onSubmit,
  onCancel,
}: {
  onSubmit: (input: { name: string }) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [name, setName] = useState('');

  function submit() {
    const trimmed = name.trim();
    if (!trimmed) return;
    onSubmit({ name: trimmed });
  }

  return (
    <div className="tasks-new-form">
      <input
        className="tasks-new-input"
        aria-label={t('tasks.form.name.label')}
        placeholder={t('tasks.form.name.placeholder')}
        value={name}
        autoFocus
        onChange={e => setName(e.target.value)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') submit();
          if (e.key === 'Escape') onCancel();
        }}
      />
      <div className="tasks-new-form-actions">
        <button className="btn sm ghost" onClick={onCancel}>{t('tasks.form.cancel')}</button>
        <button className="btn sm primary" onClick={submit} disabled={!name.trim()}>
          {t('tasks.form.create')}
        </button>
      </div>
    </div>
  );
}

/** The per-task "⋯" dropdown (reuses the Spaces workspace-kebab styles).
 *  Open tasks get Mark-done / Rename / completed-Session visibility (in that
 *  order, with a divider after the primary action); done tasks get
 *  Reopen/Delete (2026-08-03: open tasks can't be deleted, done tasks can't
 *  be renamed).
 *
 *  The popover is portaled to <body> and viewport-clamped: the sidebar clips
 *  absolutely-positioned overflow, which cut long labels off at the panel's
 *  left edge (2026-08-14). */
function TaskMenu({
  task,
  anchorClass,
  completedSessionsHidden = false,
  onToggleCompletedSessions,
  onRename,
  onToggleDone,
  onDelete,
  onTogglePin,
}: {
  task: Task;
  /** Trigger button class — `sb-act` on both the group header and done rows. */
  anchorClass: string;
  /** Open Tasks can hide/show their user-completed Session rows. */
  completedSessionsHidden?: boolean;
  onToggleCompletedSessions?: () => void;
  onRename: () => void;
  onToggleDone: () => void;
  onDelete: () => void;
  /** Messages (owner 2026-12-06): a Task can be pinned. */
  onTogglePin?: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);

  // Right-align the popover to the trigger and clamp it into the viewport.
  // The portal mounts hidden on the first pass so we can measure its real
  // (max-content) width before placing it — no clipped frame is ever painted
  // because this runs in useLayoutEffect.
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const btn = btnRef.current;
    const pop = popRef.current;
    if (!btn || !pop) return;
    const rect = btn.getBoundingClientRect();
    const width = pop.offsetWidth;
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    setPos({ left, top: rect.bottom + 4 });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      if (popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    // The popover is position: fixed, so it cannot track the anchor — close
    // on any scroll (capture, so sidebar scrolling counts) or window resize
    // instead of leaving it detached mid-air.
    const onScrollOrResize = () => setOpen(false);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [open]);
  const done = task.status === 'done';
  return (
    <span className="ws-kebab-anchor" ref={ref}>
      <button
        ref={btnRef}
        type="button"
        className={anchorClass}
        data-testid={`task-menu-${task.id}`}
        aria-label={t('tasks.menu.more')}
        title={t('tasks.menu.more')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={e => { e.stopPropagation(); setOpen(o => !o); }}
      >
        <Ellipsis size={ICON_SIZE_SMALL} aria-hidden />
      </button>
      {open && createPortal(
        <span
          ref={popRef}
          className="ws-kebab-pop ws-kebab-pop--fixed"
          role="menu"
          onClick={e => e.stopPropagation()}
          style={pos
            ? { left: pos.left, top: pos.top }
            : { visibility: 'hidden', left: 0, top: 0 }}
        >
          <button
            className="ws-kebab-item"
            role="menuitem"
            onClick={() => { setOpen(false); onToggleDone(); }}
          >
            {t(done ? 'tasks.reopen' : 'tasks.markDone')}
          </button>
          <span className="ws-kebab-divider" />
          {onTogglePin && (
            <button
              className="ws-kebab-item"
              role="menuitem"
              data-testid={`task-pin-${task.id}`}
              onClick={() => { setOpen(false); onTogglePin(); }}
            >
              {t(task.pinned_at ? 'tasks.menu.unpin' : 'tasks.menu.pin')}
            </button>
          )}
          {!done && (
            <>
              <button
                className="ws-kebab-item"
                role="menuitem"
                onClick={() => { setOpen(false); onRename(); }}
              >
                {t('path.menu.rename')}
              </button>
              {onToggleCompletedSessions && (
                <button
                  className="ws-kebab-item"
                  role="menuitem"
                  data-testid={`task-toggle-completed-${task.id}`}
                  onClick={() => { setOpen(false); onToggleCompletedSessions(); }}
                >
                  {t(completedSessionsHidden
                    ? 'tasks.menu.showCompletedSessions'
                    : 'tasks.menu.hideCompletedSessions')}
                </button>
              )}
            </>
          )}
          {done && (
            <>
              <button
                className="ws-kebab-item danger"
                role="menuitem"
                onClick={() => { setOpen(false); onDelete(); }}
              >
                {t('common.delete')}
              </button>
            </>
          )}
        </span>,
        document.body,
      )}
    </span>
  );
}

/** Shared task-menu action builders — the same operations the topbar task
 *  menu performs (rename / done-toggle / delete), driven from the
 *  sidebar row "⋯". All mutations dispatch through the operation layer
 *  (Phase 3a): rename/done are optimistic overlays, delete is pending with
 *  the duplicate destructive guard. */
function useTaskActions(
  sessions: Session[],
  setRenamingTaskId: (taskId: string) => void,
) {
  const t = useT();
  const dispatch = useOperationDispatch();
  return {
    rename: (task: Task) => () => setRenamingTaskId(task.id),
    toggleDone: (task: Task) => () => {
      if (task.status !== 'done') {
        const blocked = sessions.some(session =>
          session.task_id === task.id
          && session.type === 'subtask'
          && (session.status === 'running' || session.status === 'pending'));
        if (blocked) {
          toast({ kind: 'error', message: t('tasks.done.blocked') });
          return;
        }
      }
      dispatch('task.toggleDone', { taskId: task.id, status: task.status === 'done' ? 'open' : 'done' });
    },
    remove: (task: Task) => () => {
      const count = sessions.filter(session => session.task_id === task.id).length;
      const cascade = count > 0
        ? ` ${t('tasks.remove.cascade').replace('{n}', String(count))}`
        : '';
      void confirmDialog({
        message: `${t('tasks.remove.confirmPrefix')} "${task.name || t('tasks.untitled')}"? ${t('tasks.remove.confirmSuffix')}${cascade}`,
        danger: true,
        confirmLabel: t('common.delete'),
      }).then(confirmed => {
        if (confirmed) dispatch('task.delete', { taskId: task.id });
      });
    },
  };
}

/** Inline task-name editor (sidebar ⋯ → Rename). Enter commits via
 *  `task.rename` (optimistic overlay), Escape / blur cancels. */
function TaskRenameInput({
  task,
  onDone,
}: {
  task: Task;
  onDone: () => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const [name, setName] = useState(task.name);

  function submit() {
    const trimmed = name.trim();
    if (trimmed && trimmed !== task.name) {
      dispatch('task.rename', { taskId: task.id, name: trimmed });
    }
    onDone();
  }

  return (
    <input
      className="tasks-new-input task-rename-input"
      aria-label={t('tasks.form.name.label')}
      value={name}
      autoFocus
      onClick={e => e.stopPropagation()}
      onChange={e => setName(e.target.value)}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') submit();
        if (e.key === 'Escape') onDone();
      }}
      onBlur={onDone}
    />
  );
}

/** localStorage key for the Tasks rail's collapsed SECTIONS (In progress /
 *  Untasked / Done). Distinct from `gian.tasks.collapsed` (per-task subtask
 *  groups). Value: string[] of collapsed section keys; default `['done']`. */
const TASKS_SECTIONS_KEY = 'gian.tasks.sections.collapsed';

export function TasksSidebar({
  mode,
  embedded = false,
  tasks,
  sessions,
  workspaces,
  activeSubtaskId,
  activeSessionId,
  onSelectSubtask,
  onSelectSession,
  onPinSession,
  onArchiveSession,
  onNewSession,
}: {
  mode: Mode;
  /** Inside the shared Chats list (0.7.0): only the Tasks group (open
   *  tasks with their chats, then done tasks). Bots and untasked chats are
   *  the list's own groups there. */
  embedded?: boolean;
  tasks: Task[];
  sessions: Session[];
  workspaces: Workspace[];
  activeSubtaskId: string | null;
  activeSessionId: string | null;
  onSelectSubtask: (taskId: string, subtaskId: string) => void;
  /** Untasked sessions (Untasked group, 2026-09-06) select like Project rows —
   *  App hands them to the Project conversation surface. */
  onSelectSession: (id: string) => void;
  onPinSession: (sessionId: string, pinned: boolean) => void;
  onArchiveSession: (sessionId: string) => void;
  /** Open the task-context new-session form (task-row "+"). */
  onNewSession: (taskId: string) => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    const open = () => setCreating(true);
    window.addEventListener('gian:new-task', open);
    return () => window.removeEventListener('gian:new-task', open);
  }, []);
  // Section collapse (2026-09-07 Codex-style refactor): every section label
  // (In progress / Untasked / Done) collapses its group, persisted in localStorage so
  // switching to the Repos tab and back (which unmounts this rail) keeps the
  // state. Default: Done collapsed, the rest expanded.
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(TASKS_SECTIONS_KEY);
      return new Set<string>(raw ? JSON.parse(raw) : ['done']);
    } catch { return new Set(['done']); }
  });
  const toggleSection = (key: string) => {
    setCollapsedSections(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      try { localStorage.setItem(TASKS_SECTIONS_KEY, JSON.stringify([...next])); } catch { /* ignore */ }
      return next;
    });
  };
  // Display caps (2026-09-08 owner call): every Tasks rail list except the
  // Doing tasks' OPEN subtasks shows 5 rows up front; Show more reveals 10
  // more per click. View-only, ephemeral (same as the Repos rail groups).
  const [unassignedShown, setUnassignedShown] = useState(GROUP_INITIAL_SHOWN);
  const [doneShown, setDoneShown] = useState(GROUP_INITIAL_SHOWN);
  // T2 (2026-09-06): session rows drag between lists for assignment. An
  // unassigned row dropped on an open task's header files it there; a task's
  // subtask dropped on another task's header moves it, and dropped on the
  // Untasked section header releases it back to standalone. The row's own list
  // reorder controller still owns same-list drops.
  const assignDrag = useAssignDrag();
  const unassignedDrag = (id: string): { props: RowDragProps; className: string } => ({
    className: assignDrag?.id === id ? ' dnd-dragging' : '',
    props: {
      draggable: true,
      onDragStart: event => {
        if ((event.target as HTMLElement).closest('button, input, textarea, a, [contenteditable]')) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', id);
        setAssignDrag({ id, taskId: null });
      },
      onDragOver: () => undefined,
      onDrop: () => undefined,
      onDragEnd: () => setAssignDrag(null),
    },
  });
  // Per-task subtask collapse (Codex-style, 2026-07-01). Default = expanded
  // (empty set); clicking the task's group header toggles it. Persisted so the
  // choice survives reloads.
  const [collapsedTasks, setCollapsedTasks] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('gian.tasks.collapsed');
      return new Set(raw ? (JSON.parse(raw) as string[]) : []);
    } catch { return new Set(); }
  });
  // Per-task visibility preference for user-completed Sessions. Like the
  // collapse state above, this is view-only and survives reloads without
  // changing Task or Session records on the Host.
  const [tasksWithCompletedHidden, setTasksWithCompletedHidden] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('gian.tasks.completed-hidden');
      return new Set(raw ? (JSON.parse(raw) as string[]) : []);
    } catch { return new Set(); }
  });
  const [renamingTaskId, setRenamingTaskId] = useState<string | null>(null);
  const toggleTaskCollapsed = (taskId: string) => {
    setCollapsedTasks(prev => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId); else next.add(taskId);
      try { localStorage.setItem('gian.tasks.collapsed', JSON.stringify([...next])); } catch { /* ignore */ }
      return next;
    });
  };
  const toggleCompletedSessions = (taskId: string) => {
    setTasksWithCompletedHidden(previous => {
      const next = new Set(previous);
      if (next.has(taskId)) next.delete(taskId); else next.add(taskId);
      try {
        localStorage.setItem('gian.tasks.completed-hidden', JSON.stringify([...next]));
      } catch { /* ignore */ }
      return next;
    });
  };

  // Archived tasks are hidden from the list (they're a soft-delete state).
  // A bot's Task holds its conversation and Workers, which the Bots group
  // lists, so it is no task row here.
  const bots = useBots();
  const botTaskIds = useMemo(
    () => new Set((bots ?? []).flatMap(bot => (bot.taskId ? [bot.taskId] : []))),
    [bots],
  );
  const botOwnedIds = useMemo(
    () => new Set((bots ?? []).flatMap(bot => (bot.sessionId ? [bot.sessionId] : []))),
    [bots],
  );
  const visible = useMemo(
    () => tasks.filter(task => task.status !== 'archived' && !botTaskIds.has(task.id)),
    [tasks, botTaskIds],
  );
  // Sort on render (not by array order) so the list matches the host snapshot
  // after a refresh — no more "jump on reload".
  const open = useMemo(
    () => visible.filter(task => task.status === 'open').sort(compareTasks),
    [visible],
  );
  const done = useMemo(
    () => visible.filter(task => task.status === 'done').sort(compareTasksByUpdatedDesc),
    [visible],
  );

  // Untasked (2026-09-06): untasked standalone Sessions — Tasks mode must reach
  // EVERY conversation, not just task-bound subtasks.
  // Most recently updated first (2026-09-15 owner).
  const wsById = useMemo(() => new Map(workspaces.map(w => [w.id, w])), [workspaces]);
  // Delegation callers (2026-10-12): the compass badge marks the session that
  // CREATED a child via the Gian MCP session.create tool — derived from the
  // children's created_by_session_id FKs.
  const delegatedCallers = useMemo(() => delegatedCallerIds(sessions), [sessions]);
  const unassigned = useMemo(
    () => sessions
      .filter(s => s.task_id === null
        && s.archived === 0
        && s.type !== 'manager'
        && !botOwnedIds.has(s.id))
      .sort(compareSessionsByUpdatedDesc),
    [sessions, wsById, botOwnedIds],
  );
  // ── Explicit-navigation reveal (Issue #53/#168) ─────────────────────────
  // Same contract as the Repos rail: only a pending bus intent (posted by an
  // explicit session navigation) reveals a row here; WS refreshes never do.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // The pending scroll carries the intent nonce: a newer navigation that
  // arrives before the row renders invalidates it, and the stale pass clears
  // itself instead of scrolling back to the old target.
  const pendingRevealScrollRef = useRef<{ sessionId: string; nonce: number } | null>(null);
  const [revealTick, setRevealTick] = useState(0);
  const [revealRowReadyTick, setRevealRowReadyTick] = useState(0);
  const [revealSessionId, setRevealSessionId] = useState<string | null>(null);
  useEffect(() => subscribeSessionReveal(() => setRevealTick(tick => tick + 1)), []);
  // A task group's completed-cap raise happens in the CHILD's effect pass;
  // its re-render alone never re-runs this rail's layout effect, so the child
  // signals readiness explicitly and the scroll pass re-runs on the tick.
  useEffect(() => subscribeRevealRowReady(() => setRevealRowReadyTick(tick => tick + 1)), []);

  // Phase 1: make the target row renderable — expand the owning section
  // (doing / Untasked), expand the task group, un-hide completed rows when the
  // target is one, and raise the Untasked show-more cap. A session or task
  // missing from the read model keeps the intent pending until data arrives;
  // an archived read-only target or a done/archived task has no rail row, so
  // the intent is consumed and dropped.
  useEffect(() => {
    const request = peekSessionReveal();
    if (!request || request.surface !== 'tasks') return;
    const target = sessions.find(s => s.id === request.sessionId);
    if (!target) return;
    if (target.archived === 1) {
      consumeSessionReveal(request.nonce);
      return;
    }
    const taskId = target.task_id || null;
    if (taskId) {
      const task = tasks.find(candidate => candidate.id === taskId);
      if (!task) return; // task list still loading — retry on the next change
      if (task.status !== 'open') {
        // Done/archived tasks render no subtask rows.
        consumeSessionReveal(request.nonce);
        return;
      }
      if (collapsedSections.has('doing')) toggleSection('doing');
      if (collapsedTasks.has(taskId)) toggleTaskCollapsed(taskId);
      if (target.completed_at != null && tasksWithCompletedHidden.has(taskId)) {
        toggleCompletedSessions(taskId);
      }
    } else {
      if (collapsedSections.has('unassigned')) toggleSection('unassigned');
      const index = unassigned.findIndex(s => s.id === target.id);
      if (index >= 0 && index >= unassignedShown) setUnassignedShown(index + 1);
    }
    pendingRevealScrollRef.current = { sessionId: target.id, nonce: request.nonce };
    setRevealSessionId(target.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealTick, sessions, tasks, collapsedSections, collapsedTasks, tasksWithCompletedHidden, unassigned, unassignedShown]);

  // Phase 2: once the row is in the DOM, scroll it into the rail's own
  // scroll container and consume the intent. The pass re-runs on parent
  // renders AND on the row-ready tick a capped group raises after its cap
  // effect grows.
  useLayoutEffect(() => {
    const pending = pendingRevealScrollRef.current;
    if (!pending) return;
    const request = peekSessionReveal();
    if (!request || request.nonce !== pending.nonce
        || request.surface !== 'tasks' || request.sessionId !== pending.sessionId) {
      // Superseded or retired before the row rendered — never scroll back.
      pendingRevealScrollRef.current = null;
      setRevealSessionId(null);
      return;
    }
    // Embedded, the rows scroll with the shared list.
    const container = scrollRef.current?.closest<HTMLDivElement>('.sb-scroll') ?? scrollRef.current;
    if (!container) return;
    const row = container.querySelector(`[data-testid="session-row-${pending.sessionId}"]`);
    if (!(row instanceof HTMLElement)) return;
    scrollRowIntoContainerView(container, row);
    pendingRevealScrollRef.current = null;
    setRevealSessionId(null);
    consumeSessionReveal(request.nonce);
    // revealTick + revealRowReadyTick re-arm the pass; the rest re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealTick, revealRowReadyTick, sessions, tasks, collapsedSections, collapsedTasks, unassignedShown, revealSessionId]);

  // Task drag reorder (2026-08-29): the open group is the draggable range;
  // the Done section keeps its automatic order. While the `task.reorder` run
  // is in flight its whole-list overlay (the dragged id order) wins over the
  // canonical sort; on confirm the Host's sort_order column reproduces it.
  const taskOrderOverlay = useTaskOrderOverlay();
  const openOrdered = useMemo(
    () => (taskOrderOverlay ? orderByIds(open, taskOrderOverlay) : open),
    [open, taskOrderOverlay],
  );
  const taskDnd = useDragReorder((dragId, targetId, place) => {
    const current = openOrdered.map(task => task.id);
    const next = moveById(current, dragId, targetId, place);
    if (next !== current) dispatch('task.reorder', { ids: next });
  });

  const taskActions = useTaskActions(sessions, setRenamingTaskId);
  // Destructive-pending row treatment (proposal §5): a task being deleted
  // stays visible with a pending affordance until `task:deleted` lands — a
  // failed delete never requires a surprising reinsert.
  const pendingRuns = usePendingOperations();
  const deletingTaskIds = new Set(
    pendingRuns
      .filter(run => run.name === 'task.delete')
      .map(run => run.entityKey.slice(taskEntityKey('').length)),
  );

  function createTaskNow(input: { name: string }) {
    // Match how other entities are created in the app: dispatch the pending
    // create operation; the host echoes `task:created` before the
    // operation:result, so the canonical row appears first. No executor is
    // picked here — the task is a pure grouping; each session picks its own
    // agent at creation.
    dispatch('task.create', { name: input.name });
    setCreating(false);
  }

  // Open tasks (spec §C): EVERY one is expanded with its subtasks nested, so
  // multiple concurrent tasks stay visible at once. Each task renders as an
  // <OpenTaskGroup> — the header drags for task reorder (taskDnd), the
  // subtask rows drag within the task (the group's own controller).

  const doingGroup = (
    <>
        {/* In progress always renders — even with zero open tasks — so its hover
            "+" (new task) stays reachable. */}
        <SidebarSection
          label={t(embedded ? 'chats.group.tasks' : 'tasks.group.doing')}
          collapsed={collapsedSections.has('doing')}
          onToggle={() => toggleSection('doing')}
          onAdd={() => setCreating(true)}
          addTitle={t('tasks.new')}
          testid="tasks-section-doing"
        />
        {!collapsedSections.has('doing') && openOrdered.map(task => (
          <OpenTaskGroup
            key={task.id}
            task={task}
            sessions={sessions}
            mode={mode}
            activeSubtaskId={activeSubtaskId}
            isCollapsed={collapsedTasks.has(task.id)}
            completedSessionsHidden={tasksWithCompletedHidden.has(task.id)}
            revealSessionId={revealSessionId}
            renaming={renamingTaskId === task.id}
            deleting={deletingTaskIds.has(task.id)}
            dragProps={taskDnd.rowProps(task.id)}
            dragClass={taskDnd.rowClass(task.id)}
            wsById={wsById}
            delegatedCallers={delegatedCallers}
            onToggleCollapsed={() => toggleTaskCollapsed(task.id)}
            onToggleCompletedSessions={() => toggleCompletedSessions(task.id)}
            onRenameDone={() => setRenamingTaskId(null)}
            onSelectSubtask={onSelectSubtask}
            onNewSession={onNewSession}
            taskActions={taskActions}
            assignDragActive={assignDrag !== null && assignDrag.taskId !== task.id}
            onAssignDragStart={(sessionId, taskId) => setAssignDrag({ id: sessionId, taskId })}
            onAssignDragEnd={() => setAssignDrag(null)}
            onAssignDrop={() => {
              if (assignDrag) {
                dispatch('session.assignTask', { sessionId: assignDrag.id, taskId: task.id });
              }
              setAssignDrag(null);
            }}
          />
        ))}
    </>
  );
  const doneGroup = (
    <>
        {done.length > 0 && (
          <>
            <SidebarSection
              label={t('tasks.group.done')}
              collapsed={collapsedSections.has('done')}
              onToggle={() => toggleSection('done')}
              testid="tasks-section-done"
            />
            {!collapsedSections.has('done') && done.slice(0, doneShown).map(task => (
              <DoneTaskRow
                key={task.id}
                task={task}
                needsAttention={subtasksFor(sessions, task.id).some(sessionNeedsAttention)}
                renaming={renamingTaskId === task.id}
                deleting={deletingTaskIds.has(task.id)}
                onRenameDone={() => setRenamingTaskId(null)}
                menu={(
                  <TaskMenu
                    task={task}
                    anchorClass="sb-act"
                    onRename={taskActions.rename(task)}
                    onToggleDone={taskActions.toggleDone(task)}
                    onDelete={taskActions.remove(task)}
                  />
                )}
              />
            ))}
            {!collapsedSections.has('done') && done.length > doneShown && (
              <button
                type="button"
                className="sb-showmore"
                data-testid="sb-showmore-done"
                onClick={() => setDoneShown(n => n + GROUP_SHOW_MORE_STEP)}
              >
                {t('coding.sidebar.showMore').replace('{n}', String(done.length - doneShown))}
              </button>
            )}
          </>
        )}
    </>
  );

  if (embedded) {
    return (
      <div className="tasks-embedded" ref={scrollRef} data-testid="chats-tasks">
        {creating && (
          <NewTaskForm onSubmit={createTaskNow} onCancel={() => setCreating(false)} />
        )}
        {doingGroup}
        {doneGroup}
      </div>
    );
  }

  return (
    <aside className="sidebar tasks-rail">
      {/* 2026-10-08: the nav rows + list-switch row are pinned chrome ABOVE
          the scroll area (`.sb-pin`), so scrolling list rows are hard-clipped
          at the scroll container's top edge — nothing can render behind the
          switch row (supersedes the 2026-09-08 sticky + 2026-09-23
          transparent-backdrop arrangement, which let rows bleed through). */}
      <div className="sb-scroll" ref={scrollRef}>
        {creating && (
          <NewTaskForm onSubmit={createTaskNow} onCancel={() => setCreating(false)} />
        )}
        {visible.length === 0 && !creating && (
          <p className="tasks-list-empty">{t('tasks.empty')}</p>
        )}
        {doingGroup}
        {unassigned.length > 0 && (
          <>
            <SidebarSection
              label={t('tasks.group.unassigned')}
              collapsed={collapsedSections.has('unassigned')}
              onToggle={() => toggleSection('unassigned')}
              testid="tasks-section-unassigned"
              className={assignDrag?.taskId != null ? ' dnd-assign-target' : ''}
              dropProps={{
                // Drop target for releasing a task-bound row back to standalone.
                onDragOver: assignDrag?.taskId != null
                  ? event => { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; }
                  : undefined,
                onDrop: assignDrag?.taskId != null
                  ? event => {
                      event.preventDefault();
                      dispatch('session.assignTask', { sessionId: assignDrag.id, taskId: null });
                      setAssignDrag(null);
                    }
                  : undefined,
              }}
            />
            {!collapsedSections.has('unassigned') && unassigned.slice(0, unassignedShown).map(s => (
              <SessionRow
                key={s.id}
                session={s}
                active={(mode === 'tasks' || mode === 'sessions') && s.id === activeSessionId}
                hideAge
                hidePin
                workspaceName={s.workspace_id != null ? wsById.get(s.workspace_id)?.name : undefined}
                delegatedCaller={delegatedCallers.has(s.id)}
                drag={unassignedDrag(s.id)}
                onSelect={() => onSelectSession(s.id)}
                onPin={pinned => onPinSession(s.id, pinned)}
                onArchive={() => onArchiveSession(s.id)}
              />
            ))}
            {/* Display cap (2026-09-08 owner call): everything except the
                Doing tasks' OPEN subtasks caps at 5 rows + Show more. */}
            {!collapsedSections.has('unassigned') && unassigned.length > unassignedShown && (
              <button
                type="button"
                className="sb-showmore"
                data-testid="sb-showmore-unassigned"
                onClick={() => setUnassignedShown(n => n + GROUP_SHOW_MORE_STEP)}
              >
                {t('coding.sidebar.showMore').replace('{n}', String(unassigned.length - unassignedShown))}
              </button>
            )}
          </>
        )}
        {doneGroup}
      </div>
    </aside>
  );
}

/**
 * One open task in the sidebar (2026-08-29: extracted from TasksList so the
 * subtask list can own hooks): the `.sb-group` header — clicking it ONLY
 * toggles collapse, exactly like a Sessions-rail project group (2026-08-03:
 * tasks are no longer selectable; only subtasks are) — with the hover "⋯"
 * menu (rename/completed-Session visibility/done) and the "+" task-context
 * new-session form opener. The header drags for TASK reorder via TasksList's
 * controller; subtask rows drag WITHIN the task via this group's own
 * controller (open + unpinned rows form the draggable range —
 * `reorderableSubtasks`; pinned rows keep their pinned_at order above it,
 * completed rows stay sunk at the bottom).
 */
function OpenTaskGroup({
  task,
  sessions,
  mode,
  activeSubtaskId,
  isCollapsed,
  completedSessionsHidden,
  revealSessionId,
  renaming,
  deleting,
  dragProps,
  dragClass = '',
  wsById,
  delegatedCallers,
  onToggleCollapsed,
  onToggleCompletedSessions,
  onRenameDone,
  onSelectSubtask,
  onNewSession,
  taskActions,
  assignDragActive,
  onAssignDragStart,
  onAssignDragEnd,
  onAssignDrop,
  byActivity = false,
  chats,
  onPinSession,
  onTogglePin,
  awaitingReply,
}: {
  task: Task;
  sessions: Session[];
  mode: Mode;
  activeSubtaskId: string | null;
  isCollapsed: boolean;
  completedSessionsHidden: boolean;
  /** Explicit-navigation reveal target: when a completed subtask row sits
   *  beyond the show-more cap, raise the cap so the row renders. */
  revealSessionId?: string | null;
  renaming: boolean;
  deleting: boolean;
  /** Task-level drag (owned by TasksList's controller) on the group header;
   *  absent in Messages, whose list is ordered by activity. */
  dragProps?: RowDragProps;
  dragClass?: string;
  /** T3 hover-card context (project names) for the subtask rows. */
  wsById: Map<string, Workspace>;
  /** Sessions that created a child via the Gian MCP session.create tool — the
   *  compass badge marks the caller, not the child. */
  delegatedCallers: Set<string>;
  onToggleCollapsed: () => void;
  onToggleCompletedSessions: () => void;
  onRenameDone: () => void;
  onSelectSubtask: (taskId: string, subtaskId: string) => void;
  onNewSession: (taskId: string) => void;
  taskActions: ReturnType<typeof useTaskActions>;
  /** T2: true while a row from ANOTHER list is being dragged; the header then
   *  accepts the drop as a `session.assignTask` into this task. */
  assignDragActive: boolean;
  /** Subtask rows also start the cross-list assign drag (composed with their
   *  own reorder drag — same-list drops still reorder). */
  onAssignDragStart: (sessionId: string, taskId: string | null) => void;
  onAssignDragEnd: () => void;
  onAssignDrop: () => void;
  /** Messages (owner 2026-12-05): the chats by latest activity (finished
   *  ones still last), so they drag only to change their task. */
  byActivity?: boolean;
  /** Messages (owner 2026-12-06): the chats listed under the task, chosen
   *  by the list (a pinned chat shows among the pinned rows instead; a
   *  bot's Task holds its Workers and earlier chats). */
  chats?: Session[];
  /** Messages: a chat row's menu pins it. */
  onPinSession?: (sessionId: string, pinned: boolean) => void;
  /** Messages: the task's menu pins it; the row says it is pinned. */
  onTogglePin?: () => void;
  /** Workers that finished by asking something. */
  awaitingReply?: ReadonlySet<string>;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const assignDrag = useAssignDrag();
  // Subtask drag reorder: while the `session.reorder` run is in flight its
  // whole-range overlay (the dragged id order) wins over the canonical
  // `task_order` sort; on confirm the Host column reproduces it.
  const orderOverlay = useSessionOrderOverlay('task', task.id);
  const rows = useMemo(() => {
    const base = (chats ?? subtasksFor(sessions, task.id))
      .filter(session => !completedSessionsHidden || session.completed_at == null);
    if (byActivity) {
      return [
        ...base.filter(s => s.completed_at == null).sort(byActivityDesc),
        ...base.filter(s => s.completed_at != null).sort(byActivityDesc),
      ];
    }
    if (!orderOverlay) return base;
    const sortable = base.filter(s => s.completed_at == null);
    return [
      ...orderByIds(sortable, orderOverlay),
      ...base.filter(s => s.completed_at != null),
    ];
  }, [sessions, chats, task.id, completedSessionsHidden, orderOverlay, byActivity]);
  const subDnd = useDragReorder((dragId, targetId, place) => {
    const current = rows
      .filter(s => s.completed_at == null)
      .map(s => s.id);
    const next = moveById(current, dragId, targetId, place);
    if (next !== current) {
      dispatch('session.reorder', { scope: 'task', parentId: task.id, ids: next });
    }
  });
  // Display cap (2026-09-08 owner call): OPEN subtasks always render in
  // full; only the completed tail (shown via the ⋯ menu) caps at 5 rows +
  // Show more. View-only — the drag order is unaffected.
  const [completedShown, setCompletedShown] = useState(GROUP_INITIAL_SHOWN);
  // An explicit-navigation reveal targeting a completed row beyond the cap
  // raises the cap so the row actually renders before it is scrolled into
  // view. Open rows always render, so they need no bump. The parent's scroll
  // pass re-runs on the row-ready signal — this component's re-render alone
  // never re-fires the parent's effects.
  useEffect(() => {
    if (!revealSessionId) return;
    const index = rows.findIndex(s => s.id === revealSessionId);
    if (index < 0) return;
    const openCount = rows.filter(s => s.completed_at == null).length;
    const completedIndex = index - openCount;
    if (completedIndex >= 0 && completedIndex >= completedShown) {
      setCompletedShown(completedIndex + 1);
      notifyRevealRowReady();
    }
  }, [revealSessionId, rows, completedShown]);
  const completedCount = rows.length - rows.filter(s => s.completed_at == null).length;
  // The task's word is its chats' (owner 2026-12-05): Needs you, Running,
  // Failed, then Done while one of them is unread or all are completed.
  const isActive = (s: Session) => (mode === 'tasks' || mode === 'sessions') && s.id === activeSubtaskId;
  const taskState: RowState | null = rows.some(s => s.status === 'pending')
    ? { label: t('chats.state.needsYou'), tone: 'need' }
    : rows.some(s => s.status === 'running')
      ? { label: t('chats.state.running'), tone: 'work' }
      : rows.some(s => s.status === 'error' && s.completed_at == null)
        ? { label: t('chats.state.failed'), tone: 'fail' }
        : rows.some(s => s.status === 'done' && s.unread === 1 && !isActive(s))
          || (rows.length > 0 && rows.every(s => s.completed_at != null))
          ? { label: t('chats.state.done'), tone: 'done' }
          : task.status === 'done'
            ? { label: t('chats.state.done'), tone: 'idle' }
            : null;
  const closed = task.status === 'done';
  const visibleRows = rows.filter(s => s.completed_at == null)
    .concat(rows.filter(s => s.completed_at != null).slice(0, completedShown));

  return (
    <div className="tasks-list-task">
      <div
        className={`rail-item session-row task-group${isCollapsed ? '' : ' open'}${closed ? ' task-closed' : ''}${dragClass}${assignDragActive ? ' dnd-assign-target' : ''}`}
        data-testid={`task-row-${task.id}`}
        role="button"
        tabIndex={0}
        aria-expanded={!isCollapsed}
        onClick={onToggleCollapsed}
        onKeyDown={event => {
          if (event.target !== event.currentTarget) return;
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onToggleCollapsed(); }
        }}
        {...(dragProps ?? {})}
        // T2 drop target: while an unassigned-group row is dragged, this
        // header accepts it as a `session.assignTask` (the row's own list
        // drag controller is untouched by the cross-list gesture).
        onDragOver={assignDragActive
          ? event => { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; }
          : dragProps?.onDragOver}
        onDrop={assignDragActive
          ? event => { event.preventDefault(); onAssignDrop(); }
          : dragProps?.onDrop}
      >
        {/* Mockup task row: a "T" badge, the name over "Task · 2 chats",
            and the task's state from its chats. */}
        <span className="ri-agent task-badge" aria-hidden="true">T</span>
        <div className="ri-body">
          <div className="ri-row1">
            {renaming ? (
              <TaskRenameInput task={task} onDone={onRenameDone} />
            ) : (
              <span className="ri-title task-group-name">{task.name}</span>
            )}
            {onTogglePin && task.pinned_at && (
              <span
                className="ri-pin-badge"
                title={t('coding.sidebar.section.pinned')}
                aria-label={t('coding.sidebar.section.pinned')}
                data-testid={`task-pinned-${task.id}`}
              >
                <Pin size={ICON_SIZE_SMALL} aria-hidden />
              </span>
            )}
          </div>
          <div className="ri-sub">
            {t('chats.task')} · <span className={`ri-wtog${isCollapsed ? '' : ' open'}`}>
              {t(rows.length === 1 ? 'chats.task.chats.one' : 'chats.task.chats.many').replace('{n}', String(rows.length))}
              {rows.length > 0 && <ChevronDown size={12} aria-hidden />}
            </span>
          </div>
        </div>
        <div className="ri-meta">
          {deleting
            ? <span className="ri-age" data-testid={`task-deleting-${task.id}`}>{t('tasks.deleting')}</span>
            : taskState && <span className={`ri-state ${taskState.tone}`}>{taskState.label}</span>}
        </div>
        {/* 2026-08-04: the needs attention count badge was removed from task
            headers — attention is conveyed per subtask row (StatusIcon),
            not rolled up onto the task title. */}
        {!deleting && (
        <span className="ri-acts task-acts">
          <TaskMenu
            task={task}
            anchorClass="sb-act"
            completedSessionsHidden={completedSessionsHidden}
            onToggleCompletedSessions={onToggleCompletedSessions}
            onRename={taskActions.rename(task)}
            onToggleDone={taskActions.toggleDone(task)}
            onDelete={taskActions.remove(task)}
            {...(onTogglePin ? { onTogglePin } : {})}
          />
          {!closed && (
            <button
              type="button"
              className="sb-act"
              data-testid={`task-new-session-${task.id}`}
              aria-label={t('tasks.menu.newSession')}
              title={t('tasks.menu.newSession')}
              onClick={e => { e.stopPropagation(); onNewSession(task.id); }}
            >
              <Plus size={ICON_SIZE_SMALL} aria-hidden />
            </button>
          )}
        </span>
        )}
      </div>
      {!isCollapsed && visibleRows.map(st => {
        // Compose the reorder drag with the cross-list assign drag: the row
        // starts both; same-list drops reorder (subDnd), a drop on another
        // task's header or the Untasked section header assigns.
        const reorderDrag = st.completed_at == null && !byActivity
          ? subDnd.rowProps(st.id)
          : null;
        // Ordered by activity there is no order to change: the row only
        // drags to another task or out of this one.
        const assignOnly: { props: RowDragProps; className: string } | undefined = byActivity && st.completed_at == null
          ? {
              className: assignDrag?.id === st.id ? ' dnd-dragging' : '',
              props: {
                draggable: true,
                onDragStart: event => {
                  if ((event.target as HTMLElement).closest('button, input, textarea, a, [contenteditable]')) {
                    event.preventDefault();
                    return;
                  }
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', st.id);
                  onAssignDragStart(st.id, st.task_id ?? null);
                },
                onDragOver: () => undefined,
                onDrop: () => undefined,
                onDragEnd: () => onAssignDragEnd(),
              },
            }
          : undefined;
        return (
        <SubtaskRow
          key={st.id}
          subtask={st}
          active={(mode === 'tasks' || mode === 'sessions') && st.id === activeSubtaskId}
          workspaceName={st.workspace_id != null ? wsById.get(st.workspace_id)?.name : undefined}
          delegatedCaller={delegatedCallers.has(st.id)}
          onSelect={() => onSelectSubtask(task.id, st.id)}
          {...(onPinSession ? { onPin: (pinned: boolean) => onPinSession(st.id, pinned) } : {})}
          awaitingReply={awaitingReply?.has(st.id) ?? false}
          drag={assignOnly ?? (reorderDrag
            ? {
                className: subDnd.rowClass(st.id),
                props: {
                  ...reorderDrag,
                  onDragStart: event => {
                    reorderDrag.onDragStart(event);
                    if (!event.defaultPrevented) onAssignDragStart(st.id, task.id);
                  },
                  onDragEnd: event => {
                    reorderDrag.onDragEnd(event);
                    onAssignDragEnd();
                  },
                },
              }
            : undefined)}
        />
        );
      })}
      {!isCollapsed && completedCount > completedShown && (
        <button
          type="button"
          className="sb-showmore"
          data-testid={`sb-showmore-completed-${task.id}`}
          onClick={event => {
            event.stopPropagation();
            setCompletedShown(n => n + GROUP_SHOW_MORE_STEP);
          }}
        >
          {t('coding.sidebar.showMore').replace('{n}', String(completedCount - completedShown))}
        </button>
      )}
    </div>
  );
}

const COMPLETED_HIDDEN_KEY = 'gian.tasks.completed-hidden';

function loadCompletedHidden(): Set<string> {
  try {
    const raw = localStorage.getItem(COMPLETED_HIDDEN_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch { return new Set(); }
}

/**
 * A Task in Messages (owner 2026-12-06): one row in All's Tasks view, the
 * chats the list gives it folded under it by latest activity. The row
 * toggles the fold; its ⋯ menu (with Pin) and "+" work as in the Tasks
 * rail. A chat dragged onto an open Task's row joins it; a task chat
 * dragged onto another task's row moves there, and onto "No task" leaves
 * its task.
 */
export function MessagesTaskGroup({
  task,
  chats,
  sessions,
  mode,
  activeSessionId,
  open,
  onToggle,
  revealSessionId,
  wsById,
  delegatedCallers,
  awaitingReply,
  onSelectSubtask,
  onNewSession,
  onPinSession,
}: {
  task: Task;
  /** The chats listed under it (a pinned chat is listed with the pinned
   *  rows instead). */
  chats: Session[];
  /** The listed conversations (archived ones left out). */
  sessions: Session[];
  mode: Mode;
  activeSessionId: string | null;
  open: boolean;
  onToggle: () => void;
  revealSessionId?: string | null;
  wsById: Map<string, Workspace>;
  delegatedCallers: Set<string>;
  awaitingReply?: ReadonlySet<string>;
  onSelectSubtask: (taskId: string, sessionId: string) => void;
  onNewSession: (taskId: string) => void;
  onPinSession?: (sessionId: string, pinned: boolean) => void;
}) {
  const dispatch = useOperationDispatch();
  const assignDrag = useAssignDrag();
  const [renaming, setRenaming] = useState(false);
  const [completedHidden, setCompletedHidden] = useState(() => loadCompletedHidden().has(task.id));
  const taskActions = useTaskActions(sessions, () => setRenaming(true));
  const deleting = useOperationPending(taskEntityKey(task.id), 'task.delete');
  return (
    <OpenTaskGroup
      task={task}
      sessions={sessions}
      mode={mode}
      activeSubtaskId={activeSessionId}
      isCollapsed={!open}
      completedSessionsHidden={completedHidden}
      revealSessionId={revealSessionId}
      renaming={renaming}
      deleting={deleting}
      wsById={wsById}
      delegatedCallers={delegatedCallers}
      onToggleCollapsed={onToggle}
      onToggleCompletedSessions={() => {
        const next = loadCompletedHidden();
        if (completedHidden) next.delete(task.id); else next.add(task.id);
        try { localStorage.setItem(COMPLETED_HIDDEN_KEY, JSON.stringify([...next])); } catch { /* ignore */ }
        setCompletedHidden(!completedHidden);
      }}
      onRenameDone={() => setRenaming(false)}
      onSelectSubtask={onSelectSubtask}
      onNewSession={onNewSession}
      taskActions={taskActions}
      assignDragActive={assignDrag !== null && assignDrag.taskId !== task.id && task.status === 'open'}
      onAssignDragStart={(sessionId, taskId) => setAssignDrag({ id: sessionId, taskId })}
      onAssignDragEnd={() => setAssignDrag(null)}
      onAssignDrop={() => {
        if (assignDrag) dispatch('session.assignTask', { sessionId: assignDrag.id, taskId: task.id });
        setAssignDrag(null);
      }}
      byActivity
      chats={chats}
      {...(onPinSession ? { onPinSession } : {})}
      onTogglePin={() => dispatch('task.pin', { taskId: task.id, pinned: !task.pinned_at })}
      {...(awaitingReply ? { awaitingReply } : {})}
    />
  );
}

/**
 * A completed Task in the Done section (2026-08-03 redesign): same visual
 * language as an open task group header — list-checks icon + struck, greyed
 * name — but NOT selectable (no subtasks) and without the "+" action. The
 * hover "⋯" menu carries rename / reopen / delete.
 */
function DoneTaskRow({ task, needsAttention, renaming, deleting, onRenameDone, menu }: {
  task: Task;
  /** A done Task still surfaces the rollup dot when a child subtask is
   *  needs attention, so active/unread subtasks aren't lost in the collapsed Done
   *  section. */
  needsAttention: boolean;
  renaming: boolean;
  /** Delete in flight (pending operation) — the row stays visible with a
   *  pending affordance until `task:deleted` lands (proposal §5). */
  deleting: boolean;
  onRenameDone: () => void;
  menu: React.ReactNode;
}) {
  const t = useT();
  return (
    <div className="sb-group task-group done-task-group">
      <span className="sb-group-ico"><ListChecks size={ICON_SIZE_SMALL} aria-hidden /></span>
      {renaming ? (
        <TaskRenameInput task={task} onDone={onRenameDone} />
      ) : (
        <span className="task-group-name">{task.name}</span>
      )}
      {needsAttention && (
        <span className="task-attn-dot" title={t('tasks.needsAttention')} aria-label={t('tasks.needsAttention')} />
      )}
      {deleting ? (
        <span className="ri-age" data-testid={`task-deleting-${task.id}`}>{t('tasks.deleting')}</span>
      ) : (
        <span className="sb-group-acts">{menu}</span>
      )}
    </div>
  );
}

/**
 * Subtask row (spec 2026-06-28 §B/§D). Renders as a plain `.session-row` —
 * identical to a Sessions session row by construction (no indent, no guide
 * line, same padding/weight/active styling from components.css). Completion
 * (`completed_at`) is a USER flag, separate from turn `status`; a completed
 * subtask renders struck-through + greyed in place (`.subtask-done`) and
 * sinks to the bottom of its task. Hover actions mirror the Sessions rail:
 * pin (open subtasks only — floats the row to the top of its task) and a
 * complete/reopen toggle (REST /complete · /reopen — the same endpoints the
 * breadcrumb session menu uses). The shared `StatusIcon` (right) shows turn
 * state with merged unread/"needs attention".
 */
function SubtaskRow({
  subtask,
  active,
  workspaceName,
  delegatedCaller,
  onSelect,
  onPin,
  awaitingReply = false,
  drag,
}: {
  subtask: Session;
  active: boolean;
  /** T3 hover-card context (2026-09-06). */
  workspaceName?: string;
  /** This subtask CREATED a child conversation via the Gian MCP
   *  session.create tool (compass badge, same as the Repos rail). */
  delegatedCaller?: boolean;
  onSelect: () => void;
  /** Messages (owner 2026-12-06): the row's menu pins the chat (a pinned
   *  chat is then listed with the pinned rows, not here). */
  onPin?: (pinned: boolean) => void;
  /** A Worker that finished by asking something: it waits for a reply. */
  awaitingReply?: boolean;
  /** Drag-reorder wiring (OpenTaskGroup's controller); absent for completed
   *  rows, which sit outside the draggable range. */
  drag?: { props: RowDragProps; className: string };
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const done = subtask.completed_at != null;
  const running = subtask.status === 'running';
  // Pending complete/reopen run (Phase 3a): disables the toggle and blocks
  // duplicate submission while the REST call is in flight.
  const updating = useOperationPending(
    sessionEntityKey(subtask.id),
    done ? 'task.reopenSubtask' : 'task.completeSubtask',
  );
  // Complete/reopen routes through the operation layer (Phase 3a): the
  // pending run correlates the REST result; canonical state converges via
  // the session:updated broadcast plus the definition's direct canonical
  // patch (operations/task.ts). A running subtask cannot be completed.
  const menu = useChatRowMenu(subtask, {
    ...(onPin ? { pinned: subtask.pinned_at != null, onPin } : {}),
    // Only a Task's own chat completes (a bot's earlier chat under its
    // Task is in no Task).
    ...(running || subtask.type !== 'subtask' ? {} : {
      complete: {
        done,
        disabled: updating,
        onToggle: () => dispatch(done ? 'task.reopenSubtask' : 'task.completeSubtask', { sessionId: subtask.id }),
      },
    }),
  });
  return (
    <div
      className={`rail-item session-row child${done ? ' subtask-done' : ''}${active ? ' active' : ''}${running ? ' is-running' : ''}${subtask.unread === 1 && !active ? ' unread' : ''}${drag?.className ?? ''}`}
      role="button"
      tabIndex={0}
      data-testid={`session-row-${subtask.id}`}
      title={subtask.name || (workspaceName ?? undefined)}
      onClick={onSelect}
      onDoubleClick={menu.onDoubleClick}
      onContextMenu={menu.onContextMenu}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(); }
      }}
      {...(drag?.props ?? {})}
    >
      <span
        className="ri-agent"
        title={subtask.agent_name || subtask.executor}
        aria-label={subtask.agent_name || subtask.executor}
        data-testid={`session-agent-${subtask.id}`}
      >
        <AgentLogo
          proxy={(subtask.proxy_plugin_id ?? subtask.executor) as ProductExecutor | null}
          fallback={subtask.agent_name || subtask.executor}
          size={20}
        />
      </span>
      <div className="ri-body">
        <div className="ri-row1">
          <span className="ri-title">{subtask.name || t('coding.session.untitled')}</span>
          {/* Delegation glyph: this subtask CREATED a child conversation via
              the Gian MCP session.create tool — the badge marks the caller,
              after the title like the Repos rows' markers. */}
          {delegatedCaller && (
            <span
              className="ri-delegate-badge"
              title={t('coding.session.delegatedCaller')}
              aria-label={t('coding.session.delegatedCaller')}
              data-testid={`session-delegated-${subtask.id}`}
            >
              <Compass size={ICON_SIZE_SMALL} aria-hidden />
            </span>
          )}
        </div>
        <div className="ri-sub">{sessionRowSubtitle(subtask, workspaceName)}</div>
      </div>
      <div className="ri-meta">
        {done
          ? <span className="ri-state done">{t('chats.state.done')}</span>
          : (() => {
            const state = awaitingReply && !running && subtask.status !== 'pending'
              ? { label: t('chatStatus.worker.awaiting-reply'), tone: 'need' as const }
              : sessionRowState(subtask, active, t);
            return state && <span className={`ri-state ${state.tone}`} data-testid={`session-state-${subtask.id}`}>{state.label}</span>;
          })()}
      </div>
    </div>
  );
}

function TaskDetail({
  task,
  subtask,
  subtaskMain,
  emptyMain,
}: {
  task: Task | null;
  subtask: Session | null;
  subtaskMain: React.ReactNode;
  emptyMain?: React.ReactNode;
}) {
  const t = useT();

  // App owns the selected surface. An archived deep link deliberately has
  // no active rail row, but its read-only SessionSurface must still render.
  if (subtaskMain) return <>{subtaskMain}</>;

  if (!task) {
    return emptyMain ? (
      <main className="main tasks-detail-empty has-guide">{emptyMain}</main>
    ) : (
      <main className="main tasks-detail-empty">
        <p>{t('tasks.detail.empty')}</p>
        <button className="gs-link gs-show" type="button" onClick={showGettingStarted}>
          {t('gettingStarted.show')}
        </button>
      </main>
    );
  }

  // Keep a lightweight placeholder while App catches up to a rail selection.
  if (subtask) {
    return (
      <main className="main tasks-main">
        <div className="main-head">
          <div className="main-head-l">
            <span className="manager-task-name">{subtask.name || t('coding.session.untitled')}</span>
          </div>
        </div>
        <div className="main-scroll" />
      </main>
    );
  }

  // Only a task is selected → a simple placeholder: the task name plus a hint
  // to pick or create a session (same visual language as the empty state).
  return (
    <main className="main tasks-detail-empty">
      <p className="tasks-detail-task-name">{task.name || t('tasks.untitled')}</p>
      <p>{t('tasks.detail.pickSession')}</p>
    </main>
  );
}
