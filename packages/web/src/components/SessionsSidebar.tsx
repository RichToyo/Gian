import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import {
  AlarmClock,
  Bot as BotIcon,
  Check,
  ChevronDown,
  Compass,
  Ellipsis,
  Folder,
  FolderOpen,
  FolderPlus,
  GlobeCode,
  GlobeX,
  ListPlus,
  Pin,
  SquarePen,
  Timer,
} from 'lucide-react';
import type { ProductExecutor, Session, Task, Workspace } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { AgentLogo } from './AgentLogo.js';
import type { Mode } from './Topbar.js';
import { GROUP_INITIAL_SHOWN, GROUP_SHOW_MORE_STEP, SidebarSection } from './SidebarChrome.js';
import {
  useOperationDispatchOptional,
  useSessionOperationPending,
} from '../operations/use-operations.js';
import { delegatedCallerIds } from '../session-routing.js';
import { setAssignDrag, useAssignDrag } from '../presentation/assign-drag.js';
import type { RowDragProps } from '../dnd-reorder.js';
import { relTime } from '../views/session-list-status.js';
import { usePendingApprovalFor, type PendingApprovalRecord } from '../controllers/pending-approvals.js';
import type { ApprovalDecision } from '@gian/shared';
import { useScheduledSessionIds } from '../controllers/use-schedules.js';
import { NewAssistantDialog } from '../assistants/AssistantDialogs.js';
import { BotAvatar } from './AssistantAvatar.js';
import { ensureBotConversation, type BotView } from '../bots/bots-client.js';
import { putBot, refreshBots, useBotAgentName, useBotDetails, useBotHistory, useBots, useBotsAvailable } from '../bots/bots-store.js';
import { awaitingReplyIds, botAsJob } from './ChatStatus.js';
import { useRemoteEnvironmentConnected } from '../controllers/use-remote-environments.js';
import '../styles/chat-list.css';
import { SideHead } from './shell/SideHead.js';
import { useChatRowMenu } from './chat-row-menu.js';
import { useAnchoredMenu } from './ContextMenu.js';
// Registers approval.resolve for the Needs-you row's Allow / Deny.
import '../operations/approval.js';
// Registers session.setLater for the Later row's "Done with it".
import '../operations/session.js';
import {
  consumeSessionReveal,
  notifyRevealRowReady,
  peekSessionReveal,
  scrollRowIntoContainerView,
  subscribeRevealRowReady,
  subscribeSessionReveal,
} from '../presentation/session-reveal.js';
import {
  ALL_VIEWS,
  MESSAGES_FILTERS,
  buildInbox,
  filterRows,
  formatRemindAt,
  groupTone,
  groupUnread,
  isListed,
  loadMessagesFilter,
  loadMessagesView,
  locateInAll,
  messagesCounts,
  saveMessagesFilter,
  saveMessagesView,
  sessionPlace,
  type AllEntry,
  type AllGroup,
  type AllGroupId,
  type AllView,
  type GroupTone,
  type MessagesFilter,
} from '../presentation/messages-inbox.js';
import { MessagesTaskGroup, NewTaskForm } from '../views/TasksView.js';

/** Which repos and Tasks are unfolded in All (`repo:<id>` / `task:<id>`),
 *  and whether the Tasks view's Done group is (`group:done`). Folded by
 *  default: each is one row until opened. */
const MESSAGES_OPEN_KEY = 'gian.messages.open';
const DONE_OPEN = 'group:done';
/** Which of All's headed groups are collapsed (Bots, No task). Open by
 *  default. */
const MESSAGES_SECTIONS_KEY = 'gian.messages.sections.collapsed';
/** A list of rows in All shows 50, then Show more adds 50; No task and
 *  Done, like a repo's or a Task's chats, show 5 and add 10. */
const SECTION_INITIAL_SHOWN = 50;
const SECTION_SHOW_MORE_STEP = 50;

/** A bot's status word in the list: paused, needs you, running, else its
 *  conversation's own state (Failed, or Done until read); never "Idle". */
function botRowState(bot: BotView, chat: Session | undefined, active: boolean, t: (key: string) => string): RowState | null {
  if (bot.pausedAt || bot.activity === 'paused') return { label: t('bot.state.paused'), tone: 'idle' };
  if (bot.activity === 'needs_you' || chat?.status === 'pending') return { label: t('chats.state.needsYou'), tone: 'need' };
  if (bot.activity === 'working' || chat?.status === 'running') return { label: t('chats.state.running'), tone: 'work' };
  return chat ? sessionRowState(chat, active, t) : null;
}

function loadKeys(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key);
    return new Set<string>(raw ? JSON.parse(raw) : []);
  } catch { return new Set(); }
}

function saveKeys(key: string, keys: Set<string>): void {
  try { localStorage.setItem(key, JSON.stringify([...keys])); } catch { /* not essential */ }
}

/** The groups with a header of their own (it folds them). */
const GROUP_LABEL: Partial<Record<AllGroupId, string>> = {
  bots: 'messages.section.bots',
  notask: 'messages.group.noTask',
  done: 'messages.group.done',
};

const GROUP_CAP: Record<AllGroupId, { initial: number; step: number }> = {
  bots: { initial: SECTION_INITIAL_SHOWN, step: SECTION_SHOW_MORE_STEP },
  pinned: { initial: SECTION_INITIAL_SHOWN, step: SECTION_SHOW_MORE_STEP },
  repos: { initial: SECTION_INITIAL_SHOWN, step: SECTION_SHOW_MORE_STEP },
  open: { initial: SECTION_INITIAL_SHOWN, step: SECTION_SHOW_MORE_STEP },
  notask: { initial: GROUP_INITIAL_SHOWN, step: GROUP_SHOW_MORE_STEP },
  done: { initial: GROUP_INITIAL_SHOWN, step: GROUP_SHOW_MORE_STEP },
};

const INITIAL_SHOWN = Object.fromEntries(
  Object.entries(GROUP_CAP).map(([id, cap]) => [id, cap.initial]),
) as Record<AllGroupId, number>;

const VIEW_LABEL: Record<AllView, string> = {
  repos: 'messages.view.repos',
  tasks: 'messages.view.tasks',
};

const VIEW_EMPTY_LABEL: Record<AllView, string> = {
  repos: 'messages.view.empty.repos',
  tasks: 'messages.view.empty.tasks',
};

const TONE_LABEL: Record<GroupTone, string> = {
  need: 'chats.state.needsYou',
  work: 'chats.state.running',
  fail: 'chats.state.failed',
  done: 'chats.state.done',
};

const FILTER_LABEL: Record<MessagesFilter, string> = {
  all: 'messages.filter.all',
  unread: 'messages.filter.unread',
  later: 'messages.filter.later',
  needs: 'messages.filter.needs',
};

const EMPTY_LABEL: Record<MessagesFilter, string> = {
  all: 'messages.empty.all',
  unread: 'messages.empty.unread',
  later: 'messages.empty.later',
  needs: 'messages.empty.needs',
};

/**
 * Messages (owner 2026-12-05): an IM inbox. A filter row under the header
 * (All · Unread · Later · Needs you) picks what the list shows; the choice
 * is kept on this device. All (owner 2026-12-06) lists Bots — one row per
 * bot, pinned ones first — then one area with a Repos | Tasks switch that
 * groups the same chats by repo or by Task (the choice kept on this
 * device). Each view leads with its pinned rows; the Tasks view then lists
 * open Tasks, chats in no Task and the finished Tasks (folded). The other
 * filters are flat lists of conversations; each row says where it lives
 * (Agent · repo or task · branch).
 */
export function SessionsSidebar({
  mode,
  workspaces,
  sessions,
  tasks = [],
  activeSessionId,
  onPinSession,
  onArchiveSession,
  onSelect,
  onSelectSubtask,
  onNewChat,
  onNewChatInTask,
  onNewWorkspace,
}: {
  mode: Mode;
  workspaces: Workspace[];
  sessions: Session[];
  /** Tasks: a Task is one row with its chats under it. */
  tasks?: Task[];
  activeSessionId: string | null;
  onPinSession: (sessionId: string, pinned: boolean) => void;
  onArchiveSession: (sessionId: string) => void;
  onSelect: (id: string) => void;
  /** A Task's chat opens as the task's conversation. */
  onSelectSubtask?: (taskId: string, sessionId: string) => void;
  /** The header's new-chat button. */
  onNewChat?: () => void;
  /** A Task row's "+": a new chat in that task. */
  onNewChatInTask?: (taskId: string) => void;
  /** The header menu's "New repo…". */
  onNewWorkspace?: () => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatchOptional();
  const assignDrag = useAssignDrag();
  const openMenu = useAnchoredMenu();
  const bots = useBots() ?? [];
  const botsAvailable = useBotsAvailable();
  const botHistory = useBotHistory();
  const [newBot, setNewBot] = useState(false);
  const [creatingTask, setCreatingTask] = useState(false);

  // ── Filter and view ──────────────────────────────────────────────────
  const [filter, setFilter] = useState<MessagesFilter>(loadMessagesFilter);
  const [view, setView] = useState<AllView>(loadMessagesView);
  // Unread keeps a row it showed after the row was read (opening it marks
  // it read), until the owner picks another filter or leaves Messages.
  const keptUnread = useRef<Set<string>>(new Set());
  const [shown, setShown] = useState<Record<AllGroupId, number>>(INITIAL_SHOWN);
  const showAtLeast = (group: AllGroupId, count: number) => {
    setShown(prev => (prev[group] >= count ? prev : { ...prev, [group]: count }));
  };
  const chooseFilter = (next: MessagesFilter) => {
    keptUnread.current = new Set();
    setFilter(next);
    saveMessagesFilter(next);
  };
  const chooseView = (next: AllView) => {
    setView(next);
    saveMessagesView(next);
  };

  // ── Folds (kept on this device) ──────────────────────────────────────
  const [openKeys, setOpenKeys] = useState<Set<string>>(() => loadKeys(MESSAGES_OPEN_KEY));
  const setOpen = (key: string, open: boolean) => {
    setOpenKeys(prev => {
      if (prev.has(key) === open) return prev;
      const next = new Set(prev);
      if (open) next.add(key); else next.delete(key);
      saveKeys(MESSAGES_OPEN_KEY, next);
      return next;
    });
  };
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(() => loadKeys(MESSAGES_SECTIONS_KEY));
  /** Done is folded until opened; Bots and No task are open until folded.
   *  The other groups have no header and never fold. */
  const isCollapsed = (group: AllGroupId) => (group === 'done' ? !openKeys.has(DONE_OPEN) : collapsedSections.has(group));
  const setGroupCollapsed = (group: AllGroupId, collapsed: boolean) => {
    if (group === 'done') {
      setOpen(DONE_OPEN, !collapsed);
      return;
    }
    if (!GROUP_LABEL[group]) return;
    setCollapsedSections(prev => {
      if (prev.has(group) === collapsed) return prev;
      const next = new Set(prev);
      if (collapsed) next.add(group); else next.delete(group);
      saveKeys(MESSAGES_SECTIONS_KEY, next);
      return next;
    });
  };

  // A new Task is a row of the Tasks view, so starting one goes there.
  const startTask = () => {
    chooseFilter('all');
    chooseView('tasks');
    setCreatingTask(true);
  };
  const startTaskRef = useRef(startTask);
  startTaskRef.current = startTask;
  useEffect(() => {
    const open = () => startTaskRef.current();
    window.addEventListener('gian:new-task', open);
    return () => window.removeEventListener('gian:new-task', open);
  }, []);

  const wsById = useMemo(() => new Map(workspaces.map(w => [w.id, w])), [workspaces]);
  const listed = useMemo(() => sessions.filter(isListed), [sessions]);
  const inbox = useMemo(
    () => buildInbox({ sessions: listed, bots, botHistory, tasks, workspaces }),
    [listed, bots, botHistory, tasks, workspaces],
  );
  const counts = useMemo(() => messagesCounts(listed, bots), [listed, bots]);
  // Delegation callers (2026-10-12): the compass badge marks the session that
  // CREATED a child via the Gian MCP session.create tool.
  const delegatedCallers = useMemo(() => delegatedCallerIds(sessions), [sessions]);
  const rows = filter === 'all' ? [] : filterRows(filter, listed, bots, keptUnread.current);
  useEffect(() => {
    if (filter !== 'unread') return;
    for (const row of rows) keptUnread.current.add(row.id);
  });

  // A Worker that finished by asking something waits for a reply: its row
  // says so (read from its bot's detail only while there is one).
  const awaitingBotIds = bots.filter(bot => (bot.workersAwaitingReply ?? 0) > 0).map(bot => bot.id);
  const botDetails = useBotDetails(awaitingBotIds);
  const awaitingKey = awaitingBotIds.join(',');
  const awaitingReply = useMemo(() => {
    const ids = new Set<string>();
    for (const botId of awaitingKey ? awaitingKey.split(',') : []) {
      const detail = botDetails[botId];
      if (!detail) continue;
      const assignments = awaitingReplyIds(botAsJob(detail));
      for (const worker of detail.workers) if (assignments.has(worker.id)) ids.add(worker.sessionId);
    }
    return ids;
  }, [botDetails, awaitingKey]);

  // A bot's own status moves with its conversation: re-read the list when
  // one starts or ends a turn.
  const byId = useMemo(() => new Map(listed.map(session => [session.id, session])), [listed]);
  const botChatStatus = bots.map(bot => `${bot.id}:${bot.sessionId ? byId.get(bot.sessionId)?.status ?? '' : ''}`).join(',');
  const lastBotChatStatus = useRef(botChatStatus);
  useEffect(() => {
    if (lastBotChatStatus.current === botChatStatus) return;
    lastBotChatStatus.current = botChatStatus;
    void refreshBots();
  }, [botChatStatus]);

  const workspaceName = (id: string) => wsById.get(id)?.name;
  const placeOf = (session: Session) => sessionPlace(session, { botOf: inbox.botOf, taskOf: inbox.taskOf, workspaceName });
  /** Under its repo a row names its bot or Task, not the repo again. */
  const placeInRepo = (session: Session) => sessionPlace(session, { botOf: inbox.botOf, taskOf: inbox.taskOf });
  const listActiveId = mode === 'tasks' || mode === 'sessions' ? activeSessionId : null;

  function rowHandlers(s: Session) {
    return {
      active: s.id === listActiveId,
      workspaceName: s.workspace_id != null ? wsById.get(s.workspace_id)?.name : undefined,
      delegatedCaller: delegatedCallers.has(s.id),
      onSelect: () => {
        const task = inbox.taskOf.get(s.id);
        if (task && task.id === s.task_id && onSelectSubtask) onSelectSubtask(task.id, s.id);
        else onSelect(s.id);
      },
      onPin: (pinned: boolean) => onPinSession(s.id, pinned),
      onArchive: () => onArchiveSession(s.id),
    };
  }

  /** In the Tasks view a chat drags onto a Task's row to join it, and a
   *  Task's chat onto "No task" to leave it. */
  function assignDragFor(s: Session): { props: RowDragProps; className: string } {
    return {
      className: assignDrag?.id === s.id ? ' dnd-dragging' : '',
      props: {
        draggable: true,
        onDragStart: event => {
          if ((event.target as HTMLElement).closest('button, input, textarea, a, [contenteditable]')) {
            event.preventDefault();
            return;
          }
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', s.id);
          setAssignDrag({ id: s.id, taskId: s.task_id ?? null });
        },
        onDragOver: () => undefined,
        onDrop: () => undefined,
        onDragEnd: () => setAssignDrag(null),
      },
    };
  }

  // A task's chat dragged out of its task: the "No task" header takes it
  // out (it then lists under No task).
  const draggingTaskChat = filter === 'all' && view === 'tasks' && assignDrag?.taskId != null ? assignDrag : null;
  const dropOutOfTask = {
    onDragOver: (event: React.DragEvent<HTMLElement>) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    },
    onDrop: (event: React.DragEvent<HTMLElement>) => {
      event.preventDefault();
      if (draggingTaskChat) dispatch?.('session.assignTask', { sessionId: draggingTaskChat.id, taskId: null });
      setAssignDrag(null);
    },
  };

  /** One conversation as a flat row (Unread, Later, Needs you), a pinned
   *  or task-less chat in All, or a chat folded under its repo. */
  function renderChatRow(s: Session, options: { drag?: boolean; inRepo?: boolean } = {}) {
    const bot = inbox.botOf.get(s.id);
    const ownChat = bot?.sessionId === s.id ? bot : undefined;
    const handlers = rowHandlers(s);
    const awaiting = awaitingReply.has(s.id) && s.status !== 'running' && s.status !== 'pending';
    return (
      <SessionRow
        key={s.id}
        session={s}
        place={options.inRepo ? placeInRepo(s) : placeOf(s)}
        child={options.inRepo === true}
        needsYou={filter === 'needs'}
        later={filter === 'later'}
        {...(options.drag && (s.type === 'coding' || s.type === 'subtask') ? { drag: assignDragFor(s) } : {})}
        {...(awaiting ? { state: { label: t('chatStatus.worker.awaiting-reply'), tone: 'need' as const } } : {})}
        {...handlers}
        {...(ownChat ? {
          avatar: <BotAvatar bot={ownChat} size={20} />,
          state: botRowState(ownChat, s, handlers.active, t),
          // A bot starts its Workers; that is no delegation to point out.
          delegatedCaller: false,
          ...(filter === 'needs' && s.status !== 'pending' && ownChat.openAsks > 0
            ? { subtitle: `${s.agent_name || s.executor} · ${t(ownChat.openAsks === 1 ? 'bot.asks.one' : 'bot.asks.many').replace('{n}', String(ownChat.openAsks))}` }
            : {}),
        } : {})}
      />
    );
  }

  function renderEntry(entry: AllEntry) {
    if (entry.kind === 'chat') return renderChatRow(entry.session, { drag: view === 'tasks' });
    if (entry.kind === 'bot') {
      return <BotRow key={entry.key} bot={entry.bot} chat={entry.chat} rowHandlers={rowHandlers} />;
    }
    if (entry.kind === 'repo') {
      return (
        <RepoRow
          key={entry.key}
          repo={entry.workspace}
          chats={entry.chats}
          activity={entry.activity}
          activeId={listActiveId}
          open={openKeys.has(entry.key)}
          onToggle={() => setOpen(entry.key, !openKeys.has(entry.key))}
          revealSessionId={revealSessionId}
          renderChat={chat => renderChatRow(chat, { inRepo: true })}
        />
      );
    }
    return (
      <MessagesTaskGroup
        key={entry.key}
        task={entry.task}
        chats={entry.chats}
        sessions={listed}
        mode={mode}
        activeSessionId={activeSessionId}
        open={openKeys.has(entry.key)}
        onToggle={() => setOpen(entry.key, !openKeys.has(entry.key))}
        revealSessionId={revealSessionId}
        wsById={wsById}
        delegatedCallers={delegatedCallers}
        awaitingReply={awaitingReply}
        onSelectSubtask={(taskId, sessionId) => (onSelectSubtask ? onSelectSubtask(taskId, sessionId) : onSelect(sessionId))}
        onNewSession={taskId => onNewChatInTask?.(taskId)}
        onPinSession={onPinSession}
      />
    );
  }

  // ── Explicit-navigation reveal (Issue #53/#168) ─────────────────────────
  // A search/notification/row selection opens the conversation in the main
  // pane; the list also shows its row: open its group, unfold its repo or
  // Task, raise the caps, scroll it into view. Only a pending bus intent,
  // or the open chat changing (below), runs this — a WS refresh never
  // steals the owner's scroll or reopens a fold. A row the current filter
  // or view does not list is left alone: both are the owner's choice.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pendingRevealScrollRef = useRef<{ sessionId: string; nonce: number } | null>(null);
  const [revealTick, setRevealTick] = useState(0);
  const [revealRowReadyTick, setRevealRowReadyTick] = useState(0);
  const [revealSessionId, setRevealSessionId] = useState<string | null>(null);
  useEffect(() => subscribeSessionReveal(() => setRevealTick(tick => tick + 1)), []);
  useEffect(() => subscribeRevealRowReady(() => setRevealRowReadyTick(tick => tick + 1)), []);

  /** Lets a conversation's row render: in All's current view, open its
   *  group, unfold its repo or Task and raise the group's cap (a fold's own
   *  cap rises from `revealSessionId`). Only that row's group and fold
   *  change; the view never switches. 'wait' while its Task is still
   *  loading; 'absent' when the list (filter or view) has no row for it. */
  function showRow(target: Session): 'shown' | 'wait' | 'absent' {
    if (!isListed(target)) return 'absent';
    if (filter !== 'all') return rows.some(row => row.id === target.id) ? 'shown' : 'absent';
    const bot = inbox.botOf.get(target.id);
    const task = inbox.taskOf.get(target.id);
    if (task === undefined && bot === undefined && target.task_id && tasks.length === 0) return 'wait'; // tasks still loading
    const place = locateInAll(inbox, view, target.id);
    if (!place) return 'absent';
    setGroupCollapsed(place.group, false);
    showAtLeast(place.group, place.index + 1);
    if (place.unfold) setOpen(place.unfold, true);
    return 'shown';
  }

  useEffect(() => {
    const request = peekSessionReveal();
    if (!request) return;
    const target = sessions.find(s => s.id === request.sessionId);
    if (!target) return;
    const result = showRow(target);
    if (result === 'wait') return;
    if (result === 'absent') {
      consumeSessionReveal(request.nonce);
      return;
    }
    pendingRevealScrollRef.current = { sessionId: target.id, nonce: request.nonce };
    setRevealSessionId(target.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealTick, sessions, tasks, bots, workspaces, filter, view, shown, collapsedSections]);

  useLayoutEffect(() => {
    const pending = pendingRevealScrollRef.current;
    if (!pending) return;
    const request = peekSessionReveal();
    if (!request || request.nonce !== pending.nonce || request.sessionId !== pending.sessionId) {
      // Superseded or retired before the row rendered — never scroll back.
      pendingRevealScrollRef.current = null;
      setRevealSessionId(null);
      return;
    }
    const container = scrollRef.current;
    if (!container) return;
    const row = container.querySelector(`[data-testid="session-row-${pending.sessionId}"]`);
    if (!(row instanceof HTMLElement)) return;
    scrollRowIntoContainerView(container, row);
    pendingRevealScrollRef.current = null;
    setRevealSessionId(null);
    consumeSessionReveal(request.nonce);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealTick, revealRowReadyTick, sessions, openKeys, shown, collapsedSections, filter, view, revealSessionId]);

  // ── The open chat is never hidden (owner 2026-12-05) ────────────────────
  // However a conversation becomes the open one — a new chat, ⌘K, a
  // notification, a Worker link, a tab — its row shows in the current view:
  // its group opens, its repo or Task unfolds, and the list scrolls to it.
  // This runs when the open chat, the filter or the view changes (or the
  // list mounts), never on a refresh, and touches no other fold, so a fold
  // the owner closes again stays closed.
  const lastActiveRef = useRef<string | null>(null);
  const activeRevealRef = useRef<{ sessionId: string; scroll: boolean } | null>(null);
  useEffect(() => {
    const key = listActiveId ? `${filter}|${view}|${listActiveId}` : null;
    if (key !== lastActiveRef.current) {
      lastActiveRef.current = key;
      activeRevealRef.current = listActiveId ? { sessionId: listActiveId, scroll: false } : null;
    }
    const pending = activeRevealRef.current;
    if (!pending || pending.scroll) return;
    const target = sessions.find(s => s.id === pending.sessionId);
    if (!target) return; // not loaded yet
    const result = showRow(target);
    if (result === 'wait') return;
    if (result === 'absent') {
      activeRevealRef.current = null;
      return;
    }
    pending.scroll = true;
    setRevealSessionId(target.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listActiveId, sessions, tasks, bots, workspaces, filter, view, shown, collapsedSections]);

  useLayoutEffect(() => {
    const pending = activeRevealRef.current;
    if (!pending?.scroll) return;
    const container = scrollRef.current;
    if (!container) return;
    const row = container.querySelector(`[data-testid="session-row-${pending.sessionId}"]`);
    if (!(row instanceof HTMLElement)) return;
    scrollRowIntoContainerView(container, row);
    activeRevealRef.current = null;
    if (!pendingRevealScrollRef.current) setRevealSessionId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealRowReadyTick, sessions, openKeys, shown, collapsedSections, filter, view, revealSessionId, listActiveId]);

  const moreMenu = (anchor: Element) => openMenu(anchor, [
    { id: 'new-task', label: t('messages.newTask'), icon: ListPlus, onSelect: startTask },
    ...(botsAvailable ? [{ id: 'new-bot', label: t('messages.newBot'), icon: BotIcon, onSelect: () => setNewBot(true) }] : []),
    ...(onNewWorkspace ? [{ id: 'new-repo', label: t('messages.newRepo'), icon: FolderPlus, onSelect: onNewWorkspace }] : []),
  ]);

  const countFor: Record<MessagesFilter, number> = {
    all: 0,
    unread: counts.unread,
    later: counts.later,
    needs: counts.needsYou,
  };
  // The view's groups, plus No task while a task's chat is dragged (its
  // drop target).
  const viewGroups: AllGroup[] = inbox.views[view];
  const groups = draggingTaskChat && !viewGroups.some(group => group.id === 'notask')
    ? [...viewGroups.filter(group => group.id !== 'done'), { id: 'notask' as const, entries: [] }, ...viewGroups.filter(group => group.id === 'done')]
    : viewGroups;
  // The switch shows while either view has something (or a new Task is
  // being named).
  const showViews = inbox.views.repos.length > 0 || inbox.views.tasks.length > 0 || creatingTask;
  const empty = filter === 'all' ? inbox.bots.entries.length === 0 && !showViews : rows.length === 0;

  function renderGroup(group: AllGroup) {
    const { id, entries } = group;
    const label = GROUP_LABEL[id];
    const collapsed = label ? isCollapsed(id) : false;
    const cap = shown[id];
    const dropTarget = id === 'notask' && draggingTaskChat !== null;
    return (
      <Fragment key={id}>
        {label && (
          <SidebarSection
            label={t(label)}
            {...(id === 'done' ? { count: entries.length } : {})}
            collapsed={collapsed}
            onToggle={() => setGroupCollapsed(id, !collapsed)}
            testid={`messages-section-${id}`}
            className={dropTarget ? ' dnd-assign-target' : ''}
            {...(dropTarget ? { dropProps: dropOutOfTask } : {})}
          />
        )}
        {!collapsed && entries.slice(0, cap).map(renderEntry)}
        {!collapsed && entries.length > cap && (
          <button
            type="button"
            className="sb-showmore"
            data-testid={`messages-show-more-${id}`}
            onClick={() => showAtLeast(id, cap + GROUP_CAP[id].step)}
          >
            {t('coding.sidebar.showMore').replace('{n}', String(entries.length - cap))}
          </button>
        )}
      </Fragment>
    );
  }

  return (
    <aside className="sidebar messages-list">
      <SideHead title={t('chats.title')} testId="messages-head">
        {onNewChat && (
          <button type="button" className="ib" data-testid="chats-new"
                  title={`${t('chats.new')}  ⌘N`} aria-label={t('chats.new')} onClick={onNewChat}>
            <SquarePen aria-hidden />
          </button>
        )}
        <button type="button" className="ib" data-testid="messages-more"
                title={t('messages.more')} aria-label={t('messages.more')} aria-haspopup="menu"
                onClick={event => moreMenu(event.currentTarget)}>
          <Ellipsis aria-hidden />
        </button>
      </SideHead>
      <div className="msg-filters" role="tablist" aria-label={t('messages.filter.label')} data-testid="messages-filters">
        {MESSAGES_FILTERS.map(id => {
          const count = countFor[id];
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={filter === id}
              className={`msg-filter${filter === id ? ' on' : ''}`}
              data-testid={`messages-filter-${id}`}
              onClick={() => chooseFilter(id)}
            >
              {t(FILTER_LABEL[id])}
              {count > 0 && (
                <span className={`msg-filter-n${id === 'needs' ? ' need' : ''}`} data-testid={`messages-filter-count-${id}`}>
                  {count}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div className="sb-scroll" ref={scrollRef} data-testid="messages-list" data-filter={filter} data-view={view}>
        {filter === 'all' ? (
          <>
            {inbox.bots.entries.length > 0 && renderGroup(inbox.bots)}
            {showViews && (
              <div className="msg-views" role="tablist" aria-label={t('messages.view.label')} data-testid="messages-views">
                {ALL_VIEWS.map(id => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={view === id}
                    className={`msg-view${view === id ? ' on' : ''}`}
                    data-testid={`messages-view-${id}`}
                    onClick={() => chooseView(id)}
                  >
                    {t(VIEW_LABEL[id])}
                  </button>
                ))}
              </div>
            )}
            {view === 'tasks' && creatingTask && (
              <NewTaskForm
                onSubmit={input => { dispatch?.('task.create', { name: input.name }); setCreatingTask(false); }}
                onCancel={() => setCreatingTask(false)}
              />
            )}
            {showViews && groups.map(renderGroup)}
            {showViews && groups.length === 0 && !(view === 'tasks' && creatingTask) && (
              <p className="msg-empty msg-view-empty" data-testid="messages-view-empty">{t(VIEW_EMPTY_LABEL[view])}</p>
            )}
          </>
        ) : rows.map(row => renderChatRow(row))}
        {empty && (
          <p className="msg-empty" data-testid="messages-empty">{t(EMPTY_LABEL[filter])}</p>
        )}
      </div>
      {newBot && (
        <NewAssistantDialog
          onClose={() => setNewBot(false)}
          onCreated={bot => {
            putBot(bot);
            void refreshBots();
            if (bot.sessionId) onSelect(bot.sessionId);
          }}
        />
      )}
    </aside>
  );
}

/** One repo in All's Repos view: a folder badge, the repo's name over
 *  "Repo · N chats ⌄", and on the right the most pressing state of its
 *  chats (the chats' own words only, never "Idle") over its latest
 *  activity. The row folds and unfolds its chats, newest first. */
function RepoRow({ repo, chats, activity, activeId, open, onToggle, revealSessionId, renderChat }: {
  repo: { id: string; name: string };
  chats: Session[];
  activity: string;
  activeId: string | null;
  open: boolean;
  onToggle: () => void;
  revealSessionId: string | null;
  renderChat: (chat: Session) => React.ReactNode;
}) {
  const t = useT();
  const [shown, setShown] = useState(GROUP_INITIAL_SHOWN);
  // A reveal of a chat beyond the cap raises it; the list's scroll pass
  // re-runs on the row-ready signal.
  useEffect(() => {
    if (!revealSessionId) return;
    const index = chats.findIndex(chat => chat.id === revealSessionId);
    if (index >= 0 && index >= shown) {
      setShown(index + 1);
      notifyRevealRowReady();
    }
  }, [revealSessionId, chats, shown]);
  const tone = groupTone(chats, activeId);
  const unread = groupUnread(chats, activeId);
  const FolderIcon = open ? FolderOpen : Folder;
  return (
    <div className={`repo-group${open ? ' open' : ''}`}>
      <div
        className={`rail-item session-row repo-row${open ? ' open' : ''}${unread ? ' unread' : ''}`}
        data-testid={`repo-row-${repo.id}`}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        title={repo.name}
        onClick={onToggle}
        onKeyDown={event => {
          if (event.target !== event.currentTarget) return;
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onToggle(); }
        }}
      >
        <span className="ri-agent repo-badge" aria-hidden="true"><FolderIcon size={13} /></span>
        <div className="ri-body">
          <div className="ri-row1"><span className="ri-title">{repo.name}</span></div>
          <div className="ri-sub" data-testid={`repo-sub-${repo.id}`}>
            {t('chats.repo')} · <span className={`ri-wtog${open ? ' open' : ''}`}>
              {t(chats.length === 1 ? 'chats.task.chats.one' : 'chats.task.chats.many').replace('{n}', String(chats.length))}
              <ChevronDown size={12} aria-hidden />
            </span>
          </div>
        </div>
        <div className="ri-meta">
          {tone && <span className={`ri-state ${tone}`} data-testid={`repo-state-${repo.id}`}>{t(TONE_LABEL[tone])}</span>}
          <span className="ri-age" title={t('coding.session.lastActivity')}>{relTime(activity)}</span>
        </div>
      </div>
      {open && chats.slice(0, shown).map(renderChat)}
      {open && chats.length > shown && (
        <button
          type="button"
          className="sb-showmore child"
          data-testid={`repo-more-${repo.id}`}
          onClick={() => setShown(n => n + GROUP_SHOW_MORE_STEP)}
        >
          {t('coding.sidebar.showMore').replace('{n}', String(chats.length - shown))}
        </button>
      )}
    </div>
  );
}

/** One bot in All's Bots (owner 2026-12-06): avatar, name over its Agent,
 *  its status word; the row opens the bot's one conversation and its menu
 *  pins it. Its Workers and earlier chats are listed with the other chats. */
function BotRow({ bot, chat, rowHandlers }: {
  bot: BotView;
  chat: Session | undefined;
  rowHandlers: (session: Session) => {
    active: boolean;
    workspaceName: string | undefined;
    delegatedCaller: boolean;
    onSelect: () => void;
    onPin: (pinned: boolean) => void;
    onArchive: () => void;
  };
}) {
  const t = useT();
  const agentName = useBotAgentName(bot.agentId) ?? chat?.agent_name ?? chat?.executor ?? '';
  const [creating, setCreating] = useState(false);
  const avatar = <BotAvatar bot={bot} size={20} />;
  if (!chat) {
    // No conversation yet (its Agent was not ready, or no workspace): the
    // row says why and a click asks the Host to try again.
    const retry = async () => {
      if (creating) return;
      setCreating(true);
      try { putBot(await ensureBotConversation(bot.id)); } catch { /* the row keeps the reason */ }
      finally { setCreating(false); void refreshBots(); }
    };
    return (
      <div
        className="rail-item session-row bot-row-pending"
        data-testid={`bot-row-${bot.id}`}
        role="button"
        tabIndex={0}
        title={bot.conversationError ?? t('bot.noConversation')}
        onClick={() => { void retry(); }}
        onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void retry(); } }}
      >
        <span className="ri-agent">{avatar}</span>
        <div className="ri-body">
          <div className="ri-row1"><span className="ri-title">{bot.name}</span></div>
          <div className="ri-sub">{[agentName, bot.conversationError ?? t('bot.noConversation')].filter(Boolean).join(' · ')}</div>
        </div>
        <div className="ri-meta">
          {creating
            ? <span className="spinner" role="status" aria-label={t('bot.creatingConversation')} />
            : <span className="ri-state idle">{t('bot.state.noConversation')}</span>}
        </div>
      </div>
    );
  }
  const handlers = rowHandlers(chat);
  return (
    <div className="bot-group" data-testid={`bot-row-${bot.id}`}>
      <SessionRow
        session={chat}
        avatar={avatar}
        subtitle={agentName}
        state={botRowState(bot, chat, handlers.active, t)}
        {...handlers}
        delegatedCaller={false}
      />
    </div>
  );
}

export interface RowState { label: string; tone: 'work' | 'need' | 'done' | 'fail' | 'idle' }

/** The chat's own state, the same four as its tab's dot (owner 2026-12-05):
 *  Running, Needs you (pending), Failed, and Done while unread. Nothing
 *  else, never "Idle". Reading changes only Done; see `canMarkUnread`. */
export function sessionRowState(session: Session, active: boolean, t: (key: string) => string): RowState | null {
  if (session.status === 'running') return { label: t('chats.state.running'), tone: 'work' };
  if (session.status === 'pending') return { label: t('chats.state.needsYou'), tone: 'need' };
  if (session.status === 'error') return { label: t('chats.state.failed'), tone: 'fail' };
  if (session.status === 'done' && session.unread === 1 && !active) return { label: t('chats.state.done'), tone: 'done' };
  return null;
}

/** "Codex · gian-web · fix/login" (owner 2026-12-05): the Agent, where the
 *  chat lives (its repo, Task or bot), and the branch. */
export function sessionRowSubtitle(session: Session, place?: string | null): string {
  return [
    session.agent_name || session.executor,
    place,
    session.branch,
  ].filter(Boolean).join(' · ');
}

/** The Agent's own option for allowing once / denying a pending request,
 *  never widened to "always"; null when it has options but none fits. */
function nativeChoice(record: PendingApprovalRecord, decision: 'allow' | 'deny'): string | null | undefined {
  const options = record.native_options ?? [];
  if (options.length === 0) return undefined;
  const found = decision === 'allow'
    ? options.find(option => option.kind === 'allow_once')
      ?? options.find(option => option.kind === 'approved' || option.optionId === 'approved')
    : options.find(option => option.kind === 'reject_once')
      ?? options.find(option => option.kind === 'rejected' || option.optionId === 'rejected');
  return found ? found.optionId : null;
}

export function SessionRow({
  session, active, hideAge = false, hidePin = false, delegatedCaller, onSelect, onPin, onArchive, drag,
  testIdSuffix = '', avatar, subtitle, place, state, child = false, needsYou = false, later = false,
}: {
  /** Replaces the Agent logo (an assistant's chat shows the assistant). */
  avatar?: React.ReactNode;
  /** Second line; defaults to "Agent · place · branch". */
  subtitle?: React.ReactNode;
  /** Where the chat lives (repo, Task or bot) for the default subtitle. */
  place?: string | null;
  /** Status word; defaults to the chat's own state. */
  state?: RowState | null;
  /** Indented under its task or assistant. */
  child?: boolean;
  /** The Needs-you copy: the request's command in the subtitle, and
   *  Allow / Deny right on the row when the request can be decided here. */
  needsYou?: boolean;
  /** The Later copy: its reminder time and a ✓ "Done with it" that takes
   *  it out of Later. */
  later?: boolean;
  session: Session;
  /** Distinguishes a second row for the same chat (the Needs you copy). */
  testIdSuffix?: string;
  active: boolean;
  /** Tasks rail (T4, 2026-09-06): no relative-time stamp at the row end. */
  hideAge?: boolean;
  /** Tasks rail (2026-09-06): no pin concept there — the pin button hides. */
  hidePin?: boolean;
  /** Hover-card context — the owning Repo's name. */
  workspaceName?: string;
  /** This session CREATED at least one child via the Gian MCP session.create
   *  tool (derived from the children's created_by_session_id FKs). */
  delegatedCaller?: boolean;
  onSelect: () => void;
  onPin: (pinned: boolean) => void;
  onArchive: () => void;
  /** Drag-reorder wiring (the owning list's controller); absent for the
   *  standalone pinned rows, which keep their pinned_at order. */
  drag?: { props: RowDragProps; className: string };
}) {
  const t = useT();
  const pinned = session.pinned_at != null;
  const menu = useChatRowMenu(session, {
    ...(hidePin ? {} : { pinned, onPin }),
    onArchive,
  });
  // Row-end timer glyph (2026-09-15 owner): the session owns at least one
  // live (active/paused) Schedule.
  const hasSchedule = useScheduledSessionIds().has(session.id);
  // Remote Control glyph: the session executes on a paired remote
  // environment. `undefined` (unhydrated/unknown) reads as connected — the
  // disconnected glyph never shows on a guess.
  const remoteEnvironmentId = session.remote_execution?.environment_id;
  const remoteConnected = useRemoteEnvironmentConnected(remoteEnvironmentId);
  const remoteDisconnected = remoteEnvironmentId !== undefined && remoteConnected === false;
  // Destructive-delete rule (proposal §5): the row stays visible with a
  // pending affordance until the canonical session:deleted removes it.
  const deleting = useSessionOperationPending(session.id, 'session.delete');
  const request = usePendingApprovalFor(needsYou ? session.id : '');
  const dispatch = useOperationDispatchOptional();
  const unread = session.unread === 1 && !active;
  const shownState = state === undefined ? sessionRowState(session, active, t) : state;
  const agentName = session.agent_name || session.executor;
  const asking = needsYou && request
    ? request.category === 'question'
      ? t('chats.needsYou.asks')
      : (request.command || request.title || '').split('\n')[0]!.trim()
    : '';
  const allowOption = request ? nativeChoice(request, 'allow') : undefined;
  const denyOption = request ? nativeChoice(request, 'deny') : undefined;
  const decidable = needsYou && !!request?.id && dispatch !== null
    && request.category !== 'question' && request.category !== 'exit_plan_mode'
    && allowOption !== null && denyOption !== null;
  const decide = (decision: ApprovalDecision, optionId: string | null | undefined) => {
    if (!request?.id) return;
    dispatch?.('approval.resolve', {
      sessionId: session.id,
      approvalId: request.id,
      decision,
      ...(optionId ? { nativeOptionId: optionId } : {}),
    });
  };
  const laterRow = later && !!session.later_at;
  const remindAt = laterRow && session.later_remind_at ? session.later_remind_at : null;
  const remindLabel = remindAt ? formatRemindAt(remindAt, new Date(), t) : '';
  const baseSub = subtitle ?? (asking
    ? <>{agentName} · {request?.category === 'question' ? asking : <code>{asking}</code>}</>
    : sessionRowSubtitle(session, place));
  // A Later row leads its second line with the reminder, so the title keeps
  // the row's width.
  const sub = remindAt ? (
    <>
      <span
        className="ri-remind"
        title={t('messages.later.reminder').replace('{time}', remindLabel)}
        data-testid={`session-remind-${session.id}`}
      >
        <AlarmClock size={11} aria-hidden />
        {remindLabel}
      </span>
      {baseSub ? <> · {baseSub}</> : null}
    </>
  ) : baseSub;
  return (
    <div
      className={`rail-item session-row${active ? ' active' : ''}${unread ? ' unread' : ''}${child ? ' child' : ''}${decidable ? ' deciding' : ''}${laterRow ? ' later-row' : ''}${deleting ? ' deleting' : ''}${drag?.className ?? ''}`}
      data-testid={`session-row-${session.id}${testIdSuffix}`}
      role="button"
      tabIndex={0}
      title={session.name || undefined}
      onClick={onSelect}
      onDoubleClick={menu.onDoubleClick}
      onContextMenu={menu.onContextMenu}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(); }
      }}
      {...(drag?.props ?? {})}
    >
      {/* The Agent the chat runs on (or the assistant), 20px like the mockup. */}
      <span
        className="ri-agent"
        title={session.agent_name || session.executor}
        aria-label={session.agent_name || session.executor}
        data-testid={`session-agent-${session.id}${testIdSuffix}`}
      >
        {avatar ?? (
          <AgentLogo
            proxy={(session.proxy_plugin_id ?? session.executor) as ProductExecutor | null}
            fallback={session.agent_name || session.executor}
            size={20}
          />
        )}
      </span>
      <div className="ri-body">
        <div className="ri-row1">
          <span className="ri-title">{session.name || `session ${session.id.slice(0, 6)}`}</span>
          {/* Row markers follow the title (owner 2026-12-03): the avatar
              column stays clean and every title starts on the same x.
              Remote: globe-code while its environment is connected, globe-x
              once the Host reports the disconnect. */}
          {session.remote_execution && (
            <span
              className={`ri-remote-badge${remoteDisconnected ? ' disconnected' : ''}`}
              title={t(remoteDisconnected ? 'coding.session.remoteDisconnected' : 'coding.session.remoteSession')}
              aria-label={t(remoteDisconnected ? 'coding.session.remoteDisconnected' : 'coding.session.remoteSession')}
              data-testid={`session-remote-${session.id}`}
            >
              {remoteDisconnected
                ? <GlobeX size={ICON_SIZE_SMALL} aria-hidden />
                : <GlobeCode size={ICON_SIZE_SMALL} aria-hidden />}
            </span>
          )}
          {/* Delegation glyph: this session CREATED a child conversation via
              the Gian MCP session.create tool. The badge marks the caller —
              created_by_session_id sits on the child, so SessionsSidebar
              derives the caller set and passes it down as a per-row flag. */}
          {delegatedCaller && (
            <span
              className="ri-delegate-badge"
              title={t('coding.session.delegatedCaller')}
              aria-label={t('coding.session.delegatedCaller')}
              data-testid={`session-delegated-${session.id}`}
            >
              <Compass size={ICON_SIZE_SMALL} aria-hidden />
            </span>
          )}
          {/* Pinned (IM inbox): no Pinned section any more, so the row says it. */}
          {pinned && !hidePin && (
            <span
              className="ri-pin-badge"
              title={t('coding.sidebar.section.pinned')}
              aria-label={t('coding.sidebar.section.pinned')}
              data-testid={`session-pinned-${session.id}`}
            >
              <Pin size={ICON_SIZE_SMALL} aria-hidden />
            </span>
          )}
          {/* Timer glyph (2026-09-15 owner): the chat owns a live Schedule. */}
          {hasSchedule && (
            <span
              className="ri-schedule-badge"
              title={t('coding.session.scheduledTasks')}
              aria-label={t('coding.session.scheduledTasks')}
              data-testid={`session-schedule-${session.id}`}
            >
              <Timer size={ICON_SIZE_SMALL} aria-hidden />
            </span>
          )}
        </div>
        {sub && <div className="ri-sub" data-testid={`session-sub-${session.id}${testIdSuffix}`}>{sub}</div>}
      </div>
      {/* Row end (mockup): the status word over the age, or Allow / Deny
          when a Needs-you request can be decided right here. */}
      {laterRow && !deleting ? (
        <div className="ri-meta ri-later">
          {!hideAge && (
            <span className={`ri-age ${session.executor}`} title={t('coding.session.lastActivity')}>{relTime(session.updated_at)}</span>
          )}
          {dispatch && (
            <button
              type="button"
              className="ri-later-done"
              data-testid={`session-later-done-${session.id}`}
              title={t('messages.later.done')}
              aria-label={t('messages.later.done')}
              onClick={event => {
                event.stopPropagation();
                dispatch('session.setLater', { sessionId: session.id, later: false });
              }}
              onKeyDown={event => event.stopPropagation()}
            >
              <Check size={12} aria-hidden />
            </button>
          )}
        </div>
      ) : (
      <div className="ri-meta">
        {deleting
          ? <span className="spinner" role="status" aria-label={t('coding.session.deleting')} />
          : decidable
            ? (
              <span className="ri-mini" onClick={event => event.stopPropagation()}>
                <button type="button" className="go" data-testid={`session-allow-${session.id}`}
                        onClick={() => decide('allow_once', allowOption)}>
                  {t('chats.needsYou.allow')}
                </button>
                <button type="button" data-testid={`session-deny-${session.id}`}
                        onClick={() => decide('decline', denyOption)}>
                  {t('chats.needsYou.deny')}
                </button>
              </span>
            )
            : shownState && (
              <span className={`ri-state ${shownState.tone}`} data-testid={`session-state-${session.id}${testIdSuffix}`}>
                {shownState.label}
              </span>
            )}
        {!deleting && !decidable && !hideAge && (
          <span className={`ri-age ${session.executor}`} title={t('coding.session.lastActivity')}>{relTime(session.updated_at)}</span>
        )}
      </div>
      )}
    </div>
  );
}
