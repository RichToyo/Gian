import { lazy, startTransition, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { AttentionMessage, InboxItemPublic, ProductExecutor, RunnerInfo, SearchResult, Session, SideChatInfo, TerminalOptions, Workspace } from '@gian/shared';
import {
  Activity as ActivityIcon,
  Brain,
  CalendarClock,
  Columns2,
  MessagesSquare,
  PanelRight,
  Plug,
  Settings as SettingsIcon,
  SquarePen,
} from 'lucide-react';
import { CHAT_FONT_BASE_PX, CHAT_FONT_FAMILY_STACKS, DEFAULT_TERMINAL_PREFERENCES, isScheduleConfirmationAttentionMessage } from '@gian/shared';
import { LocaleProvider } from './i18n/index.js';
import { EN } from './i18n/en.js';
import type { WsState } from './ws.js';
import { GianWs } from './ws.js';
import {
  fetchWsToken,
  loadSettings,
  loadTerminalOptions,
  loadAgents,
  loadSession,
  loadSessions,
  loadArchivedSessions,
  loadWorkspaces,
  loadInboxItem,
  makeWsUrl,
} from './api.js';
import { injectComposerDraft } from './components/Composer.js';
import { createSessionCanon, sortSessionsForRail } from './session-routing.js';
import { GitHistoryRequestError, loadGitHistoryCommitReachability } from './api.js';
import { useHistoryMovementRevision } from './controllers/use-history.js';
import { applyChangesScopeRequest, requestChangesDiffAnchor } from './controllers/use-changes-diff.js';
import './operations/git-history.js';
import { LinkBehaviorContext } from '@gian/chat-ui';
import { FileRefRehypeContext } from './transcript/items.js';
import type { PlanLifecycleState } from './transcript/apply.js';
import {
  ImageZoomContext,
  ScheduleOpenContext,
} from './transcript/items.js';
import { LinkBehaviorProvider } from './links/LinkBehaviorProvider.js';
import { installLinkClickHandler } from './links/external-link-click.js';
import { ScheduleConfirmationHost } from './components/ScheduleConfirmations.js';
import {
  focusScheduleConfirmation,
  getScheduleConfirmationsSnapshot,
  hydrateScheduleConfirmations,
  pendingScheduleConfirmations,
  subscribeScheduleConfirmations,
} from './controllers/schedule-confirmations.js';
import { resolveScheduleConfirmationNavigation } from './controllers/schedule-confirmation-navigation.js';
import { ImageLightbox, type ZoomImage } from './components/ImageLightbox.js';
import { AvatarQuickPopover } from './components/shell/AvatarQuickPopover.js';
import { PreviewPanel } from './panels8/PreviewPanel.js';
import { AttachmentPreviewView, PreviewRouteContext, type PreviewRoute } from './panels8/preview-routing.js';
import { closePreview, getPreview, openPreview, prunePreview, updatePreview, type PreviewRef, type PreviewTab } from './panels8/preview-model.js';
import { SessionStatusBody } from './components/StatusPanel.js';
import { SessionFrame, SessionHeadToolsContext, SessionSideTabs, useAnySessionSide } from './panels8/SessionSide.js';
import { Inspector } from './components/Inspector.js';
import { sideChatCloseConfirmMessage } from './presentation/sidechat.js';
import { Topbar } from './components/Topbar.js';
import type { Mode } from './components/Topbar.js';
import { Toaster } from './components/Toaster.js';
import { confirm as confirmDialog, getSnapshot as getFeedbackSnapshot, subscribe as subscribeFeedback, toast } from './feedback.js';
import { connectSlackBridgeApp } from './settings/slack-bridge/app-bridge.js';
import { elementIsLayoutHidden } from './components/sheet-model.js';
import type { SheetGroup, SheetTab } from './components/sheet-model.js';
import { BrowserPanel } from './components/BrowserPanel.js';
import type { NavKey } from './settings/aliases.js';
import { makeWorkbenchWire } from './components/terminal-wire.js';
import { WorkspaceDialog } from './views/workspace-dialog.js';
import { RemindAtDialog } from './components/RemindAtDialog.js';
import { GettingStarted } from './getting-started/GettingStarted.js';
import { SHOW_GETTING_STARTED_EVENT, useGettingStartedHidden } from './getting-started/state.js';
import type { WorkspaceDialogState } from './views/workspace-dialog.js';
import { AssistantConnectors } from './assistants/AssistantConnectors.js';
import { SessionDirectoryContext, type SessionDirectory } from './presentation/session-directory.js';
import { ChatChromeContext, type ChatChrome } from './presentation/chat-chrome.js';
// The primary view is imported statically: lazy-loading it served no purpose
// (it renders on every launch) and its suspension used to tear down the whole
// shell via the root Suspense boundary (the "full-screen flash" bug).
import { CodingView } from './views/CodingView.js';
import { parseHostTimestampMs } from './views/session-list-status.js';
import type { SystemConfig } from '@gian/shared';
import type { QueueEntry, TranscriptItem } from './types.js';
import { applyGianIconAppearance } from './brand-icon.js';
import { applyAppearance, themeEngineConfig, useSystemDark } from './theme.js';
import { decideWorktreeViewRequest, readWtAutoApplied, worktreeDisplayName, writeWtAutoApplied } from './presentation/wt-view.js';
import { useSessionCommands } from './controllers/use-session-commands.js';
import { reloadFailedSessionMetadata } from './controllers/session-failure-reload.js';
import { useAppAuth } from './controllers/use-app-auth.js';
import { useAppSocket } from './controllers/use-app-socket.js';
import {
  describeHostTab,
  HostConversationsSidebar,
  HostConversationTab,
  HostDraftsTab,
  HostLaterTab,
  HostThreadsTab,
  openConversationAt,
  useHostConversations,
  useHostTabUnreadSignature,
} from './conversations/HostConversations.js';
import { ImUnavailable } from './conversations/ImUnavailable.js';
import { GroupSlotsProvider, requestCreateChannel, type GroupRuntime } from './bots/groups/GroupSlotsProvider.js';
import { useCatalogActions } from './controllers/use-catalog-actions.js';
import { useTranscriptHydration } from './controllers/use-transcript-hydration.js';
import { useTopbarModel } from './controllers/use-topbar-model.js';
import { useWorkbench } from './controllers/use-workbench.js';
import { useAppShortcuts } from './controllers/use-app-shortcuts.js';
import { useSessionSelection } from './controllers/use-session-selection.js';
import { useViewNav } from './controllers/use-view-nav.js';
import { useWorkingTrees } from './controllers/use-working-trees.js';
import { sessionActionControlState } from './components/action-gating.js';
import { fetchCatalogCached, getCatalogCached, peekSteerCached, queueSendNowEnabled } from './components/composer/capabilities.js';
import { dispatchHeadFork, useForkRunSettledToast } from './components/ForkControls.js';
import {
  consumeForkNavigation,
  forkBeatsUserIntent,
  noteUserNavigationIntent,
  peekForkNavigationSequence,
  retireForkNavigationIntent,
} from './presentation/fork-navigation.js';
import { invalidateInbox, markInboxRefRead } from './controllers/inbox.js';
import { nextPanel2View, useIdeLayout, type RightPanelView } from './workbench/use-ide-layout.js';
import { IdeShell, PANEL1_MIN_WIDTH } from './workbench/IdeShell.js';
import {
  activateTab,
  activeTab,
  closeAllTabs,
  closeTab,
  closeTabs,
  cycleTab,
  findTab,
  focusPane,
  focusedPane,
  openTab,
  openImUtility,
  normalizeImUtilityTabs,
  otherPaneSide,
  paneOfTab,
  pinTab,
  pruneTabs,
  replaceTabRef,
  splitTab,
  tabKey,
  type Pane,
  type PaneTarget,
  type PanelRequestLike,
  type Tab,
  type TabRef,
} from './workbench/model.js';
import { canMarkUnread, canToggleLater, sessionTabDot } from './workbench/tab-status.js';
import { conversationMenuEntries } from './workbench/conversation-menu.js';
import { useBots, putBot, invalidateBot, invalidateAllBots } from './bots/bots-store.js';
import { ensureBotConversation, pauseBot, type BotView } from './bots/bots-client.js';
import { BOT_MEMORY_CORE, BotMemoryTab } from './bots/BotMemoryTab.js';
import { ActivityActionsContext, type ActivityActions } from './bots/activity-ui.js';
import { isTabDirty, saveDirtyTab, setTabDirty, useDirtyTabs } from './workbench/dirty-tabs.js';
import { FileEditorTab } from './editor/FileEditorTab.js';
import { SideChatTab, startSideChat } from './components/SideChatDock.js';
import { sideChatLabel } from './presentation/sidechat.js';
import { UnsavedChangesDialog } from './editor/UnsavedChangesDialog.js';
import { fileIcoKind } from './editor/file-kind.js';
import { onSessionsFollowed, requestFollowedSessions, useFollowedSessions } from './controllers/event-subscriptions.js';
import { BotLookDialog, EditBotInstructionsDialog, RenameBotDialog } from './assistants/AssistantDialogs.js';
import { BotAvatar } from './components/AssistantAvatar.js';
import { ConversationMenuHost } from './workbench/ConversationMenuHost.js';
import { conversationMarkdown, downloadText, markdownFileName } from './workbench/export-markdown.js';
import { DocIcon } from './workbench/doc-icon.js';
import type { TabDescription } from './components/shell/Workbench.js';
import { FilesView, readFilesPick, shownWorkingTree, writeFilesPick, type FilesPick } from './components/shell/FilesView.js';
import { ConnectorTab, ConnectorsView } from './components/shell/ConnectorsView.js';
import { HostStatusChip, UpdateReadyChip } from './components/shell/StatusChips.js';
import { ContextMenuProvider, type ContextMenuEntry } from './components/ContextMenu.js';
import { ChatRowActionsContext, type ChatRowActions } from './components/chat-row-menu.js';
import { AgentLogo } from './components/AgentLogo.js';
import { ConversationTab } from './views/ConversationTab.js';
import { PanelTab } from './views/PanelTab.js';
import { SettingsNav, SettingsView } from './settings/SettingsView.js';
import { BotsNewButton, BotsSidebarHost, botsNeedsYouCount } from './botsv8/BotsSidebar.js';
import { botWorker, setBotWorker, useBotWorker, useBotWorkersVersion, visibleBotTabSessionId } from './botsv8/bot-worker.js';
import { BotPageTab } from './botsv8/BotPage.js';
import { BotActivitySkeleton } from './botsv8/BotSkeleton.js';
import { BotDeleteHost, deleteBotWithConfirm } from './botsv8/BotDelete.js';
import { AutomationsSettingsPage, NewAutomationSheet, type AutomationLinks } from './automations8/AutomationsV8.js';
import { automationsApi } from './automations8/automations-adapter.js';
import { ConnectorsSettingsPage, type ConnectorLinks } from './connectors8/ConnectorsV8.js';
import type { SettingsItemKey, SettingsLocation } from './settings/registry.js';
import { resolveSettingsLink, type SettingsLinkTarget } from './settings/aliases.js';
import { takeRemoteRemovedNotice } from './settings/removed-sections.js';
import { pickWorkspaceFolder } from './api.js';
import { useV08Prefs } from './settings/prefs-adapter.js';
import type { ChatPanelRequest } from './presentation/chat-panel.js';
import { useAppZoom } from './display-prefs.js';
import { setKeymapPreferences } from './shortcut-prefs.js';
import { createOperationDispatcher, type OperationDispatcher } from './operations/dispatcher.js';
import { wireInboxOperations } from './operations/inbox.js';
import { wireBotOperations } from './operations/bots.js';
import {
  desktopBridge,
  type GianDesktopNavigationTarget,
} from './desktop-bridge.js';
import { resolveSessionNavigation, settingsLinkForDesktopTarget, subscribeDesktopNavigation } from './desktop-navigation.js';
import { channelEntryOf, dmChannelForBot, landBotNotification, notificationDmChannel, requestChannelEntry, resolveBotDm } from './conversations/notification-target.js';
import { panesVersion, readPane, subscribePanes } from './conversations/scope-memory.js';
import { peekSessionReveal, requestSessionReveal, retireSessionReveal, subscribeSessionReveal } from './presentation/session-reveal.js';
import type {
  ConversationListMode,
  DesktopNavigationDelivery,
  DesktopNavigationRetry,
  SessionNavigationAction,
} from './desktop-navigation.js';
import {
  maybeNotifyForAttention,
  nativeNotificationPreferencesForMigration,
  visibleNotificationSurfaces,
  visibleSessionOf,
} from './notifications.js';
// Importing the operations modules registers the operation definitions on
// the product registry as a side effect (session.js directly here;
// message/queue/approval via use-session-commands.js below; task/workspace
// via the entity-key/sink imports here and via use-operations.js; auth via
// use-app-auth.js; settings via use-operations.js; agents/git via
// SettingsBody/Inspector). terminal.js
// and files.js have no importing call site that pulls the definitions in
// (their dispatches are by name), so they are imported here explicitly.
import './operations/terminal.js';
import './operations/files.js';
import './operations/browser.js';
import './operations/sidechat.js';
import './operations/schedule.js';
import './operations/connectors.js';
import './operations/translation.js';
import { applySessionOverlays, sessionEntityKey, wireSessionCanonicalPatch } from './operations/session.js';
import {
  createMessageEchoSink,
  dispatchAttachmentUpload,
  wireMessageEchoSink,
} from './operations/message.js';
import { QUEUE_OVERLAY_FIELD, wireCanonicalQueueReader } from './operations/queue.js';
import { wireSubtaskCanonicalSink } from './operations/task.js';
import { SETTINGS_ENTITY_KEY, wireSettingsSink } from './operations/settings.js';
import {
  applyWorkspaceOrderOverlay,
  wireWorkspaceCanonicalSink,
  WORKSPACE_LIST_ENTITY_KEY,
  WORKSPACE_ORDER_FIELD,
} from './operations/workspace.js';
import { createOperationStore, entityFieldKey, type OperationStore } from './operations/store.js';
import {
  OperationDispatcherProvider,
  OperationStoreProvider,
  useStoreOperationRun,
  useStorePendingOperations,
  useStoreSessionsWithOverlays,
  useStoreSettingsWithOverlays,
  useStoreWorkspacesWithOverlays,
} from './operations/use-operations.js';
import type { PendingFirstMessageValue } from './pending-first-message.js';
import { ErrorBoundary, ViewContent } from './conversations/ErrorBoundary.js';
import { configureLocalImExtras } from './conversations/local-im-extras.js';
import { hostImExtras, finishImCapture } from './conversations/host-im-extras.js';
import { routeScreenshotCapture } from './screenshot-routing.js';
import { applyHostProfileUpdated, configureIdentityApi, hostIdentityApi, hydrateHostIdentity } from './identity/identity-api.js';

// Lazy surfaces each get their OWN Suspense boundary at the usage site below.
// A single root boundary used to wrap the whole shell: the first render of
// any of these after a click suspended it and unmounted everything (Topbar,
// Dock, sidebar) in favor of an unstyled empty fallback — the full-screen
// flash. Local boundaries confine the fallback to the surface that's loading.
const CommandPalette = lazy(() =>
  import('./components/CommandPalette.js').then(module => ({ default: module.CommandPalette })));
const AutomationPage = lazy(() =>
  import('./views/AutomationPage.js').then(module => ({ default: module.AutomationPage })));
const Sheet = lazy(() =>
  import('./components/Sheet.js').then(module => ({ default: module.Sheet })));
const SheetDocument = lazy(() =>
  import('./components/Sheet.js').then(module => ({ default: module.SheetDocument })));
/** Below this width, Session sidebar + Panel 2 collapse the app sidebar (Q24). */
const NARROW_AUTO_COLLAPSE_PX = 1600;
const HistoryInspector8 = lazy(() =>
  import('./components/HistoryInspector.js').then(module => ({ default: module.HistoryInspector })));
const Terminal = lazy(() =>
  import('./components/Terminal.js').then(module => ({ default: module.Terminal })));
const HistoryCommitBody = lazy(() =>
  import('./components/HistoryCommitBody.js').then(module => ({ default: module.HistoryCommitBody })));
const ChangesDiffBody = lazy(() =>
  import('./components/ChangesDiffBody.js').then(module => ({ default: module.ChangesDiffBody })));
const WorkspaceDetailBody = lazy(() =>
  import('./components/WorkspacesPanel.js').then(module => ({ default: module.WorkspaceDetailBody })));
const LoginView = lazy(() =>
  import('./views/LoginView.js').then(module => ({ default: module.LoginView })));
const AgentsView = lazy(() =>
  import('./views/AgentsView.js').then(module => ({ default: module.AgentsView })));
// Timer (Issue #51): the conversation-bound Schedule management surface.
const TimerView = lazy(() =>
  import('./views/TimerView.js').then(module => ({ default: module.TimerView })));



/**
 * Unresolved-reload reconcile (Phase 3a, proposal §4.3): after a targeted
 * canonical reload that is causally after the command, unresolved overlays
 * whose value matches the fresh canonical field absorb silently; mismatches
 * are dropped and surfaced as "change may not have been applied" warnings.
 * Whole-array overlays (queue, workspace order) never Object.is-match a
 * fresh canonical array, so their contents are deep-compared and the
 * overlay's own reference is fed back when equal — that absorbs instead of
 * false-mismatching.
 */
function reconcileUnresolvedEntity(
  store: OperationStore,
  entityKey: string,
  fresh: (field: string) => unknown,
  t: (key: string) => string,
): void {
  const provider = (field: string) => {
    const overlay = store.getOverlay(entityFieldKey(entityKey, field));
    const value = fresh(field);
    if (overlay && Array.isArray(overlay.value) && Array.isArray(value)) {
      if (JSON.stringify(value) === JSON.stringify(overlay.value)) {
        return overlay.value;
      }
    }
    return value;
  };
  const report = store.reconcileUnresolved(entityKey, provider);
  if (report.dropped.length > 0) {
    toast({ kind: 'warning', message: t('operations.mayNotHaveApplied') });
  }
}

/** Right-click/status-bar hrefs for transcript file links come from
 *  `fileLinkHref` in links/link-behavior.ts, surfaced through the unified
 *  LinkBehaviorProvider mounted below. */

/** The newest session open. In-app requests keep their own list and run focus;
 *  desktop deliveries also remember the target that must be acknowledged. */
interface PendingSessionNavigation {
  generation: number;
  sessionId: string;
  requestedListMode: ConversationListMode | null;
  focusRunId?: string;
  desktopTarget?: Extract<GianDesktopNavigationTarget, { type: 'session' }>;
  /** Search/Inbox/notification deep links open archived sessions read-only
   *  (Issue #168) — never unarchive, never enable send/approval. */
  allowArchivedReadOnly?: boolean;
}

function sameDesktopSessionTarget(
  left: Extract<GianDesktopNavigationTarget, { type: 'session' }>,
  right: GianDesktopNavigationTarget,
): boolean {
  return right.type === 'session'
    && left.sessionId === right.sessionId
    && left.turn === right.turn
    && left.kind === right.kind;
}

/** Keep task ownership and session type paired when a newer canon fact
 *  replaces the membership on a stale list body. */
function sessionWithCanonicalMembership(session: Session, taskId: string | null): Session {
  if (taskId) {
    if (session.task_id === taskId && session.type === 'subtask' && session.archived !== 1) return session;
    return { ...session, task_id: taskId, type: 'subtask', archived: 0 };
  }
  if (session.type !== 'subtask' && (session.task_id ?? null) === null && session.archived !== 1) return session;
  return { ...session, task_id: null, type: session.type === 'subtask' ? 'coding' : session.type, archived: 0 };
}


configureLocalImExtras(hostImExtras);

export function App() {
  return <ErrorBoundary><AppContent /></ErrorBoundary>;
}

function AppContent() {
  useAppZoom();
  // Option-click on any http(s) link opens the OS default browser (one
  // capture-phase handler for every surface; plain clicks are untouched).
  useEffect(() => installLinkClickHandler(), []);
  // useAppAuth needs the operation dispatcher (auth.logout), which is created
  // below — bind it lazily through a ref. The dispatch is only ever invoked
  // from user actions (sign-out click), long after the dispatcher exists.
  const opsDispatchRef = useRef<OperationDispatcher['dispatch'] | null>(null);
  const authDispatch = useCallback<OperationDispatcher['dispatch']>((name, input) => {
    const dispatch = opsDispatchRef.current;
    if (!dispatch) throw new Error('operation dispatcher not ready');
    return dispatch(name, input);
  }, []);
  const { status: authStatus, identity, signOut } = useAppAuth(authDispatch);
  // The app opens on the main page as soon as the Host session is known:
  // there is no setup gate (the getting-started guide lives on the page).
  const runtimeAuthStatus = authStatus === 'authenticated' ? 'authenticated' : 'checking';
  // The token getter runs every reconnect, after the HTTP login boundary has
  // admitted the app shell.
  const ws = useMemo(
    () => new GianWs(makeWsUrl(), async () => (await fetchWsToken()) ?? ''),
    [],
  );
  // UI Operation Layer (Phase 2a): the store holds transient run/overlay
  // state; the dispatcher below binds it to the real socket. Canonical
  // entities still live in the useState collections underneath.
  const [operationStore] = useState(() => createOperationStore());
  const [wsState, setWsState] = useState<WsState>('closed');
  const [wsAttempt, setWsAttempt] = useState(0);
  const [authed, setAuthed] = useState(false);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  // Maps workspace_id → current HEAD branch name, populated lazily for each
  // workspace. Regular (non-worktree) sessions ride on the workspace's HEAD,
  // so SessionRow falls through to this when session.branch itself is null.
  // Refreshed on `workspace:git-updated` so external branch switches show up.
  const [sessions, setSessions] = useState<Session[]>([]);
  // Archived session opened read-only from search/Inbox (Issue #168): kept
  // OUT of the canonical list (rails and applySessionUpdate must not see it);
  // `activeSession` falls back to it only while it is the selected one.
  const [readOnlySession, setReadOnlySession] = useState<Session | null>(null);
  // Side Chat read model (gian.proxy/2.0 §10.5): wholesale-replaced by
  // state_sync, upserted by sidechat:updated. Consumed by the SideChatDock
  // surface mounted on the parent session's view; side chats NEVER join the
  // session lists above (§10.5.2).
  const [sideChats, setSideChats] = useState<SideChatInfo[]>([]);
  const sideChatsRef = useRef<SideChatInfo[]>([]);
  sideChatsRef.current = sideChats;
  // Live id set for the echo-sink router (side chat sends echo into the
  // sidechat stores, not itemsBySession) — see the wiring effect below.
  const sideChatIdsRef = useRef<Set<string>>(new Set());
  sideChatIdsRef.current = new Set(sideChats.map(entry => entry.id));
  // The exact create attempt is App-owned so an unknown outcome cannot be
  // forgotten by closing the form or switching away from Sessions mode.
  const [sessionCreateRunId, setSessionCreateRunId] = useState<string | undefined>();
  const [selectedSessionId, setActiveSessionId] = useState<string | null>(null);
  const [itemsBySession, setItemsBySession] = useState<Record<string, TranscriptItem[]>>({});
  const itemsBySessionRef = useRef<Record<string, TranscriptItem[]>>({});
  itemsBySessionRef.current = itemsBySession;
  const [pendingBySession, setPendingBySession] = useState<Record<string, boolean>>({});
  // Side Chat transcript/turn state, keyed by sidechat id and fully isolated
  // from the parent session's stores (§10.5.1 route isolation). itemsBySidechat
  // is fed by the snapshot projection in use-app-socket plus the echo-sink
  // router below. pendingBySidechat is the echo sink's bookkeeping target
  // only — turn-running state derives from each snapshot's `state` and the
  // echo items themselves, so nothing renders from this map.
  const [itemsBySidechat, setItemsBySidechat] = useState<Record<string, TranscriptItem[]>>({});
  const [pendingBySidechat, setPendingBySidechat] = useState<Record<string, boolean>>({});
  void pendingBySidechat;
  const [queueBySession, setQueueBySession] = useState<Record<string, QueueEntry[]>>({});
  const [mode, setMode] = useState<Mode>('sessions');
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // The IDE workbench (0.7.0 Track A): panes, tabs, sidebar and right panel,
  // persisted. Every explicit navigation bumps navSeq so the focused pane
  // shows its target even when the target did not change.
  const ide = useIdeLayout();
  useEffect(() => connectSlackBridgeApp({ events: ws, openBots: () => ide.setSidebarScope('bots') }), [ws, ide.setSidebarScope]);
  const [navSeq, setNavSeq] = useState(0);
  const navSeqRef = useRef(navSeq);
  navSeqRef.current = navSeq;
  const bumpNavSeq = useCallback(() => setNavSeq(value => value + 1), []);
  // A mode change that must not navigate (New session leaving Settings,
  // Agents or Timer): the navSeq it was made at. The Navigation → tabs
  // effect skips its next run when navSeq is still this value, so the
  // remembered conversation does not reopen over the new tab. Any explicit
  // navigation bumps navSeq and runs as usual.
  const quietModeSwitchRef = useRef<number | null>(null);
  const activeSessionId = selectedSessionId;
  // Whether the user actually chose the conversation list. Null until that
  // happens; the startup mode above is only the display default.
  const [explicitListMode, setExplicitListMode] = useState<ConversationListMode | null>(null);
  const explicitListModeRef = useRef<ConversationListMode | null>(null);
  // Assigned once the navigation generation refs exist. Page changes before
  // that assignment are not possible; effects run after it.
  const cancelNavigationIntentRef = useRef<() => void>(() => {});
  // Assigned with the settings-scroll owner below. Navigation and surface
  // commands call it once that owner exists; nothing invokes it earlier.
  const retireSettingsScrollRef = useRef<() => void>(() => {});
  // Assigned once the workbench state it reads exists (same pattern as above):
  // a document group revealed a tab (files, diffs, history, worktrees).
  const revealDocRef = useRef<(group: SheetGroup, id: string) => void>(() => {});
  const { workingTrees, reloadWorkingTrees } = useWorkingTrees();
  const refreshWorkingTrees = useCallback(() => {
    reloadWorkingTrees({ force: true });
  }, [reloadWorkingTrees]);
  // Where Settings is (v0.8.2 WS-3a): one item of the flat registry, owned
  // here so it survives rail collapse/restore. Deep links by any old key
  // (0.7.7 NavKeys, `remote`, 0.8.1 sections) go through the alias table.
  const [settingsLocation, setSettingsLocation] = useState<SettingsLocation>({ section: 'general' });
  const setSettingsLink = useCallback((link: string | SettingsLinkTarget): SettingsLinkTarget => {
    const target = typeof link === 'string' ? resolveSettingsLink(link) : link;
    setSettingsLocation({ section: target.section });
    // Remote & Devices was removed in 0.8.2 (Q3): an old deep link to it
    // opens General, with a toast the first time on this install.
    if (target.notice === 'remote-removed' && takeRemoteRemovedNotice()) {
      toast({ kind: 'info', message: EN['settings.remoteRemoved']! });
    }
    return target;
  }, []);
  // Where Settings' "← Back" returns to ("IM · Dev Bot").
  const settingsBackToRef = useRef<string | null>(null);
  const [systemConfig, setSystemConfig] = useState<SystemConfig | null>(null);

  const rememberExplicitListMode = useCallback((next: ConversationListMode) => {
    explicitListModeRef.current = next;
    setExplicitListMode(next);
  }, []);
  const chooseMode = useCallback((next: Mode) => {
    cancelNavigationIntentRef.current();
    if (next === 'sessions') rememberExplicitListMode(next);
    startTransition(() => {
      setMode(next);
      bumpNavSeq();
    });
  }, [bumpNavSeq, rememberExplicitListMode]);
  // Back to the sessions mode without navigating (v0.8.4): the Navigation →
  // tabs effect skips the run this switch causes, so the remembered
  // conversation does not reopen over the tab in front.
  const quietSessionsMode = useCallback(() => {
    cancelNavigationIntentRef.current();
    quietModeSwitchRef.current = navSeqRef.current;
    startTransition(() => setMode('sessions'));
  }, []);
  const [terminalOptions, setTerminalOptions] = useState<TerminalOptions | null>(null);
  // Canonical config for the operation layer's overlay `previous` values —
  // read via ref, never the overlaid render value.
  const systemConfigRef = useRef<SystemConfig | null>(null);
  useEffect(() => { systemConfigRef.current = systemConfig; }, [systemConfig]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteInitialQuery, setPaletteInitialQuery] = useState<string | undefined>(undefined);
  // Image tapped in a transcript bubble → shown in the in-app lightbox
  // (ImageZoomContext below), instead of opening a new browser tab.
  const [zoomImage, setZoomImage] = useState<ZoomImage | null>(null);
  // Native WebContentsView sits above renderer DOM. Hide it whenever a Gian
  // modal is present so confirmations, palette and lightbox remain usable.
  const feedbackState = useSyncExternalStore(
    subscribeFeedback,
    getFeedbackSnapshot,
    getFeedbackSnapshot,
  );
  const scheduleConfirmationState = useSyncExternalStore(
    subscribeScheduleConfirmations,
    getScheduleConfirmationsSnapshot,
    getScheduleConfirmationsSnapshot,
  );
  const hasPendingScheduleConfirmation = pendingScheduleConfirmations(
    scheduleConfirmationState,
  ).length > 0;
  const [runner, setRunner] = useState<RunnerInfo | null>(null);
  const pendingFirstMessageRef = useRef<PendingFirstMessageValue>(null);
  // New-session → New Repo dialog round trip (issue #57 v2, dialog since
  // 2026-09-09): the view flags localStorage before opening the dialog; when
  // the dialog's create lands we return to a fresh new-session page with that
  // workspace preselected (the view's own draft restores message/agent/chips).
  const [newSessionForWs, setNewSessionForWs] = useState<string | null>(null);
  // App-owned New/Edit Repo modal: create from the Messages header menu, the
  // Files view's repo menu or the new-session page's "+ New Repo" row; edit
  // from the Files view's repo menu.
  const [wsDialog, setWsDialog] = useState<WorkspaceDialogState | null>(null);
  // "Remind me › Pick a time…" on a conversation row (Messages Later).
  const [remindPickFor, setRemindPickFor] = useState<string | null>(null);
  /** A Session's ▾ Schedule… sheet (Q9, S15). */
  const [scheduleSession, setScheduleSession] = useState<Session | null>(null);
  // Timer's New scheduled task CTA (design 05): opens the new-session page with a
  // prefilled guidance prompt; CodingView consumes it once.
  const [newSessionPrefill, setNewSessionPrefill] = useState<string | null>(null);
  // ─── Timer / Schedules (Issue #51) ────────────────────────────────────────
  // The Timer page's selected Schedule lives at App level so the transcript's
  // "sent by a schedule" tag can deep-link into the detail from any mode.
  const [timerScheduleId, setTimerScheduleId] = useState<string | null>(null);
  // A bound-session Run navigation request: open the control conversation and
  // scroll its transcript to the scheduled user message of this Run.
  const [focusScheduleRun, setFocusScheduleRun] = useState<{
    sessionId: string;
    runId: string;
  } | null>(null);
  const workspaceIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    workspaceIdsRef.current = new Set(workspaces.map(w => w.id));
  }, [workspaces]);

  function handleWorkspaceListChanged() {
    void loadWorkspaces().then(list => {
      setWorkspaces(list);
      let flagged = false;
      try {
        flagged = localStorage.getItem('gian.new-session.return.v1') === '1';
        if (flagged) localStorage.removeItem('gian.new-session.return.v1');
      } catch { /* best-effort */ }
      if (!flagged) return;
      const created = list.find(w => !workspaceIdsRef.current.has(w.id) && w.name !== '__gian_root__');
      chooseMode('sessions');
      // '' still reopens the page (no preselect) when the new row could not
      // be identified — the view falls back to the remembered/first choice.
      setNewSessionForWs(created?.id ?? '');
    });
  }
  // Streamed plan text plus its turn-end lifecycle. Keeping completion beside
  // the text lets a successful turn hide the shortcut without deleting the
  // plan that an already-open/history detail view may still need.
  const [planStateBySession, setPlanStateBySession] = useState<
    Record<string, PlanLifecycleState>
  >({});

  useEffect(() => {
    if (authStatus !== 'authenticated') return;
    void loadSettings().then(cfg => { if (cfg) setSystemConfig(cfg); });
    void loadTerminalOptions().then(setTerminalOptions).catch(() => undefined);
    void loadAgents().catch(() => undefined);
  }, [authStatus]);


  // We need the latest sessions list when handling events (to look up executor).
  const sessionsRef = useRef<Session[]>([]);
  useEffect(() => { sessionsRef.current = sessions; }, [sessions]);
  const workspacesRef = useRef<Workspace[]>([]);
  useEffect(() => { workspacesRef.current = workspaces; }, [workspaces]);
  // Canonical queues by session — read by the operation layer for queue
  // overlay `previous` values and expected-array computation.
  const queueBySessionRef = useRef<Record<string, QueueEntry[]>>({});
  useEffect(() => { queueBySessionRef.current = queueBySession; }, [queueBySession]);

  // The unresolved-reload handler (Phase 3a) is wired via a ref because it
  // needs appT (declared below) for the mismatch warning toast.
  const unresolvedReloadRef = useRef<(entityKey: string) => void>(() => {});
  const failedReloadRef = useRef<(run: Parameters<typeof reloadFailedSessionMetadata>[0]) => void>(() => {});
  failedReloadRef.current = run => {
    void reloadFailedSessionMetadata(run, setSessions).catch(() => undefined);
  };

  // Operation dispatcher bound to the real socket. readCanonicalField reads
  // the CANONICAL sessions/queues/workspaces (via the refs, never the
  // overlaid render values) so overlay `previous` values roll back to Host
  // truth. onUnresolved is the Phase 3a unresolved-reload hook: a timed-out
  // run triggers a targeted canonical reload + reconcile (wired below).
  const ops = useMemo(
    () => createOperationDispatcher({
      store: operationStore,
      transport: ws,
      readCanonicalField: (entityKey, field) => {
        if (entityKey === SETTINGS_ENTITY_KEY) {
          return systemConfigRef.current?.[field as keyof SystemConfig];
        }
        if (entityKey.startsWith('session:')) {
          const sessionId = entityKey.slice('session:'.length);
          // The queue overlay is a whole-array value keyed `session:<id>:queue`
          // (operations/queue.ts); canonical queues live outside Session.
          if (field === QUEUE_OVERLAY_FIELD) return queueBySessionRef.current[sessionId] ?? [];
          const session = sessionsRef.current.find(s => s.id === sessionId);
          return session?.[field as keyof Session];
        }
        if (entityKey === WORKSPACE_LIST_ENTITY_KEY) {
          // The reorder overlay is the full ordered id array
          // (`workspace:list:order`, see operations/workspace.ts).
          if (field === WORKSPACE_ORDER_FIELD) return workspacesRef.current.map(w => w.id);
          return undefined;
        }
        if (entityKey.startsWith('workspace:')) {
          // Keys may carry a sub-suffix (`workspace:<id>:claude-md`).
          const workspaceId = entityKey.slice('workspace:'.length).split(':')[0];
          const workspace = workspacesRef.current.find(w => w.id === workspaceId);
          return workspace?.[field as keyof Workspace];
        }
        return undefined;
      },
      onUnresolved: entityKey => unresolvedReloadRef.current(entityKey),
      onFailed: run => failedReloadRef.current(run),
    }),
    [operationStore, ws],
  );
  useEffect(() => {
    // React StrictMode intentionally runs effect setup -> cleanup -> setup in
    // development. Reconnect here so the simulated cleanup cannot leave the
    // retained dispatcher deaf to operation:result frames.
    ops.connect();
    return () => ops.dispose();
  }, [ops]);
  useEffect(() => wireInboxOperations(ops, invalidateInbox), [ops]);
  useEffect(() => wireBotOperations(ops, invalidateAllBots), [ops]);
  // Late-bound dispatch for useAppAuth (see the declaration above).
  useEffect(() => { opsDispatchRef.current = ops.dispatch; }, [ops]);

  // Operation-layer wiring for transcript- and queue-adjacent state (Phase
  // 2b): the echo sink appends send echoes / marks them failed in place
  // (proposal §9), and the canonical queue reader feeds the whole-array
  // queue overlay — it reads the RENDERED queue (canonical + any in-flight
  // queue overlay) so two rapid queue edits compose (see operations/queue.ts).
  useEffect(() => {
    // The send echo sink routes by target id: Side Chat sends (session_id =
    // sidechat id, §10.5.1) echo into the sidechat stores so their optimistic
    // bubbles / pending flags / failure marks never touch the parent's
    // transcript. The id set ref is repopulated every render, so the router
    // always sees the current read model.
    const sessionSink = createMessageEchoSink(setItemsBySession, setPendingBySession);
    const sidechatSink = createMessageEchoSink(setItemsBySidechat, setPendingBySidechat);
    const route = (sessionId: string) =>
      sideChatIdsRef.current.has(sessionId) ? sidechatSink : sessionSink;
    wireMessageEchoSink({
      append: (sessionId, item) => route(sessionId).append(sessionId, item),
      markConfirmed: (runId, sessionId) => route(sessionId).markConfirmed(runId, sessionId),
      markFailed: (runId, sessionId) => route(sessionId).markFailed(runId, sessionId),
      appendTranslating: (sessionId, item) => route(sessionId).appendTranslating?.(sessionId, item),
      adopt: (sessionId, echoId, runId, payload) =>
        route(sessionId).adopt?.(sessionId, echoId, runId, payload) ?? false,
      remove: (sessionId, echoId) => route(sessionId).remove?.(sessionId, echoId),
    });
    wireCanonicalQueueReader(sessionId => {
      const overlay = operationStore.getOverlay(
        entityFieldKey(sessionEntityKey(sessionId), QUEUE_OVERLAY_FIELD),
      );
      return overlay ? (overlay.value as QueueEntry[]) : (queueBySessionRef.current[sessionId] ?? []);
    });
    return () => {
      wireMessageEchoSink(null);
      wireCanonicalQueueReader(null);
    };
  }, [operationStore]);

  // REST canonical convergence sinks (Phase 3a, inventory §4 note 7): the
  // host does NOT broadcast workspace PATCH/reorder/claude_md PUT, and the
  // subtask complete/reopen REST handlers broadcast over a different channel
  // than the HTTP response — so the workspace/subtask operation definitions
  // patch canonical client state directly on success through these sinks
  // (and refetch, preserving the pre-migration onChange() semantics).
  useEffect(() => {
    wireWorkspaceCanonicalSink({
      upsert: workspace => setWorkspaces(previous =>
        previous.some(w => w.id === workspace.id)
          ? previous.map(w => (w.id === workspace.id ? workspace : w))
          : [...previous, workspace]),
      remove: workspaceId => setWorkspaces(previous => previous.filter(w => w.id !== workspaceId)),
      applyOrder: ids => setWorkspaces(previous => applyWorkspaceOrderOverlay(previous, ids)),
      refetch: () => { void loadWorkspaces().then(setWorkspaces); },
      refetchSessions: () => { void loadSessions().then(setSessions); },
    });
    wireSubtaskCanonicalSink((sessionId, partial) => {
      setSessions(previous => previous.map(s => (s.id === sessionId ? { ...s, ...partial } : s)));
    });
    // Drag reorder (2026-08-29, migration 067): the sessions reorder REST
    // endpoint does NOT broadcast either — stamp the confirmed order values
    // onto the canonical list so the absorbed whole-list overlay leaves Host
    // truth behind (session.ts reconcile).
    wireSessionCanonicalPatch((sessionId, partial) => {
      setSessions(previous => previous.map(s => (s.id === sessionId ? { ...s, ...partial } : s)));
    });
    // Settings convergence (Phase 3b, same no-broadcast rule): the settings
    // PATCH response IS the canonical successor — patch it in so the
    // absorbed overlay leaves Host truth behind.
    wireSettingsSink({ saved: config => setSystemConfig(config) });
    return () => {
      wireWorkspaceCanonicalSink(null);
      wireSubtaskCanonicalSink(null);
      wireSessionCanonicalPatch(null);
      wireSettingsSink(null);
    };
  }, []);

  // In-flight operation runs drive the create/fork busy UX: true from
  // dispatch until the operation:result lands (session:created still
  // populates canonical state and arrives first, host-side).
  const pendingRuns = useStorePendingOperations(operationStore);
  const sessionCreateRun = useStoreOperationRun(operationStore, sessionCreateRunId);
  const creatingSession = pendingRuns.some(run => run.name === 'session.create');
  const forkingSession = pendingRuns.some(run => run.name === 'session.fork');
  // A failed / unknown-outcome create must not leave a stale first message in
  // pendingFirstMessageRef — the session:created handler consumes it for ANY
  // create, so an orphan would leak into the next session created anywhere.
  useEffect(() => {
    if (sessionCreateRun?.phase === 'failed' || sessionCreateRun?.phase === 'timed-out') {
      pendingFirstMessageRef.current = null;
    }
  }, [sessionCreateRun?.phase]);
  // Rendered sessions = canonical + overlays (proposal §4.3). Canonical
  // `sessions` stays untouched for refs, effects, and the reload paths.
  const displaySessions = useStoreSessionsWithOverlays(operationStore, sessions);
  const displaySessionsRef = useRef(displaySessions);
  displaySessionsRef.current = displaySessions;
  // Workspaces render with their rename/pin overlays and the whole-list
  // reorder overlay.
  const storeWorkspaces = useStoreWorkspacesWithOverlays(operationStore, workspaces);
  // Bots (0.7): each bot's home folder is a workspace of its own that no
  // workspace list shows.
  const bots = useBots();
  // 0.7.4 conversations: null until this Host answers the channel reads
  // (conversations/HostConversations.tsx); IM waits for them.
  const conversationSocket = useMemo(() => ws.conversationSocket(), [ws]);
  useEffect(() => {
    configureIdentityApi(hostIdentityApi);
    const controller = new AbortController();
    void hydrateHostIdentity(controller.signal).catch(() => undefined);
    const off = conversationSocket.onMessage(raw => {
      if (raw && typeof raw === 'object' && (raw as { type?: unknown }).type === 'profile:updated') applyHostProfileUpdated(raw);
    });
    return () => {
      controller.abort();
      off();
      configureIdentityApi(null);
    };
  }, [conversationSocket]);
  // M8: IM shows its own wait / unavailable state until (or unless) the
  // probe finds the reads; the 0.7 Messages list no longer stands in.
  const [imProbe, setImProbe] = useState<'pending' | 'available' | 'unavailable'>('pending');
  const onImProbe = useCallback((available: boolean) => setImProbe(available ? 'available' : 'unavailable'), []);
  const hostConversations = useHostConversations({ ready: wsState === 'open' && authed, socket: conversationSocket, onProbe: onImProbe });
  useHostTabUnreadSignature(hostConversations);
  // 0.7.7 channels: the group controls in the conversation views (inert on a
  // Host without groups).
  const groupRuntime = useMemo<GroupRuntime | null>(() => (hostConversations ? {
    store: hostConversations.store,
    bots: bots ?? [],
    openChannel: channelId => {
      ide.setSidebarScope('im');
      ide.updateWorkbench(state => openTab(state, { kind: 'conversation', channelId }, { preview: false }));
    },
  } : null), [hostConversations, bots, ide.setSidebarScope, ide.updateWorkbench]);
  // A notification about a bot's own session opens its DM conversation (see
  // handleDesktopNavigation); read through a ref by the desktop subscription.
  const notificationDmRef = useRef<(sessionId: string) => string | null | Promise<string | null>>(() => null);
  notificationDmRef.current = sessionId => notificationDmChannel(sessionId, bots, hostConversations?.store ?? null);
  // R-UI4: a notification about one conversation entry (`channel_entry`)
  // asks that conversation for it; false without conversations on this Host.
  const channelEntryRef = useRef<(target: NonNullable<ReturnType<typeof channelEntryOf>>) => boolean>(() => false);
  channelEntryRef.current = target => {
    if (!hostConversations) return false;
    requestChannelEntry(hostConversations, target);
    return true;
  };
  // Until the Host names the entry: a bot-session notification lands in the
  // DM at its newest bot message, or (an approval, a question) its decision.
  const botLandingRef = useRef<(channelId: string, kind: 'turn-completed' | 'approval' | 'question' | 'error') => void>(() => {});
  botLandingRef.current = (channelId, kind) => {
    if (hostConversations) void landBotNotification(hostConversations, channelId, kind);
  };
  // What is on screen, for notification suppression (R-UI4): each pane's
  // front tab, and the thread open beside a conversation — never the
  // last-selected session while something else is in front.
  const paneMemory = useSyncExternalStore(subscribePanes, panesVersion);
  const visibleSurfaces = useMemo(() => visibleNotificationSurfaces(ide.layout.workbench, channelId => {
    const pane = readPane(channelId);
    return pane?.kind === 'thread' ? pane.rootId : null;
  }), [ide.layout.workbench, paneMemory]); // paneMemory: a sidebar changed
  const displayWorkspaces = useMemo(() => {
    const homes = new Set((bots ?? []).flatMap(bot => (bot.homeWorkspaceId ? [bot.homeWorkspaceId] : [])));
    return storeWorkspaces.filter(workspace => !workspace.hidden && !homes.has(workspace.id));
  }, [bots, storeWorkspaces]);
  // A Session's File folder switcher (Q19): served trees list for real;
  // Default Workspace is Settings › General's override of workspace_root.
  const v08Prefs = useV08Prefs();
  const folderTrees = useMemo(() => workingTrees.map(tree => ({ id: tree.id, path: tree.path })), [workingTrees]);
  const folderWorkspaces = useMemo(() => displayWorkspaces.map(ws => ({ id: ws.id, name: ws.name, path: ws.path })), [displayWorkspaces]);
  const folderDefaultWorkspace = v08Prefs.defaultWorkspace ?? systemConfig?.workspace_root ?? null;
  // Rendered settings = canonical + settings.save overlays (Phase 3b):
  // SettingsBody, the appearance side-effect, and the Sheet's editor/app
  // lists all read the merged config so optimistic writes apply in the same
  // task they dispatch.
  const displayConfig = useStoreSettingsWithOverlays(operationStore, systemConfig);
  const systemDark = useSystemDark();
  // The theme engine keys (custom theme, window gradient) are not typed on
  // SystemConfig; the effect re-runs when either changes.
  const themeEngine = themeEngineConfig(displayConfig);
  const customThemeKey = JSON.stringify(themeEngine.custom_theme ?? null);
  // Appearance side-effect reads the RENDERED config (canonical +
  // settings.save overlays) so an optimistic theme switch applies in the
  // same task it dispatches, and a rollback visibly reverts it. The 'system'
  // theme resolves against the live OS preference here, not at write time.
  useEffect(() => {
    if (!displayConfig) return;
    // Mode, skin and frame (theme.ts, v0.8.2 WS-6a): data-theme, data-skin,
    // data-glass and --frame-opacity on body.
    const { mode: resolvedTheme } = applyAppearance(document.body, displayConfig, systemDark);
    document.body.setAttribute('data-accent', displayConfig.accent);
    document.body.setAttribute('data-density', 'cozy');
    document.body.setAttribute('data-scale-chrome', 'md');
    document.body.setAttribute('data-scale-code', 'md');
    // Chat typography is concrete: a px size drives --zone-scale directly
    // (base chat font is 14px) and the family fills --chat-font-family.
    const chatScale = displayConfig.chat_font_size / CHAT_FONT_BASE_PX;
    document.body.style.setProperty('--chat-zone-scale', String(chatScale));
    // 'system' is the UI's own --font-sans (tokens.css); the shared stack
    // names the same faces (test/ui-font-ws7.test.ts keeps them equal).
    document.body.style.setProperty(
      '--chat-font-family',
      displayConfig.chat_font_family === 'system' ? 'var(--font-sans)' : CHAT_FONT_FAMILY_STACKS[displayConfig.chat_font_family],
    );
    document.documentElement.setAttribute('lang', 'en');
    // The brand mark is theme-adjusted but accent-fixed (Plum gradient,
    // 2026-09-08 owner call) — accent changes no longer repaint the logo.
    applyGianIconAppearance(resolvedTheme);
    // macOS glass: the vibrancy material follows the resolved theme (dark
    // needs the deep 'sidebar' material; frost can only wash grey). A System
    // theme must leave themeSource on 'system' or the pinned appearance
    // freezes prefers-color-scheme and OS switching stops working.
    void desktopBridge()?.setFrameVibrancy?.(resolvedTheme, displayConfig.theme === 'system');
    // Keep the remappable-shortcut store aligned with the rendered config
    // (optimistic overlay applies in the same task; rollback reverts it).
    setKeymapPreferences(displayConfig.keymap);
  }, [displayConfig?.theme, displayConfig?.system_light_theme, systemDark,
      displayConfig?.accent, displayConfig?.frame_opacity,
      displayConfig?.appearance_mode, displayConfig?.skin_light, displayConfig?.skin_dark,
      displayConfig?.sidebar_translucency, customThemeKey, themeEngine.window_gradient,
      displayConfig?.chat_font_size, displayConfig?.chat_font_family,
      displayConfig?.keymap]);

  useEffect(() => {
    const browserPreferences = displayConfig?.tools?.browser;
    if (!browserPreferences) return;
    void desktopBridge()?.browser?.configure(browserPreferences);
  }, [
    displayConfig?.tools?.browser.home_page,
    displayConfig?.tools?.browser.restore_last_page,
    displayConfig?.tools?.browser.external_links,
  ]);
  // Latest active session id for stable event and unread handlers.
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  useEffect(() => { activeSessionIdRef.current = activeSessionId; }, [activeSessionId]);
  useEffect(() => {
    const notifications = desktopBridge()?.notifications;
    if (!notifications?.native) return;
    // Run migration on App startup, not only when the user happens to open
    // Settings, so existing explicitly-authorized 0.4.2 users do not lose
    // alerts during the manual 0.4.3 bridge installation.
    void notifications.updatePreferences(
      nativeNotificationPreferencesForMigration(),
    ).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (runtimeAuthStatus !== 'authenticated') return;
    ws.send({ type: 'events:subscribe', session_id: activeSessionId });
  }, [activeSessionId, runtimeAuthStatus, ws]);

  // Conversations on screen in a pane other than the focused one (plus bot
  // pages and any Worker opened inside them): hydrated and followed beside
  // the active conversation.
  const botWorkersVersion = useBotWorkersVersion();
  const [fetchedWorkerSessions, setFetchedWorkerSessions] = useState<Record<string, Session>>({});
  const fetchedWorkerSessionsRef = useRef(fetchedWorkerSessions);
  fetchedWorkerSessionsRef.current = fetchedWorkerSessions;
  const fetchingWorkerSessionsRef = useRef(new Set<string>());
  const openBotWorkerIds = useMemo(() => {
    void botWorkersVersion;
    const ids: string[] = [];
    for (const pane of ide.layout.workbench.panes) {
      const tab = pane.tabs.find(candidate => candidate.id === pane.activeTabId);
      if (tab?.ref.kind !== 'bot') continue;
      const workerId = botWorker(tab.ref.botId);
      if (workerId && !ids.includes(workerId)) ids.push(workerId);
    }
    return ids;
  }, [ide.layout.workbench.panes, botWorkersVersion]);
  const openBotWorkerKey = openBotWorkerIds.join('\n');
  useEffect(() => {
    if (!(wsState === 'open' && authed)) return;
    let cancelled = false;
    for (const workerId of openBotWorkerIds) {
      if (sessionsRef.current.some(candidate => candidate.id === workerId)) continue;
      if (fetchedWorkerSessionsRef.current[workerId]) continue;
      if (fetchingWorkerSessionsRef.current.has(workerId)) continue;
      fetchingWorkerSessionsRef.current.add(workerId);
      void loadSession(workerId).then(loaded => {
        if (cancelled || !loaded) return;
        setFetchedWorkerSessions(previous => (
          previous[loaded.id]?.updated_at === loaded.updated_at && previous[loaded.id]?.status === loaded.status
            ? previous
            : { ...previous, [loaded.id]: loaded }
        ));
      }).catch(() => undefined).finally(() => {
        fetchingWorkerSessionsRef.current.delete(workerId);
      });
    }
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openBotWorkerKey, wsState, authed, sessions]);
  const backgroundSessionIds = useMemo(() => {
    void botWorkersVersion;
    const ids: string[] = [];
    const pushUnique = (id: string | null | undefined) => {
      if (id && id !== activeSessionId && !ids.includes(id)) ids.push(id);
    };
    for (const pane of ide.layout.workbench.panes) {
      const tab = pane.tabs.find(candidate => candidate.id === pane.activeTabId);
      if (tab?.ref.kind === 'chat') pushUnique(tab.ref.sessionId);
      if (tab?.ref.kind === 'panel') pushUnique(tab.ref.sessionId);
      // A bot page renders either its open Worker or the bot's own Activity
      // stream (M5.5 / M5.10): hydrate and follow whichever session is shown.
      if (tab?.ref.kind === 'bot') {
        const botId = tab.ref.botId;
        const botSessionId = bots?.find(candidate => candidate.id === botId)?.sessionId;
        pushUnique(visibleBotTabSessionId(botId, botSessionId));
      }
    }
    return ids;
  }, [ide.layout.workbench.panes, activeSessionId, bots, botWorkersVersion]);
  const hydrationSessions = useMemo(() => {
    const extra: Session[] = [];
    const seen = new Set(sessions.map(session => session.id));
    if (readOnlySession && !seen.has(readOnlySession.id)) {
      extra.push(readOnlySession);
      seen.add(readOnlySession.id);
    }
    for (const workerSession of Object.values(fetchedWorkerSessions)) {
      if (!seen.has(workerSession.id)) {
        extra.push(workerSession);
        seen.add(workerSession.id);
      }
    }
    return extra.length > 0 ? [...extra, ...sessions] : sessions;
  }, [fetchedWorkerSessions, readOnlySession, sessions]);
  // Active-session transcript hydration effect. (The returned hydrate
  // callback was only consumed by the retired per-Task Manager mount.)
  const {
    historyBySession,
    loadOlder,
    retry: retryHistory,
    markLive: markSessionHistoryLive,
    rebuild: rebuildSessionHistory,
    loadContextWindow,
    returnToLatest,
    refresh: refreshTranscript,
    resync: resyncTranscript,
  } = useTranscriptHydration({
    activeSessionId,
    backgroundSessionIds,
    connectionReady: wsState === 'open' && authed,
    // Archived read-only rows and on-demand bot Worker rows are explicit
    // hydrator inputs — their real executor resolves hydration/context loads.
    sessions: hydrationSessions,
    itemsBySession,
    setItemsBySession,
    setPlanStateBySession,
  });

  const activeSession =
    displaySessions.find(s => s.id === activeSessionId)
    ?? (readOnlySession && readOnlySession.id === activeSessionId ? readOnlySession : null);
  const historyBySessionRef = useRef(historyBySession);
  useEffect(() => { historyBySessionRef.current = historyBySession; }, [historyBySession]);
  // Exact message navigation (Issue #168): bounded context window load around
  // a find/search target. The executor comes from the session row (the
  // archived read-only row carries it too).
  const loadMessageContext = useCallback((sessionId: string, focus: {
    turnId?: string;
    turn?: number;
    documentId?: string;
    textRevision?: string;
  }) => {
    const executor = sessionsRef.current.find(session => session.id === sessionId)?.executor
      ?? fetchedWorkerSessionsRef.current[sessionId]?.executor
      ?? (readOnlySession?.id === sessionId ? readOnlySession.executor : 'claude');
    return loadContextWindow(sessionId, executor, focus);
  }, [loadContextWindow, readOnlySession]);
  const returnSessionToLatest = useCallback((sessionId: string) => {
    const executor = sessionsRef.current.find(session => session.id === sessionId)?.executor
      ?? fetchedWorkerSessionsRef.current[sessionId]?.executor
      ?? (readOnlySession?.id === sessionId ? readOnlySession.executor : 'claude');
    returnToLatest(sessionId, executor);
  }, [returnToLatest, readOnlySession]);
  const activeWorkspace = activeSession
    ? displayWorkspaces.find(w => w.id === activeSession.workspace_id) ?? null
    : null;

  // Side Chat surface (proposal §10.5): the read-model records bound to the
  // active session, the standard control's two-layer gating (catalog §9.4 +
  // the session's dynamic available_actions §10.3), and the authoritative
  // local removal for a confirmed close.
  const activeSideChats = useMemo(
    () => activeSessionId
      ? sideChats.filter(entry => entry.parent_session_id === activeSessionId)
      : [],
    [sideChats, activeSessionId],
  );
  const catalogActions = useCatalogActions(activeSession?.executor ?? null, activeSession?.agent_id ?? null);
  const sideChatControl = useMemo(
    () => activeSession
      ? sessionActionControlState(activeSession, catalogActions, 'sidechat.create')
      : null,
    [catalogActions, activeSession],
  );
  // Session Fork standard controls (proposal §10.6): head fork and the
  // per-turn affordance are gated independently — atTurn additionally
  // requires plain fork at both layers (handled inside actionControlState).
  const forkControl = useMemo(
    () => activeSession
      ? sessionActionControlState(activeSession, catalogActions, 'session.fork')
      : null,
    [catalogActions, activeSession],
  );
  const handleSideChatClosed = useCallback((sidechatId: string) => {
    // A confirmed sidechat.close means the Host permanently deleted the
    // temporary record (§10.5.4) — drop it and its transient transcript state
    // locally. The next state_sync no longer carries the record either.
    setSideChats(previous => previous.filter(entry => entry.id !== sidechatId));
    setItemsBySidechat(previous => {
      if (!(sidechatId in previous)) return previous;
      const next = { ...previous };
      delete next[sidechatId];
      return next;
    });
    setPendingBySidechat(previous => {
      if (!(sidechatId in previous)) return previous;
      const next = { ...previous };
      delete next[sidechatId];
      return next;
    });
  }, []);

  // Refresh working trees whenever the workspace or session set changes —
  // a new session with a worktree, or a merged/dropped one, changes the list.
  const workingTreeShape = useMemo(() => JSON.stringify({
    workspaces: workspaces.map(workspace => [workspace.id, workspace.name, workspace.path]),
    sessions: sessions
      .filter(session => session.worktree_path)
      .map(session => [
        session.id,
        session.name,
        session.workspace_id,
        session.worktree_path,
        session.branch,
        session.archived,
      ]),
  }), [workspaces, sessions]);
  useEffect(() => {
    if (runtimeAuthStatus !== 'authenticated' || workspaces.length === 0) return;
    reloadWorkingTrees({ force: false });
  }, [reloadWorkingTrees, runtimeAuthStatus, workingTreeShape, workspaces.length]);

  // Tracks the last auto-applied worktree detection — see the auto-switch
  // effect next to appT below (appT is declared late in this component).
  const wtAutoAppliedRef = useRef<{
    sessionId: string;
    path: string;
    revision: number;
  } | null>(null);

  // Default working tree for the Files view: follow the focused session.
  // If a session has a live worktree, use it; otherwise use that session's
  // workspace primary tree; otherwise the first workspace.
  const locale = 'en' as const;
  const appT = useCallback((key: string) => EN[key] ?? key, []);

  // Protocol head Fork (proposal §10.6): the session dropdown menu's entry.
  // Wired with the store-explicit hooks because this component mounts ABOVE
  // the operation providers; failure surfacing shares the per-turn control's
  // settled-toast helper. One fork at a time; dispatch mints a target id and
  // the originating tab follows its canonical session:created/state_sync.
  const [forkHeadRunId, setForkHeadRunId] = useState<string>();
  const forkHeadRun = useStoreOperationRun(operationStore, forkHeadRunId);
  useForkRunSettledToast(forkHeadRun, appT);
  const forkHeadForking = pendingRuns.some(run => run.name === 'session.forkSession');
  const handleForkHead = useCallback(() => {
    if (!activeSessionId || forkControl?.enabled !== true || forkHeadForking) return;
    const run = dispatchHeadFork(ops.dispatch, activeSessionId);
    setForkHeadRunId(run.id);
  }, [activeSessionId, forkControl, forkHeadForking, ops]);

  // Unresolved-reload wiring (Phase 3a, proposal §4.3): a timed-out run
  // (timeout expiry or socket close — fired by the dispatcher's onUnresolved)
  // triggers a targeted canonical reload of the affected entity, causally
  // after the command, then reconciles the run's unresolved overlays against
  // the fresh values: matches absorb silently, mismatches drop with a
  // "change may not have been applied" warning. Covers the session (incl.
  // queue) and workspace entity prefixes plus the drag-reorder whole-list
  // keys (`session-order:*`); `pending:` create keys
  // and `approval:` runs have no overlays to reconcile.
  const reloadUnresolvedEntity = useCallback(async (entityKey: string) => {
    // Drag-reorder overlays (2026-08-29): the overlay value is the scope's
    // ordered id array; the fresh canonical order columns reproduce it when
    // the command landed (the deep-compare in reconcileUnresolvedEntity
    // absorbs a matching array silently).
    if (entityKey.startsWith('session-order:')) {
      const [, scope, rawParent] = entityKey.split(':');
      const parentId = !rawParent || rawParent === '$' ? null : rawParent;
      const fresh = await loadSessions();
      // The Tasks rail (the `task` scope) is gone: only repo order remains.
      const ids = scope === 'workspace'
        ? sortSessionsForRail(fresh.filter(s => s.pinned_at == null
            && (parentId === null ? s.workspace_id == null : s.workspace_id === parentId)))
          .map(s => s.id)
        : [];
      reconcileUnresolvedEntity(operationStore, entityKey, () => ids, appT);
      setSessions(fresh);
      return;
    }
    if (entityKey.startsWith('session:')) {
      const sessionId = entityKey.slice('session:'.length).split(':')[0]!;
      const fresh = await loadSessions();
      const session = fresh.find(s => s.id === sessionId);
      reconcileUnresolvedEntity(operationStore, entityKey, field =>
        // Canonical queues live outside Session (no targeted queue loader —
        // read the latest canonical queue state).
        field === QUEUE_OVERLAY_FIELD
          ? queueBySessionRef.current[sessionId] ?? []
          : session?.[field as keyof Session], appT);
      setSessions(fresh);
      return;
    }
    if (entityKey === WORKSPACE_LIST_ENTITY_KEY || entityKey.startsWith('workspace:')) {
      const fresh = await loadWorkspaces();
      if (entityKey === WORKSPACE_LIST_ENTITY_KEY) {
        reconcileUnresolvedEntity(operationStore, entityKey, () => fresh.map(w => w.id), appT);
      } else {
        const workspaceId = entityKey.slice('workspace:'.length).split(':')[0];
        const workspace = fresh.find(w => w.id === workspaceId);
        reconcileUnresolvedEntity(operationStore, entityKey,
          field => workspace?.[field as keyof Workspace], appT);
      }
      setWorkspaces(fresh);
    }
  }, [operationStore, appT]);
  useEffect(() => {
    unresolvedReloadRef.current = entityKey => { void reloadUnresolvedEntity(entityKey); };
  }, [reloadUnresolvedEntity]);

  const {
    wtView,
    setWtView,
    apps,
    wbTabs,
    allWbTabs,
    setWbTabs,
    activeTabByGroup,
    setViewState,
    fileReveal,
    restoreChatPanelForSession,
    fileRehype,
    sheetActions,
    viewedWorkingTreeId,
    handleOpenWith,
    openWorkingTreeFileWith,
    activateRail,
    openFileInSheet,
    openWorkspaceInSheet,
    openRelativeFileHref,
    openUrlInBrowser,
    openConversationUrl,
    showChangesDiff,
    openTranscriptDiffInSheet,
    openCommitInSheet,
    revalidateHistoryTabs,
    addTerminalTab,
    addBrowserTab,
  } = useWorkbench({
    authStatus: runtimeAuthStatus,
    dispatch: ops.dispatch,
    sessions,
    activeSessionId,
    activeSession,
    activeWorkspace,
    workspaces,
    workingTrees,
    conversationLinkTarget: displayConfig?.conversation_link_target,
    onShowBrowserPanel: () => ide.setRightView('browser'),
    terminalPreferences: displayConfig?.terminal ?? DEFAULT_TERMINAL_PREFERENCES,
    terminalSystemShell: terminalOptions?.system_shell ?? '',
    mode,
    t: appT,
    onSurfaceCommand: () => { retireSettingsScrollRef.current(); },
    onRevealTab: (group, id) => { revealDocRef.current(group, id); },
  });

  // ─── System notifications (renderer fallback) ────────────────────────────
  // The Host's `attention` message is the single signal source; this client
  // is only a delivery end. Desktop-navigation handling is defined further
  // down (it needs selectSession); the socket layer reaches the latest
  // handler through this ref, and suppression reads the latest view context
  // through the other — both assigned during render like the sibling refs.
  const desktopNavigationRef = useRef<(target: GianDesktopNavigationTarget) => void>(() => {});
  const handleDesktopNavigationRef = useRef<
    (
      target: GianDesktopNavigationTarget,
      isCurrent?: () => boolean,
      sessionOnly?: boolean,
    ) => DesktopNavigationDelivery | Promise<DesktopNavigationDelivery>
  >(() => 'pending');
  const sessionSnapshotReadyRef = useRef(false);
  const navigationRetryRef = useRef<DesktopNavigationRetry>({ retry: null });
  const navigationGenerationRef = useRef(0);
  const userIntentSequenceRef = useRef(0);
  const sessionCanonRef = useRef(createSessionCanon());
  const pendingNavigationRef = useRef<PendingSessionNavigation | null>(null);
  const navigationBusyGenerationRef = useRef<number | null>(null);
  const desktopResumeRef = useRef(false);
  const resumeNavigationRef = useRef<(request: PendingSessionNavigation) => void>(() => {});
  const recoveredForkRef = useRef<(sessionId: string) => void>(() => {});
  const onSessionSnapshot = useCallback((): void => {
    sessionSnapshotReadyRef.current = true;
    // Subscribe retries only its own deferred desktop target. An in-app
    // request stays here, with its list mode and run id intact.
    desktopResumeRef.current = true;
    try {
      navigationRetryRef.current.retry?.();
    } finally {
      desktopResumeRef.current = false;
    }
    const still = pendingNavigationRef.current;
    if (
      still
      && still.generation === navigationGenerationRef.current
      && navigationBusyGenerationRef.current !== still.generation
    ) {
      resumeNavigationRef.current(still);
    }
  }, []);
  const notificationContextRef = useRef(visibleSurfaces);
  notificationContextRef.current = visibleSurfaces;
  const handleAttentionMessage = useCallback((message: AttentionMessage) => {
    maybeNotifyForAttention(message, {
      visible: notificationContextRef.current,
      // Renderer fallback localizes the semantic event in the UI language;
      // legacy title/body messages pass through untouched.
      localizeEvent: event => appT(`attention.event.${event}`),
      untitledLabel: appT('attention.untitledConversation'),
      onClick: () => {
        // Renderer-fallback click (native path is read by main with the
        // desktop token): read exactly the notified generation, then navigate.
        if (isScheduleConfirmationAttentionMessage(message)) {
          void markInboxRefRead(message.inbox_ref);
          desktopNavigationRef.current({
            type: 'schedule_confirmation',
            confirmationId: message.target.confirmation_id,
            controlSessionId: message.session_id,
            ...(message.session_name ? { sessionName: message.session_name } : {}),
            inboxRef: message.inbox_ref,
          });
          return;
        }
        if (message.inbox_ref) {
          void markInboxRefRead(message.inbox_ref);
        }
        desktopNavigationRef.current(
          message.schedule
            ? {
                type: 'schedule',
                scheduleId: message.schedule.schedule_id,
                runId: message.schedule.run_id,
              }
            : {
                type: 'session',
                sessionId: message.session_id,
                turn: message.turn,
                kind: message.kind,
                ...(message.inbox_ref ? { inboxRef: message.inbox_ref } : {}),
                // R-UI4: the exact entry, as the native path carries it.
                ...(message.target ? { target: message.target } : {}),
              },
        );
      },
    });
  }, [appT]);

  // A file selected from the transcript underbar's Diff panel opens the
  // Diffs rail on that exact turn's scope and jumps panel 2's multi-diff
  // view to the file's block. It intentionally steals the view.
  const showLastTurnChanges = (session: Session, turn: number, path: string) => {
    const wtId = viewedWorkingTreeId(session);
    if (wtId) {
      applyChangesScopeRequest(
        wtId,
        'lastturn',
        { sessionId: session.id, turn },
        session.id,
      );
      requestChangesDiffAnchor(wtId, path, session.id);
    }
    showChangesDiff();
  };

  // The Files, Changes and History views show one working tree: picked by
  // hand (one pick shared by the three, remembered), else the focused
  // conversation's.
  const [filesPick, setFilesPick] = useState<FilesPick | null>(() => readFilesPick());
  const shownTree = shownWorkingTree(filesPick, viewedWorkingTreeId(activeSession), activeSessionId);
  const shownTreeId = shownTree.workingTreeId;
  const shownTreeOwnerId = shownTree.ownerSessionId;

  // Git History (Issue #3): when a fetch reports refsChanged for the shown
  // tree, the use-history store raises `moved` — revalidate every open commit
  // tab of that tree against the host so a commit that became unreachable
  // gets the ORPHANED tag + snapshot banner instead of silently closing.
  const historyMovementRevision = useHistoryMovementRevision(shownTreeId, shownTreeOwnerId);
  useEffect(() => {
    if (historyMovementRevision === 0 || !shownTreeId) return;
    const tabs = wbTabs.filter(t =>
      t.group === 'history' && t.kind === 'commit' && t.workingTreeId === shownTreeId && t.commitSha);
    if (tabs.length === 0) return;
    let cancelled = false;
    void Promise.all(tabs.map(async tab => {
      try {
        const result = await loadGitHistoryCommitReachability(shownTreeId, tab.commitSha!);
        return { sha: tab.commitSha!, unreachable: !result.reachable };
      } catch (err) {
        return {
          sha: tab.commitSha!,
          // A missing object is conclusively orphaned. Transport/Host errors
          // are inconclusive and must not clear an existing ORPHANED marker.
          unreachable: err instanceof GitHistoryRequestError && err.code === 'history_commit_not_found'
            ? true
            : undefined,
        };
      }
    })).then(results => {
      if (cancelled) return;
      const bySha = new Map(results.map(result => [result.sha, result.unreachable]));
      revalidateHistoryTabs(shownTreeId, sha => bySha.get(sha));
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyMovementRevision, shownTreeId, shownTreeOwnerId]);

  useAppSocket({
    authStatus: runtimeAuthStatus,
    ws,
    sessionsRef,
    sessionCanonRef,
    itemsBySessionRef,
    activeSessionIdRef,
    pendingFirstMessageRef,
    setWsState,
    setWsAttempt,
    setAuthed,
    setWorkspaces,
    refreshWorkingTrees,
    setSessions,
    setSideChats,
    sideChatsRef,
    setItemsBySidechat,
    setPendingBySidechat,
    setSystemConfig,
    setRunner,
    setActiveSessionId,
    setItemsBySession,
    setPendingBySession,
    setQueueBySession,
    setPlanStateBySession,
    markSessionHistoryLive,
    rebuildSessionHistory,
    operationStore,
    ops,
    translate: appT,
    onAttention: handleAttentionMessage,
    onSessionSnapshot,
    onSessionCreatedSelect: () => {
      if (modeRef.current !== 'sessions') chooseMode('sessions');
    },
    onRecoveredForkSession: sessionId => { recoveredForkRef.current(sessionId); },
    isTranscriptDetached: sessionId => historyBySessionRef.current[sessionId]?.detachedFromLatest === true,
  });

  const selectSession = useSessionSelection({
    sessionsRef,
    setActiveSessionId,
    restoreChatPanelForSession,
    ops,
  });

  // Timer deep links (Issue #51): the transcript's schedule provenance tag
  // opens the Timer detail; a bound-session Run opens its control
  // conversation with the transcript focused on the scheduled Turn.
  const cancelNavigationIntent = useCallback(() => {
    userIntentSequenceRef.current = noteUserNavigationIntent();
    // The ref above dies on reload. Drop the stored fork open now so a later
    // fork arrival cannot treat this leave as if it never happened.
    retireForkNavigationIntent();
    navigationGenerationRef.current += 1;
    pendingNavigationRef.current = null;
    retireSettingsScrollRef.current();
    retireSessionReveal();
  }, []);
  cancelNavigationIntentRef.current = cancelNavigationIntent;
  const claimNavigationIntent = useCallback((
    request: Omit<PendingSessionNavigation, 'generation'>,
  ): PendingSessionNavigation => {
    userIntentSequenceRef.current = noteUserNavigationIntent();
    retireForkNavigationIntent();
    retireSettingsScrollRef.current();
    // The previous navigation's reveal intent dies here; the rail reveal for
    // THIS target is posted by commitSessionNavigation once the surface is
    // resolved, so a superseded intent can never scroll the rail later.
    retireSessionReveal();
    const generation = navigationGenerationRef.current + 1;
    navigationGenerationRef.current = generation;
    const next: PendingSessionNavigation = { ...request, generation };
    pendingNavigationRef.current = next;
    // A read-only archived view is dropped by any newer explicit navigation.
    setReadOnlySession(previous => previous && previous.id !== request.sessionId ? null : previous);
    // A pending exact-message focus is one-shot navigation state: any newer
    // intent retires it (search/Inbox set theirs right after this claim).
    setMessageFocus(null);
    return next;
  }, []);
  const navigationStillCurrent = useCallback((
    generation: number,
    subscribeIsCurrent?: () => boolean,
  ) => navigationGenerationRef.current === generation && (subscribeIsCurrent?.() ?? true), []);
  const clearNavigationRequest = useCallback((generation: number) => {
    if (pendingNavigationRef.current?.generation === generation) pendingNavigationRef.current = null;
  }, []);
  // A newer in-app choice acknowledges the desktop target it replaced so the
  // main process does not deliver it again. A newer desktop click must not
  // be acknowledged by the older delivery.
  const supersededDelivery = useCallback((
    request: PendingSessionNavigation,
    subscribeIsCurrent?: () => boolean,
  ): DesktopNavigationDelivery => {
    if (subscribeIsCurrent && !subscribeIsCurrent()) return 'dropped';
    return request.desktopTarget ? 'settled' : 'dropped';
  }, []);
  const trackNavigationDelivery = useCallback((
    request: PendingSessionNavigation,
    delivery: DesktopNavigationDelivery,
  ) => {
    if (
      delivery === 'pending'
      && navigationGenerationRef.current === request.generation
      && pendingNavigationRef.current == null
    ) {
      pendingNavigationRef.current = request;
    }
  }, []);

  const openSchedule = useCallback((scheduleId: string) => {
    cancelNavigationIntent();
    setTimerScheduleId(scheduleId);
    startTransition(() => {
      setMode('timer');
      bumpNavSeq();
    });
  }, [bumpNavSeq, cancelNavigationIntent]);

  const commitSessionNavigation = useCallback((
    action: Exclude<SessionNavigationAction, { kind: 'unavailable' }>,
    focusRunId?: string,
  ) => {
    // Every explicit session selection (rail row, search, Inbox, desktop
    // notification) also reveals the row in the owning rail. The request is
    // consumed by the mounted rail once the row renders; a newer navigation
    // supersedes an unconsumed one.
    requestSessionReveal({ sessionId: action.sessionId });
    startTransition(() => {
      setMode('sessions');
      selectSession(action.sessionId);
      setViewState('main');
      if (focusRunId) setFocusScheduleRun({ sessionId: action.sessionId, runId: focusRunId });
      bumpNavSeq();
    });
  }, [bumpNavSeq, selectSession, setViewState]);

  const applySessionTarget = useCallback((
    sessionId: string,
    session: Pick<Session, 'archived'> | null,
    requestedListMode: ConversationListMode | null,
    focusRunId?: string,
    allowArchivedReadOnly?: boolean,
  ): boolean => {
    const action = resolveSessionNavigation(
      { sessionId },
      {
        mode: modeRef.current,
        explicitListMode: explicitListModeRef.current,
        requestedListMode,
        session: session ? { archived: session.archived } : null,
        allowArchivedReadOnly,
      },
    );
    if (action.kind === 'unavailable') {
      toast({
        kind: 'warning',
        message: appT(action.reason === 'archived'
          ? 'navigation.sessionArchived'
          : 'navigation.sessionMissing'),
      });
      return false;
    }
    commitSessionNavigation(action, focusRunId);
    return true;
  }, [appT, commitSessionNavigation]);

  const loadMissingSession = useCallback(async (
    request: PendingSessionNavigation,
    subscribeIsCurrent?: () => boolean,
  ): Promise<DesktopNavigationDelivery> => {
    const alive = () => navigationStillCurrent(request.generation, subscribeIsCurrent);
    if (!alive()) return supersededDelivery(request, subscribeIsCurrent);
    navigationBusyGenerationRef.current = request.generation;
    const baselineSnapshot = sessionCanonRef.current.snapshot;
    const baselineRevision = sessionCanonRef.current.facts.get(request.sessionId)?.revision ?? 0;
    const canonMoved = () => {
      const canon = sessionCanonRef.current;
      const fact = canon.facts.get(request.sessionId);
      return canon.snapshot !== baselineSnapshot || (fact?.revision ?? 0) !== baselineRevision;
    };
    // A snapshot or lifecycle write that landed after this request started is
    // newer than the list body, even when the body arrives later.
    const settleFromNewerCanon = (
      listBody: Session | null,
      archivedRow?: Session | null,
    ): DesktopNavigationDelivery => {
      if (!alive()) return supersededDelivery(request, subscribeIsCurrent);
      const fact = sessionCanonRef.current.facts.get(request.sessionId);
      if (fact?.disposition === 'archived') {
        if (request.allowArchivedReadOnly && archivedRow) {
          setReadOnlySession(archivedRow);
          applySessionTarget(
            request.sessionId,
            archivedRow,
            request.requestedListMode,
            request.focusRunId,
            true,
          );
        } else {
          applySessionTarget(
            request.sessionId,
            { archived: 1 },
            request.requestedListMode,
            request.focusRunId,
          );
        }
      } else if (fact?.disposition === 'active') {
        const canonical = sessionsRef.current.find(session =>
          session.id === request.sessionId && session.archived !== 1) ?? null;
        if (canonical) {
          applySessionTarget(
            request.sessionId,
            canonical,
            request.requestedListMode,
            request.focusRunId,
          );
        } else if (listBody && listBody.archived !== 1) {
          const adopted = sessionWithCanonicalMembership(listBody, fact.task_id);
          if (!alive()) return supersededDelivery(request, subscribeIsCurrent);
          sessionsRef.current = [
            adopted,
            ...sessionsRef.current.filter(session => session.id !== adopted.id),
          ];
          setSessions(previous => [
            adopted,
            ...previous.filter(session => session.id !== adopted.id),
          ]);
          if (!alive()) return supersededDelivery(request, subscribeIsCurrent);
          applySessionTarget(
            request.sessionId,
            adopted,
            request.requestedListMode,
            request.focusRunId,
          );
        } else {
          applySessionTarget(request.sessionId, null, request.requestedListMode, request.focusRunId);
        }
      } else {
        applySessionTarget(request.sessionId, null, request.requestedListMode, request.focusRunId);
      }
      clearNavigationRequest(request.generation);
      return 'settled';
    };
    try {
      let active: Session[];
      try {
        active = await loadSessions();
      } catch {
        if (!alive()) return supersededDelivery(request, subscribeIsCurrent);
        return 'pending';
      }
      if (!alive()) return supersededDelivery(request, subscribeIsCurrent);
      const found = active.find(session => session.id === request.sessionId) ?? null;
      // A read-only archived target never settles from canon alone — it needs
      // the full archived row, so it always proceeds to the archive list.
      const archivedReadOnlyPath = request.allowArchivedReadOnly === true
        && sessionCanonRef.current.facts.get(request.sessionId)?.disposition === 'archived';
      if (canonMoved() && !archivedReadOnlyPath) return settleFromNewerCanon(found);
      if (found && found.archived !== 1 && !archivedReadOnlyPath) {
        if (!alive()) return supersededDelivery(request, subscribeIsCurrent);
        sessionsRef.current = [
          found,
          ...sessionsRef.current.filter(session => session.id !== found.id),
        ];
        setSessions(previous => [
          found,
          ...previous.filter(session => session.id !== found.id),
        ]);
        if (!alive()) return supersededDelivery(request, subscribeIsCurrent);
        applySessionTarget(
          request.sessionId,
          found,
          request.requestedListMode,
          request.focusRunId,
        );
        clearNavigationRequest(request.generation);
        return 'settled';
      }
      let archivedFound: Session | null = found?.archived === 1 ? { ...found, archived: 1 } : null;
      if (!archivedFound) {
        try {
          const hit = (await loadArchivedSessions()).find(session => session.id === request.sessionId) ?? null;
          archivedFound = hit ? { ...hit, archived: 1 as const } : null;
        } catch {
          // The archive query failed. Absence is not confirmed, so the
          // desktop target stays unacknowledged and can be retried.
          if (!alive()) return supersededDelivery(request, subscribeIsCurrent);
          return 'pending';
        }
      }
      if (!alive()) return supersededDelivery(request, subscribeIsCurrent);
      if (canonMoved()) return settleFromNewerCanon(found, archivedFound);
      if (archivedFound && request.allowArchivedReadOnly) {
        setReadOnlySession(archivedFound);
      }
      applySessionTarget(
        request.sessionId,
        archivedFound,
        request.requestedListMode,
        request.focusRunId,
        request.allowArchivedReadOnly,
      );
      clearNavigationRequest(request.generation);
      return 'settled';
    } finally {
      if (navigationBusyGenerationRef.current === request.generation) {
        navigationBusyGenerationRef.current = null;
      }
    }
  }, [applySessionTarget, clearNavigationRequest, navigationStillCurrent, supersededDelivery]);

  // Latest canonical row, then the live assign overlay. A previous render's
  // display list must not outrank a lifecycle update from this turn.
  const navigationSession = useCallback((sessionId: string): Session | null => {
    const fact = sessionCanonRef.current.facts.get(sessionId);
    if (fact?.disposition === 'deleted' || fact?.disposition === 'archived') return null;
    const canonical = sessionsRef.current.find(session => session.id === sessionId) ?? null;
    if (!canonical || canonical.archived === 1) return null;
    return applySessionOverlays(
      canonical,
      operationStore.getEntityOverlays(sessionEntityKey(canonical.id)),
    );
  }, [operationStore]);

  const continueSessionRequest = useCallback((
    request: PendingSessionNavigation,
    subscribeIsCurrent?: () => boolean,
  ): DesktopNavigationDelivery | Promise<DesktopNavigationDelivery> => {
    if (!navigationStillCurrent(request.generation, subscribeIsCurrent)) {
      return supersededDelivery(request, subscribeIsCurrent);
    }
    const fact = sessionCanonRef.current.facts.get(request.sessionId);
    if (fact?.disposition === 'deleted' || (fact?.disposition === 'archived' && !request.allowArchivedReadOnly)) {
      applySessionTarget(
        request.sessionId,
        fact.disposition === 'archived'
          ? { archived: 1 as const }
          : null,
        request.requestedListMode,
        request.focusRunId,
      );
      clearNavigationRequest(request.generation);
      return 'settled';
    }
    // A desktop delivery parks until the first session snapshot: the REST
    // session list can predate the snapshot's task ownership, so a local hit
    // must not settle it early (and must not be acknowledged). In-app
    // requests may still settle from local knowledge.
    if (request.desktopTarget && !sessionSnapshotReadyRef.current) return 'pending';
    const local = navigationSession(request.sessionId);
    if (local) {
      applySessionTarget(
        request.sessionId,
        local,
        request.requestedListMode,
        request.focusRunId,
      );
      clearNavigationRequest(request.generation);
      return 'settled';
    }
    if (!sessionSnapshotReadyRef.current) return 'pending';
    return loadMissingSession(request, subscribeIsCurrent);
  }, [applySessionTarget, clearNavigationRequest, loadMissingSession, navigationSession, navigationStillCurrent, supersededDelivery]);

  const openExistingSession = useCallback((request: {
    sessionId: string;
    requestedListMode?: ConversationListMode | null;
    focusRunId?: string;
    allowArchivedReadOnly?: boolean;
  }) => {
    const requestedListMode = request.requestedListMode ?? null;
    if (requestedListMode === 'sessions') rememberExplicitListMode(requestedListMode);
    const pending = claimNavigationIntent({
      sessionId: request.sessionId,
      requestedListMode,
      focusRunId: request.focusRunId,
      ...(request.allowArchivedReadOnly ? { allowArchivedReadOnly: true } : {}),
    });
    void Promise.resolve(continueSessionRequest(pending)).then(delivery => {
      trackNavigationDelivery(pending, delivery);
    });
  }, [claimNavigationIntent, continueSessionRequest, rememberExplicitListMode, trackNavigationDelivery]);

  const openScheduledTurn = useCallback((sessionId: string, runId: string) => {
    openExistingSession({ sessionId, focusRunId: runId });
  }, [openExistingSession]);

  const openTimerConversation = useCallback((sessionId: string) => {
    openExistingSession({ sessionId });
  }, [openExistingSession]);

  useEffect(() => {
    const screenshot = desktopBridge()?.screenshot;
    if (!screenshot) return;
    const offCaptured = screenshot.onCaptured(capture => {
      if (capture.target.kind === 'im') {
        finishImCapture(capture);
        return;
      }
      void routeScreenshotCapture(capture, {
        findSession: sessionId =>
          sessionsRef.current.find(session => session.id === sessionId) ?? null,
        upload: (sessionId, blob, filename) =>
          dispatchAttachmentUpload(ops.dispatch, { sessionId, blob, filename }),
        onSelectSession: session => {
          openExistingSession({ sessionId: session.id });
        },
      }).then(result => {
        if (result.ok) return;
        toast({
          kind: 'error',
          message: appT(result.reason === 'missing-target'
            ? 'screenshot.targetMissing'
            : 'screenshot.uploadFailed'),
        });
      }).catch(() => {
        toast({ kind: 'error', message: appT('screenshot.restoreFailed') });
      });
    });
    const offError = screenshot.onError(error => {
      if (error === 'attachment-too-large') {
        toast({ kind: 'error', message: appT('screenshot.tooLarge') });
        return;
      }
      const key = error === 'permission-denied'
        ? 'screenshot.permissionDenied'
        : error === 'shortcut-unavailable'
          ? 'screenshot.shortcutUnavailable'
          : error === 'busy'
            ? 'screenshot.busy'
            : error === 'no-target'
              ? 'screenshot.noTarget'
              : 'screenshot.captureFailed';
      toast({ kind: 'error', message: appT(key) });
    });
    return () => {
      offCaptured();
      offError();
    };
  }, [appT, openExistingSession, ops.dispatch]);

  const handleDesktopNavigation = useCallback((
    target: GianDesktopNavigationTarget,
    isCurrent?: () => boolean,
    sessionOnly = false,
  ): DesktopNavigationDelivery | Promise<DesktopNavigationDelivery> => {
    if (isCurrent && !isCurrent()) return 'dropped';
    // A bot's DM reply (its thread replies included) is notified as a turn of
    // the bot's own session. With the conversations on this Host the owner
    // talks to the bot in its DM: open that conversation, as the sidebar's
    // bot row does — not the bot's own session.
    // R-UI4: a notification about one conversation entry opens that
    // conversation, a thread reply in its right sidebar at the reply. (A
    // Worker's approval carries a `session` target: its own session, below.)
    const entry = target.type === 'session' && !sessionOnly ? channelEntryOf(target) : null;
    if (entry && channelEntryRef.current(entry)) {
      cancelNavigationIntent();
      ide.updateWorkbench(state => openTab(state, { kind: 'conversation', channelId: entry.channel_id }, { preview: false }));
      return 'settled';
    }
    if (target.type === 'session' && !sessionOnly) {
      const dm = notificationDmRef.current(target.sessionId);
      const openDm = (channelId: string): DesktopNavigationDelivery => {
        if (isCurrent && !isCurrent()) return 'dropped';
        cancelNavigationIntent();
        botLandingRef.current(channelId, target.kind);
        ide.updateWorkbench(state => openTab(state, { kind: 'conversation', channelId }, { preview: false }));
        return 'settled';
      };
      if (typeof dm === 'string') return openDm(dm);
      if (dm) {
        return dm.then(channelId => (channelId ? openDm(channelId) : handleDesktopNavigationRef.current(target, isCurrent, true)));
      }
    }
    if (target.type === 'settings') {
      cancelNavigationIntent();
      const link = setSettingsLink(settingsLinkForDesktopTarget(target));
      chooseMode(link.section === 'agents' ? 'agents' : 'settings');
      return 'settled';
    }
    if (target.type === 'schedule') {
      cancelNavigationIntent();
      openSchedule(target.scheduleId);
      return 'settled';
    }
    if (target.type === 'schedule_confirmation') {
      // Same arbitration as session targets: a newer user choice (or a newer
      // notification) supersedes this delivery before and after the hydrate.
      const request = claimNavigationIntent({
        sessionId: target.controlSessionId,
        requestedListMode: null,
      });
      return resolveScheduleConfirmationNavigation(
        {
          confirmationId: target.confirmationId,
          controlSessionId: target.controlSessionId,
          inboxRef: target.inboxRef,
        },
        {
          hydrate: hydrateScheduleConfirmations,
          findConfirmation: confirmationId =>
            getScheduleConfirmationsSnapshot()
              .confirmations.find(entry => entry.id === confirmationId),
          focus: focusScheduleConfirmation,
          openControlSession: sessionId =>
            openExistingSession({ sessionId, allowArchivedReadOnly: true }),
          unavailable: () => {
            toast({ kind: 'warning', message: appT('navigation.confirmationUnavailable') });
          },
          isCurrent: () => navigationStillCurrent(request.generation, isCurrent),
        },
      ).then(outcome => {
        if (outcome === 'superseded') return supersededDelivery(request, isCurrent);
        clearNavigationRequest(request.generation);
        return outcome === 'pending' ? 'pending' as const : 'settled' as const;
      });
    }
    if (desktopResumeRef.current) {
      const pending = pendingNavigationRef.current;
      if (
        pending?.desktopTarget
        && pending.generation === navigationGenerationRef.current
        && sameDesktopSessionTarget(pending.desktopTarget, target)
      ) {
        return continueSessionRequest(pending, isCurrent);
      }
      // This desktop delivery is still the subscribe-current one, but a newer
      // in-app choice owns the view. Acknowledge it without opening it.
      return 'settled';
    }
    const request = claimNavigationIntent({
      sessionId: target.sessionId,
      requestedListMode: null,
      desktopTarget: target,
      // A notification may outlive its session's archive — open read-only.
      allowArchivedReadOnly: true,
    });
    return continueSessionRequest(request, isCurrent);
  }, [
    activateRail, appT, cancelNavigationIntent, claimNavigationIntent,
    continueSessionRequest, ide, openExistingSession, openSchedule,
  ]);
  handleDesktopNavigationRef.current = handleDesktopNavigation;

  // Inbox → precise navigation (Issue #53): session targets reuse the
  // navigation-generation arbitration (a newer user choice wins); repair /
  // pairing / update targets open the owning Settings section or page, the
  // same surfaces a desktop notification click resolves to. The panel has
  // already marked the exact generation read before this runs.
  const openInboxItemTarget = useCallback((item: InboxItemPublic) => {
    const target = item.target;
    switch (target.type) {
      case 'session': {
        // A bot's own session (its approval, its question): its DM, at the
        // waiting decision — never the old bot view (as a notification click).
        const dm = notificationDmRef.current(target.session_id);
        if (dm) {
          const land = (channelId: string | null) => {
            if (!channelId) { openExistingSession({ sessionId: target.session_id, allowArchivedReadOnly: true }); return; }
            cancelNavigationIntent();
            botLandingRef.current(channelId, target.interaction_id ? 'approval' : 'turn-completed');
            ide.updateWorkbench(state => openTab(state, { kind: 'conversation', channelId }, { preview: false }));
          };
          if (typeof dm === 'string') land(dm); else void dm.then(land);
          return;
        }
        // The navigation claim retires any older focus; the exact
        // turn/interaction focus is set after the claim so it survives it.
        openExistingSession({ sessionId: target.session_id, allowArchivedReadOnly: true });
        if (target.interaction_id || target.turn !== null) {
          setMessageFocus({
            sessionId: target.session_id,
            nonce: Date.now(),
            ...(target.interaction_id ? { interactionId: target.interaction_id } : {}),
            ...(target.turn !== null ? { turn: target.turn } : {}),
          });
        }
        return;
      }
      case 'system_repair':
        cancelNavigationIntent();
        if (target.repair === 'schedule') {
          startTransition(() => setMode('timer'));
        } else if (target.repair === 'account') {
          setSettingsLink('account');
          chooseMode('settings');
        } else {
          startTransition(() => setMode('agents'));
        }
        return;
      case 'schedule_confirmation': {
        // The exact confirmation card is the actionable detail (focused so
        // it surfaces over older pending cards with the observed Inbox ref);
        // the control conversation opens read-only-aware for context.
        const controlSessionId = item.display.kind === 'schedule.confirmation'
          ? item.display.control_session_id
          : null;
        if (item.display.kind === 'schedule.confirmation') {
          focusScheduleConfirmation(item.display.confirmation_id, {
            id: item.id,
            generation: item.generation,
          });
        }
        if (controlSessionId) {
          openExistingSession({ sessionId: controlSessionId, allowArchivedReadOnly: true });
        }
        return;
      }
      case 'pairing':
        // Remote & Devices was removed in 0.8.2: General, with the notice.
        cancelNavigationIntent();
        setSettingsLink('remote');
        chooseMode('settings');
        return;
      case 'update':
        cancelNavigationIntent();
        if (target.product === 'gian') {
          setSettingsLink('updates');
          chooseMode('settings');
        } else {
          startTransition(() => setMode('agents'));
        }
        return;
      case 'unavailable':
        toast({ kind: 'warning', message: appT('navigation.sessionMissing') });
        return;
    }
  }, [activateRail, appT, cancelNavigationIntent, ide, openExistingSession]);

  // Global search targets (Issue #168): every kind routes through the same
  // navigation arbitration as Inbox/notification clicks and lands on the
  // EXACT object — a workspace/worktree opens its Workbench detail tab, an
  // agent selects on the Agents page, an Inbox hit opens that item's detail,
  // a message hit focuses its transcript identity (bounded context window
  // via the Host context route when unloaded; the short document id rides
  // along, the long message identity never enters a URL).
  const [messageFocus, setMessageFocus] = useState<{
    sessionId: string;
    messageId?: string;
    interactionId?: string;
    turn?: number;
    nonce: number;
    turnId?: string;
    documentId?: string;
    textRevision?: string;
  } | null>(null);
  const [agentFocus, setAgentFocus] = useState<{ id: string; nonce: number } | null>(null);
  // The Connectors section shows assistant connectors + MCP; skills, hooks
  // and rules stay one click away on the same page until their new home is decided.
  const openSearchTarget = useCallback((result: SearchResult) => {
    const target = result.target;
    setPaletteOpen(false);
    switch (target.type) {
      case 'session':
        // The navigation claim retires any older focus; the exact target
        // focus is set after the claim so it survives it.
        openExistingSession({ sessionId: target.session_id, allowArchivedReadOnly: target.archived });
        if (target.message_id) {
          setMessageFocus({
            sessionId: target.session_id,
            messageId: target.message_id,
            nonce: Date.now(),
            ...(target.turn_id ? { turnId: target.turn_id } : {}),
            ...(target.turn !== undefined ? { turn: target.turn } : {}),
            ...(target.text_revision ? { textRevision: target.text_revision } : {}),
            documentId: result.id,
          });
        }
        return;
      case 'workspace':
        // A repo opens as a tab in the focused pane.
        cancelNavigationIntent();
        openWorkspaceInSheet(target.workspace_id);
        return;
      case 'worktree': {
        // Resolve through the real working-tree inventory — never decode an
        // ext: path here. wt: rows open their owning session; ws:/ext: rows
        // open the owning workspace's detail. Unknown id → explicit
        // unavailable, never a wrong page.
        const tree = workingTrees.find(entry => entry.id === target.working_tree_id);
        if (target.session_id) {
          openExistingSession({ sessionId: target.session_id, allowArchivedReadOnly: target.archived });
          return;
        }
        if (tree) {
          cancelNavigationIntent();
          // Exact tree focus in the Git pane; the inventory id is recomputed
          // for each row (ext paths are encoded from the row, never decoded).
          openWorkspaceInSheet(tree.workspace_id, target.working_tree_id);
        } else {
          toast({ kind: 'warning', message: appT('navigation.sessionMissing') });
        }
        return;
      }
      case 'task': {
        // The Tasks view is gone (owner 2026-12-07); a Task hit (an older
        // Host still indexes Tasks) opens Messages, on the Task's latest
        // chat when it has one — its row shows under its repo.
        const latestChat = displaySessions
          .filter(session => session.task_id === target.task_id && session.archived === 0)
          .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
        if (latestChat) {
          openExistingSession({ sessionId: latestChat.id, requestedListMode: 'sessions' });
          return;
        }
        cancelNavigationIntent();
        ide.setSidebarView('messages');
        chooseMode('sessions');
        return;
      }
      case 'agent':
        cancelNavigationIntent();
        setAgentFocus({ id: target.agent_id, nonce: Date.now() });
        startTransition(() => setMode('agents'));
        return;
      case 'schedule':
        openSchedule(target.schedule_id);
        return;
      case 'inbox':
        // The Inbox panel is gone (0.7.0): a hit opens what the item is about.
        void loadInboxItem(target.inbox_id)
          .then(item => openInboxItemTarget(item))
          .catch(() => toast({ kind: 'error', message: appT('inbox.actionFailed') }));
        return;
    }
  }, [appT, cancelNavigationIntent, chooseMode, displaySessions, ide, openExistingSession, openSchedule, openWorkspaceInSheet, workingTrees]);

  // Settings deep link from search: same rail activation as the desktop
  // settings target, then scroll the real anchor — a control anchor when the
  // hit is control-level, else the section anchor. Standalone sections
  // (archive) render their own page: select, never scroll-spin.
  const settingsScrollTimerRef = useRef<number | null>(null);
  const settingsScrollRequestRef = useRef(0);
  const settingsItemRef = useRef<SettingsItemKey>(settingsLocation.section);
  settingsItemRef.current = settingsLocation.section;
  const retireSettingsScroll = () => {
    settingsScrollRequestRef.current += 1;
    if (settingsScrollTimerRef.current !== null) {
      window.clearTimeout(settingsScrollTimerRef.current);
      settingsScrollTimerRef.current = null;
    }
  };
  retireSettingsScrollRef.current = retireSettingsScroll;
  const openSettingsSection = useCallback((key: NavKey | SettingsItemKey, anchorId?: string | null) => {
    // Drop any previous scroll before this command's own reveal. Archive
    // has no anchor; it must still clear a font-size timer.
    retireSettingsScrollRef.current();
    setPaletteOpen(false);
    const link = setSettingsLink(key);
    chooseMode(link.section === 'agents' ? 'agents' : 'settings');
    // Rail activation and a mode hop both retire surface/navigation commands.
    // Arm only after those calls so this request is not cancelled by the
    // reveal that belongs to it.
    if (link.anchor === false) return;
    const targetId = anchorId ?? link.anchor;
    if (!targetId) return;
    const request = settingsScrollRequestRef.current + 1;
    settingsScrollRequestRef.current = request;
    // Settings is a section of its own (0.7.0): the request belongs to it.
    const ownerMode: Mode = link.section === 'agents' ? 'agents' : 'settings';
    let attempts = 0;
    let arrived = modeRef.current === ownerMode;
    const tryScroll = () => {
      if (settingsScrollRequestRef.current !== request) return;
      if (settingsItemRef.current !== link.section) {
        if (settingsScrollTimerRef.current !== null) {
          window.clearTimeout(settingsScrollTimerRef.current);
          settingsScrollTimerRef.current = null;
        }
        return;
      }
      const mode = modeRef.current;
      if (mode === ownerMode) arrived = true;
      else if (arrived) {
        // The user left the page this request belongs to. Do not scroll when
        // they come back.
        settingsScrollRequestRef.current += 1;
        if (settingsScrollTimerRef.current !== null) {
          window.clearTimeout(settingsScrollTimerRef.current);
          settingsScrollTimerRef.current = null;
        }
        return;
      }
      const anchor = document.getElementById(targetId);
      // The settings body stays mounted on Timer/Agents. The sheet hides with
      // inline display:none, so a [hidden] check still scrolls the concealed
      // control and consumes the request before the page switch.
      if (anchor && !elementIsLayoutHidden(anchor)) {
        anchor.scrollIntoView({ behavior: 'smooth', block: 'start' });
        settingsScrollTimerRef.current = null;
        return;
      }
      attempts += 1;
      if (attempts < 40 && settingsScrollRequestRef.current === request) {
        settingsScrollTimerRef.current = window.setTimeout(tryScroll, 50);
      } else settingsScrollTimerRef.current = null;
    };
    settingsScrollTimerRef.current = window.setTimeout(tryScroll, 0);
  }, [chooseMode, setSettingsLink]);
  useEffect(() => () => {
    retireSettingsScrollRef.current();
  }, []);

  desktopNavigationRef.current = target => {
    void handleDesktopNavigation(target);
  };
  resumeNavigationRef.current = request => {
    void Promise.resolve(continueSessionRequest(request)).then(delivery => {
      trackNavigationDelivery(request, delivery);
    });
  };
  recoveredForkRef.current = sessionId => {
    const sequence = peekForkNavigationSequence(sessionId);
    if (sequence == null) return;
    // A newer open or page leave already deleted this record. What remains
    // is a fork the reloaded document has not superseded.
    if (!forkBeatsUserIntent(sequence, userIntentSequenceRef.current)) {
      consumeForkNavigation(sessionId);
      return;
    }
    const local = sessionsRef.current.find(session => session.id === sessionId) ?? null;
    if (!local || local.archived === 1) {
      consumeForkNavigation(sessionId);
      return;
    }
    userIntentSequenceRef.current = sequence;
    navigationGenerationRef.current += 1;
    pendingNavigationRef.current = null;
    retireSettingsScrollRef.current();
    consumeForkNavigation(sessionId);
    applySessionTarget(sessionId, local, null);
  };

  useEffect(() => {
    const navigation = desktopBridge()?.navigation;
    if (!navigation) return;
    // Read the handler through the ref. Resubscribing on every mode change
    // would drop a cold-start target before it is acknowledged.
    return subscribeDesktopNavigation(
      navigation,
      (target, isCurrent) => handleDesktopNavigationRef.current(target, isCurrent),
      navigationRetryRef.current,
    );
  }, []);

  // A Gian Tool request is an intentional view change and opens immediately.
  // Direct git worktree evidence is weaker: wait for the Turn to finish, then
  // ask once before changing the view-level checkout. Neither path changes
  // Agent/Proxy/Terminal cwd or sends a continuation Turn.
  useEffect(() => {
    const detected = activeSession?.detected_worktree_path;
    if (!activeSession || !detected) return;
    const source = activeSession.detected_worktree_source ?? 'agent';
    const revision = activeSession.detected_worktree_revision ?? 0;
    const appliedMarker = source === 'gian_tool' ? `${detected}#${revision}` : detected;
    const last = wtAutoAppliedRef.current;
    if (last
      && last.sessionId === activeSession.id
      && last.path === detected
      && last.revision === revision) return;
    const action = decideWorktreeViewRequest({
      source,
      status: activeSession.status,
      processed: readWtAutoApplied(activeSession.id) === appliedMarker,
    });
    if (action === 'wait') return;
    if (action === 'ignore') {
      wtAutoAppliedRef.current = { sessionId: activeSession.id, path: detected, revision };
      return;
    }
    const tree = workingTrees.find(t => t.path === detected);
    if (!tree) return;
    wtAutoAppliedRef.current = { sessionId: activeSession.id, path: detected, revision };
    writeWtAutoApplied(activeSession.id, appliedMarker);
    if (action === 'open') {
      setWtView({ sessionId: activeSession.id, wtId: tree.id });
      toast({
        kind: 'success',
        message: appT('worktree.autoSwitched').replace('{name}', tree.branch ?? tree.label),
      });
      return;
    }
    const sessionId = activeSession.id;
    void confirmDialog({
      title: appT('worktree.adopt.title'),
      message: appT('worktree.adopt.message').replace('{name}', tree.branch ?? tree.label),
      dangerMessage: appT('worktree.adopt.consequence'),
      confirmLabel: appT('worktree.adopt.confirm'),
      danger: true,
    }).then(accepted => {
      if (!accepted) return;
      setWtView({ sessionId, wtId: tree.id });
      toast({
        kind: 'success',
        message: appT('worktree.adopted').replace('{name}', tree.branch ?? tree.label),
      });
    });
  }, [
    activeSession?.id,
    activeSession?.detected_worktree_path,
    activeSession?.detected_worktree_source,
    activeSession?.detected_worktree_revision,
    activeSession?.status,
    workingTrees,
    appT,
    setWtView,
  ]);

  useEffect(() => {
    setWbTabs(prev => prev.map(tab => {
      if (tab.kind === 'settings') return { ...tab, name: appT('sheet.tab.settings') };
      if (tab.kind === 'plan') return { ...tab, name: appT('sheet.tab.plan') };
      if (tab.kind === 'changes') return { ...tab, name: appT('inspector.changes') };
      return tab;
    }));
  }, [appT]);

  // ─── Path breadcrumb (V2 topbar) ─────────────────────────────────────────
  // The breadcrumb (and the Diffs/Files rails) follow the VIEWED working tree
  // — the branch picker's override included.
  const activeWtForSession = activeSession
    ? workingTrees.find(t => t.id === viewedWorkingTreeId(activeSession))
    : null;
  const activeWorktreeName = activeWtForSession
    ? worktreeDisplayName(activeWtForSession)
    : null;
  const {
    pathSegments,
    sessionMenu,
    branchMenu,
    onRenameSubmit: handleRenameSubmit,
    onRenameCancel: handleRenameCancel,
    onRenameStart: handleRenameStart,
  } = useTopbarModel({
    mode,
    activeSession,
    activeWorkspace,
    activeWorktreeName,
    workingTrees,
    refreshWorkingTrees,
    wtView,
    setWtView,
    viewedWorkingTreeId,
    activeSessionRecovering: activeSessionId != null
      && pendingRuns.some(run => run.name === 'session.recover'
        && run.entityKey === sessionEntityKey(activeSessionId)),
    // Side Chats bound to the active session (proposal §10.5.4): the delete
    // confirm must list them — closing the parent permanently closes them.
    activeSessionSideChats: activeSideChats,
    forkHead: {
      control: forkControl,
      forking: forkHeadForking,
      onFork: handleForkHead,
    },
    ops,
    t: appT,
  });


  const sessionMainHandlers = useSessionCommands({
    ops,
    sessionsRef,
  });

  // ─── IDE workbench (0.7.0 Track A) ─────────────────────────────────────
  // Panes and tabs own what the main area shows. App's navigation state
  // (mode + selection) follows the focused pane's active tab, and every
  // navigation (rows, search, notifications, history) lands as a tab there.
  const wb = ide.layout.workbench;
  const focusedPaneState = focusedPane(wb);
  const focusedTab = activeTab(focusedPaneState);
  useEffect(() => {
    if (hostConversations) ide.updateWorkbench(state => normalizeImUtilityTabs(state, false));
  }, [hostConversations, ide]);
  // The Worker its bot's page shows (M5.10); read here, before any early return.
  const focusedBotWorker = useBotWorker(focusedTab?.ref.kind === 'bot' ? focusedTab.ref.botId : null);
  const sessionById = useMemo(() => new Map(displaySessions.map(session => [session.id, session])), [displaySessions]);
  const findSession = useCallback((sessionId: string): Session | undefined =>
    sessionById.get(sessionId)
    ?? fetchedWorkerSessions[sessionId]
    ?? (readOnlySession?.id === sessionId ? readOnlySession : undefined),
  [fetchedWorkerSessions, readOnlySession, sessionById]);
  const sessionViewActive = focusedTab?.ref.kind === 'chat' && focusedTab.ref.sessionId === activeSessionId;
  // A bot's own conversation shows the bot in the top bar (bots have no
  // workspace) and has the bot's entries in its menu.
  const botBySession = useMemo(
    () => new Map((bots ?? []).flatMap(bot => (bot.sessionId ? [[bot.sessionId, bot] as const] : []))),
    [bots],
  );
  // 0.7.6 (owner): nothing opens a bot's own session (the 0.7.3 bot view)
  // any more. A chat tab for one — the sidebar's bot row, a notification, a
  // Worker's "From <bot>", Activity, a connector, Timer, search, the Inbox,
  // a tab restored from 0.7.5 — becomes the bot's DM conversation, made
  // first when the bot has none yet. (A Host without the conversations
  // keeps the bot view: there is no DM to go to.)
  const botDmPendingRef = useRef(new Set<string>());
  const openBotDm = useCallback((botId: string) => {
    if (!hostConversations) return;
    const { store } = hostConversations;
    const open = (channelId: string) => ide.updateWorkbench(state => openTab(state, { kind: 'conversation', channelId }, { preview: false }));
    const known = store.getSnapshot().directoryLoaded ? dmChannelForBot(botId, store.getSnapshot().directory) : null;
    if (known) { open(known); return; }
    if (botDmPendingRef.current.has(botId)) return;
    botDmPendingRef.current.add(botId);
    const name = bots?.find(bot => bot.id === botId)?.name ?? '';
    const failed = () => toast({ kind: 'warning', message: appT('conversations.bot.dmUnavailable').split('{bot}').join(name) });
    void resolveBotDm(botId, store, ensureBotConversation).then(channelId => {
      if (channelId) open(channelId);
      else failed();
    }, failed).finally(() => botDmPendingRef.current.delete(botId));
  }, [hostConversations, ide, bots, appT]);
  useLayoutEffect(() => {
    if (!hostConversations) return;
    const stray = ide.layout.workbench.panes.flatMap(pane => pane.tabs.flatMap(tab => {
      const bot = tab.ref.kind === 'chat' ? botBySession.get(tab.ref.sessionId) : undefined;
      return bot ? [{ id: tab.id, botId: bot.id }] : [];
    }));
    if (stray.length === 0) return;
    ide.updateWorkbench(state => closeTabs(state, stray.map(item => item.id)));
    for (const { botId } of stray) openBotDm(botId);
  }, [hostConversations, ide, ide.layout.workbench, botBySession, openBotDm]);
  const [instructionsBot, setInstructionsBot] = useState<BotView | null>(null);
  const [renameBot, setRenameBot] = useState<BotView | null>(null);
  const [lookBot, setLookBot] = useState<BotView | null>(null);
  const dirtyTabs = useDirtyTabs();
  const paneOfChat = useCallback((sessionId: string | null): string | null =>
    sessionId ? paneOfTab(ide.layoutRef.current.workbench, tabKey({ kind: 'chat', sessionId })) : null,
  [ide.layoutRef]);

  /** How the next navigation should land: which pane, preview or kept. */
  interface OpenIntent {
    target?: PaneTarget;
    relativeTo?: string;
    preview?: boolean;
    /** Only for a navigation to this tab (any other one ignores it). */
    match?: (ref: TabRef) => boolean;
    expires: number;
  }
  const openIntentRef = useRef<OpenIntent | null>(null);
  const setOpenIntent = useCallback((intent: Omit<OpenIntent, 'expires'>, ttlMs = 15_000) => {
    openIntentRef.current = { ...intent, expires: Date.now() + ttlMs };
  }, []);
  // The new-chat tab that submitted a create: the created chat replaces it.
  const pendingNewChatRef = useRef<{ tabId: string; since: number } | null>(null);

  // Automation names title their tabs (the sidebar list reports them).
  const [scheduleNames, setScheduleNames] = useState<Record<string, string>>({});
  const navTarget: TabRef | null = mode === 'settings' || mode === 'agents' ? { kind: 'settings' }
    : mode === 'timer' ? (timerScheduleId
      ? { kind: 'automations', scheduleId: timerScheduleId, ...(scheduleNames[timerScheduleId] ? { name: scheduleNames[timerScheduleId] } : {}) }
      : { kind: 'automations' })
    : mode === 'sessions' && activeSessionId ? { kind: 'chat', sessionId: activeSessionId }
    : null;
  const navKey = navTarget ? tabKey(navTarget) : '';
  const navKeyRef = useRef(navKey);
  navKeyRef.current = navKey;

  // Navigation → tabs: the target shows in the focused pane (or where it
  // already is; or where an open intent sends it).
  useEffect(() => {
    const quietAt = quietModeSwitchRef.current;
    quietModeSwitchRef.current = null;
    if (quietAt !== null && quietAt === navSeq) return;
    if (!navTarget) return;
    const pendingIntent = openIntentRef.current;
    const intent = pendingIntent && pendingIntent.expires >= Date.now()
      && (!pendingIntent.match || pendingIntent.match(navTarget))
      ? pendingIntent
      : null;
    if (intent || (pendingIntent && pendingIntent.expires < Date.now())) openIntentRef.current = null;
    const pendingNew = pendingNewChatRef.current;
    const createdAtMs = navTarget.kind === 'chat'
      ? parseHostTimestampMs(findSession(navTarget.sessionId)?.created_at)
      : Number.NaN;
    const created = navTarget.kind === 'chat' && pendingNew
      ? ((!Number.isNaN(createdAtMs) && createdAtMs >= pendingNew.since - 5_000)
        || (Date.now() - pendingNew.since <= 15_000))
      : false;
    if (pendingNew && created) pendingNewChatRef.current = null;
    ide.updateWorkbench(state => {
      if (pendingNew && created && findTab(state, pendingNew.tabId) && !findTab(state, tabKey(navTarget))) {
        return activateTab(replaceTabRef(state, pendingNew.tabId, navTarget), tabKey(navTarget));
      }
      const kept = navTarget.kind === 'settings'
        || (navTarget.kind === 'automations' && !navTarget.scheduleId);
      return openTab(state, navTarget, {
        preview: intent?.preview ?? !kept,
        ...(intent?.target ? { target: intent.target } : {}),
        ...(intent?.relativeTo ? { relativeTo: intent.relativeTo } : {}),
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navKey, navSeq]);

  // Tabs → navigation: focusing a tab (click, close, pane focus, restart)
  // makes its conversation or page the app's current one.
  const focusedTabId = focusedTab?.id ?? '';
  useEffect(() => {
    const tab = focusedTab;
    if (!tab || tab.id === navKeyRef.current) return;
    const ref = tab.ref;
    switch (ref.kind) {
      case 'chat':
        openExistingSession({ sessionId: ref.sessionId, allowArchivedReadOnly: true });
        return;
      case 'settings':
        if (modeRef.current !== 'settings' && modeRef.current !== 'agents') chooseMode('settings');
        return;
      case 'automations':
        setTimerScheduleId(ref.scheduleId ?? null);
        if (modeRef.current !== 'timer') chooseMode('timer');
        return;
      default:
        // A tab with no mode of its own (a bot page, a channel, the new-chat
        // page…): leaving Settings, Agents or Timer onto it ends that mode,
        // quietly, so no stale mode lingers behind the tab (v0.8.4 B1
        // follow-up: the root of the New session bug).
        if (modeRef.current === 'settings' || modeRef.current === 'agents' || modeRef.current === 'timer') quietSessionsMode();
        return;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusedTabId]);

  // Nothing open any more: forget the selection, so choosing the same
  // conversation again opens it.
  const anyTabOpen = wb.panes.some(pane => pane.tabs.length > 0);
  useEffect(() => {
    if (anyTabOpen) return;
    if (selectedSessionId) setActiveSessionId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anyTabOpen]);

  // A conversation deleted (or archived and not open read-only) closes its
  // tabs; documents closed elsewhere close theirs.
  useEffect(() => {
    const facts = sessionCanonRef.current.facts;
    ide.updateWorkbench(state => pruneTabs(state, tab => {
      const ref = tab.ref;
      if (ref.kind === 'chat' || ref.kind === 'panel') {
        const disposition = facts.get(ref.sessionId)?.disposition;
        if (disposition === 'deleted') return false;
        if (disposition === 'archived' && readOnlySession?.id !== ref.sessionId) return false;
        return true;
      }
      if (ref.kind === 'doc' && ref.docId) return allWbTabs.some(sheetTab => sheetTab.id === ref.docId);
      return true;
    }));
  }, [allWbTabs, ide, readOnlySession, sessions]);

  // Viewing a tab marks its conversation read (the other pane too), including
  // a bot tab when it is showing the bot's own conversation (not a Worker).
  const visibleChatIds = wb.panes
    .map(pane => activeTab(pane))
    .flatMap(tab => {
      if (tab?.ref.kind === 'chat') return [tab.ref.sessionId];
      if (tab?.ref.kind === 'bot' && !botWorker(tab.ref.botId)) {
        const { botId } = tab.ref;
        const sid = bots?.find(candidate => candidate.id === botId)?.sessionId;
        return sid ? [sid] : [];
      }
      return [];
    });
  const visibleChatKey = visibleChatIds.join('\n');
  // Only over a ready connection: at launch the session list arrives before
  // the socket is ready, and a write sent then is dropped and rolled back,
  // which ran this effect again at once — a restored tab on an unread
  // conversation looped until React gave up. A try that did not succeed is
  // not repeated for the same update of the conversation (until it changes
  // or the connection comes back), so a refusal cannot loop either.
  const markReadTries = useRef(new Map<string, { runId: string; updatedAt: string }>());
  const markReadReady = wsState === 'open' && authed;
  useEffect(() => {
    if (!markReadReady) {
      markReadTries.current.clear();
      return;
    }
    for (const sessionId of visibleChatIds) {
      const session = sessionById.get(sessionId);
      if (session?.unread !== 1 || session.status === 'running' || session.status === 'pending') continue;
      const tried = markReadTries.current.get(sessionId);
      if (tried && tried.updatedAt === session.updated_at
        && ops.store.getRun(tried.runId)?.phase !== 'confirmed') continue;
      const run = ops.dispatch('session.setUnread', { sessionId, unread: false });
      markReadTries.current.set(sessionId, { runId: run.id, updatedAt: session.updated_at });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleChatKey, sessionById, ops, markReadReady]);

  // The other pane's conversations stream live too: the Host follows them
  // with events:subscribe_set (sent again on every reconnect). Once it
  // starts following one, its transcript is read once more and later events
  // merge by call id.
  const backgroundKey = backgroundSessionIds.join('\n');
  useEffect(() => {
    if (!(wsState === 'open' && authed)) return;
    requestFollowedSessions(backgroundSessionIds, frame => ws.send(frame));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backgroundKey, wsState, authed, ws]);
  useEffect(() => onSessionsFollowed(sessionIds => {
    for (const sessionId of sessionIds) {
      const session = sessionsRef.current.find(candidate => candidate.id === sessionId)
        ?? fetchedWorkerSessionsRef.current[sessionId];
      if (session) resyncTranscript(sessionId, session.executor);
    }
  }), [resyncTranscript]);
  const followedSessions = useFollowedSessions();
  // Fallback until the Host follows a conversation (or for a Host without
  // the set): refresh it when its state changes, and every few seconds
  // while it is working.
  const polledSessionIds = backgroundSessionIds.filter(id => !followedSessions.has(id));
  const backgroundSignature = polledSessionIds
    .map(id => {
      const session = sessionById.get(id) ?? fetchedWorkerSessions[id];
      return session ? `${id}:${session.status}:${session.updated_at}` : id;
    })
    .join('\n');
  useEffect(() => {
    if (!(wsState === 'open' && authed)) return;
    for (const sessionId of polledSessionIds) {
      const session = sessionById.get(sessionId) ?? fetchedWorkerSessions[sessionId];
      if (session) refreshTranscript(sessionId, session.executor);
    }
    const working = polledSessionIds.filter(id => {
      const status = (sessionById.get(id) ?? fetchedWorkerSessions[id])?.status;
      return status === 'running' || status === 'pending';
    });
    if (working.length === 0) return;
    const timer = window.setInterval(() => {
      for (const sessionId of working) {
        const session = sessionsRef.current.find(candidate => candidate.id === sessionId)
          ?? fetchedWorkerSessionsRef.current[sessionId];
        if (session) refreshTranscript(sessionId, session.executor);
      }
    }, 4_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backgroundSignature, wsState, authed, refreshTranscript]);

  /** Run `fn` once `sessionId` is the active conversation (a click in the
   *  other pane focuses it first; file opening follows the active one). */
  const pendingWhenActiveRef = useRef<{ sessionId: string; run: () => void; expires: number } | null>(null);
  const runWhenActive = useCallback((sessionId: string, run: () => void) => {
    if (activeSessionIdRef.current === sessionId) { run(); return; }
    pendingWhenActiveRef.current = { sessionId, run, expires: Date.now() + 5_000 };
    if (paneOfChat(sessionId) !== ide.layoutRef.current.workbench.focusedPaneId) {
      openExistingSession({ sessionId });
    }
  }, [ide.layoutRef, openExistingSession, paneOfChat]);
  useEffect(() => {
    const pending = pendingWhenActiveRef.current;
    if (!pending || pending.sessionId !== activeSessionId) return;
    pendingWhenActiveRef.current = null;
    if (pending.expires >= Date.now()) pending.run();
  }, [activeSessionId]);

  // ─── Panel 2 › Preview (0.8 M9, Rev 3–5) ───────────────────────────────
  // Its own tabs: a single click opens an ephemeral tab, a double click pins.
  // 0.8 (Q24): with a Session sidebar and Panel 2 both open on a narrow
  // window, the app sidebar collapses so the chat keeps a usable width.
  const anySessionSide = useAnySessionSide();
  const setSidebarCollapsed = ide.setSidebarCollapsed;
  // Q24 order: the left sidebar collapses first — also whenever Panel 2
  // alone would leave Panel 1 under its minimum — before internal
  // sidebars overlay and, last, Panel 2 folds (IdeShell).
  useEffect(() => {
    if (ide.layout.right.view == null || typeof window === 'undefined') return;
    const current = ide.layoutRef.current;
    const squeezed = window.innerWidth - current.right.width - current.sidebar.width < PANEL1_MIN_WIDTH;
    if (!squeezed && (!anySessionSide || window.innerWidth >= NARROW_AUTO_COLLAPSE_PX)) return;
    // Fires on the transition only, so the user can reopen the sidebar.
    if (!current.sidebar.collapsed) setSidebarCollapsed(true);
  }, [anySessionSide, ide.layout.right.view, ide.layoutRef, setSidebarCollapsed]);

  /** Which pane surface last held user focus: Workbench (Panel 1) or Preview (Panel 2). */
  const activeSurfaceRef = useRef<'workbench' | 'preview'>('workbench');
  useEffect(() => {
    if (ide.layout.right.view !== 'preview') activeSurfaceRef.current = 'workbench';
  }, [ide.layout.right.view]);

  const openInPreview = useCallback((ref: PreviewRef, pin: boolean) => {
    updatePreview(state => openPreview(state, ref, { pin }));
    ide.setRightView('preview');
    activeSurfaceRef.current = 'preview';
  }, [ide]);

  const confirmClosePreviewTab = useCallback(async (tab: PreviewTab): Promise<boolean> => {
    if (tab.ref.kind !== 'sidechat') return true;
    // Close on a Side Chat deletes permanently.
    const accepted = await confirmDialog({
      title: appT('sidechat.close'),
      message: sideChatCloseConfirmMessage(appT),
      danger: true,
      confirmLabel: appT('sidechat.closeConfirm.confirmLabel'),
    });
    if (accepted) ops.dispatch('sidechat.close', { sidechatId: tab.ref.sideChatId });
    return accepted;
  }, [appT, ops]);

  const closeActivePreviewTab = useCallback(async () => {
    const previewState = getPreview();
    const active = previewState.tabs.find(tab => tab.id === previewState.activeId) ?? previewState.tabs.at(-1);
    if (!active) return;
    if (!(await confirmClosePreviewTab(active))) return;
    updatePreview(state => closePreview(state, active.id));
    if (getPreview().tabs.length === 0) {
      activeSurfaceRef.current = 'workbench';
      ide.setRightView(null);
    }
  }, [confirmClosePreviewTab, ide]);
  /** Run a Sheet opener (diff, commit, path outside a tree) so its document
   *  lands in Preview. */
  const openDocInPreview = useCallback((sessionId: string | null, pin: boolean, open: () => void) => {
    const run = () => {
      docIntentRef.current = { target: 'focused', expires: Date.now() + 15_000, toPreview: { pin } };
      open();
    };
    if (sessionId) runWhenActive(sessionId, run); else run();
  }, [runWhenActive]);
  /** A path from a Session (its File sidebar, a path chip): a file in a
   *  known tree opens in the editor view, anything else through the Sheet. */
  const openPathInPreview = (sessionId: string | null, absolutePath: string, pin: boolean, line?: number | null) => {
    const target = fileTabTarget(absolutePath);
    if (target) openInPreview({ kind: 'file', ...target, ...(line ? { line } : {}) }, pin);
    else openDocInPreview(sessionId, pin, () => { void openFileInSheetRef.current(absolutePath, pin, line ?? undefined); });
  };
  // What a conversation's clicks reach (M1.12, Q20): paths and sent
  // pictures go to Preview, web URLs to Browser. Stable for the context.
  const previewRouteRef = useRef({ openPathInPreview, openInPreview, openUrlInBrowser });
  previewRouteRef.current = { openPathInPreview, openInPreview, openUrlInBrowser };
  const previewRoute = useMemo<PreviewRoute>(() => ({
    openPath: (path, options) => previewRouteRef.current.openPathInPreview(null, path, options?.pin ?? false, options?.line ?? null),
    openAttachment: (attachment, options) => previewRouteRef.current.openInPreview({ kind: 'attachment', ...attachment }, options?.pin ?? false),
    openUrl: url => previewRouteRef.current.openUrlInBrowser(url),
  }), []);

  // Documents (files, diffs, commits, worktrees) open as main-area tabs.
  const DOC_GROUPS: ReadonlySet<SheetGroup> = useMemo(() => new Set<SheetGroup>(['files', 'diffs', 'history', 'workspaces']), []);
  const docIntentRef = useRef<{ target: PaneTarget; relativeTo?: string; replaceTabId?: string; expires: number; toPreview?: { pin: boolean } } | null>(null);
  const [docReveals, setDocReveals] = useState<string[]>([]);
  revealDocRef.current = (group, id) => {
    if (!DOC_GROUPS.has(group)) return;
    setDocReveals(previous => previous.includes(id) ? previous : [...previous, id]);
  };
  useEffect(() => {
    if (docReveals.length === 0) return;
    const ready = docReveals.filter(id => allWbTabs.some(tab => tab.id === id));
    if (ready.length === 0) return;
    setDocReveals(previous => previous.filter(id => !ready.includes(id)));
    const intent = docIntentRef.current && docIntentRef.current.expires >= Date.now() ? docIntentRef.current : null;
    docIntentRef.current = null;
    ide.updateWorkbench(state => {
      let next = state;
      for (const id of ready) {
        const sheetTab = allWbTabs.find(tab => tab.id === id)!;
        // 0.8 (mock 8): opened from a Session's File · Git or a path chip,
        // a document goes to Panel 2 › Preview instead of Panel 1.
        if (intent?.toPreview) {
          openInPreview({
            kind: 'doc', docId: id, name: sheetTab.name,
            ...(sheetTab.kind === 'file' && sheetTab.fullPath ? { path: sheetTab.fullPath } : {}),
          }, intent.toPreview.pin);
          continue;
        }
        const ref: TabRef = {
          kind: 'doc',
          docId: id,
          ...(sheetTab.kind === 'file' && sheetTab.fullPath ? { path: sheetTab.fullPath } : {}),
          name: sheetTab.name,
        };
        if (intent?.replaceTabId && findTab(next, intent.replaceTabId)) {
          next = activateTab(replaceTabRef(next, intent.replaceTabId, ref), tabKey(ref));
          continue;
        }
        next = openTab(next, ref, {
          preview: sheetTab.preview === true,
          target: intent?.target ?? 'focused',
          ...(intent?.relativeTo ? { relativeTo: intent.relativeTo } : {}),
        });
      }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docReveals, allWbTabs]);

  const openFileInSheetRef = useRef(openFileInSheet);
  openFileInSheetRef.current = openFileInSheet;
  // 0.8 (M9.3, M9.7): documents and working-tree files from a conversation
  // or a sidebar open in Panel 2 › Preview (openPathInPreview,
  // openDocInPreview); Panel 1 no longer gets ephemeral file or doc tabs.
  /** A path in a known working tree (not an image, a PDF or a remote
   *  reference) opens in the editor; null when it does not. */
  const fileTabTarget = useCallback((absolutePath: string): { workingTreeId: string; path: string } | null => {
    if (!absolutePath.startsWith('/')) return null;
    if (/\.(png|jpe?g|gif|webp|avif|bmp|ico|tiff?|heic|heif|pdf)$/i.test(absolutePath)) return null;
    let best: { workingTreeId: string; path: string; length: number } | null = null;
    for (const tree of workingTrees) {
      const root = tree.path.replace(/\/+$/, '');
      if (!absolutePath.startsWith(`${root}/`)) continue;
      if (!best || root.length > best.length) best = { workingTreeId: tree.id, path: absolutePath.slice(root.length + 1), length: root.length };
    }
    return best ? { workingTreeId: best.workingTreeId, path: best.path } : null;
  }, [workingTrees]);

  /** Open a conversation's tab: a preview, a kept tab, or the other pane. */
  const openChatTab = useCallback((sessionId: string, options: {
    preview?: boolean;
    target?: PaneTarget;
    relativeTo?: string;
    allowArchivedReadOnly?: boolean;
  } = {}) => {
    setOpenIntent({
      preview: options.preview ?? true,
      ...(options.target ? { target: options.target } : {}),
      ...(options.relativeTo ? { relativeTo: options.relativeTo } : {}),
      match: ref => ref.kind === 'chat' && ref.sessionId === sessionId,
    });
    openExistingSession({ sessionId, ...(options.allowArchivedReadOnly ? { allowArchivedReadOnly: true } : {}) });
  }, [openExistingSession, setOpenIntent]);

  /** A Side Chat as its own tab, opposite its conversation. */
  // 0.8 (Rev 4 #5): a Side Chat opens as a tab in Panel 2 › Preview.
  const openSideChatTab = useCallback((parentSessionId: string, sideChatId: string, fromPaneId?: string | null) => {
    void fromPaneId;
    openInPreview({ kind: 'sidechat', sideChatId, parentSessionId }, true);
  }, [openInPreview]);

  /** Open what belongs to a conversation (Summary, a plan…) in the pane
   *  opposite it; a side chat opens as its own tab. */
  const openPanelTab = useCallback((sessionId: string, request: ChatPanelRequest, fromPaneId?: string | null) => {
    if (request.kind === 'sidechat') {
      openSideChatTab(sessionId, request.id, fromPaneId);
      return;
    }
    ide.updateWorkbench(state => {
      const origin = fromPaneId ?? paneOfTab(state, tabKey({ kind: 'chat', sessionId })) ?? state.focusedPaneId;
      return openTab(state, { kind: 'panel', sessionId, panel: request as PanelRequestLike }, {
        target: 'other',
        relativeTo: origin,
        preview: false,
      });
    });
  }, [ide, openSideChatTab]);

  /** "New Side Chat": a new Side Chat of the conversation, straight into a
   *  tab opposite it. */
  const startSideChatFor = useCallback((sessionId: string, fromPaneId?: string | null) => {
    const { sidechatId } = startSideChat(ops.dispatch, sessionId);
    openSideChatTab(sessionId, sidechatId, fromPaneId);
  }, [openSideChatTab, ops.dispatch]);
  const handleToggleSideChat = useCallback(() => {
    if (!activeSessionId) return;
    // The shortcut reopens the conversation's newest side chat, or starts one.
    const newest = sideChats
      .filter(entry => entry.parent_session_id === activeSessionId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    if (newest) { openSideChatTab(activeSessionId, newest.id); return; }
    if (sideChatControl?.enabled === true) startSideChatFor(activeSessionId);
  }, [activeSessionId, openSideChatTab, sideChatControl, sideChats, startSideChatFor]);

  // A side chat deleted (here or elsewhere) closes its tab.
  const knownSideChatsRef = useRef(new Set<string>());
  useEffect(() => {
    const now = new Set(sideChats.map(entry => entry.id));
    const gone = [...knownSideChatsRef.current].filter(id => !now.has(id));
    knownSideChatsRef.current = now;
    if (gone.length > 0) {
      ide.updateWorkbench(state => closeTabs(state, gone.map(id => tabKey({ kind: 'sidechat', sideChatId: id, parentSessionId: '' }))));
      updatePreview(state => prunePreview(state, tab => tab.ref.kind !== 'sidechat' || !gone.includes(tab.ref.sideChatId)));
    }
  }, [ide, sideChats]);

  // A fork opens beside the conversation it came from.
  const forkRunning = pendingRuns.some(run => run.name === 'session.forkSession' || run.name === 'session.fork');
  const forkRunningRef = useRef(false);
  useEffect(() => {
    if (forkRunning && !forkRunningRef.current) {
      const origin = paneOfChat(activeSessionIdRef.current);
      const from = activeSessionIdRef.current;
      if (origin) {
        setOpenIntent({
          target: 'other',
          relativeTo: origin,
          preview: false,
          match: ref => ref.kind === 'chat' && ref.sessionId !== from,
        }, 60_000);
      }
    }
    forkRunningRef.current = forkRunning;
  }, [forkRunning, paneOfChat, setOpenIntent]);

  const closeTabsNow = useCallback((tabs: Tab[]) => {
    for (const tab of tabs) {
      if (tab.ref.kind === 'doc' && tab.ref.docId) sheetActions.closeTab(tab.ref.docId);
      setTabDirty(tab.id, null);
    }
    ide.updateWorkbench(state => closeTabs(state, tabs.map(tab => tab.id)));
  }, [ide, sheetActions]);
  // Closing unsaved files asks first: Save / Don't save / Cancel, once for
  // all of them.
  const [unsavedClose, setUnsavedClose] = useState<{ tabs: Tab[]; dirty: Tab[] } | null>(null);
  const closeTabsWithEffects = useCallback((tabs: Tab[]) => {
    const dirty = tabs.filter(tab => isTabDirty(tab.id));
    if (dirty.length > 0) {
      setUnsavedClose({ tabs, dirty });
      return;
    }
    closeTabsNow(tabs);
  }, [closeTabsNow]);
  const closeTabWithEffects = useCallback((tab: Tab) => closeTabsWithEffects([tab]), [closeTabsWithEffects]);

  useEffect(() => {
    const notifications = desktopBridge()?.notifications;
    if (!notifications?.native) return;
    // Focus is owned by the main process (mainWindow.isFocused()); the
    // renderer reports what is on screen and which language the UI is set
    // to (main localizes semantic attention events with it). R-UI4:
    // `visibleSurfaces` (each pane's front session or conversation + open
    // thread) is additive; `visibleSessionId` is the on-screen session for a
    // main process that matches by session only — null while a conversation,
    // Settings or anything else is in front.
    const context = { visibleSessionId: visibleSessionOf(visibleSurfaces), visibleSurfaces, locale };
    void notifications.setContext(context);
  }, [visibleSurfaces, locale]);

  // An explicit session navigation (search, Inbox, notification) reveals its
  // row in Messages: bring that view back if the sidebar shows another one
  // or is folded away. Background refreshes never post an intent.
  const { setSidebarView } = ide;
  useEffect(() => {
    const expand = () => {
      if (peekSessionReveal()) setSidebarView('messages');
    };
    expand();
    return subscribeSessionReveal(expand);
  }, [setSidebarView]);

  // History (⌘[ ⌘] and the mouse's back/forward buttons): sidebar view
  // (mode) + conversation selection.
  const { canGoBack, canGoForward, navigate: navGo, jump: navJump } = useViewNav({
    mode,
    activeSessionId,
    setMode,
    setActiveSessionId,
    // 0.8 M1.6: ‹ from a bot opened out of IM returns to that IM tab (its scroll is kept per scope).
    restorePlace: place => {
      ide.setSidebarScope(place.scope);
      if (place.tabId && findTab(ide.layoutRef.current.workbench, place.tabId)) ide.updateWorkbench(state => activateTab(state, place.tabId!));
    },
  });
  /** IM → Bots & Sessions for a local bot (PRD §4.3): a real view switch ‹ comes back from. */
  const openInBots = useCallback((botId: string) => {
    const from = focusedTab?.id ?? null;
    ide.setSidebarScope('bots');
    ide.updateWorkbench(state => openTab(state, { kind: 'bot', botId }, { preview: false }));
    navJump({ scope: 'im', tabId: from }, { scope: 'bots', tabId: tabKey({ kind: 'bot', botId }) });
  }, [focusedTab?.id, ide, navJump]);
  const navigateHistory = useCallback((delta: -1 | 1) => {
    cancelNavigationIntent();
    navGo(delta);
    bumpNavSeq();
  }, [bumpNavSeq, cancelNavigationIntent, navGo]);

  // New session opens the new-chat page in the focused pane and keeps it in
  // front. Mode is Settings, Agents or Timer here only while their own tab
  // is in front (⌘N on the Settings page): leaving them onto a tab with no
  // mode resets the mode (the Tabs → navigation effect). Switching back with
  // chooseMode would bump navSeq, and the navigation effect would then
  // reopen the remembered conversation over the new tab (the 0.8.4 Bots-view
  // bug). So the switch is quiet: no navigation.
  const openNewChatTab = useCallback(() => {
    if (modeRef.current !== 'sessions') {
      rememberExplicitListMode('sessions');
      quietSessionsMode();
    }
    ide.updateWorkbench(state => openTab(state, { kind: 'new-chat' }));
  }, [ide, quietSessionsMode, rememberExplicitListMode]);

  const toggleRight = useCallback((view: RightPanelView) => {
    retireSettingsScrollRef.current();
    if (nextPanel2View(ide.layoutRef.current.right.view, view) === null) {
      ide.setRightView(null);
      return;
    }
    ide.setRightView(view);
    // Browser and Terminal reopen their last-used tab, or open a new one
    // when they have none (R5-D2). Preview has no tab infrastructure yet
    // (M9): it shows its own empty state.
    if (view !== 'preview') activateRail(view);
  }, [activateRail, ide]);

  // ⌘-toggle of Panel 2 (layout.togglePanel2) reopens the mode used last
  // (Terminal at first).
  const lastRightViewRef = useRef<RightPanelView>('terminal');
  useEffect(() => {
    if (ide.layout.right.view) lastRightViewRef.current = ide.layout.right.view;
  }, [ide.layout.right.view]);
  const toggleRightPanel = useCallback(() => {
    toggleRight(ide.layoutRef.current.right.view ?? lastRightViewRef.current);
  }, [ide, toggleRight]);

  /** Split right (R5-D3, mock 8 `--split`): a pinned duplicate of a Panel 1
   *  tab in Panel 2 › Preview; Panel 1 keeps its tab and can move on. A
   *  restored two-pane layout still moves tabs between its panes. */
  const splitRightTab = useCallback((tab: Tab) => {
    openInPreview({ kind: 'split', key: tab.id, name: '', tab: tab.ref }, true);
  }, [openInPreview]);
  const splitFocusedTab = useCallback(() => {
    const tab = activeTab(focusedPane(ide.layoutRef.current.workbench));
    if (!tab || tab.ref.kind === 'im' || tab.ref.kind === 'threads') return;
    if (ide.layoutRef.current.workbench.panes.length === 2) ide.updateWorkbench(state => splitTab(state, tab.id));
    else splitRightTab(tab);
  }, [ide, splitRightTab]);

  const handleKeymapCommand = useCallback((command: import('@gian/shared').KeymapCommand) => {
    if (command === 'app.settings') {
      chooseMode('settings');
      return;
    }
    if (command === 'session.new') {
      openNewChatTab();
      return;
    }
    if (command === 'channel.create') {
      requestCreateChannel();
      return;
    }
    if (command === 'layout.toggleSidebar') {
      ide.setSidebarCollapsed(!ide.layoutRef.current.sidebar.collapsed);
      return;
    }
    if (command === 'layout.togglePanel2' || command === 'layout.togglePanel3') {
      toggleRightPanel();
      return;
    }
    if (command === 'tool.files' || command === 'tool.diffs' || command === 'tool.history') {
      ide.setSidebarView(command === 'tool.files' ? 'files' : command === 'tool.diffs' ? 'changes' : 'history');
      return;
    }
    if (command === 'tool.browser' || command === 'tool.terminal') {
      toggleRight(command === 'tool.browser' ? 'browser' : 'terminal');
      return;
    }
    if (command === 'tool.sideChat') {
      handleToggleSideChat();
      return;
    }
    // Session lifecycle commands share the keydown path's exact gating
    // (use-app-shortcuts.ts) so palette rows are never dead buttons.
    if (command === 'session.sendOrSteer') {
      const session = activeSessionId
        ? sessionsRef.current.find(candidate => candidate.id === activeSessionId)
        : undefined;
      if (activeSessionId && session && queueSendNowEnabled({
        executor: session.executor,
        steerAdvertised: peekSteerCached(session.executor, session.agent_id),
        completed: session.completed_at != null,
      })) {
        ops.dispatch('queue.sendNow', { sessionId: activeSessionId });
      }
      return;
    }
    if (command === 'session.later') {
      // Later toggles: a Done conversation goes in, one in Later comes out.
      const session = activeSessionId ? findSession(activeSessionId) : undefined;
      if (activeSessionId && session && canToggleLater(session)) {
        ops.dispatch('session.setLater', { sessionId: activeSessionId, later: !session.later_at });
      }
      return;
    }
    if (command === 'session.archive') {
      if (activeSessionId) ops.dispatch('session.archive', { sessionId: activeSessionId, archived: true });
      return;
    }
    if (command === 'session.previous' || command === 'session.next') {
      if (displaySessions.length === 0) return;
      const current = displaySessions.findIndex(session => session.id === activeSessionId);
      const delta = command === 'session.previous' ? -1 : 1;
      const next = current < 0
        ? 0
        : (current + delta + displaySessions.length) % displaySessions.length;
      openExistingSession({ sessionId: displaySessions[next]!.id });
      return;
    }
    if (command === 'workbench.previousTab' || command === 'workbench.nextTab') {
      ide.updateWorkbench(state => cycleTab(state, command === 'workbench.previousTab' ? -1 : 1));
      return;
    }
    if (command === 'workbench.closeTab') {
      const previewFocused = ide.layoutRef.current.right.view === 'preview'
        && getPreview().tabs.length > 0
        && (
          activeSurfaceRef.current === 'preview'
          || Boolean(document.activeElement instanceof Element && document.activeElement.closest('[data-testid="panel2-preview"], [data-testid="right-panel"]'))
        );
      if (previewFocused) {
        void closeActivePreviewTab();
        return;
      }
      const tab = activeTab(focusedPane(ide.layoutRef.current.workbench));
      if (tab) closeTabWithEffects(tab);
      return;
    }
    if (command === 'navigation.back' && canGoBack) navigateHistory(-1);
    if (command === 'navigation.forward' && canGoForward) navigateHistory(1);
    if (command === 'session.rename') {
      const tab = activeTab(focusedPane(ide.layoutRef.current.workbench));
      if (tab?.ref.kind === 'bot') {
        const botId = tab.ref.botId;
        const target = bots?.find(candidate => candidate.id === botId);
        if (target) { setRenameBot(target); return; }
      }
      handleRenameStart();
    }
  }, [
    activeSessionId, bots, canGoBack, canGoForward, chooseMode, closeActivePreviewTab, closeTabWithEffects, displaySessions,
    handleRenameStart, handleToggleSideChat, ide, navigateHistory, openExistingSession, openNewChatTab,
    ops, toggleRight, toggleRightPanel,
  ]);

  useAppShortcuts({
    authenticated: runtimeAuthStatus === 'authenticated',
    activeSessionId,
    sessionsRef,
    ops,
    paletteOpen,
    disabled: hasPendingScheduleConfirmation,
    setPaletteOpen,
    onCommand: handleKeymapCommand,
  });

  // ⌘\ opens the focused tab in the other pane; the mouse's back/forward
  // buttons walk history.
  useEffect(() => {
    if (runtimeAuthStatus !== 'authenticated') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === '\\') {
        event.preventDefault();
        splitFocusedTab();
      }
    };
    const onMouse = (event: MouseEvent) => {
      if (event.button === 3 && canGoBack) { event.preventDefault(); navigateHistory(-1); }
      if (event.button === 4 && canGoForward) { event.preventDefault(); navigateHistory(1); }
    };
    document.addEventListener('keydown', onKey);
    window.addEventListener('mouseup', onMouse);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('mouseup', onMouse);
    };
  }, [canGoBack, canGoForward, navigateHistory, runtimeAuthStatus, splitFocusedTab]);

  // The Messages icon's badge (owner 2026-12-05): Needs you + Unread.

  // Beginner guide in an empty main area. "Show getting started guide" in
  // Settings brings it back.
  const gettingStartedHidden = useGettingStartedHidden();
  useEffect(() => {
    const show = () => {
      cancelNavigationIntent();
      ide.updateWorkbench(state => closeAllTabs(state, focusedPane(state).id));
    };
    window.addEventListener(SHOW_GETTING_STARTED_EVENT, show);
    return () => window.removeEventListener(SHOW_GETTING_STARTED_EVENT, show);
  }, [cancelNavigationIntent, ide]);
  const gettingStarted = gettingStartedHidden ? null : (
    <GettingStarted
      ws={ws}
      workspaces={displayWorkspaces}
      sessions={displaySessions}
      terminalPreferences={displayConfig?.terminal ?? DEFAULT_TERMINAL_PREFERENCES}
      onAddProject={() => setWsDialog({ kind: 'create' })}
      onNewChat={() => handleKeymapCommand('session.new')}
      onOpenAgents={() => { cancelNavigationIntent(); startTransition(() => { setMode('agents'); bumpNavSeq(); }); }}
    />
  );

  // The right panel: reopened after a restart with a fresh terminal or
  // browser tab; closing a tool's last tab closes the panel.
  const rightView = ide.layout.right.view;
  const rightRestoredRef = useRef(false);
  useEffect(() => {
    if (rightRestoredRef.current || runtimeAuthStatus !== 'authenticated') return;
    rightRestoredRef.current = true;
    const view = ide.layoutRef.current.right.view;
    if (view === 'browser' && !window.gianDesktop?.browser) ide.setRightView(null);
    else if (view && view !== 'preview') activateRail(view);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtimeAuthStatus]);
  // Only a mode's own last tab closing collapses Panel 2: switching to a
  // mode with fewer tabs (Preview has none yet) must not.
  const toolGroup = rightView === 'terminal' ? 'term' : rightView === 'browser' ? 'browser' : null;
  const toolTabCount = toolGroup ? allWbTabs.filter(tab => tab.group === toolGroup).length : 0;
  const toolTabCountRef = useRef({ view: rightView, count: toolTabCount });
  useEffect(() => {
    const previous = toolTabCountRef.current;
    toolTabCountRef.current = { view: rightView, count: toolTabCount };
    if (toolGroup && previous.view === rightView && previous.count > 0 && toolTabCount === 0) ide.setRightView(null);
  }, [ide, rightView, toolGroup, toolTabCount]);

  if (authStatus === 'checking') {
    return (
      <LocaleProvider locale={locale}>
        <div className="app-loading" role="status" data-testid="auth-checking" />
      </LocaleProvider>
    );
  }

  if (authStatus === 'login') {
    // Only a browser on a password Host gets here: the desktop's own Host
    // needs no password. Login dispatches auth.login (Phase 3b), so it
    // renders inside the operation providers even though the rest of the
    // app shell is not mounted yet.
    return (
      <LocaleProvider locale={locale}>
      <OperationStoreProvider store={operationStore}>
      <OperationDispatcherProvider dispatcher={ops}>
        <Suspense fallback={<div className="app-loading" role="status" />}>
          <LoginView />
        </Suspense>
      </OperationDispatcherProvider>
      </OperationStoreProvider>
      </LocaleProvider>
    );
  }

  const sessionDirectory: SessionDirectory = {
    find: sessionId => displaySessions.find(candidate => candidate.id === sessionId),
    open: sessionId => openChatTab(sessionId, { allowArchivedReadOnly: true }),
  };
  const forkControlForSession = (session: Session) => {
    if (session.id === activeSessionId && forkControl) return forkControl;
    const cached = getCatalogCached(session.executor, session.agent_id ?? null);
    if (!cached) {
      void fetchCatalogCached(session.executor, session.agent_id ?? null).catch(() => undefined);
      if (session.available_actions?.['session.fork']?.enabled === true) {
        return { visible: true as const, enabled: true };
      }
    }
    return sessionActionControlState(session, cached?.actions, 'session.fork');
  };
  const forkEntryForSession = (session: Session) => {
    const control = forkControlForSession(session);
    return {
      disabled: control.enabled !== true || forkHeadForking,
      title: control.enabled
        ? (forkHeadForking ? appT('fork.forking') : appT('fork.headTitle'))
        : (control.reason ?? appT('fork.unavailable')),
      onFork: () => {
        if (control.enabled !== true || forkHeadForking) return;
        const run = dispatchHeadFork(ops.dispatch, session.id);
        setForkHeadRunId(run.id);
      },
    };
  };
  const chatRowActions: ChatRowActions = {
    open: (sessionId, options) => openChatTab(sessionId, {
      preview: options.preview,
      ...(options.split ? { target: 'other' as const, relativeTo: ide.layoutRef.current.workbench.focusedPaneId } : {}),
    }),
    splitSide: () => otherPaneSide(ide.layoutRef.current.workbench, ide.layoutRef.current.workbench.focusedPaneId),
    rename: sessionId => runWhenActive(sessionId, () => handleRenameStart()),
    fork: sessionId => {
      const session = findSession(sessionId);
      if (!session || session.completed_at != null || botBySession.has(sessionId)) return null;
      return forkEntryForSession(session);
    },
    markUnread: sessionId => ops.dispatch('session.setUnread', { sessionId, unread: true }),
    setLater: (sessionId, input) => ops.dispatch('session.setLater', {
      sessionId,
      later: input.later,
      ...(input.remindAt !== undefined ? { remindAt: input.remindAt } : {}),
      ...(input.since !== undefined ? { since: input.since } : {}),
    }),
    pickRemindTime: sessionId => setRemindPickFor(sessionId),
  };
  // The conversation's own chrome (title and menu) for the active chat.
  const chatChrome: ChatChrome | null = activeSession ? {
    sessionId: activeSession.id,
    segments: pathSegments,
    sessionMenu,
    branchMenu,
    onRenameSubmit: handleRenameSubmit,
    onRenameCancel: handleRenameCancel,
  } : null;

  // ─── The top bar's path: where the focused pane is ──────────────────────
  const conversationMenuFor = (session: Session, paneId: string | null): ContextMenuEntry[] => {
    const isActive = session.id === activeSessionId;
    const side = paneId ? otherPaneSide(wb, paneId) : 'right';
    const bot = botBySession.get(session.id);
    const resolvedMenu: import('./components/PathBreadcrumb.js').SessionMenuActions | null = isActive && sessionMenu
      ? sessionMenu
      : session.completed_at == null
        ? {
            onRename: () => runWhenActive(session.id, () => handleRenameStart()),
            onCopyName: () => {
              try { void navigator.clipboard?.writeText(session.name || ''); } catch { /* ignore */ }
            },
            onForceRecover: () => ops.dispatch('session.recover', { sessionId: session.id }),
            recovering: pendingRuns.some(run => run.name === 'session.recover' && run.entityKey === sessionEntityKey(session.id)),
            ...(canMarkUnread(session) ? {
              onMarkUnread: () => ops.dispatch('session.setUnread', { sessionId: session.id, unread: true }),
            } : {}),
            ...(!bot ? { forkHead: forkEntryForSession(session) } : {}),
            onDelete: () => undefined,
          }
        : null;
    return conversationMenuEntries(resolvedMenu, {
      otherSide: side,
      ...(bot ? {
        bot: {
          paused: bot.pausedAt !== null,
          onEditInstructions: () => setInstructionsBot(bot),
          onEditLook: () => setLookBot(bot),
          onOpenMemory: () => ide.updateWorkbench(state => openTab(state, { kind: 'memory', botId: bot.id, path: BOT_MEMORY_CORE }, {
            target: 'other',
            relativeTo: paneId ?? paneOfTab(state, tabKey({ kind: 'chat', sessionId: session.id })) ?? state.focusedPaneId,
            preview: false,
          })),
          onDelete: () => { void deleteBotWithConfirm(bot); },
          onTogglePause: () => {
            const paused = bot.pausedAt === null;
            void pauseBot(bot.id, paused)
              .then(next => { putBot(next); invalidateBot(bot.id); })
              .catch(err => toast({ kind: 'error', message: err instanceof Error ? err.message : String(err) }));
          },
        },
      } : {}),
      // Q9: "Schedule…" targets this Session (fixed), gated on create (S02).
      ...(!bot ? {
        schedule: automationsApi().capabilities.create
          ? { onOpen: () => setScheduleSession(session) }
          : { disabled: true, title: appT('auto8.new.unavailable'), onOpen: () => undefined },
      } : {}),
      sideChat: {
        disabled: isActive ? sideChatControl?.enabled !== true : false,
        ...(isActive && sideChatControl?.enabled !== true
          ? { title: sideChatControl?.reason ?? appT('sidechat.unavailable') }
          : {}),
        onOpen: () => startSideChatFor(session.id, paneId),
      },
      sideChats: sideChats
        .filter(entry => entry.parent_session_id === session.id)
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .map((entry, index) => ({
          id: entry.id,
          label: sideChatLabel(appT, entry, index),
          onOpen: () => openSideChatTab(session.id, entry.id, paneId),
        })),
      onPinSummary: () => openPanelTab(session.id, { kind: bot ? 'activity' : 'summary' }, paneId),
      onExport: () => downloadText(
        markdownFileName(session.name, appT('coding.session.untitled')),
        conversationMarkdown(
          { name: session.name, agentName: session.agent_name ?? null },
          itemsBySession[session.id] ?? [],
          { untitled: appT('coding.session.untitled'), you: appT('convMenu.you'), agent: appT('convMenu.agent') },
        ),
      ),
      onArchive: session.archived === 1 ? null : () => sessionMainHandlers.onArchive(session.id, true),
    }, appT);
  };
  const panelTitleKey = (kind: string) => kind === 'summary' ? 'chatStatus.summary'
    : kind === 'activity' ? 'activity.title'
    : kind === 'sidechat' ? 'sidechat.title'
    : kind === 'plan' ? 'sheet.tab.plan'
    : 'ide.tab.detail';

  // ─── Tabs: title, icon, dot ────────────────────────────────────────────
  const describeTab = (tab: Tab): TabDescription => {
    const ref = tab.ref;
    switch (ref.kind) {
      case 'chat': {
        const session = findSession(ref.sessionId);
        const viewing = wb.panes.some(pane => pane.activeTabId === tab.id);
        const bot = botBySession.get(ref.sessionId);
        return {
          title: session?.name || bot?.name || appT('coding.session.untitled'),
          icon: bot
            ? <BotAvatar bot={bot} size={16} />
            : <AgentLogo proxy={(session?.proxy_plugin_id ?? session?.executor ?? null) as ProductExecutor | null} fallback={session?.agent_name || session?.executor || ''} size={16} />,
          dot: sessionTabDot(session, viewing),
        };
      }
      case 'panel': {
        const session = findSession(ref.sessionId);
        if (ref.panel.kind === 'activity') {
          // "Activity · gian-app lead" (mockup pinned Activity).
          const bot = botBySession.get(ref.sessionId);
          const name = bot?.name ?? session?.name ?? '';
          return {
            title: name ? appT('activity.tab').replace('{name}', name) : appT('activity.title'),
            icon: <ActivityIcon size={16} aria-hidden />,
          };
        }
        const label = appT(panelTitleKey(ref.panel.kind));
        return {
          title: label,
          icon: ref.panel.kind === 'sidechat' ? <MessagesSquare size={16} aria-hidden /> : <PanelRight size={16} aria-hidden />,
          tooltip: session?.name ? `${label} · ${session.name}` : label,
        };
      }
      case 'doc': {
        const sheetTab = ref.docId ? allWbTabs.find(candidate => candidate.id === ref.docId) : undefined;
        return {
          title: sheetTab?.name ?? ref.name ?? ref.path?.split('/').pop() ?? appT('ide.tab.document'),
          icon: <DocIcon kind={sheetTab?.icoKind ?? 'md'} size={16} />,
          tooltip: sheetTab?.fullPath ?? ref.path,
        };
      }
      case 'settings':
        return { title: appT('dock.settings'), icon: <SettingsIcon size={16} aria-hidden /> };
      case 'automations':
        return {
          title: ref.scheduleId
            ? (scheduleNames[ref.scheduleId] ?? ref.name ?? appT('ide.tab.automation'))
            : appT('ide.view.automations'),
          icon: <CalendarClock size={16} aria-hidden />,
        };
      case 'connectors':
        return {
          title: ref.connectorId ? (ref.name ?? appT('ide.tab.connector')) : appT('ide.view.connectors'),
          icon: <Plug size={16} aria-hidden />,
        };
      case 'new-chat':
        return { title: appT('ide.tab.newChat'), icon: <SquarePen size={16} aria-hidden /> };
      case 'sidechat': {
        const parent = findSession(ref.parentSessionId);
        const records = sideChats
          .filter(entry => entry.parent_session_id === ref.parentSessionId)
          .sort((a, b) => a.created_at.localeCompare(b.created_at));
        const index = records.findIndex(entry => entry.id === ref.sideChatId);
        const record = index >= 0 ? records[index]! : null;
        const running = record?.state === 'running' || record?.state === 'waiting_interaction';
        return {
          title: record ? `${appT('sidechat.tab.title')} · ${sideChatLabel(appT, record, index)}` : appT('sidechat.tab.title'),
          icon: <MessagesSquare size={16} aria-hidden />,
          dot: record?.status === 'unavailable' ? 'pending' : running ? 'running' : null,
          tooltip: parent ? `${appT('sidechat.tab.title')} · ${appT('sidechat.tab.from')} ${parent.name || appT('coding.session.untitled')}` : undefined,
        };
      }
      case 'file': {
        const tree = workingTrees.find(candidate => candidate.id === ref.workingTreeId);
        return {
          title: ref.path.split('/').at(-1) ?? ref.path,
          icon: <DocIcon kind={fileIcoKind(ref.path)} size={16} />,
          dot: dirtyTabs.has(tab.id) ? 'dirty' : null,
          tooltip: tree ? `${tree.path.replace(/\/+$/, '')}/${ref.path}` : ref.path,
        };
      }
      case 'conversation':
      case 'threads':
      case 'im':
        return describeHostTab(hostConversations, ref, bots ?? [], appT);
      case 'bot': {
        const bot = bots?.find(candidate => candidate.id === ref.botId);
        return {
          title: bot?.name ?? appT('bots8.bot'),
          icon: bot ? <BotAvatar bot={bot} size={16} /> : <Brain size={16} aria-hidden />,
          tooltip: bot ? `${bot.name} · ${appT('shell.scope.botsTitle')}` : undefined,
        };
      }
      case 'memory': {
        const bot = bots?.find(candidate => candidate.id === ref.botId);
        return {
          title: ref.path.split('/').at(-1) ?? ref.path,
          icon: <Brain size={16} aria-hidden />,
          dot: dirtyTabs.has(tab.id) ? 'dirty' : null,
          tooltip: bot ? `${bot.name} · ${ref.path}` : ref.path,
        };
      }
    }
  };

  const tabMenu = (tab: Tab, pane: Pane): ContextMenuEntry[] => {
    const index = pane.tabs.findIndex(candidate => candidate.id === tab.id);
    const side = otherPaneSide(wb, pane.id);
    const pinnedUtility = tab.ref.kind === 'im' || tab.ref.kind === 'threads';
    const canSplit = !pinnedUtility && (wb.panes.length === 2 || pane.tabs.length > 1);
    const entries: ContextMenuEntry[] = [
      { id: 'close', label: appT('tabs.close'), shortcut: '⌘W', onSelect: () => closeTabWithEffects(tab) },
      { id: 'close-others', label: appT('tabs.closeOthers'), disabled: pane.tabs.length < 2, onSelect: () => closeTabsWithEffects(pane.tabs.filter(candidate => candidate.id !== tab.id)) },
      { id: 'close-right', label: appT('tabs.closeRight'), disabled: index === pane.tabs.length - 1, onSelect: () => closeTabsWithEffects(pane.tabs.slice(index + 1)) },
      { id: 'close-all', label: appT('tabs.closeAll'), onSelect: () => closeTabsWithEffects(pane.tabs) },
      { kind: 'separator', id: 'sep-close' },
    ];
    if (tab.preview) entries.push({ id: 'keep-open', label: appT('tabs.keepOpen'), onSelect: () => ide.updateWorkbench(state => pinTab(state, tab.id)) });
    entries.push(wb.panes.length === 2 ? {
      id: 'split',
      label: appT(side === 'left' ? 'tabs.moveLeft' : 'tabs.moveRight'),
      icon: Columns2,
      shortcut: '⌘\\',
      disabled: !canSplit,
      onSelect: () => ide.updateWorkbench(state => splitTab(state, tab.id)),
    } : {
      id: 'split',
      label: appT('tabs.splitRight'),
      icon: Columns2,
      shortcut: '⌘\\',
      disabled: pinnedUtility,
      onSelect: () => splitRightTab(tab),
    });
    if (tab.ref.kind === 'file') {
      const ref = tab.ref;
      const tree = workingTrees.find(candidate => candidate.id === ref.workingTreeId);
      const absolute = tree ? `${tree.path.replace(/\/+$/, '')}/${ref.path}` : ref.path;
      entries.push(
        { kind: 'separator', id: 'sep-file' },
        { id: 'copy-path', label: appT('sheet.copyPath'), onSelect: () => { try { void navigator.clipboard?.writeText(absolute); } catch { /* clipboard blocked */ } } },
        { id: 'open-external', label: appT('editor.openExternal'), onSelect: () => ops.dispatch('files.openExternal', { workingTreeId: ref.workingTreeId, path: ref.path, target: { kind: 'builtin', builtin: 'default' } }) },
        { id: 'reveal', label: appT('coding.sidebar.ws.reveal'), onSelect: () => ops.dispatch('files.openExternal', { workingTreeId: ref.workingTreeId, path: ref.path, target: { kind: 'builtin', builtin: 'finder' } }) },
      );
    }
    if (tab.ref.kind === 'chat') {
      const session = findSession(tab.ref.sessionId);
      if (session) {
        entries.push({ kind: 'separator', id: 'sep-chat' });
        if (canMarkUnread(session)) {
          entries.push({ id: 'mark-unread', label: appT('rowMenu.markUnread'), onSelect: () => ops.dispatch('session.setUnread', { sessionId: session.id, unread: true }) });
        }
        const isBot = botBySession.has(session.id);
        entries.push({
          id: 'pin-summary',
          label: appT(isBot
            ? (side === 'left' ? 'convMenu.pinActivityLeft' : 'convMenu.pinActivityRight')
            : (side === 'left' ? 'convMenu.pinSummaryLeft' : 'convMenu.pinSummaryRight')),
          onSelect: () => openPanelTab(session.id, { kind: isBot ? 'activity' : 'summary' }, pane.id),
        });
      }
    }
    return entries;
  };
  const stripMenu = (pane: Pane): ContextMenuEntry[] => [
    { id: 'new-chat', label: appT('ide.tab.newChat'), icon: SquarePen, shortcut: '⌘N', onSelect: () => { ide.updateWorkbench(state => focusPane(state, pane.id)); openNewChatTab(); } },
    { kind: 'separator', id: 'sep' },
    { id: 'close-all', label: appT('tabs.closeAll'), disabled: pane.tabs.length === 0, onSelect: () => closeTabsWithEffects(pane.tabs) },
  ];

  // ─── Tab contents ──────────────────────────────────────────────────────
  /** What a bot's Activity opens, from the pane it shows in: pinning it
   *  beside the conversation, an Automation, a connector, the bot's memory,
   *  a link. */
  const activityActionsFor = (sessionId: string, paneId: string, unpin?: () => void): ActivityActions => {
    const pinnedKey = tabKey({ kind: 'panel', sessionId, panel: { kind: 'activity' } });
    return {
      pinned: wb.panes.some(candidate => candidate.tabs.some(tab => tab.id === pinnedKey)),
      pin: () => openPanelTab(sessionId, { kind: 'activity' }, paneId),
      ...(unpin ? { unpin } : {}),
      openAutomation: scheduleId => openSchedule(scheduleId),
      openConnector: (botId, bindingId, name) => ide.updateWorkbench(state =>
        openTab(state, { kind: 'connectors', connectorId: `${botId}:${bindingId}`, name }, { target: 'other', relativeTo: paneId, preview: false })),
      openMemory: botId => ide.updateWorkbench(state =>
        openTab(state, { kind: 'memory', botId, path: BOT_MEMORY_CORE }, { target: 'other', relativeTo: paneId, preview: false })),
      openUrl: openConversationUrl,
    };
  };
  const renderChatTab = (session: Session, pane: Pane, focused: boolean) => {
    const isActive = session.id === activeSessionId;
    const directory: SessionDirectory = {
      find: sessionDirectory.find,
      open: sessionId => openChatTab(sessionId, { target: 'other', relativeTo: pane.id, preview: false, allowArchivedReadOnly: true }),
      openHere: sessionId => openChatTab(sessionId, { target: { paneId: pane.id }, preview: false, allowArchivedReadOnly: true }),
      otherSide: otherPaneSide(wb, pane.id),
    };
    // 0.8 (Rev 3 §1, mock 8): a coding Session gets File · Git toggles in
    // its header and its own sidebar; its files, diffs and commits open in
    // Panel 2 › Preview. Bot conversations keep the plain chat.
    const isNonBotSession = !botBySession.has(session.id);
    const treeId = isNonBotSession ? viewedWorkingTreeId(session) : null;
    const tree = treeId ? workingTrees.find(candidate => candidate.id === treeId) ?? null : null;
    const conversation = (
        <ConversationTab
          key={session.id}
          session={session}
          workspace={displayWorkspaces.find(candidate => candidate.id === session.workspace_id) ?? null}
          items={itemsBySession[session.id] ?? []}
          history={historyBySession[session.id]}
          pending={pendingBySession[session.id] ?? false}
          queue={queueBySession[session.id] ?? []}
          plan={planStateBySession[session.id]}
          commands={sessionMainHandlers}
          fileRehype={isActive ? fileRehype : null}
          // 0.8 (mock 8 `--path`, Q20, M9.7): paths, diffs and last-turn
          // changes open in Panel 2 › Preview — a click is ephemeral.
          onOpenFile={(absolutePath, permanent, line) => openPathInPreview(session.id, absolutePath, permanent, line)}
          onOpenWebUrl={desktopBridge()?.browser ? openConversationUrl : undefined}
          onOpenRelativeFile={href => openDocInPreview(session.id, false, () => openRelativeFileHref(href))}
          onOpenDiff={item => openDocInPreview(session.id, false, () => { void openTranscriptDiffInSheet(item); })}
          onOpenPlan={payload => openPanelTab(session.id, { kind: 'plan', id: payload.id }, pane.id)}
          onOpenChat={request => openPanelTab(session.id, request, pane.id)}
          onShowLastTurnChanges={(turn, path) => openDocInPreview(session.id, false, () => showLastTurnChanges(session, turn, path))}
          onReopen={() => { ops.dispatch('task.reopenSubtask', { sessionId: session.id }); }}
          onOpenAgents={() => { cancelNavigationIntent(); startTransition(() => { setMode('agents'); bumpNavSeq(); }); }}
          onLoadOlder={() => loadOlder(session.id, session.executor)}
          onRetryHistory={() => retryHistory(session.id, session.executor)}
          onLoadMessageContext={focus => loadMessageContext(session.id, focus)}
          onReturnToLatest={() => returnSessionToLatest(session.id)}
          scheduleFocus={focused && focusScheduleRun && focusScheduleRun.sessionId === session.id
            ? { runId: focusScheduleRun.runId }
            : null}
          onConsumeScheduleFocus={() => setFocusScheduleRun(null)}
          messageFocus={messageFocus && messageFocus.sessionId === session.id
            ? {
                messageId: messageFocus.messageId,
                interactionId: messageFocus.interactionId,
                turn: messageFocus.turn,
                nonce: messageFocus.nonce,
                turnId: messageFocus.turnId,
                documentId: messageFocus.documentId,
                textRevision: messageFocus.textRevision,
              }
            : null}
          onConsumeMessageFocus={() => setMessageFocus(null)}
          directory={directory}
        />
    );
    return (
      <ChatChromeContext.Provider value={chatChrome}>
        <ActivityActionsContext.Provider value={botBySession.has(session.id) ? activityActionsFor(session.id, pane.id) : null}>
        {isNonBotSession ? (
          <SessionHeadToolsContext.Provider value={sessionId => (sessionId === session.id
            ? <SessionSideTabs sessionId={session.id} filesAvailable={!!tree} gitAvailable={!!tree?.branch} />
            : null)}>
            <SessionFrame
              sessionId={session.id}
              root={tree?.path ?? null}
              branchLine={tree?.branch ? tree.branch : null}
              filesAvailable={!!tree}
              gitAvailable={!!tree?.branch}
              folderNav={tree ? {
                root: tree.path,
                sessionLabel: displayWorkspaces.find(candidate => candidate.id === session.workspace_id)?.name ?? tree.path.split('/').filter(Boolean).at(-1) ?? tree.path,
                defaultWorkspace: folderDefaultWorkspace,
                workspaces: folderWorkspaces.filter(ws => ws.id !== session.workspace_id),
                trees: folderTrees,
                onOpenFile: (path, permanent) => openPathInPreview(session.id, path, permanent),
                onPickFolder: async () => (await pickWorkspaceFolder().catch(() => ({ path: undefined }))).path ?? null,
              } : null}
              renderStatus={() => {
                const planState = planStateBySession[session.id];
                return (
                  <SessionStatusBody
                    session={session}
                    items={itemsBySession[session.id] ?? []}
                    planText={planState?.text}
                    planCompleted={planState?.completed}
                    planStatus={planState?.status}
                    planTurn={planState?.turn}
                    onShowLastTurn={(turn, path) => openDocInPreview(session.id, false, () => showLastTurnChanges(session, turn, path))}
                  />
                );
              }}
              renderFiles={() => (
                <Inspector
                  key={`s8-files:${treeId ?? ''}`}
                  tab="files"
                  workingTreeId={treeId}
                  workingTrees={workingTrees}
                  revealFile={null}
                  activeSessionId={session.id}
                  onOpenFile={(rel, permanent) => {
                    if (!tree) return;
                    openPathInPreview(session.id, `${tree.path.replace(/\/+$/, '')}/${rel}`, permanent);
                  }}
                  canCommit={false}
                  onComposePrompt={text => injectComposerDraft(session.id, text)}
                />
              )}
              renderGitDiff={() => (
                <Inspector
                  key={`s8-changes:${treeId ?? ''}`}
                  tab="changes"
                  workingTreeId={treeId}
                  workingTrees={workingTrees}
                  revealFile={null}
                  activeSessionId={session.id}
                  onOpenFile={(rel, permanent) => {
                    if (!tree) return;
                    openPathInPreview(session.id, `${tree.path.replace(/\/+$/, '')}/${rel}`, permanent);
                  }}
                  canCommit
                  onComposePrompt={text => injectComposerDraft(session.id, text)}
                  onOpenChangesDiff={() => openDocInPreview(session.id, false, () => showChangesDiff())}
                />
              )}
              renderGitHistory={() => (
                <Suspense fallback={null}>
                  <HistoryInspector8
                    workingTreeId={treeId}
                    ownerSessionId={session.id}
                    selectedSha={null}
                    onOpenCommit={commit => {
                      if (treeId) openDocInPreview(null, false, () => openCommitInSheet({ workingTreeId: treeId, ...commit }));
                    }}
                  />
                </Suspense>
              )}
            >
              {conversation}
            </SessionFrame>
          </SessionHeadToolsContext.Provider>
        ) : conversation}
        </ActivityActionsContext.Provider>
      </ChatChromeContext.Provider>
    );
  };

  // 0.8 Automations and Connectors & MCP (M6/M7): where their rows lead.
  // Opening something from the Settings view leaves it first.
  const automationLinks: AutomationLinks = {
    openRun: (sessionId, runId) => { leaveSettings(); openScheduledTurn(sessionId, runId); },
    openTarget: target => {
      leaveSettings();
      if (target.kind === 'bot') ide.updateWorkbench(state => openTab(state, { kind: 'bot', botId: target.bot.id }, { preview: false }));
      else openChatTab(target.sessionId, { preview: false, allowArchivedReadOnly: true });
    },
  };
  const connectorLinks: ConnectorLinks = {
    openBinding: (botId, bindingId, name) => {
      leaveSettings();
      ide.updateWorkbench(state => openTab(state, { kind: 'connectors', connectorId: `${botId}:${bindingId}`, name }, { preview: false }));
    },
    newInbound: (botId, connectorName) => {
      leaveSettings();
      // S16 (C7): attaching an existing connector carries its name, so the new binding joins it.
      ide.updateWorkbench(state => openTab(state, {
        kind: 'connectors', connectorId: botId,
        name: connectorName ? appT('connector.attach.tab').replace('{name}', connectorName) : appT('connector.new'),
        ...(connectorName ? { attach: connectorName } : {}),
      }, { preview: false }));
    },
  };
  const renderAgentsSettings = () => (
    <Suspense fallback={null}>
      <AgentsView
        layout="settings"
        ws={ws}
        terminalPreferences={displayConfig?.terminal ?? DEFAULT_TERMINAL_PREFERENCES}
        focusAgent={agentFocus}
      />
    </Suspense>
  );
  const effectiveSettingsLocation: SettingsLocation = mode === 'agents' ? { section: 'agents' }
    : settingsLocation;
  const navigateSettings = (next: SettingsLocation) => {
    retireSettingsScrollRef.current();
    setSettingsLocation(next);
    if (next.section === 'agents') chooseMode('agents');
    else chooseMode('settings');
  };
  const patchSettings = (patch: Partial<SystemConfig>) => { ops.dispatch('settings.save', { patch }); };

  const renderSheetSlot = (sheetTab: SheetTab) => {
    if (sheetTab.kind === 'workspace') {
      const wsForTab = displayWorkspaces.find(candidate => candidate.id === sheetTab.wsId) ?? null;
      return (
        <Suspense fallback={null}>
          <WorkspaceDetailBody
            workspace={wsForTab}
            ws={ws}
            systemConfig={systemConfig}
            onChange={() => void loadWorkspaces().then(setWorkspaces)}
            focusTreeId={sheetTab.workingTreeId}
            focusNonce={sheetTab.focusNonce}
            focusVisible
          />
        </Suspense>
      );
    }
    if (sheetTab.kind === 'commit') {
      return <Suspense fallback={null}><HistoryCommitBody tab={sheetTab} /></Suspense>;
    }
    if (sheetTab.kind === 'changes') {
      const owner = sheetTab.sessionId ? findSession(sheetTab.sessionId) : null;
      return (
        <Suspense fallback={null}>
          <ChangesDiffBody
            workingTreeId={owner ? viewedWorkingTreeId(owner) : activeWtForSession?.id ?? null}
            ownerSessionId={sheetTab.sessionId ?? activeSessionId}
          />
        </Suspense>
      );
    }
    return null;
  };

  const renderTab = (tab: Tab, pane: Pane, focused: boolean) => (
    <ErrorBoundary key={tab.id}>
      <ViewContent render={() => renderTabContent(tab, pane, focused)} />
    </ErrorBoundary>
  );

  const renderTabContent = (tab: Tab, pane: Pane, focused: boolean) => {
    const ref = tab.ref;
    switch (ref.kind) {
      case 'chat': {
        const session = findSession(ref.sessionId);
        if (!session) {
          return (
            <div className="pane-note" data-testid="chat-unavailable">
              <p>{appT(sessionSnapshotReadyRef.current ? 'ide.chat.unavailable' : 'sheet.loading')}</p>
              {sessionSnapshotReadyRef.current && (
                <button type="button" className="btn sm secondary"
                        onClick={() => openChatTab(ref.sessionId, { allowArchivedReadOnly: true })}>
                  {appT('ide.chat.openReadOnly')}
                </button>
              )}
            </div>
          );
        }
        return renderChatTab(session, pane, focused);
      }
      case 'panel': {
        const session = findSession(ref.sessionId);
        if (!session) return <div className="pane-note"><p>{appT('chatPanel.unavailable')}</p></div>;
        return (
          <LinkBehaviorProvider openFileInSheet={(path, permanent, line) => openPathInPreview(null, path, permanent, line)}
                                openRelativeFileHref={openRelativeFileHref} openUrlInBrowser={openUrlInBrowser}
                                openWebUrl={ref.panel.kind === 'activity' ? openConversationUrl : undefined}>
            <FileRefRehypeContext.Provider value={session.id === activeSessionId ? fileRehype : null}>
              <SessionDirectoryContext.Provider value={ref.panel.kind === 'activity' ? {
                find: sessionDirectory.find,
                // From a pinned Activity a Worker opens opposite it.
                open: sessionId => openChatTab(sessionId, { target: 'other', relativeTo: pane.id, preview: false, allowArchivedReadOnly: true }),
                openHere: sessionId => openChatTab(sessionId, { target: { paneId: pane.id }, preview: false, allowArchivedReadOnly: true }),
                otherSide: otherPaneSide(wb, pane.id),
              } : sessionDirectory}>
              <ActivityActionsContext.Provider value={ref.panel.kind === 'activity'
                ? activityActionsFor(session.id, pane.id, () => closeTabWithEffects(tab))
                : null}>
              <PanelTab
                session={session}
                request={ref.panel as ChatPanelRequest}
                items={itemsBySession[session.id] ?? []}
                plan={planStateBySession[session.id]}
                onShowLastTurn={(turn, path) => openDocInPreview(session.id, false, () => showLastTurnChanges(session, turn, path))}
                onOpenChat={request => ide.updateWorkbench(state => openTab(state, { kind: 'panel', sessionId: session.id, panel: request as PanelRequestLike }, { target: { paneId: pane.id } }))}
                onClose={() => closeTabWithEffects(tab)}
              />
              </ActivityActionsContext.Provider>
              </SessionDirectoryContext.Provider>
            </FileRefRehypeContext.Provider>
          </LinkBehaviorProvider>
        );
      }
      case 'doc': {
        const sheetTab = ref.docId ? allWbTabs.find(candidate => candidate.id === ref.docId) : undefined;
        if (!sheetTab) {
          return (
            <div className="pane-note" data-testid="doc-restore">
              <p className="pane-note-path">{ref.path}</p>
              {ref.path && (
                <button type="button" className="btn sm secondary" disabled={!activeSessionId}
                        onClick={() => {
                          docIntentRef.current = { target: { paneId: pane.id }, replaceTabId: tab.id, expires: Date.now() + 15_000 };
                          void openFileInSheetRef.current(ref.path!, true);
                        }}>
                  {appT('ide.file.reopen')}
                </button>
              )}
            </div>
          );
        }
        return (
          <Suspense fallback={null}>
          <SheetDocument
            tab={sheetTab}
            actions={sheetActions}
            renderTab={renderSheetSlot}
            externalEditors={displayConfig?.external_editors ?? []}
            openApps={displayConfig?.open_apps}
            installedApps={apps}
            onOpenWith={handleOpenWith}
            onConfigureEditors={() => openSettingsSection('openwith')}
          />
          </Suspense>
        );
      }
      case 'sidechat':
        return (
          <LinkBehaviorContext.Provider value={desktopBridge()?.browser ? { openWebUrl: openConversationUrl } : null}>
            <SideChatTab
              key={tab.id}
              parent={findSession(ref.parentSessionId) ?? null}
              sideChat={sideChats.find(entry => entry.id === ref.sideChatId) ?? null}
              sideChatId={ref.sideChatId}
              items={itemsBySidechat[ref.sideChatId] ?? []}
              onOpenParent={() => openChatTab(ref.parentSessionId, { target: 'other', relativeTo: pane.id, preview: false })}
              onClosed={sidechatId => { handleSideChatClosed(sidechatId); closeTabWithEffects(tab); }}
            />
          </LinkBehaviorContext.Provider>
        );
      case 'file':
        return (
          <FileEditorTab
            key={tab.id}
            tabId={tab.id}
            rootPath={workingTrees.find(tree => tree.id === ref.workingTreeId)?.path}
            workingTreeId={ref.workingTreeId}
            path={ref.path}
            line={null}
            lineNonce={0}
            externalEditors={displayConfig?.external_editors ?? []}
            openApps={displayConfig?.open_apps}
            installedApps={apps}
            onOpenWith={openWorkingTreeFileWith}
            onConfigureEditors={() => openSettingsSection('openwith')}
            onEdited={() => ide.updateWorkbench(state => pinTab(state, tab.id))}
          />
        );
      case 'conversation':
        return hostConversations ? (
          <HostConversationTab
            key={tab.id}
            runtime={hostConversations}
            channelId={ref.channelId}
            active={focused}
            bots={bots ?? []}
            agentOf={sessionId => findSession(sessionId)?.proxy_plugin_id ?? null}
            onOpenWorker={sessionId => openChatTab(sessionId, { target: 'other', relativeTo: pane.id, preview: false })}
            onResolve={action => sessionMainHandlers.onApprove(action.sessionId, action.approvalId, action.decision, undefined,
              action.nativeOptionId ? { nativeOptionId: action.nativeOptionId } : undefined)}
            onOpenChannel={channelId => ide.updateWorkbench(state => openTab(state, { kind: 'conversation', channelId }, { preview: false }))}
            onOpenInBots={openInBots}
            translation={systemConfig?.translation ?? null}
            onMessageBot={botId => {
              const dm = dmChannelForBot(botId, hostConversations.store.getSnapshot().directory);
              if (dm) ide.updateWorkbench(state => openTab(state, { kind: 'conversation', channelId: dm }, { preview: false }));
              else openBotDm(botId);
            }}
          />
        ) : (
          <div className="pane-note" data-testid="conversation-unavailable"><p>{appT('ide.chat.unavailable')}</p></div>
        );
      case 'im':
        if (!hostConversations) return <div className="pane-note" data-testid="conversation-unavailable"><p>{appT('ide.chat.unavailable')}</p></div>;
        if (ref.view === 'threads') {
          return <HostThreadsTab runtime={hostConversations} bots={bots ?? []} onOpen={thread => {
            hostConversations.requestThread(thread.channelId, thread.root.id);
            ide.updateWorkbench(state => openTab(state, { kind: 'conversation', channelId: thread.channelId }, { target: { paneId: pane.id }, preview: false }));
          }} />;
        }
        {
          const openAt = (channelId: string, at: { rootId: string | null; entryId: string | null }) => {
            openConversationAt(hostConversations, channelId, at);
            ide.updateWorkbench(state => openTab(state, { kind: 'conversation', channelId }, { target: { paneId: pane.id }, preview: false }));
          };
          return ref.view === 'later'
            ? <HostLaterTab runtime={hostConversations} bots={bots ?? []} onOpenAt={openAt} />
            : <HostDraftsTab runtime={hostConversations} bots={bots ?? []} onOpenAt={openAt} />;
        }
      case 'threads':
        return hostConversations ? (
          <HostThreadsTab
            runtime={hostConversations}
            bots={bots ?? []}
            onOpen={thread => {
              hostConversations.requestThread(thread.channelId, thread.root.id);
              ide.updateWorkbench(state => openTab(state, { kind: 'conversation', channelId: thread.channelId }, { target: { paneId: pane.id }, preview: false }));
            }}
          />
        ) : (
          <div className="pane-note" data-testid="conversation-unavailable"><p>{appT('ide.chat.unavailable')}</p></div>
        );
      case 'bot': {
        const bot = bots?.find(candidate => candidate.id === ref.botId);
        if (!bot) return <div className="pane-note" data-testid="bot-unavailable"><p>{appT('bots8.unavailable')}</p></div>;
        const botSession = bot.sessionId ? findSession(bot.sessionId) : null;
        const sessionNote = bot.conversationError
          ? <div className="pane-note"><p>{appT('bots8.noConversation')}</p></div>
          : <BotActivitySkeleton />;
        const openMemory = (path: string, mode?: 'preview' | 'source') => ide.updateWorkbench(state => openTab(state, {
          kind: 'memory', botId: bot.id, path: path || BOT_MEMORY_CORE, ...(mode ? { mode } : {}),
        }, { target: 'other', relativeTo: pane.id, preview: false }));
        return (
          <BotPageTab
            bot={bot}
            workspaceName={displayWorkspaces.find(candidate => candidate.id === bot.workspaceId)?.name ?? null}
            workspaces={displayWorkspaces}
            activity={botSession ? renderChatTab(botSession, pane, focused) : sessionNote}
            renderSession={sessionId => {
              const worker = findSession(sessionId);
              return worker ? renderChatTab(worker, pane, focused) : sessionNote;
            }}
            actions={{
              openDm: () => openBotDm(bot.id),
              openMemory,
              openSession: sessionId => openChatTab(sessionId, { preview: false, allowArchivedReadOnly: true }),
              editInstructions: () => setInstructionsBot(bot),
              rename: () => setRenameBot(bot),
              pause: () => { void pauseBot(bot.id, !bot.pausedAt).then(next => { putBot(next); invalidateBot(next.id); })
                .catch(err => toast({ kind: 'error', message: err instanceof Error ? err.message : String(err) })); },
              delete: () => { void deleteBotWithConfirm(bot, () => closeTabWithEffects(tab)); },
              openAutomationsSettings: () => navigateSettings({ section: 'automations' }),
              openConnectorsSettings: () => navigateSettings({ section: 'connectors' }),
            }}
          />
        );
      }
      case 'memory':
        return (
          <BotMemoryTab
            tabId={tab.id}
            botId={ref.botId}
            path={ref.path}
            initialMode={ref.mode}
            onOpenFile={path => ide.updateWorkbench(state =>
              openTab(state, { kind: 'memory', botId: ref.botId, path }, { target: { paneId: pane.id }, preview: false }))}
          />
        );
      case 'settings':
        // The page itself is the full-shell view (IdeShell fullView) while
        // this tab is focused; here it only marks its place.
        return <div className="pane-note" data-testid="settings-tab"><p>{appT('settings8.inTab')}</p></div>;
      case 'automations':
        if (ref.scheduleId) {
          return (
            <Suspense fallback={null}>
              <AutomationPage
                scheduleId={ref.scheduleId}
                sessions={displaySessions}
                onOpenScheduledTurn={openScheduledTurn}
                onOpenConversation={openTimerConversation}
              />
            </Suspense>
          );
        }
        return (
          <Suspense fallback={null}>
            <TimerView
              layout="detail"
              sessions={displaySessions}
              selectedScheduleId={ref.scheduleId ?? null}
              onSelectSchedule={setTimerScheduleId}
              onOpenScheduledTurn={openScheduledTurn}
              onOpenConversation={openTimerConversation}
              onCreateSchedule={createAutomation}
              offline={!(wsState === 'open' && authed)}
            />
          </Suspense>
        );
      case 'connectors':
        if (ref.connectorId) {
          return (
            <ConnectorTab
              connectorId={ref.connectorId}
              {...(ref.attach ? { attachName: ref.attach } : {})}
              onOpenConnector={(connectorId, name) => ide.updateWorkbench(state => {
                // An issued or rotated connector takes this tab's place.
                const opened = openTab(state, { kind: 'connectors', connectorId, name }, { target: { paneId: pane.id }, preview: false });
                return connectorId === ref.connectorId ? opened : closeTab(opened, tab.id);
              })}
              onClose={() => closeTabWithEffects(tab)}
              onOpenConversation={sessionId => openChatTab(sessionId, { target: 'other', relativeTo: pane.id, preview: false })}
            />
          );
        }
        // The Connectors section is about bots: each bot's incoming
        // connectors (MCP servers are in Settings).
        return (
          <div className="page detail-page connector-tab" data-testid="connectors-overview">
            <div className="page-in"><AssistantConnectors /></div>
          </div>
        );
      case 'new-chat':
        return (
          <CodingView
            layout="new-chat-tab"
            mode={mode}
            onSetAppMode={chooseMode}
            workspaces={displayWorkspaces}
            sessions={displaySessions}
            activeSession={null}
            activeWorkspace={null}
            activeSessionId={null}
            itemsBySession={itemsBySession}
            pendingBySession={pendingBySession}
            queueBySession={queueBySession}
            planStateBySession={planStateBySession}
            historyBySession={historyBySession}
            onLoadOlder={(sessionId, executor) => loadOlder(sessionId, executor)}
            onRetryHistory={(sessionId, executor) => retryHistory(sessionId, executor)}
            onSelectSession={sessionId => openExistingSession({ sessionId, requestedListMode: 'sessions' })}
            onNewWorkspace={() => setWsDialog({ kind: 'create' })}
            openNewForWorkspace={newSessionForWs}
            onConsumeOpenNewForWorkspace={() => setNewSessionForWs(null)}
            openNewWithMessage={newSessionPrefill}
            onConsumeOpenNewWithMessage={() => setNewSessionPrefill(null)}
            onCreateSession={(input) => {
              pendingNewChatRef.current = { tabId: tab.id, since: Date.now() };
              // First message rides the dormant pendingFirstMessage channel:
              // the session:created socket handler consumes it and dispatches
              // the send once the session exists (use-app-socket.ts).
              pendingFirstMessageRef.current = {
                scope: { kind: 'workspace', id: input.workspaceId },
                text: input.firstMessage,
                ...(input.autoTranslate ? { autoTranslate: true } : {}),
                attachments: input.firstAttachments ?? [],
                ...(input.contextItems && input.contextItems.length > 0
                  ? { contextItems: input.contextItems }
                  : {}),
                ...(input.composerDocument ? { composerDocument: input.composerDocument } : {}),
              };
              const run = ops.dispatch('session.create', {
                workspaceId: input.workspaceId,
                ...(input.agentId ? { agentId: input.agentId } : {}),
                executor: input.executor,
                ...(input.name ? { name: input.name } : {}),
                ...(input.model ? { model: input.model } : {}),
                ...(input.approvalMode ? { approvalMode: input.approvalMode } : {}),
                ...(input.thinkingEffort ? { thinkingEffort: input.thinkingEffort } : {}),
                ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
                ...(input.sessionConfig ? { sessionConfig: input.sessionConfig } : {}),
                ...(input.turnConfig ? { turnConfig: input.turnConfig } : {}),
              });
              setSessionCreateRunId(run.id);
              return run;
            }}
            sessionCreateRun={sessionCreateRun}
            creatingSession={creatingSession}
            onClearSessionCreateRun={() => setSessionCreateRunId(undefined)}
            onVerifySessionCreate={async () => {
              const fresh = await loadSessions();
              setSessions(fresh);
              setSessionCreateRunId(undefined);
            }}
            onReopenSession={sessionId => { ops.dispatch('task.reopenSubtask', { sessionId }); }}
            onPinSession={sessionMainHandlers.onPin}
            onArchiveSession={sessionId => sessionMainHandlers.onArchive(sessionId, true)}
            onSend={sessionMainHandlers.onSend}
            onSendSkill={sessionMainHandlers.onSendSkill}
            onStop={sessionMainHandlers.onStop}
            onApprove={sessionMainHandlers.onApprove}
            onQueueAdd={sessionMainHandlers.onQueueAdd}
            onQueueRemove={sessionMainHandlers.onQueueRemove}
            onQueueUpdate={sessionMainHandlers.onQueueUpdate}
            onQueueClear={sessionMainHandlers.onQueueClear}
            onQueueSendNow={sessionMainHandlers.onQueueSendNow}
            onSteer={sessionMainHandlers.onSteer}
            onSetMode={sessionMainHandlers.onSetMode}
            onSetModel={sessionMainHandlers.onSetModel}
            onSetEffort={sessionMainHandlers.onSetEffort}
            onSetServiceTier={sessionMainHandlers.onSetServiceTier}
            onSetNativeConfig={sessionMainHandlers.onSetNativeConfig}
            onShowLastTurnChanges={showLastTurnChanges}
            forkAtTurnControl={null}
            onCloseNewChat={() => closeTabWithEffects(tab)}
          />
        );
    }
  };

  // Recent chats in an empty pane, when the Messages list is not on screen.
  const messagesListVisible = !ide.layout.sidebar.collapsed && ide.layout.sidebar.view === 'messages';
  // A new automation starts as a chat: the new-chat page with a guidance
  // prompt; that chat owns the automation.
  const createAutomation = (prompt: string) => {
    setNewSessionPrefill(prompt);
    openNewChatTab();
  };

  const recentChats = displaySessions
    .filter(session => session.archived === 0)
    .slice()
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))
    .slice(0, 5);
  const renderEmpty = (pane: Pane) => (
    wb.panes.length === 1 && gettingStarted ? (
      <main className="main guide-main has-guide">{gettingStarted}</main>
    ) : (
      <div className="pane-empty" data-testid={`pane-empty-${pane.id}`}>
        <h4>{appT('ide.empty.title')}</h4>
        <p>{appT('ide.empty.hint')}</p>
        {recentChats.length > 0 && !messagesListVisible && (
          <div className="recents">
            {recentChats.map(session => (
              <button key={session.id} type="button"
                      onClick={() => { ide.updateWorkbench(state => focusPane(state, pane.id)); openChatTab(session.id); }}>
                {botBySession.get(session.id)
                  ? <BotAvatar bot={botBySession.get(session.id)!} size={18} />
                  : <AgentLogo proxy={(session.proxy_plugin_id ?? session.executor) as ProductExecutor | null} fallback={session.agent_name || session.executor} size={18} />}
                <span className="rt">{session.name || appT('coding.session.untitled')}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    )
  );

  // ─── Sidebar views ─────────────────────────────────────────────────────
  const historyCommitSha = (() => {
    const tab = wbTabs.find(candidate => candidate.id === activeTabByGroup.history);
    return tab?.kind === 'commit' && tab.workingTreeId === shownTreeId ? tab.commitSha ?? null : null;
  })();
  const sidebarView = ide.layout.sidebar.view;
  const hostActiveKey = focusedTab?.ref.kind === 'conversation' ? `channel:${focusedTab.ref.channelId}`
    : focusedTab?.ref.kind === 'threads' ? 'threads'
    : focusedTab?.ref.kind === 'im' ? (focusedTab.ref.view === 'threads' ? 'threads' : `im-${focusedTab.ref.view}`) : null;
  const messagesList = hostConversations ? (
    <HostConversationsSidebar
      runtime={hostConversations}
      bots={bots ?? []}
      activeKey={hostActiveKey}
      actions={{
        openChannel: channelId => ide.updateWorkbench(state => openTab(state, { kind: 'conversation', channelId }, { preview: false })),
        openThreads: () => ide.updateWorkbench(state => openImUtility(state, 'threads')),
        openLater: () => ide.updateWorkbench(state => openImUtility(state, 'later')),
        openDrafts: () => ide.updateWorkbench(state => openImUtility(state, 'drafts')),
        openBotDm,
      }}
    />
  ) : (
    <ImUnavailable
      state={imProbe === 'unavailable' ? 'unavailable' : 'pending'}
      onOpenBots={() => ide.setSidebarScope('bots')}
    />
  );
  // Bots & Sessions (0.8 M5): its own sidebar; a bot opens its page.
  // A Worker open in its bot's page marks the Worker row (M5.10): focusedBotWorker.
  const botsActiveKey = focusedTab?.ref.kind === 'bot' ? (focusedBotWorker ? `worker:${focusedBotWorker}` : `bot:${focusedTab.ref.botId}`)
    : focusedTab?.ref.kind === 'chat' ? (botBySession.has(focusedTab.ref.sessionId) ? `bot:${botBySession.get(focusedTab.ref.sessionId)!.id}` : `session:${focusedTab.ref.sessionId}`)
    : null;
  const botsList = (
    <BotsSidebarHost
      runtime={hostConversations ?? null}
      bots={bots ?? []}
      sessions={displaySessions}
      workspaces={displayWorkspaces}
      activeKey={botsActiveKey}
      actions={{
        openBot: botId => {
          setBotWorker(botId, null);
          ide.updateWorkbench(state => openTab(state, { kind: 'bot', botId }, { preview: false }));
        },
        renameBot: bot => setRenameBot(bot),
        openWorker: (sessionId, botId) => {
          ide.updateWorkbench(state => openTab(state, { kind: 'bot', botId }, { preview: false }));
          setBotWorker(botId, sessionId);
        },
        openSession: sessionId => openExistingSession({ sessionId, requestedListMode: 'sessions' }),
        pinSession: sessionMainHandlers.onPin,
        archiveSession: sessionId => sessionMainHandlers.onArchive(sessionId, true),
      }}
    />
  );
  const sidebar = sidebarView === 'messages' ? (ide.layout.sidebar.scope === 'bots' ? botsList : messagesList)
    : sidebarView === 'files' || sidebarView === 'changes' || sidebarView === 'history' ? (
      <FilesView
        page={sidebarView}
        workingTreeId={viewedWorkingTreeId(activeSession)}
        workingTrees={workingTrees}
        revealFile={fileReveal}
        activeSessionId={activeSessionId}
        selectedCommitSha={historyCommitSha}
        workspaces={displayWorkspaces}
        pick={filesPick}
        onPick={pick => { setFilesPick(pick); writeFilesPick(pick); }}
        onNewWorkspace={() => setWsDialog({ kind: 'create' })}
        onEditWorkspace={workspace => setWsDialog({ kind: 'edit', workspace })}
        onOpenFile={(rel, permanent) => {
          // The tree shown: picked by hand, else the focused conversation's.
          const tree = shownTreeId ? workingTrees.find(candidate => candidate.id === shownTreeId) : null;
          if (!tree) return;
          openPathInPreview(null, `${tree.path.replace(/\/+$/, '')}/${rel}`, permanent);
        }}
        onOpenCommit={commit => {
          if (shownTreeId) openDocInPreview(null, false, () => openCommitInSheet({ workingTreeId: shownTreeId, ...commit }));
        }}
        canCommit={!!activeSession}
        onComposePrompt={text => { if (activeSessionId) injectComposerDraft(activeSessionId, text); }}
      />
    )
    : sidebarView === 'automations' ? (
      <Suspense fallback={null}>
        <TimerView
          layout="list"
          sessions={displaySessions}
          selectedScheduleId={focusedTab?.ref.kind === 'automations' ? focusedTab.ref.scheduleId ?? null : null}
          onSelectSchedule={scheduleId => { if (scheduleId) openSchedule(scheduleId); }}
          onOpenScheduledTurn={openScheduledTurn}
          onOpenConversation={openTimerConversation}
          onCreateSchedule={createAutomation}
          offline={!(wsState === 'open' && authed)}
          onSchedules={schedules => setScheduleNames(previous => {
            let changed = false;
            const next = { ...previous };
            for (const schedule of schedules) {
              if (next[schedule.id] !== schedule.name) { next[schedule.id] = schedule.name; changed = true; }
            }
            return changed ? next : previous;
          })}
        />
      </Suspense>
    )
    : (
      <ConnectorsView
        selected={focusedTab?.ref.kind === 'connectors' ? focusedTab.ref.connectorId ?? null : null}
        onOpenConnector={(connectorId, name, pinned) => ide.updateWorkbench(state =>
          openTab(state, { kind: 'connectors', connectorId, name }, { preview: !pinned }))}
      />
    );

  const previewTitle = (tab: PreviewTab): string => {
    switch (tab.ref.kind) {
      case 'file': return tab.ref.path.split('/').at(-1) ?? tab.ref.path;
      case 'doc': return tab.ref.name;
      case 'sidechat': {
        const ref = tab.ref;
        const records = sideChats
          .filter(entry => entry.parent_session_id === ref.parentSessionId)
          .sort((a, b) => a.created_at.localeCompare(b.created_at));
        const index = records.findIndex(entry => entry.id === ref.sideChatId);
        return index >= 0
          ? `${appT('sidechat.tab.title')} · ${sideChatLabel(appT, records[index]!, index)}`
          : appT('sidechat.tab.title');
      }
      case 'split': return appT('tabs.splitTitle').replace('{name}', describeTab({ id: tab.ref.key, ref: tab.ref.tab, preview: false }).title);
      case 'attachment': return tab.ref.name;
    }
  };
  const renderPreviewTab = (tab: PreviewTab): ReactNode => {
    const ref = tab.ref;
    switch (ref.kind) {
      case 'file':
        return (
          <FileEditorTab
            key={tab.id}
            tabId={`preview:${tab.id}`}
            rootPath={workingTrees.find(tree => tree.id === ref.workingTreeId)?.path}
            workingTreeId={ref.workingTreeId}
            path={ref.path}
            line={ref.line ?? null}
            lineNonce={0}
            externalEditors={displayConfig?.external_editors ?? []}
            openApps={displayConfig?.open_apps}
            installedApps={apps}
            onOpenWith={openWorkingTreeFileWith}
            onConfigureEditors={() => openSettingsSection('openwith')}
            onEdited={() => updatePreview(state => openPreview(state, ref, { pin: true }))}
          />
        );
      case 'doc': {
        const sheetTab = allWbTabs.find(candidate => candidate.id === ref.docId);
        if (!sheetTab) return <div className="pane-note" data-testid="preview-doc-gone"><p className="pane-note-path">{ref.path ?? ref.name}</p></div>;
        return (
          <Suspense fallback={null}>
            <SheetDocument
              tab={sheetTab}
              actions={sheetActions}
              renderTab={renderSheetSlot}
              externalEditors={displayConfig?.external_editors ?? []}
              openApps={displayConfig?.open_apps}
              installedApps={apps}
              onOpenWith={handleOpenWith}
              onConfigureEditors={() => openSettingsSection('openwith')}
            />
          </Suspense>
        );
      }
      case 'sidechat':
        return (
          <LinkBehaviorContext.Provider value={desktopBridge()?.browser ? { openWebUrl: openConversationUrl } : null}>
            <SideChatTab
              key={tab.id}
              parent={findSession(ref.parentSessionId) ?? null}
              sideChat={sideChats.find(entry => entry.id === ref.sideChatId) ?? null}
              sideChatId={ref.sideChatId}
              items={itemsBySidechat[ref.sideChatId] ?? []}
              onOpenParent={() => openChatTab(ref.parentSessionId, { preview: false })}
              onClosed={sidechatId => { handleSideChatClosed(sidechatId); updatePreview(state => closePreview(state, tab.id)); }}
            />
          </LinkBehaviorContext.Provider>
        );
      case 'split': {
        // A second, live render of the Panel 1 tab. Its own pane id keeps
        // focus, keyboard and "open beside" in Panel 1's hands.
        const duplicate: Tab = { id: `split:${ref.key}`, ref: ref.tab, preview: false };
        const pane: Pane = { id: 'p2-split', tabs: [duplicate], activeTabId: duplicate.id, recent: [duplicate.id] };
        return <div key={tab.id} className="p8-split" data-testid="preview-split">{renderTab(duplicate, pane, false)}</div>;
      }
      case 'attachment':
        return <AttachmentPreviewView key={tab.id} name={ref.name} url={ref.url} />;
    }
  };

  // Browser tab owner badges: the Session that opened each tab, by title.
  // (Plain object: this part of the shell renders after the auth early returns.)
  const browserOwners = {
    activeSessionId,
    label: (sessionId: string) => findSession(sessionId)?.name?.trim() || null,
  };

  // ─── Panel 2: Browser, Terminal and Preview (Rev 5) ────────────────────
  // Browser and Terminal tabs stay mounted in the Sheet across mode
  // switches (display:none), so terminals and pages never remount.
  const rightPanel = (
    <Suspense fallback={null}>
      <Sheet
        tabs={allWbTabs.filter(tab => tab.group === 'term' || tab.group === 'browser')}
        activeByGroup={activeTabByGroup}
        activeGroup={rightView === 'terminal' ? 'term' : rightView === 'browser' ? 'browser' : null}
        actions={sheetActions}
        onAddTab={(group) => {
          if (group === 'term') addTerminalTab();
          if (group === 'browser') addBrowserTab();
        }}
        hidden={rightView !== 'browser' && rightView !== 'terminal'}
        browserOwners={browserOwners}
        renderTab={(sheetTab) => {
          if (sheetTab.kind === 'browser') {
            return (
              <BrowserPanel
                tabId={sheetTab.id}
                contextTargetSessionId={sessionViewActive ? activeSessionId : null}
                onTitleChange={(name) => sheetActions.setTabName(sheetTab.id, name)}
                visible={rightView === 'browser'
                  && activeTabByGroup.browser === sheetTab.id
                  && !paletteOpen
                  && !zoomImage
                  && !hasPendingScheduleConfirmation
                  && feedbackState.confirms.length === 0}
              />
            );
          }
          if (sheetTab.kind === 'term') {
            return (
              <div className="sheet-term">
                <Suspense fallback={null}>
                  <Terminal
                    instanceKey={`term:${sheetTab.id}`}
                    preferences={displayConfig?.terminal ?? DEFAULT_TERMINAL_PREFERENCES}
                    wire={makeWorkbenchWire(ws, sheetTab.id, sheetTab.terminalProfile ?? {}, ops.dispatch)}
                  />
                </Suspense>
              </div>
            );
          }
          return null;
        }}
      />
      {rightView === 'preview' && (
        <PreviewPanel
          title={previewTitle}
          render={renderPreviewTab}
          onFocus={() => { activeSurfaceRef.current = 'preview'; }}
          onEmptied={() => {
            activeSurfaceRef.current = 'workbench';
            ide.setRightView(null);
          }}
          onCloseTab={confirmClosePreviewTab}
        />
      )}
    </Suspense>
  );

  // Settings is a full-shell view (Rev 2 B2.3): while it is the focused tab
  // the sidebar header offers "← Back" to where you came from, else it just
  // closes.
  const settingsFocused = focusedTab?.ref.kind === 'settings';
  if (focusedTab && focusedTab.ref.kind !== 'settings') {
    settingsBackToRef.current = `${appT(ide.layout.sidebar.scope === 'bots' ? 'shell.scope.bots' : 'shell.scope.im')} · ${describeTab(focusedTab).title}`;
  }
  const settingsFullView = settingsFocused ? {
    sidebar: (
      <SettingsNav
        active={effectiveSettingsLocation.section}
        onSelect={section => navigateSettings({ section })}
        identity={identity}
      />
    ),
    main: (
      <SettingsView
        location={effectiveSettingsLocation}
        config={displayConfig}
        patch={patchSettings}
        onNavigate={navigateSettings}
        host={{
          appData: { apps, terminalOptions, workspaces: displayWorkspaces },
          renderAgents: renderAgentsSettings,
          renderAutomations: () => <AutomationsSettingsPage bots={bots ?? []} sessions={displaySessions} links={automationLinks} />,
          renderConnectors: () => <ConnectorsSettingsPage bots={bots} sessions={displaySessions} links={connectorLinks} />,
          identity,
          onSignOut: signOut,
        }}
      />
    ),
  } : null;
  // Settings is a full-shell view, not a place in Panel 1 (M10): leaving
  // it closes its tab, which shows the tab you came from.
  const leaveSettings = () => {
    if (focusedTab?.ref.kind === 'settings') closeTabWithEffects(focusedTab);
  };

  const chips = (
    <>
      <HostStatusChip wsState={wsState} wsAttempt={wsAttempt} authed={authed} runner={runner} onRetry={() => ws.connect()} />
      <UpdateReadyChip />
    </>
  );

  return (
    <LocaleProvider locale={locale}>
    <SessionDirectoryContext.Provider value={sessionDirectory}>
    <ChatChromeContext.Provider value={chatChrome}>
    <OperationStoreProvider store={operationStore}>
    <OperationDispatcherProvider dispatcher={ops}>
    <ImageZoomContext.Provider value={(src, alt) => setZoomImage({ src, alt })}>
    <ScheduleOpenContext.Provider value={openSchedule}>
    <ContextMenuProvider>
    <ConversationMenuHost
      entriesFor={sessionId => {
        const session = findSession(sessionId);
        return session ? conversationMenuFor(session, paneOfChat(sessionId)) : [];
      }}
      prepare={runWhenActive}
    >
    <ChatRowActionsContext.Provider value={chatRowActions}>
    <div
      className="app ide-app"
      data-testid="app-shell"
      data-mode={mode}
      data-session-id={selectedSessionId ?? ''}
      data-explicit-list={explicitListMode ?? ''}
      data-schedule-focus={focusScheduleRun ? `${focusScheduleRun.sessionId}:${focusScheduleRun.runId}` : ''}
      data-connection={wsState === 'open' && authed ? 'ready' : wsState}
    >
      <Topbar
        chips={chips}
        onOpenSearch={() => setPaletteOpen(true)}
        sidebarWidth={ide.layout.sidebar.width}
        sidebarCollapsed={ide.layout.sidebar.collapsed}
        onToggleSidebar={() => ide.setSidebarCollapsed(!ide.layoutRef.current.sidebar.collapsed)}
        scope={ide.layout.sidebar.view === 'messages' && !settingsFocused ? ide.layout.sidebar.scope : null}
        onSelectScope={scope => {
          // Neither segment is selected in Settings; picking one leaves it
          // (mock 7, note 1).
          if (settingsFocused) leaveSettings();
          ide.setSidebarScope(scope);
        }}
        botsBadge={botsNeedsYouCount(bots ?? [], displaySessions)}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        onBack={() => navigateHistory(-1)}
        onForward={() => navigateHistory(1)}
        avatar={(
          <AvatarQuickPopover
            onOpenSettings={() => chooseMode('settings')}
            onOpenProfile={() => navigateSettings({ section: 'profile' })}
            onOpenAppearance={() => navigateSettings({ section: 'appearance' })}
            {...(displayConfig ? { appearance: { config: displayConfig, onPatch: patchSettings } } : {})}
          />
        )}
        panel2View={rightView}
        onSelectPanel2={toggleRight}
        browserAvailable={!!window.gianDesktop?.browser}
      />
      <ImageLightbox image={zoomImage} onClose={() => setZoomImage(null)} />
      {unsavedClose && (
        <UnsavedChangesDialog
          names={unsavedClose.dirty.map(tab => describeTab(tab).title)}
          onSave={async () => {
            for (const tab of unsavedClose.dirty) {
              if (!(await saveDirtyTab(tab.id))) return false;
            }
            closeTabsNow(unsavedClose.tabs);
            setUnsavedClose(null);
            return true;
          }}
          onDontSave={() => { closeTabsNow(unsavedClose.tabs); setUnsavedClose(null); }}
          onCancel={() => setUnsavedClose(null)}
        />
      )}
      {lookBot && (
        <BotLookDialog bot={lookBot} onClose={() => setLookBot(null)} />
      )}
      {renameBot && (
        <RenameBotDialog
          bot={renameBot}
          onClose={() => setRenameBot(null)}
          onSaved={next => {
            putBot(next);
            invalidateBot(next.id);
            toast({ kind: 'success', message: appT('bot.rename.saved') });
          }}
        />
      )}
      {instructionsBot && (
        <EditBotInstructionsDialog
          bot={instructionsBot}
          onClose={() => setInstructionsBot(null)}
          onSaved={next => {
            putBot(next);
            invalidateBot(next.id);
            toast({ kind: 'success', message: appT('bot.instructions.saved') });
          }}
        />
      )}
      {wsDialog && (
        <WorkspaceDialog
          dialog={wsDialog}
          onClose={() => setWsDialog(null)}
          onChanged={handleWorkspaceListChanged}
        />
      )}
      {remindPickFor && (
        <RemindAtDialog
          initial={findSession(remindPickFor)?.later_remind_at ?? null}
          onClose={() => setRemindPickFor(null)}
          onSet={remindAt => chatRowActions.setLater?.(remindPickFor, {
            later: true,
            remindAt,
            since: findSession(remindPickFor)?.later_at ?? null,
          })}
        />
      )}
      <BotDeleteHost />
      {scheduleSession && (
        <div className="a8-sheet-layer" data-testid="schedule-session-layer"
             onMouseDown={event => { if (event.target === event.currentTarget) setScheduleSession(null); }}>
          <NewAutomationSheet
            bots={bots ?? []}
            sessions={displaySessions}
            fixedSession={scheduleSession}
            onClose={() => setScheduleSession(null)}
            onCreated={created => toast({ kind: 'success', message: appT('auto8.new.scheduled').replace('{name}', created.name).replace('{session}', scheduleSession.name ?? appT('coding.session.untitled')) })}
          />
        </div>
      )}
      {paletteOpen && <Suspense fallback={null}><CommandPalette
        open={paletteOpen}
        onClose={() => { setPaletteOpen(false); setPaletteInitialQuery(undefined); }}
        sessions={displaySessions}
        workspaces={displayWorkspaces}
        context={{
          hasActiveSession: activeSessionId != null,
          activeSessionCanToggleLater: activeSessionId != null && canToggleLater(findSession(activeSessionId)),
          workbenchActive: true,
          canGoBack,
          canGoForward,
          inspectorAvailable: !!activeSessionId,
          browserAvailable: !!window.gianDesktop?.browser,
          channelCreateAvailable: hostConversations !== null,
        }}
        onNavigate={openSearchTarget}
        onOpenSetting={openSettingsSection}
        onCommand={command => { setPaletteOpen(false); handleKeymapCommand(command); }}
        initialQuery={paletteInitialQuery}
      /></Suspense>}
      <PreviewRouteContext.Provider value={previewRoute}>
      <GroupSlotsProvider runtime={groupRuntime}>
      <IdeShell
        ide={ide}
        sidebar={sidebar}
        sideActions={sidebarView === 'messages' && ide.layout.sidebar.scope === 'bots'
          ? <BotsNewButton onNewSession={() => handleKeymapCommand('session.new')} /> : null}
        onFocusWorkbench={() => { activeSurfaceRef.current = 'workbench'; }}
        onFocusRightPanel={() => {
          if (ide.layoutRef.current.right.view === 'preview') activeSurfaceRef.current = 'preview';
        }}
        {...(settingsFocused ? { onSettingsBack: leaveSettings } : {})}
        settingsBackTo={settingsBackToRef.current}
        fullView={settingsFullView}
        workbench={{
          describe: describeTab,
          renderTab,
          renderEmpty,
          tabMenu,
          stripMenu,
          onClose: closeTabWithEffects,
          onStripDoubleClick: pane => { ide.updateWorkbench(state => focusPane(state, pane.id)); openNewChatTab(); },
        }}
        rightPanel={rightPanel}
      />
      </GroupSlotsProvider>
      </PreviewRouteContext.Provider>
      {forkingSession && (
        <div className="fork-toast" role="status" aria-live="polite">
          <span className="spinner" />
          <span>{appT('coding.forking')}</span>
        </div>
      )}
      <ScheduleConfirmationHost />
      <Toaster />
    </div>
    </ChatRowActionsContext.Provider>
    </ConversationMenuHost>
    </ContextMenuProvider>
    </ScheduleOpenContext.Provider>
    </ImageZoomContext.Provider>
    </OperationDispatcherProvider>
    </OperationStoreProvider>
    </ChatChromeContext.Provider>
    </SessionDirectoryContext.Provider>
    </LocaleProvider>
  );
}
