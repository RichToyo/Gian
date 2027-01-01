import { lazy, startTransition, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { AttentionMessage, InboxItemPublic, ProductExecutor, RunnerInfo, SearchResult, Session, SideChatInfo, TerminalOptions, Workspace } from '@gian/shared';
import {
  Brain,
  CalendarClock,
  AppWindow,
  Columns2,
  Cpu,
  MessagesSquare,
  PanelRight,
  Plug,
  Settings as SettingsIcon,
  RotateCcw,
  Plus,
  SquarePen,
} from 'lucide-react';
import { CHAT_FONT_BASE_PX, CHAT_FONT_FAMILY_STACKS, DEFAULT_TERMINAL_PREFERENCES, DEFAULT_TOOL_PREFERENCES, isHidden, isScheduleConfirmationAttentionMessage } from '@gian/shared';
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
  sentOnTheWay,
} from './api.js';
import { outboxBusy } from './im-composer/outbox.js';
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
import type { MessageContextRequest, MessageFocus } from './transcript/message-focus.js';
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
import { HistoryMenu } from './components/shell/HistoryMenu.js';
import { SideRail, type RailItem } from './components/shell/SideRail.js';
import { PreviewPanel } from './panels8/PreviewPanel.js';
import { AttachmentPreviewView, PreviewRouteContext, type PreviewRoute } from './panels8/preview-routing.js';
import { closePreview, getPreview, openPreview, previewPageId, prunePreview, updatePreview, usePreview, type PreviewRef, type PreviewTab } from './panels8/preview-model.js';
import { SessionStatusBody } from './components/SessionStatus.js';
import { SessionFrame, setSessionGitSubtab, setSessionSide, useSessionSides, type SessionGitSubtab } from './panels8/SessionSide.js';
import { joinPath, resolveInTrees, trimSlash } from './panels8/folder-nav.js';
import { canQuickLook, prefersQuickLook } from './presentation/quick-look.js';
import { toolPreferences } from './settings/pages/tool-preferences.js';
import { Inspector } from './components/Inspector.js';
import { sideChatCloseConfirmMessage } from './presentation/sidechat.js';
import { PanelModes, Topbar } from './components/Topbar.js';
import type { Mode } from './components/Topbar.js';
import { Toaster } from './components/Toaster.js';
import { confirm as confirmDialog, dismissToast, getSnapshot as getFeedbackSnapshot, subscribe as subscribeFeedback, toast } from './feedback.js';
import { connectSlackBridgeApp, showBridgeSetting } from './settings/slack-bridge/app-bridge.js';
import { elementIsLayoutHidden } from './components/sheet-model.js';
import type { SheetGroup, SheetTab } from './components/sheet-model.js';
import { BrowserPanel, HANDOVER_LIMIT } from './components/BrowserPanel.js';
import type { NavKey } from './settings/aliases.js';
import { makeWorkbenchWire } from './components/terminal-wire.js';
import { TerminalTab } from './components/TerminalTab.js';
import { WorkspaceDialog } from './views/workspace-dialog.js';
import { GettingStarted } from './getting-started/GettingStarted.js';
import { SHOW_GETTING_STARTED_EVENT, useGettingStartedHidden } from './getting-started/state.js';
import type { WorkspaceDialogState } from './views/workspace-dialog.js';
import { SessionDirectoryContext, type SessionDirectory, type SessionRequest } from './presentation/session-directory.js';
import { ChatChromeContext, type ChatChrome } from './presentation/chat-chrome.js';
import { ofInputMethod } from './ui/LiveInput.js';
// The primary view is imported statically: lazy-loading it served no purpose
// (it renders on every launch) and its suspension used to tear down the whole
// shell via the root Suspense boundary (the "full-screen flash" bug).
import { CodingView } from './views/CodingView.js';
import type { SystemConfig } from '@gian/shared';
import type { QueueEntry, TranscriptItem } from './types.js';
import { applyGianIconAppearance } from './brand-icon.js';
import { appearanceConfig, applyAppearance, newerConfig, useSystemDark } from './theme.js';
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
  useImNews,
} from './conversations/HostConversations.js';
import { scopeKey, useOpenThreads } from './conversations/scope-memory.js';
import type { AnswerActions } from './conversations/AnswerHere.js';
import { ImUnavailable } from './conversations/ImUnavailable.js';
import { GroupSlotsProvider, requestCreateChannel, type GroupRuntime } from './bots/groups/GroupSlotsProvider.js';
import { useCatalogActions } from './controllers/use-catalog-actions.js';
import { useTranscriptHydration } from './controllers/use-transcript-hydration.js';
import { useTopbarModel } from './controllers/use-topbar-model.js';
import { useWorkbench } from './controllers/use-workbench.js';
import { latestAgentTab } from './controllers/browser-tab-registry.js';
import { useAppShortcuts } from './controllers/use-app-shortcuts.js';
import { useSessionSelection } from './controllers/use-session-selection.js';
import { useNavigation } from './nav/use-navigation.js';
import { describePlace, locationOf, openLocation, openRecent, originName, placeExists, placeGone, placeOf, useConversationIds, type PlaceActions, type PlaceFacts, type PlaceWords } from './nav/places.js';
import { placeKey, tabOf, type NavLocation } from './nav/nav-model.js';
import { recentKey, recentPlaces, recentTargets, type RecentTarget } from './nav/recent-places.js';
import { useWorkingTrees } from './controllers/use-working-trees.js';
import { sessionActionControlState } from './components/action-gating.js';
import { backToBox, caretPlace, caretTo, leaveBox, messageBoxOf } from './components/composer/box-caret.js';
import { fetchCatalogCached, getCatalogCached, peekSteerCached, queueSendNowEnabled } from './components/composer/capabilities.js';
import { dispatchHeadFork, useForkRunSettledToast } from './components/ForkControls.js';
import {
  consumeForkNavigation,
  forkBeatsUserIntent,
  noteUserNavigationIntent,
  peekForkNavigationSequence,
  retireForkNavigationIntent,
} from './presentation/fork-navigation.js';
import { useTerminals, type TerminalMoves } from './controllers/use-terminals.js';
import { longestRootMatch } from './utils/paths.js';
import { useWindows, type Asked, type NewSessionStart } from './controllers/use-windows.js';
import { nextPanel2View, useIdeLayout, type RightPanelView } from './workbench/use-ide-layout.js';
import { IdeShell } from './workbench/IdeShell.js';
import {
  activeTab,
  closeAllTabs,
  closeTabs,
  cycleTab,
  findTab,
  focusPane,
  lastClosed,
  focusedPane,
  isPage,
  otherPaneSide,
  paneOfTab,
  makeTab,
  moveTab,
  pruneTabs,
  replaceTabRef,
  splitTab,
  tabKey,
  type Pane,
  type OpenOptions,
  type PageRef,
  type PanelRequestLike,
  type Tab,
  type TabRef,
} from './workbench/model.js';
import { IM_VIEW, pageOf, panesOnScreen, tabOnScreen, viewOf, workbenchOf, type ViewId } from './workbench/views.js';
import type { RowPlace } from './workbench/guest-tab.js';
import { HAS_WINDOWS, ONE_PANE, SMALL, askMain, askWindow, comesWith, knowsWindows, onOthers, otherWindows, placeOfCommand, windowWith } from './workbench/this-window.js';
import { SmallShell, WindowReport } from './workbench/SmallShell.js';
import { BrowserElsewhere } from './components/shell/BrowserElsewhere.js';
import { canMarkUnread, sessionTabDot } from './workbench/tab-status.js';
import { conversationMenuEntries } from './workbench/conversation-menu.js';
import { useBots, putBot, invalidateBot, invalidateAllBots } from './bots/bots-store.js';
import { ensureBotConversation, pauseBot, type BotView } from './bots/bots-client.js';
import { BOT_MEMORY_CORE, BotMemoryTab } from './bots/BotMemoryTab.js';
import { isTabDirty, saveDirtyTab, setTabDirty, tabStays, useDirtyTabs } from './workbench/dirty-tabs.js';
import { keepState } from './workbench/kept-state.js';
import { droppedAt, openHow, watchOpenGestures, type OpenHow } from './workbench/open-gesture.js';
import { forgetScroll } from './workbench/scroll-memory.js';
import { ShowsSession, onScreen } from './workbench/on-screen.js';
import { ScreenReports } from './controllers/screen-reports.js';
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
import type { TabFace } from './components/shell/TabRow.js';
import { MessageFilesProvider } from './panels8/MessageFiles.js';
import { previewKind } from './panels8/shared-file.js';
import { FilesActions, FilesView, showInFiles } from './files/FilesView.js';
import { filesTree } from './files/files-tree.js';
import type { AgentTab } from './agents/AgentDetail.js';
import type { AgentsSelection } from './agents/AgentsList.js';
import { AgentsPageChromeProvider } from './agents/agents-page-context.js';
import { HostStatusChip, UpdateReadyChip } from './components/shell/StatusChips.js';
import { Button, keepStillInTheBack, type MenuEntry, MenuProvider, TooltipHost } from './ui/index.js';
import { ChatRowActionsContext, type ChatRowActions } from './components/chat-row-menu.js';
import { AgentLogo } from './components/AgentLogo.js';
import { ConversationTab } from './views/ConversationTab.js';
import { PanelTab } from './views/PanelTab.js';
import { SettingsNav, SettingsView } from './settings/SettingsView.js';
import { BotsNewButton, BotsSidebarHost, botsNeedsYouCount } from './botsv8/BotsSidebar.js';
import { WorkerBeside, botWorker, setBotWorker, useBotWorker, useBotWorkersVersion, workersBeside } from './botsv8/bot-worker.js';
import { BotPageTab, type BotPageActions } from './botsv8/BotPage.js';
import { setBotPlace, type BotPlace } from './botsv8/bot-side.js';
import { BotActivitySkeleton } from './botsv8/BotSkeleton.js';
import { BotDeleteHost, deleteBotWithConfirm } from './botsv8/BotDelete.js';
import { AutomationsSettingsPage, NewAutomationDialog, type AutomationLinks } from './automations8/AutomationsV8.js';
import { automationsApi } from './automations8/automations-adapter.js';
import { useBotSwitchNotice } from './connectors8/bot-switch-notice.js';
import { AGENTS_PLACE, ConnectorsPage } from './connectors8/ConnectorsPage.js';
import type { SettingsItemKey, SettingsLocation } from './settings/registry.js';
import { resolveSettingsLink, type SettingsLinkTarget } from './settings/aliases.js';
import { takeRemoteRemovedNotice } from './settings/removed-sections.js';
import { pickWorkspaceFolder } from './api.js';
import { useV08Prefs } from './settings/prefs-adapter.js';
import type { ChatPanelRequest } from './presentation/chat-panel.js';
import { useAppZoom } from './display-prefs.js';
import { setKeymapPreferences, comboMatches, FIXED_KEYS, type AppCommand } from './shortcut-prefs.js';
import { createOperationDispatcher, type OperationDispatcher } from './operations/dispatcher.js';
import { steerAnsweredLate, wireSteerPlace } from './operations/steer.js';
import { wireBotOperations } from './operations/bots.js';
import {
  desktopBridge,
  type GianDesktopNavigationTarget,
} from './desktop-bridge.js';
import { resolveSessionNavigation, settingsLinkForDesktopTarget, subscribeDesktopNavigation } from './desktop-navigation.js';
import { botsWaiting } from './conversations/waiting.js';
import { findMessage } from './conversations/find-message.js';
import { channelEntryOf, conversationListed, createImReady, dmChannelForBot, landBotNotification, notificationDmChannel, requestChannelEntry, resolveBotDm } from './conversations/notification-target.js';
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
import './operations/inbox.js';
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
import { useThemeNote } from './settings/theme-note.js';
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
import { useDeletedBotNames } from './conversations/deleted-bots.js';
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
const Sheet = lazy(() =>
  import('./components/Sheet.js').then(module => ({ default: module.Sheet })));
const SheetDocument = lazy(() =>
  import('./components/Sheet.js').then(module => ({ default: module.SheetDocument })));
/** The pane of a tab that is shown a second time, in Panel 2. */
const SPLIT_PANE = 'p2-split';
const ATTACHMENT_ICON = { image: 'img', svg: 'img', markdown: 'md', text: 'md', pdf: 'md', code: 'ts', none: 'file' } as const;
const VIEW_LABEL: Record<ViewId, string> = { im: 'shell.scope.im', bots: 'shell.scope.bots', files: 'ide.view.files' };
const HistoryInspector8 = lazy(() =>
  import('./components/HistoryInspector.js').then(module => ({ default: module.HistoryInspector })));
const Terminal = lazy(() =>
  import('./components/Terminal.js').then(module => ({ default: module.Terminal })));
const HistoryCommitBody = lazy(() =>
  import('./components/HistoryCommitBody.js').then(module => ({ default: module.HistoryCommitBody })));
const ChangesDiffBody = lazy(() =>
  import('./components/ChangesDiffBody.js').then(module => ({ default: module.ChangesDiffBody })));
const WorkspacePage = lazy(() =>
  import('./views/WorkspacePage.js').then(module => ({ default: module.WorkspacePage })));
const LoginView = lazy(() =>
  import('./views/LoginView.js').then(module => ({ default: module.LoginView })));
const AgentsView = lazy(() =>
  import('./views/AgentsView.js').then(module => ({ default: module.AgentsView })));
// Timer (Issue #51): the conversation-bound Schedule management surface.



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
  /** An open request (an approval, a question) of a session that is deleted
   *  or archived: it can't be answered there. True when something else opened. */
  unavailable?: (row: Partial<Pick<Session, 'created_by_session_id'>> | null) => boolean;
}

/** The open request a session notification is about. */
function requestOf(target: Extract<GianDesktopNavigationTarget, { type: 'session' }>): string | null {
  return target.target?.type === 'session' ? target.target.interaction_id : null;
}

function sameDesktopSessionTarget(
  left: Extract<GianDesktopNavigationTarget, { type: 'session' }>,
  right: GianDesktopNavigationTarget,
): boolean {
  return right.type === 'session'
    && left.sessionId === right.sessionId
    && left.turn === right.turn
    && left.kind === right.kind
    && requestOf(left) === requestOf(right);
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
  return <ErrorBoundary><AppContent /><TooltipHost /></ErrorBoundary>;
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
  useEffect(() => window.gianDesktop?.onHostReady?.(() => ws.reconnectNow()), [ws]);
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
  // The IDE workbench (0.7.0 Track A): the views with their tabs, the pages,
  // sidebar and right panel, persisted. Every explicit navigation to a session
  // bumps navSeq so it shows even when the target did not change.
  const noteWaitingRef = useRef<(ref: TabRef) => void>(() => undefined);
  const sideOfSession = useSessionSides();
  const showThereRef = useRef<(...there: [window: string, ref: TabRef, at?: RowPlace]) => void>(() => undefined);
  /** What was asked for in the tab that opens next, for the window that has it (use-windows.ts). */
  const askedRef = useRef<Asked>({});
  const ide = useIdeLayout(ref => noteWaitingRef.current(ref), sessionId => sideOfSession(sessionId) !== null, (...there) => showThereRef.current(...there));
  useEffect(() => watchOpenGestures(window), []);
  const openSlackSetupRef = useRef<() => void>(() => undefined);
  useEffect(() => connectSlackBridgeApp({
    events: ws,
    openBots: () => ide.showView('bots'),
    openConversation: channelId => ide.open({ kind: 'conversation', channelId }),
    openSetup: () => openSlackSetupRef.current(),
  }), [ws, ide.showView, ide.open]);
  const [navSeq, setNavSeq] = useState(0);
  const bumpNavSeq = useCallback(() => setNavSeq(value => value + 1), []);
  // The session being selected because its tab came to the front (Tabs →
  // navigation). That opens nothing: by the time it has loaded, somebody may
  // look at something else.
  const followingRef = useRef<string | null>(null);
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
  // Assigned with the navigation model: a navigation that did not start with a
  // gesture in this window (a notification, the menu bar) is the owner's too.
  const navIntentRef = useRef<() => void>(() => {});
  /** Closing a page or a tab goes back out of it: no visit to what is there then. */
  const navClosedRef = useRef<() => void>(() => {});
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
  const settingsSectionRef = useRef(settingsLocation.section);
  settingsSectionRef.current = settingsLocation.section;
  /** Shows another place of a page (`id`, `tabKey`); asks first while something
   *  typed in it isn't saved. Looking at something else keeps the page as it is. */
  const moveInPage = useCallback((id: string, go: () => void) => {
    if (!tabStays(id)) { go(); return; }
    void confirmDialog({
      title: EN['page.unsaved.title']!, message: EN['page.unsaved.body']!, danger: true, losesText: true,
      confirmLabel: EN['page.unsaved.discard']!, cancelLabel: EN['page.unsaved.keep']!,
    }).then(discard => { if (discard) go(); });
  }, []);
  /** Settings where it was left, or at a link into it. */
  const openSettings = useCallback((link?: string | SettingsLinkTarget, then?: () => void): SettingsLinkTarget | null => {
    const target = typeof link === 'string' ? resolveSettingsLink(link) : link ?? null;
    if (SMALL) { askMain('settings', typeof link === 'string' ? link : link?.section); return target; }
    const go = () => {
      cancelNavigationIntentRef.current();
      if (target && target.section !== settingsSectionRef.current) {
        forgetScroll(`settings:${target.section}`);
        settingsSectionRef.current = target.section;
        setSettingsLocation({ section: target.section });
      }
      // Remote & Devices was removed in 0.8.2 (Q3): an old deep link to it
      // opens General, with a toast the first time on this install.
      if (target?.notice === 'remote-removed' && takeRemoteRemovedNotice()) {
        toast({ kind: 'info', message: EN['settings.remoteRemoved']! });
      }
      ide.showPage('settings');
      then?.();
    };
    if (target && target.section !== settingsSectionRef.current) moveInPage('settings', go); else go();
    return target;
  }, [ide.showPage, moveInPage]);
  /** An Agent's page, at the part that says how to sign in to it. */
  const openSignIn = useCallback((agentId: string) => {
    if (SMALL) { askMain('signIn', agentId); return; }
    const open = () => openSettings('agents', () => {
      setAgentFocus(null);
      keepState<AgentsSelection>('agents', { kind: 'agent', id: agentId });
      keepState<AgentTab>('agents:tab', 'home');
    });
    // From within it, too, what isn't saved there is asked about first.
    if (settingsSectionRef.current === 'agents') moveInPage('settings', open); else open();
  }, [moveInPage, openSettings]);
  /** Agents, Automations or Connectors, or something in one of them. A sheet or
   *  a dialog stays over the page. */
  const openPage = useCallback((ref: Exclude<PageRef, { kind: 'settings' }>) => {
    cancelNavigationIntentRef.current();
    ide.showPage(ref);
  }, [ide.showPage]);
  // What parts of the app that know pages by name ask for.
  const shownPage = pageOf(ide.layout);
  const mode: Mode = shownPage?.kind === 'settings' ? (settingsLocation.section === 'agents' ? 'agents' : 'settings')
    : shownPage?.kind === 'automations' ? 'timer' : 'sessions';
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [systemConfig, setSystemConfig] = useState<SystemConfig | null>(null);

  const rememberExplicitListMode = useCallback((next: ConversationListMode) => {
    explicitListModeRef.current = next;
    setExplicitListMode(next);
  }, []);
  const [terminalOptions, setTerminalOptions] = useState<TerminalOptions | null>(null);
  // Canonical config for the operation layer's overlay `previous` values —
  // read via ref, never the overlaid render value.
  const systemConfigRef = useRef<SystemConfig | null>(null);
  useEffect(() => { systemConfigRef.current = systemConfig; }, [systemConfig]);
  useEffect(keepStillInTheBack, []);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // The words it opens with (Search everywhere, from a conversation's panel).
  const [paletteWords, setPaletteWords] = useState<string | null>(null);
  useEffect(() => { if (!paletteOpen) setPaletteWords(null); }, [paletteOpen]);
  const searchEverywhere = useCallback((words: string) => { setPaletteWords(words); setPaletteOpen(true); }, []);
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
  // The window that has the session asks.
  useSyncExternalStore(onOthers, otherWindows);
  const confirmsHere = (sessionId: string) => {
    const tab = tabKey({ kind: 'chat', sessionId });
    return SMALL ? findTab(ide.layout.views[IM_VIEW], tab) !== null : windowWith(tab) === null;
  };
  const hasPendingScheduleConfirmation = pendingScheduleConfirmations(scheduleConfirmationState)
    .some(({ id, control_session_id }) => id === scheduleConfirmationState.focus?.id || confirmsHere(control_session_id));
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
  /** A Session's ▾ Schedule… sheet (Q9, S15). */
  const [scheduleSession, setScheduleSession] = useState<Session | null>(null);
  // Timer's New scheduled task CTA (design 05): opens the new-session page with a
  // prefilled guidance prompt; CodingView consumes it once.
  const [newSessionPrefill, setNewSessionPrefill] = useState<string | null>(null);
  const [newSessionAgent, setNewSessionAgent] = useState<string | null>(null);
  // ─── Timer / Schedules (Issue #51) ────────────────────────────────────────
  // A bound-session Run navigation request: open the control conversation and
  // scroll its transcript to the scheduled user message of this Run.
  const [focusScheduleRun, setFocusScheduleRun] = useState<{
    sessionId: string;
    runId: string;
  } | null>(null);
  /** New Session with what it starts with, in the window that has it. */
  const startSession = (start: NewSessionStart) => {
    if (ide.elsewhere({ kind: 'new-chat' })) askedRef.current = { start };
    else {
      if (start.workspaceId !== undefined) setNewSessionForWs(start.workspaceId);
      if (start.text !== undefined) { setNewSessionPrefill(start.text); setNewSessionAgent(start.agentId ?? null); }
    }
    ide.open({ kind: 'new-chat' }, {}, {});
  };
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
      // '' still reopens the page (no preselect) when the new row could not
      // be identified — the view falls back to the remembered/first choice.
      startSession({ workspaceId: created?.id ?? '' });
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
      onLate: steerAnsweredLate,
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
  useEffect(() => wireBotOperations(ops, invalidateAllBots), [ops]);
  useEffect(() => {
    wireSteerPlace({
      nameOf: sessionId => sessionsRef.current.find(session => session.id === sessionId)?.name || EN['coding.session.untitled']!,
      open: sessionId => placeActionsRef.current?.openSession(sessionId),
    });
    return () => wireSteerPlace(null);
  }, []);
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
    // Settings convergence (Phase 3b): the settings
    // PATCH response IS the canonical successor — patch it in so the
    // absorbed overlay leaves Host truth behind.
    wireSettingsSink({ saved: config => setSystemConfig(current => newerConfig(current, config)) });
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
  // Forking takes a while: a toast that turns stands there until it is done.
  const forkingSession = pendingRuns.some(run => run.name === 'session.fork');
  useEffect(() => {
    if (!forkingSession) return;
    const id = toast({ message: EN['coding.forking']!, duration: 0, busy: true });
    return () => dismissToast(id);
  }, [forkingSession]);
  // A failed / unknown-outcome create must not leave a stale first message in
  // pendingFirstMessageRef: the next session this window starts would get it.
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
  useBotSwitchNotice(bots, () => openPage({ kind: 'connectors', entryId: AGENTS_PLACE, name: appT('conn8.agents') }));
  const botWaits = useMemo(() => botsWaiting(bots ?? [], displaySessions), [bots, displaySessions]);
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
  const [imReady] = useState(createImReady);
  useEffect(() => {
    if (hostConversations) imReady.tell(hostConversations);
    else if (imProbe === 'unavailable') imReady.tell(null);
  }, [hostConversations, imProbe, imReady]);
  // The folders to work in: not the hidden ones, nor a bot's own home.
  const displayWorkspaces = useMemo(() => {
    const homes = new Set((bots ?? []).flatMap(bot => (bot.homeWorkspaceId ? [bot.homeWorkspaceId] : [])));
    return storeWorkspaces.filter(workspace => !workspace.hidden && !homes.has(workspace.id));
  }, [bots, storeWorkspaces]);
  // 0.7.7 channels: the group controls in the conversation views (inert on a
  // Host without groups).
  const groupRuntime = useMemo<GroupRuntime | null>(() => (hostConversations ? {
    store: hostConversations.store,
    bots: bots ?? [],
    workspaces: displayWorkspaces,
    openChannel: channelId => ide.open({ kind: 'conversation', channelId }),
  } : null), [hostConversations, bots, displayWorkspaces, ide.open]);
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
  // A notification about a message: the click can come before the page has the
  // conversations (the app was just started), and after the conversation is gone.
  const openMessageRef = useRef<(target: Extract<GianDesktopNavigationTarget, { type: 'message' }>, isCurrent?: () => boolean) => Promise<DesktopNavigationDelivery>>(
    async () => 'pending');
  openMessageRef.current = async (target, isCurrent) => {
    const entry = channelEntryOf(target);
    if (!entry) return 'settled';
    cancelNavigationIntentRef.current();
    const { current: generation } = navigationGenerationRef;
    const runtime = await imReady.wait();
    const listed = runtime !== null && await conversationListed(runtime.store, entry.channel_id);
    if (isCurrent && !isCurrent()) return 'dropped';
    // The owner has asked for another page meanwhile.
    if (generation !== navigationGenerationRef.current) return 'settled';
    if (!runtime || !listed) {
      toast({ kind: 'warning', message: appT('navigation.conversationMissing') });
      return 'settled';
    }
    requestChannelEntry(runtime, entry);
    ide.open({ kind: 'conversation', channelId: entry.channel_id });
    return 'settled';
  };
  /** A message somebody noted without its conversation: the source of a bot's fact (v0.8.8). */
  const openNotedMessage = async (botId: string, entryId: string) => {
    const { current: generation } = navigationGenerationRef;
    const runtime = await imReady.wait();
    const found = runtime && await findMessage(runtime.store, botId, entryId).catch(() => undefined);
    if (generation !== navigationGenerationRef.current) return;
    if (!runtime || !found) {
      toast({ kind: 'warning', message: appT(found === undefined ? 'bots8.facts.source.failed' : 'bots8.facts.source.noMessage') });
      return;
    }
    if (found.reply) toast({ kind: 'info', message: appT('bots8.facts.source.inThread') });
    else requestChannelEntry(runtime, { type: 'channel_entry', channel_id: found.channelId, epoch: found.epoch, root_id: null, entry_id: entryId });
    ide.open({ kind: 'conversation', channelId: found.channelId });
  };
  // Until the Host names the entry: a bot-session notification lands in the
  // DM at its newest bot message, or (an approval, a question) its decision.
  const botsRef = useRef(bots);
  botsRef.current = bots;
  // Which assistant's conversation started a session, kept after the session
  // is deleted: an old notification about it still finds the assistant.
  const workerParentsRef = useRef(new Map<string, string>());
  useEffect(() => {
    for (const session of sessions) {
      if (session.created_by_session_id) workerParentsRef.current.set(session.id, session.created_by_session_id);
    }
  }, [sessions]);
  const botLandingRef = useRef<(channelId: string, kind: 'turn-completed' | 'approval' | 'question' | 'error') => void>(() => {});
  botLandingRef.current = (channelId, kind) => {
    if (hostConversations) void landBotNotification(hostConversations, channelId, kind, botId => {
      // Unless the owner went somewhere else while the DM was read.
      const front = tabOnScreen(ide.layoutRef.current)?.ref;
      if (front?.kind === 'conversation' && front.channelId === channelId) openInBot(botId, { tab: 'task', card: true });
    });
  };
  /** The DM at what the notification is about, in the window that has it. */
  const landInDmRef = useRef<typeof botLandingRef.current>(() => {});
  landInDmRef.current = (channelId, kind) => {
    const dm = { kind: 'conversation', channelId } as const;
    if (ide.elsewhere(dm)) askedRef.current = { landing: kind }; else botLandingRef.current(channelId, kind);
    ide.open(dm);
  };
  // Each pane's front tab: not the tabs of another view, nor those under a page.
  const { views, view: viewId, over: pagesOver } = ide.layout;
  const shownPanes = useMemo(() => panesOnScreen({ views, view: viewId, over: pagesOver, pages: {} }), [views, viewId, pagesOver]);
  const preview = usePreview();
  const splitShown = ide.layout.right.view === 'preview' ? preview.tabs.find(tab => tab.id === preview.activeId)?.ref : undefined;
  /** What is in front in each pane, and in a split tab of Panel 2. */
  const shownRefs = useMemo((): TabRef[] => [
    ...shownPanes.flatMap(pane => pane.tabs.filter(tab => tab.id === pane.activeTabId).map(tab => tab.ref)),
    ...(splitShown?.kind === 'split' ? [splitShown.tab] : []),
  ], [shownPanes, splitShown]);
  // A Session's File folder switcher (Q19): served trees list for real;
  // Default Workspace is Settings › General's override of workspace_root.
  const v08Prefs = useV08Prefs();
  const folderTrees = useMemo(() => workingTrees.map(tree => ({ id: tree.id, path: tree.path })), [workingTrees]);
  const folderWorkspaces = useMemo(() => displayWorkspaces.map(ws => ({ id: ws.id, name: ws.name, path: ws.path })), [displayWorkspaces]);
  const folderDefaultWorkspace = v08Prefs.defaultWorkspace ?? systemConfig?.workspace_root ?? null;
  const pickFolder = useCallback(async () => (await pickWorkspaceFolder().catch(() => ({ path: undefined }))).path ?? null, []);
  const filesNav = useMemo(() => ({ defaultWorkspace: folderDefaultWorkspace, workspaces: folderWorkspaces, trees: folderTrees, onPickFolder: pickFolder }), [folderDefaultWorkspace, folderWorkspaces, folderTrees, pickFolder]);
  // Rendered settings = canonical + settings.save overlays (Phase 3b):
  // SettingsBody, the appearance side-effect, and the Sheet's editor/app
  // lists all read the merged config so optimistic writes apply in the same
  // task they dispatch.
  const displayConfig = useStoreSettingsWithOverlays(operationStore, systemConfig);
  const systemDark = useSystemDark();
  const patchSettings = useCallback((patch: Partial<SystemConfig>) => { ops.dispatch('settings.save', { patch }); }, [ops]);
  useThemeNote(displayConfig, systemDark, patchSettings, () => openSettings('appearance'));
  // The mode, the theme and the frame: the effect re-runs when any changes.
  const appearanceKey = useMemo(() => JSON.stringify(appearanceConfig(displayConfig)), [displayConfig]);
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
    // 'system' is the UI's own --font-sans (sizes.css); the shared stack
    // names the same faces (test/ui-font-lato.test.ts keeps them equal).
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
  }, [appearanceKey, systemDark, displayConfig?.chat_font_size, displayConfig?.chat_font_family,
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
  // pages, and any Worker opened beside one or beside a DM): hydrated and
  // followed beside the active conversation.
  const botWorkersVersion = useBotWorkersVersion();
  const [fetchedWorkerSessions, setFetchedWorkerSessions] = useState<Record<string, Session>>({});
  const fetchedWorkerSessionsRef = useRef(fetchedWorkerSessions);
  fetchedWorkerSessionsRef.current = fetchedWorkerSessions;
  const fetchingWorkerSessionsRef = useRef(new Set<string>());
  const openBotWorkerIds = useMemo(() => {
    void botWorkersVersion;
    const ids: string[] = [];
    for (const ref of shownRefs) {
      if (ref.kind !== 'bot') continue;
      const workerId = botWorker(ref.botId);
      if (workerId && !ids.includes(workerId)) ids.push(workerId);
    }
    return [...new Set([...ids, ...workersBeside()])];
  }, [shownRefs, botWorkersVersion]);
  const openBotWorkerKey = openBotWorkerIds.join('\n');
  // Asked for and not there: it was deleted, or the Host didn't answer.
  const [workersGone, setWorkersGone] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!(wsState === 'open' && authed)) return;
    for (const workerId of openBotWorkerIds) {
      if (sessionsRef.current.some(candidate => candidate.id === workerId)) continue;
      if (fetchedWorkerSessionsRef.current[workerId]) continue;
      if (fetchingWorkerSessionsRef.current.has(workerId)) continue;
      fetchingWorkerSessionsRef.current.add(workerId);
      // The answer counts also when the list of sessions changed meanwhile.
      void loadSession(workerId).catch(() => null).then(loaded => {
        fetchingWorkerSessionsRef.current.delete(workerId);
        setWorkersGone(previous => {
          if (previous.has(workerId) === !loaded) return previous;
          const next = new Set(previous);
          if (loaded) next.delete(workerId); else next.add(workerId);
          return next;
        });
        if (loaded) setFetchedWorkerSessions(previous => ({ ...previous, [loaded.id]: loaded }));
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openBotWorkerKey, wsState, authed, sessions]);
  const backgroundSessionIds = useMemo(() => {
    void botWorkersVersion;
    const ids: string[] = [];
    const pushUnique = (id: string | null | undefined) => {
      if (id && id !== activeSessionId && !ids.includes(id)) ids.push(id);
    };
    for (const ref of shownRefs) {
      if (ref.kind === 'chat' || ref.kind === 'panel') pushUnique(ref.sessionId);
      // A bot's page shows its own conversation, and beside it the open Worker
      // (M5.5 / M5.10): hydrate and follow both.
      if (ref.kind === 'bot') {
        pushUnique(bots?.find(candidate => candidate.id === ref.botId)?.sessionId);
        pushUnique(botWorker(ref.botId));
      }
    }
    for (const id of workersBeside()) pushUnique(id);
    return ids;
  }, [shownRefs, activeSessionId, bots, botWorkersVersion]);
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
  const loadMessageContext = useCallback((sessionId: string, focus: MessageContextRequest) => {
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
    addTerminals,
    letTabGo,
    addBrowserTab,
    showBrowserTab,
    browserElsewhere,
    withBrowser,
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
  const handleAttentionMessage = useCallback((message: AttentionMessage) => {
    // A Worker's request reached the owner: its assistant's "Needs you" has it
    // now, and the Worker's open chat lets the owner answer.
    if (message.kind !== 'message' && message.target?.type === 'session' && message.target.interaction_id) {
      const assistant = workerParentsRef.current.get(message.target.session_id);
      const bot = assistant ? botsRef.current?.find(candidate => candidate.sessionId === assistant) : undefined;
      if (bot) invalidateBot(bot.id);
    }
    maybeNotifyForAttention(message, {
      visible: onScreen().surfaces,
      // Renderer fallback localizes the semantic event in the UI language;
      // legacy title/body messages pass through untouched.
      localizeEvent: event => appT(`attention.event.${event}`),
      untitledLabel: appT('attention.untitledConversation'),
      onClick: () => {
        // Renderer-fallback click (native path is read by main with the
        // desktop token): read exactly the notified generation, then navigate.
        if (message.kind === 'message') {
          desktopNavigationRef.current({ type: 'message', target: message.target, inboxRef: message.inbox_ref });
          return;
        }
        if (isScheduleConfirmationAttentionMessage(message)) {
          ops.dispatch('inbox.markRead', message.inbox_ref);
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
          ops.dispatch('inbox.markRead', message.inbox_ref);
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
  }, [appT, ops]);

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

  // Git History (Issue #3): when a fetch reports refsChanged for the tree of
  // the session in front, the use-history store raises `moved` — revalidate
  // every open commit tab of that tree against the host so a commit that became
  // unreachable gets the ORPHANED tag + snapshot banner instead of silently
  // closing.
  const shownTreeId = viewedWorkingTreeId(activeSession);
  const historyMovementRevision = useHistoryMovementRevision(shownTreeId, activeSessionId);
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
  }, [historyMovementRevision, shownTreeId, activeSessionId]);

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
    onSessionCreatedSelect: sessionId => { if (pendingNewChatRef.current) pendingNewChatRef.current.sessionId = sessionId; },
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
    followingRef.current = null;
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
    followingRef.current = null;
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

  const openSchedule = useCallback((scheduleId: string) => openPage({ kind: 'automations', scheduleId }), [openPage]);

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
      selectSession(action.sessionId);
      setViewState('main');
      if (focusRunId) setFocusScheduleRun({ sessionId: action.sessionId, runId: focusRunId });
      bumpNavSeq();
    });
  }, [bumpNavSeq, selectSession, setViewState]);

  const applySessionTarget = useCallback((
    sessionId: string,
    session: Pick<Session, 'archived'> & Partial<Pick<Session, 'created_by_session_id'>> | null,
    requestedListMode: ConversationListMode | null,
    focusRunId?: string,
    allowArchivedReadOnly?: boolean,
    unavailable?: PendingSessionNavigation['unavailable'],
  ): boolean => {
    if (unavailable && session?.archived !== 0 && unavailable(session)) return false;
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
            request.unavailable,
          );
        } else {
          applySessionTarget(
            request.sessionId,
            { archived: 1 },
            request.requestedListMode,
            request.focusRunId,
            undefined,
            request.unavailable,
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
            undefined,
            request.unavailable,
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
            undefined,
            request.unavailable,
          );
        } else {
          applySessionTarget(request.sessionId, null, request.requestedListMode, request.focusRunId, undefined, request.unavailable);
        }
      } else {
        applySessionTarget(request.sessionId, null, request.requestedListMode, request.focusRunId, undefined, request.unavailable);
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
          undefined,
          request.unavailable,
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
        request.unavailable,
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
        undefined,
        request.unavailable,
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
        undefined,
        request.unavailable,
      );
      clearNavigationRequest(request.generation);
      return 'settled';
    }
    if (!sessionSnapshotReadyRef.current) return 'pending';
    return loadMissingSession(request, subscribeIsCurrent);
  }, [applySessionTarget, clearNavigationRequest, loadMissingSession, navigationSession, navigationStillCurrent, supersededDelivery]);

  /** How the next navigation should land: which pane, or a new tab. */
  interface OpenIntent {
    options: OpenOptions;
    /** Only for a navigation to this tab (any other one ignores it). */
    match?: (ref: TabRef) => boolean;
    expires: number;
  }
  const openIntentRef = useRef<OpenIntent | null>(null);
  const setOpenIntent = useCallback((intent: Omit<OpenIntent, 'expires'>, ttlMs = 15_000) => {
    openIntentRef.current = { ...intent, expires: Date.now() + ttlMs };
  }, []);
  // The session shows in a tab through the app's navigation (the Navigation →
  // tabs effect). `openExistingSession` is that for a click.
  const goToSession = useCallback((request: {
    sessionId: string;
    requestedListMode?: ConversationListMode | null;
    focusRunId?: string;
    allowArchivedReadOnly?: boolean;
    unavailable?: PendingSessionNavigation['unavailable'];
  }) => {
    const requestedListMode = request.requestedListMode ?? null;
    if (requestedListMode === 'sessions') rememberExplicitListMode(requestedListMode);
    const pending = claimNavigationIntent({
      sessionId: request.sessionId,
      requestedListMode,
      focusRunId: request.focusRunId,
      ...(request.allowArchivedReadOnly ? { allowArchivedReadOnly: true } : {}),
      ...(request.unavailable ? { unavailable: request.unavailable } : {}),
    });
    void Promise.resolve(continueSessionRequest(pending)).then(delivery => {
      trackNavigationDelivery(pending, delivery);
    });
  }, [claimNavigationIntent, continueSessionRequest, rememberExplicitListMode, trackNavigationDelivery]);
  /** `focus`: the message or the request in it that it opens at. */
  const openExistingSession = useCallback(({ unavailable, ...at }: Parameters<typeof goToSession>[0], focus?: Omit<MessageFocus, 'nonce'>) => {
    const { background, ...how } = openHow();
    const { sessionId } = at;
    const request: Parameters<typeof goToSession>[0] = unavailable ? { ...at, unavailable } : at;
    // Set after the claim in `goToSession`, which retires any older one.
    const showFocus = () => { if (focus) setMessageFocus({ sessionId, nonce: Date.now(), ...focus }); };
    const there = ide.elsewhere({ kind: 'chat', sessionId });
    if (there) {
      const place = droppedAt();
      if (place) { showThereRef.current(there, { kind: 'chat', sessionId }, place); return; }
      void askWindow(there, 'session', [at, focus]).then(shown => { if (shown === null && !windowWith(tabKey({ kind: 'chat', sessionId }))) goToSession(request); });
      return;
    }
    // A tab behind the one in front needs no navigation. A place in the
    // session, and one that still has to load, only show in front.
    if (background && !request.focusRunId && !request.unavailable && navigationSession(sessionId)) {
      placeActionsRef.current?.open({ kind: 'chat', sessionId });
      showFocus();
      return;
    }
    if (how.target) setOpenIntent({ options: how, match: ref => ref.kind === 'chat' && ref.sessionId === sessionId });
    goToSession(request);
    showFocus();
  }, [goToSession, ide, navigationSession, setOpenIntent]);

  const openScheduledTurn = useCallback((sessionId: string, runId: string) => {
    openExistingSession({ sessionId, focusRunId: runId });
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
          navIntentRef.current();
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

  /** A Worker's open request whose session is deleted or archived: its
   *  assistant's chat instead. False when no assistant started the session. */
  const openAssistantOf = useCallback((
    sessionId: string,
    row: Partial<Pick<Session, 'created_by_session_id'>> | null,
  ): boolean => {
    const assistant = row?.created_by_session_id ?? workerParentsRef.current.get(sessionId);
    if (!assistant || !botsRef.current?.some(bot => bot.sessionId === assistant)) return false;
    const land = (channelId: string | null) => {
      setMessageFocus(null);
      setReadOnlySession(null);
      if (!channelId) { openExistingSession({ sessionId: assistant, allowArchivedReadOnly: true }); return; }
      cancelNavigationIntent();
      landInDmRef.current(channelId, 'approval');
    };
    const dm = notificationDmRef.current(assistant);
    if (dm && typeof dm !== 'string') void dm.then(land); else land(dm);
    return true;
  }, [cancelNavigationIntent, ide, openExistingSession]);

  /** The menu bar's commands for tabs; set once they exist. */
  const tabCommandRef = useRef<(action: Extract<GianDesktopNavigationTarget, { type: 'tab' }>['action']) => void>(() => undefined);
  const handleDesktopNavigation = useCallback((
    target: GianDesktopNavigationTarget,
    isCurrent?: () => boolean,
    sessionOnly = false,
  ): DesktopNavigationDelivery | Promise<DesktopNavigationDelivery> => {
    if (isCurrent && !isCurrent()) return 'dropped';
    navIntentRef.current();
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
      ide.open({ kind: 'conversation', channelId: entry.channel_id });
      return 'settled';
    }
    if (target.type === 'message') return openMessageRef.current(target, isCurrent);
    if (target.type === 'session' && !sessionOnly) {
      const dm = notificationDmRef.current(target.sessionId);
      const openDm = (channelId: string): DesktopNavigationDelivery => {
        if (isCurrent && !isCurrent()) return 'dropped';
        cancelNavigationIntent();
        landInDmRef.current(channelId, target.kind);
        return 'settled';
      };
      if (typeof dm === 'string') return openDm(dm);
      if (dm) {
        return dm.then(channelId => (channelId ? openDm(channelId) : handleDesktopNavigationRef.current(target, isCurrent, true)));
      }
    }
    if (target.type === 'settings') {
      openSettings(settingsLinkForDesktopTarget(target));
      return 'settled';
    }
    if (target.type === 'tab') {
      tabCommandRef.current(target.action);
      return 'settled';
    }
    if (target.type === 'schedule') {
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
    const interactionId = requestOf(target);
    const there = ide.elsewhere({ kind: 'chat', sessionId: target.sessionId });
    if (there) {
      void askWindow(there, 'session', [{ sessionId: target.sessionId, allowArchivedReadOnly: true }, interactionId ? { interactionId } : undefined]);
      return 'settled';
    }
    const request = claimNavigationIntent({
      sessionId: target.sessionId,
      requestedListMode: null,
      desktopTarget: target,
      // A notification may outlive its session's archive — open read-only.
      allowArchivedReadOnly: true,
      ...(interactionId ? { unavailable: row => openAssistantOf(target.sessionId, row) } : {}),
    });
    // The open request is in the newest turn: no turn here, so that the chat
    // stays at its live end instead of loading a window around the turn.
    if (interactionId) setMessageFocus({ sessionId: target.sessionId, interactionId, nonce: Date.now() });
    return continueSessionRequest(request, isCurrent);
  }, [
    activateRail, appT, cancelNavigationIntent, claimNavigationIntent,
    continueSessionRequest, ide, openAssistantOf, openExistingSession, openSchedule, openSettings,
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
            landInDmRef.current(channelId, target.interaction_id ? 'approval' : 'turn-completed');
          };
          if (typeof dm === 'string') land(dm); else void dm.then(land);
          return;
        }
        openExistingSession({ sessionId: target.session_id, allowArchivedReadOnly: true }, target.interaction_id || target.turn !== null ? {
          ...(target.interaction_id ? { interactionId: target.interaction_id } : {}),
          ...(target.turn !== null ? { turn: target.turn } : {}),
        } : undefined);
        return;
      }
      case 'system_repair':
        if (target.repair === 'schedule') {
          cancelNavigationIntent();
          ide.showPage('automations');
        } else openSettings(target.repair === 'account' ? 'account' : 'agents');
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
        openSettings('remote');
        return;
      case 'update':
        openSettings(target.product === 'gian' ? 'updates' : 'agents');
        return;
      case 'unavailable':
        toast({ kind: 'warning', message: appT('navigation.sessionMissing') });
        return;
    }
  }, [appT, cancelNavigationIntent, ide, openExistingSession, openSettings]);

  // Global search targets (Issue #168): every kind routes through the same
  // navigation arbitration as Inbox/notification clicks and lands on the
  // EXACT object — a workspace/worktree opens its Workbench detail tab, an
  // agent selects on the Agents page, an Inbox hit opens that item's detail,
  // a message hit focuses its transcript identity (bounded context window
  // via the Host context route when unloaded; the short document id rides
  // along, the long message identity never enters a URL).
  const [messageFocus, setMessageFocus] = useState<(MessageFocus & { sessionId: string }) | null>(null);
  const [agentFocus, setAgentFocus] = useState<{ id: string; nonce: number } | null>(null);
  // The Connectors section shows assistant connectors + MCP; skills, hooks
  // and rules stay one click away on the same page until their new home is decided.
  const openSearchTarget = useCallback((result: SearchResult) => {
    const target = result.target;
    setPaletteOpen(false);
    switch (target.type) {
      case 'session':
        openExistingSession({ sessionId: target.session_id, allowArchivedReadOnly: target.archived }, target.message_id ? {
          messageId: target.message_id,
          ...(target.turn_id ? { turnId: target.turn_id } : {}),
          ...(target.turn !== undefined ? { turn: target.turn } : {}),
          ...(target.text_revision ? { textRevision: target.text_revision } : {}),
          documentId: result.id,
        } : undefined);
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
        ide.showView('bots');
        return;
      }
      case 'agent':
        if (SMALL) { askMain('found', result); return; }
        openSettings('agents', () => setAgentFocus({ id: target.agent_id, nonce: Date.now() }));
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
  }, [appT, cancelNavigationIntent, displaySessions, ide, openExistingSession, openInboxItemTarget, openSchedule, openSettings, openWorkspaceInSheet, workingTrees]);

  // Settings deep link from search: same rail activation as the desktop
  // settings target, then scroll the real anchor — a control anchor when the
  // hit is control-level, else the section anchor. Standalone sections
  // (archive) render their own page: select, never scroll-spin.
  const settingsScrollTimerRef = useRef<number | null>(null);
  const settingsScrollRequestRef = useRef(0);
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
    if (SMALL) { askMain('setting', key, anchorId); return; }
    const link = resolveSettingsLink(key);
    // Opening the page retires older surface and navigation commands, so the
    // scroll of this one starts after it.
    openSettings(link, () => {
      if (link.anchor === false) return;
      const targetId = anchorId ?? link.anchor;
      if (!targetId) return;
      showBridgeSetting(targetId);
      forgetScroll(`settings:${link.section}`);
      const request = settingsScrollRequestRef.current + 1;
      settingsScrollRequestRef.current = request;
      // Settings is a section of its own (0.7.0): the request belongs to it.
      const ownerMode: Mode = link.section === 'agents' ? 'agents' : 'settings';
      let attempts = 0;
      let arrived = modeRef.current === ownerMode;
      const tryScroll = () => {
        if (settingsScrollRequestRef.current !== request) return;
        if (settingsSectionRef.current !== link.section) {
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
          anchor.scrollIntoView({ block: 'start' });
          settingsScrollTimerRef.current = null;
          return;
        }
        attempts += 1;
        if (attempts < 40 && settingsScrollRequestRef.current === request) {
          settingsScrollTimerRef.current = window.setTimeout(tryScroll, 50);
        } else settingsScrollTimerRef.current = null;
      };
      settingsScrollTimerRef.current = window.setTimeout(tryScroll, 0);
    });
  }, [openSettings]);
  openSlackSetupRef.current = () => openSettingsSection('slack-bridge', 'settings-control-slackBridge.workspace');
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
  // `wb` has the tabs of the view on screen (or under the page that is), and
  // `focusedTab` is the one somebody looks at: none while a page is on screen.
  const wb = workbenchOf(ide.layout);
  const focusedTab = tabOnScreen(ide.layout);
  const hostActiveKey = focusedTab?.ref.kind === 'conversation' ? `channel:${focusedTab.ref.channelId}`
    : focusedTab?.ref.kind === 'im' ? (focusedTab.ref.view === 'threads' ? 'threads' : `im-${focusedTab.ref.view}`) : null;
  const imNews = useImNews(hostConversations);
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
  /** True when it could open at once. */
  const openBotDm = useCallback((botId: string, how = openHow(), before?: (channelId: string) => void): boolean => {
    if (!hostConversations) return false;
    const { store } = hostConversations;
    const open = (channelId: string) => { before?.(channelId); ide.open({ kind: 'conversation', channelId }, {}, how); };
    const known = store.getSnapshot().directoryLoaded ? dmChannelForBot(botId, store.getSnapshot().directory) : null;
    if (known) { open(known); return true; }
    if (botDmPendingRef.current.has(botId)) return false;
    botDmPendingRef.current.add(botId);
    const name = bots?.find(bot => bot.id === botId)?.name ?? '';
    const failed = () => toast({ kind: 'warning', message: appT('conversations.bot.dmUnavailable').split('{bot}').join(name) });
    void resolveBotDm(botId, store, ensureBotConversation).then(channelId => {
      if (channelId) open(channelId);
      else failed();
    }, failed).finally(() => botDmPendingRef.current.delete(botId));
    return false;
  }, [hostConversations, ide, bots, appT]);
  const dmBotOf = (ref: TabRef) => (hostConversations && ref.kind === 'chat' ? botBySession.get(ref.sessionId) : undefined);
  useLayoutEffect(() => {
    if (!hostConversations) return;
    const stray = views.bots.panes.flatMap(pane => pane.tabs.flatMap(tab => {
      const bot = dmBotOf(tab.ref);
      const how: OpenHow = { byItself: true, ...(tab.id === focusedTab?.id ? {} : { background: true }) };
      return bot ? [{ id: tab.id, botId: bot.id, how }] : [];
    }));
    if (stray.length === 0) return;
    ide.updateWorkbench(state => pruneTabs(state, tab => !stray.some(item => item.id === tab.id)), 'bots');
    for (const { botId, how } of stray) openBotDm(botId, how);
  }, [hostConversations, ide, views.bots, botBySession, openBotDm]);
  const [instructionsBot, setInstructionsBot] = useState<BotView | null>(null);
  const [renameBot, setRenameBot] = useState<BotView | null>(null);
  const [lookBot, setLookBot] = useState<BotView | null>(null);
  const dirtyTabs = useDirtyTabs();
  const paneOfChat = useCallback((sessionId: string | null): string | null =>
    sessionId ? paneOfTab(ide.layoutRef.current.views.bots, tabKey({ kind: 'chat', sessionId })) : null,
  [ide.layoutRef]);

  // The new-chat tab that submitted a create: the created chat replaces it.
  // `sessionId` is known once the Host answered this window's request.
  const pendingNewChatRef = useRef<{ tabId: string; sessionId?: string } | null>(null);

  // Automation names title their tabs (the sidebar list reports them).
  const [scheduleNames, setScheduleNames] = useState<Record<string, string>>({});
  const navTarget = useMemo(() => (activeSessionId ? { kind: 'chat' as const, sessionId: activeSessionId } : null), [activeSessionId]);
  const navKey = navTarget ? tabKey(navTarget) : '';
  const navKeyRef = useRef(navKey);
  navKeyRef.current = navKey;

  // Navigation → tabs: the session shows in Bots, in the focused pane (or where
  // it already is; or where an open intent sends it). Before the next paint:
  // the session and the page over it change in one step.
  useLayoutEffect(() => {
    if (!navTarget) return;
    if (followingRef.current === navTarget.sessionId) { followingRef.current = null; return; }
    const bot = dmBotOf(navTarget);
    if (bot) {
      // Until its DM is there, the tab in front goes on showing what it shows.
      const front = focusedTab?.ref;
      if (!openBotDm(bot.id, {}) && front?.kind === 'chat') goToSession({ sessionId: front.sessionId, allowArchivedReadOnly: true });
      return;
    }
    const pendingIntent = openIntentRef.current;
    const intent = pendingIntent && pendingIntent.expires >= Date.now()
      && (!pendingIntent.match || pendingIntent.match(navTarget))
      ? pendingIntent
      : null;
    if (intent || (pendingIntent && pendingIntent.expires < Date.now())) openIntentRef.current = null;
    const pendingNew = pendingNewChatRef.current;
    if (pendingNew?.sessionId === navTarget.sessionId) {
      pendingNewChatRef.current = null;
      const layout = ide.layoutRef.current;
      const waits = findTab(layout.views.bots, pendingNew.tabId);
      if (waits && !findTab(layout.views.bots, navKey)) {
        ide.updateWorkbench(state => replaceTabRef(state, pendingNew.tabId, navTarget), 'bots');
        // Somebody who looks at something else meanwhile stays there.
        if (tabOnScreen(layout)?.id !== pendingNew.tabId) return;
      }
    }
    // The click that led here is over; what it asked for is in the intent.
    ide.open(navTarget, intent?.options, {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navKey, navSeq]);

  // Tabs → navigation: a session that comes on screen (a click on its tab or on
  // Bots, a tab closed, a restart) is the app's current one.
  const focusedTabId = focusedTab?.id ?? '';
  useEffect(() => {
    if (focusedTab?.ref.kind !== 'chat' || focusedTab.id === navKeyRef.current) return;
    const { sessionId } = focusedTab.ref;
    goToSession({ sessionId, allowArchivedReadOnly: true });
    followingRef.current = sessionId;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusedTabId]);

  // Nothing open any more: forget the selection, so choosing the same
  // conversation again opens it.
  const hasTab = (view: ViewId, id?: string) => views[view].panes.some(pane => pane.tabs.some(tab => id === undefined || tab.id === id));
  const anyBotsTab = hasTab('bots');
  useEffect(() => {
    if (anyBotsTab) return;
    if (selectedSessionId) setActiveSessionId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anyBotsTab]);

  // Opened at a message: the page goes there, not to where it was left.
  const openedAt = messageFocus?.sessionId ?? focusScheduleRun?.sessionId;
  useLayoutEffect(() => {
    if (openedAt) forgetScroll(tabKey({ kind: 'chat', sessionId: openedAt }));
  }, [openedAt, messageFocus, focusScheduleRun]);

  // A conversation deleted (or archived and not open read-only) closes its
  // tabs; documents closed elsewhere close theirs.
  useEffect(() => {
    const facts = sessionCanonRef.current.facts;
    const stays = (ref: TabRef) => {
      if (ref.kind === 'chat' || ref.kind === 'panel') {
        const disposition = facts.get(ref.sessionId)?.disposition;
        if (disposition === 'deleted') return false;
        if (disposition === 'archived' && readOnlySession?.id !== ref.sessionId) return false;
        return true;
      }
      if (ref.kind === 'doc' && ref.docId) return allWbTabs.some(sheetTab => sheetTab.id === ref.docId);
      return true;
    };
    ide.updateViews(state => pruneTabs(state, tab => stays(tab.ref)));
    updatePreview(state => prunePreview(state, tab => tab.ref.kind !== 'split' || stays(tab.ref.tab)));
  }, [allWbTabs, ide, readOnlySession, sessions]);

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
    if (paneOfChat(sessionId) !== ide.layoutRef.current.views.bots.focusedPaneId) {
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

  /** Which pane surface last held user focus: Workbench (Panel 1) or Preview (Panel 2). */
  // Where somebody was last: ⌘W closes a tab there when nothing has the focus.
  const activeSurfaceRef = useRef<'workbench' | 'preview' | 'tools'>('workbench');
  useEffect(() => {
    if (ide.layout.right.view !== 'preview') activeSurfaceRef.current = 'workbench';
  }, [ide.layout.right.view]);

  const openInPreview = useCallback((ref: PreviewRef, pin: boolean) => {
    const { background, target } = openHow();
    // A small window has no Preview: a tab of its own.
    if (SMALL) { ide.open(ref.kind === 'split' ? ref.tab : ref); return; }
    // A file dropped on the window's tabs is one of them.
    if (target && ref.kind === 'file') {
      ide.open({ kind: 'file', workingTreeId: ref.workingTreeId, path: ref.path });
      return;
    }
    // Preview has its own tabs, where a click takes the one that isn't pinned.
    updatePreview(state => openPreview(state, ref, { pin: pin || !!background || !!target }));
    ide.setRightView('preview');
    activeSurfaceRef.current = 'preview';
  }, [ide]);

  // Closing unsaved files asks first: Save / Don't save / Cancel, once for
  // all of them.
  const [unsavedClose, setUnsavedClose] = useState<{ dirty: Array<Tab | PreviewTab>; close: () => void; keep?: () => void } | null>(null);
  /** Those of `tabs` that may close: unsaved files ask once for all of them, a
   *  side chat each time, because closing one deletes it. */
  const closablePreviewTabs = useCallback(async (tabs: PreviewTab[]): Promise<PreviewTab[]> => {
    const unsaved = tabs.filter(tab => isTabDirty(previewPageId(tab)));
    if (unsaved.length > 0 && !(await new Promise<boolean>(resolve =>
      setUnsavedClose({ dirty: unsaved, close: () => resolve(true), keep: () => resolve(false) })))) return [];
    const closing: PreviewTab[] = [];
    for (const tab of tabs) {
      if (tab.ref.kind === 'sidechat') {
        const accepted = await confirmDialog({
          title: appT('sidechat.closeConfirm.title'),
          message: sideChatCloseConfirmMessage(appT),
          danger: true,
          confirmLabel: appT('sidechat.closeConfirm.confirmLabel'),
        });
        if (!accepted) continue;
        ops.dispatch('sidechat.close', { sidechatId: tab.ref.sideChatId });
      }
      closing.push(tab);
    }
    return closing;
  }, [appT, ops]);

  const closeActivePreviewTab = useCallback(async () => {
    const previewState = getPreview();
    const active = previewState.tabs.find(tab => tab.id === previewState.activeId) ?? previewState.tabs.at(-1);
    if (!active) return;
    if ((await closablePreviewTabs([active])).length === 0) return;
    updatePreview(state => closePreview(state, active.id));
    if (getPreview().tabs.length === 0) {
      activeSurfaceRef.current = 'workbench';
      ide.setRightView(null);
    }
  }, [closablePreviewTabs, ide]);
  /** Run a Sheet opener (diff, commit, path outside a tree) so its document
   *  lands in Preview. */
  const openDocInPreview = useCallback((sessionId: string | null, pin: boolean, open: () => void) => {
    const run = () => {
      docIntentRef.current = { expires: Date.now() + 15_000, toPreview: { pin } };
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

  // Documents (files, diffs, commits, worktrees) open as tabs of Files.
  const DOC_GROUPS: ReadonlySet<SheetGroup> = useMemo(() => new Set<SheetGroup>(['files', 'diffs', 'history', 'workspaces']), []);
  const docIntentRef = useRef<{ expires: number; toPreview: { pin: boolean } } | null>(null);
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
    for (const id of ready) {
      const sheetTab = allWbTabs.find(tab => tab.id === id)!;
      const path = sheetTab.kind === 'file' && sheetTab.fullPath ? { path: sheetTab.fullPath } : {};
      // 0.8 (mock 8): opened from a Session's File · Git or a path chip,
      // a document goes to Panel 2 › Preview instead of Panel 1.
      if (intent) {
        openInPreview({ kind: 'doc', docId: id, name: sheetTab.name, ...path }, intent.toPreview.pin);
        continue;
      }
      ide.open({ kind: 'doc', docId: id, ...path, name: sheetTab.name }, {}, {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docReveals, allWbTabs]);

  const openFileInSheetRef = useRef(openFileInSheet);
  openFileInSheetRef.current = openFileInSheet;
  // 0.8 (M9.3, M9.7): documents and working-tree files from a conversation or
  // a Session's sidebar open in Panel 2 › Preview (openPathInPreview,
  // openDocInPreview). What is picked in Files opens in its own tabs.
  /** The known working tree that a path is in; null when none has it. */
  const inWorkingTree = useCallback((absolutePath: string): { workingTreeId: string; path: string } | null => {
    const hit = resolveInTrees(absolutePath, folderTrees);
    return hit?.rel ? { workingTreeId: hit.treeId, path: hit.rel } : null;
  }, [folderTrees]);
  /** A path in a known working tree (not an image, a PDF or a remote
   *  reference) opens in the editor; null when it does not. */
  const fileTabTarget = useCallback((absolutePath: string) => (
    !absolutePath.startsWith('/') || /\.(png|jpe?g|gif|webp|avif|bmp|ico|tiff?|heic|heif|pdf)$/i.test(absolutePath) ? null : inWorkingTree(absolutePath)
  ), [inWorkingTree]);

  /** Something picked in Files. A repo's file can be edited in its tab, any
   *  other one is for reading. */
  const openFromFiles = useCallback((absolutePath: string, how: OpenHow) => {
    const open = () => {
      const file = inWorkingTree(absolutePath);
      ide.open({ kind: 'file', ...(file && !file.workingTreeId.startsWith('remote:') ? file : { workingTreeId: null, path: absolutePath }) }, {}, how);
    };
    if (!prefersQuickLook(absolutePath) || !canQuickLook(absolutePath)) { open(); return; }
    void window.gianDesktop!.quickLook!(absolutePath).catch(() => 'denied' as const).then(shown => { if (shown !== 'shown') open(); });
  }, [inWorkingTree, ide]);
  /** The full path of a file's tab. */
  const pathOfFile = useCallback((ref: Extract<TabRef, { kind: 'file' }>) => {
    const tree = folderTrees.find(candidate => candidate.id === ref.workingTreeId);
    return tree ? joinPath(tree.path, ref.path) : ref.path;
  }, [folderTrees]);
  /** A session in a folder: in its repo, or first the folder becomes one. */
  const newSessionIn = (folder: string) => {
    const workspace = displayWorkspaces.find(candidate => trimSlash(candidate.path) === folder);
    if (!workspace) { setWsDialog({ kind: 'create', path: folder, session: true }); return; }
    startSession({ workspaceId: workspace.id });
  };

  /** Open a session, also in the other pane or at one of its requests. */
  const openChatTab = useCallback((sessionId: string, { at, allowArchivedReadOnly, ...options }: OpenOptions & {
    allowArchivedReadOnly?: boolean;
    at?: SessionRequest;
  } = {}) => {
    setOpenIntent({ options, match: ref => ref.kind === 'chat' && ref.sessionId === sessionId });
    openExistingSession({
      sessionId,
      ...(allowArchivedReadOnly ? { allowArchivedReadOnly: true } : {}),
      ...(at ? { unavailable: () => { setReadOnlySession(null); at.unavailable(); return true; } } : {}),
    }, at && { interactionId: at.interactionId });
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
    const origin = fromPaneId ?? paneOfChat(sessionId) ?? ide.layoutRef.current.views.bots.focusedPaneId;
    ide.open({ kind: 'panel', sessionId, panel: request as PanelRequestLike }, { target: 'other', relativeTo: origin });
  }, [ide, openSideChatTab, paneOfChat]);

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
      ide.updateViews(state => pruneTabs(state, tab => tab.ref.kind !== 'sidechat' || !gone.includes(tab.ref.sideChatId)));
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
          options: { target: 'other', relativeTo: origin },
          match: ref => ref.kind === 'chat' && ref.sessionId !== from,
        }, 60_000);
      }
    }
    forkRunningRef.current = forkRunning;
  }, [forkRunning, paneOfChat, setOpenIntent]);

  const leavePage = useCallback(() => { navClosedRef.current(); ide.leavePage(); }, [ide]);
  const closeTabsNow = useCallback((tabs: Tab[]) => {
    if (!tabs[0]) return;
    for (const tab of tabs) {
      if (tab.ref.kind === 'doc' && tab.ref.docId) sheetActions.closeTab(tab.ref.docId);
      setTabDirty(tab.id, null);
    }
    navClosedRef.current();
    ide.updateWorkbench(state => closeTabs(state, tabs.map(tab => tab.id)), viewOf(tabs[0].ref));
  }, [ide, sheetActions]);
  const closeTabsWithEffects = useCallback((tabs: Tab[]) => {
    const dirty = tabs.filter(tab => isTabDirty(tab.id));
    if (dirty.length > 0) {
      setUnsavedClose({ dirty, close: () => closeTabsNow(tabs) });
      return;
    }
    closeTabsNow(tabs);
  }, [closeTabsNow]);
  const closeTabWithEffects = useCallback((tab: Tab) => closeTabsWithEffects([tab]), [closeTabsWithEffects]);

  // An explicit session navigation (search, Inbox, notification) reveals its
  // row in Bots: bring the sidebar back if it is folded away. Background
  // refreshes never post an intent.
  // Back and Forward leave a collapsed sidebar as it is: the session they are
  // opening, for the moment its reveal takes.
  const quietRevealRef = useRef<{ sessionId: string; until: number } | null>(null);
  const { setSidebarOpen, setPanel2Full } = ide;
  const fitRef = useRef(ide.fit);
  fitRef.current = ide.fit;
  useEffect(() => {
    const expand = () => {
      const reveal = peekSessionReveal();
      if (!reveal) return;
      const quiet = quietRevealRef.current;
      quietRevealRef.current = null;
      // Over the main pane it would hide the session it reveals.
      if (fitRef.current.sidebar === 'over') return;
      if (quiet?.sessionId === reveal.sessionId && Date.now() < quiet.until && ide.layoutRef.current.sidebar.collapsed) return;
      // What it reveals opens in the main pane: that ends fullscreen, and the sidebar is the one beside it.
      setPanel2Full(false);
      setSidebarOpen(true);
    };
    expand();
    return subscribeSessionReveal(expand);
  }, [ide.layoutRef, setPanel2Full, setSidebarOpen]);

  // Back, Forward and History (⌘[ ⌘] and the mouse's buttons, nav/): the
  // focused tab or the page, with what is open in it and the file beside it.
  const previewUnsaved = preview.tabs.some(tab => dirtyTabs.has(previewPageId(tab)));
  /** The commit of a working tree that Preview shows; History marks it. */
  const shownCommit = (treeId: string | null): string | null => {
    const shown = preview.tabs.find(tab => tab.id === preview.activeId)?.ref;
    const doc = shown?.kind === 'doc' ? allWbTabs.find(tab => tab.id === shown.docId) : undefined;
    return doc?.kind === 'commit' && doc.workingTreeId === treeId ? doc.commitSha ?? null : null;
  };
  useConversationIds(hostConversations);
  useDeletedBotNames(hostConversations, bots);
  useOpenThreads();
  const rightView = ide.layout.right.view;
  // What a shortcut opened over or beside a message box is gone: the caret is back in the box.
  useEffect(backToBox, [viewId, shownPage?.kind, rightView]);
  const beforePreviewRef = useRef<RightPanelView | null>(null);
  useEffect(() => { if (rightView !== 'preview') beforePreviewRef.current = rightView; }, [rightView]);
  const placeFacts: PlaceFacts = {
    conversations: hostConversations,
    conversationsUnavailable: imProbe === 'unavailable',
    bots,
    trees: workingTrees,
    sideChats,
    hasDocument: docId => allWbTabs.some(tab => tab.id === docId),
    isDeleted: sessionId => sessionCanonRef.current.facts.get(sessionId)?.disposition === 'deleted',
    hasTab,
  };
  // What each needs from the app is set further down, once it exists.
  const placeActionsRef = useRef<PlaceActions | null>(null);
  const placeWordsRef = useRef<PlaceWords | null>(null);
  const conversationsLoading = imProbe === 'pending' || (!!hostConversations && !hostConversations.store.getSnapshot().directoryLoaded);

  // Conversations of the stored layout that were deleted or left since.
  const restoredTabs = useRef(views[IM_VIEW].panes.flatMap(pane => pane.tabs.map(tab => tab.id)));
  useEffect(() => {
    if (conversationsLoading || restoredTabs.current.length === 0) return;
    const restored = restoredTabs.current;
    restoredTabs.current = [];
    ide.updateWorkbench(state => pruneTabs(state, ({ id, ref }) => ref.kind !== 'conversation' || !restored.includes(id)
      || !placeGone(placeFacts, { place: { kind: 'conversation', channelId: ref.channelId, rootId: null } })), IM_VIEW);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationsLoading]);

  // The app starts with the conversation or session that was open last in its
  // view, also when no tab was, unless the owner closed the last one. The other
  // views say what to pick. `starting`: what was open still loads.
  const [startView] = useState(ide.layout.view);
  const anyTabOpen = hasTab(viewId);
  // What is open in another window by now isn't a tab here too (this window was closed for a while).
  const [knowsOthers, setKnowsOthers] = useState(!HAS_WINDOWS);
  useEffect(() => {
    if (HAS_WINDOWS && !SMALL) void knowsWindows.then(() => { ide.updateViews(state => pruneTabs(state, tab => !windowWith(tab.id) && !comesWith(tab.id))); setKnowsOthers(true); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const vacant = !anyTabOpen && !wb.emptied && !shownPage && viewId === startView && runtimeAuthStatus === 'authenticated' && knowsOthers;
  // Each is tried once: one that closes again by itself makes room for the next.
  const tried = useRef(new Set<string>());
  const last = !vacant ? undefined : recentPlaces().flatMap(({ target }) => ('place' in target ? [target.place] : [])).find(place => {
    const tab = tabOf(place);
    if (placeGone(placeFacts, { place }) || tried.current.has(placeKey(place)) || (tab && (windowWith(tab) || comesWith(tab)))) return false;
    if (startView !== 'bots') return startView === 'im' && place.kind === 'conversation' && imProbe !== 'unavailable';
    if (place.kind === 'session') return sessionCanonRef.current.facts.get(place.sessionId)?.disposition !== 'archived' && !dmBotOf({ kind: 'chat', sessionId: place.sessionId });
    return place.kind === 'bot';
  });
  const starting = last?.kind === 'conversation' ? conversationsLoading : last?.kind === 'bot' ? !bots : !!last && !sessionSnapshotReadyRef.current;
  useEffect(() => {
    if (!last || starting || !placeActionsRef.current) return;
    tried.current.add(placeKey(last));
    openLocation(placeActionsRef.current, { place: last, file: undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [last && placeKey(last), starting]);

  const here = locationOf({ shown: shownPage ?? focusedTab?.ref ?? null, view: viewId, section: settingsLocation.section, rightView });
  const hereKey = placeKey(here.place);
  useEffect(() => { if (anyTabOpen && !tried.current.has(hereKey)) tried.current.clear(); }, [anyTabOpen, hereKey]);
  const nav = useNavigation({
    location: here,
    exists: location => placeExists(placeFacts, location),
    open: (location: NavLocation) => {
      cancelNavigationIntent();
      quietRevealRef.current = location.place.kind === 'session' ? { sessionId: location.place.sessionId, until: Date.now() + 2000 } : null;
      if (placeActionsRef.current) openLocation(placeActionsRef.current, location);
    },
    describe: (target: RecentTarget) => (placeWordsRef.current ? describePlace(placeWordsRef.current, target) : null),
  });
  navIntentRef.current = nav.intent;
  navClosedRef.current = nav.closed;
  const { canGoBack, canGoForward, go: navigateHistory } = nav;
  /** The message box the caret was in when "Open in Bot" led to a bot's page. */
  const caretBefore = useRef(new Map<string, string | null>());
  /** "Open in Bot": from IM to a local bot's page (PRD §4.3), a real view switch ‹ comes back from. */
  const openInBot = useCallback((id: string, at: BotPlace = {}) => {
    const botId = id.replace(/^bot_/, '');
    setBotPlace(botId, at);
    caretBefore.current.set(botId, caretPlace());
    nav.led(botId);
    ide.open({ kind: 'bot', botId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ide, nav.led]);
  /** Any other way to it: a bot's page that was not in front has no way back then. */
  const openBot = (botId: string) => { nav.opened(botId); ide.open({ kind: 'bot', botId }); };
  /** The way back from it: to the conversation as it was, with the caret in its box again. */
  const wayBack = (botId: string) => {
    const place = nav.origin(botId);
    const name = place && placeWordsRef.current && originName(placeWordsRef.current, place);
    return name ? {
      label: appT('rightPane.backTo').replace('{name}', name),
      onBack: (event: { detail: number }) => {
        if (place.kind === 'conversation') {
          const { channelId, rootId } = place, left = caretBefore.current.get(botId) ?? '';
          // From the keyboard the focus is not left behind on a page that is gone.
          const box = left === channelId || left.startsWith(scopeKey(channelId, '')) ? left : event.detail === 0 ? scopeKey(channelId, rootId) : null;
          if (box) caretTo(box);
        }
        nav.back(botId);
      },
    } : null;
  };

  const openNewChatTab = useCallback((options?: OpenOptions) => {
    rememberExplicitListMode('sessions');
    ide.open({ kind: 'new-chat' }, options);
  }, [ide, rememberExplicitListMode]);
  /** ⌘T, the + of the tabs, a double click in their row, and their menus. In
   *  Bots that is a new session; in IM and Files you pick what it shows. */
  const openNewTab = useCallback((paneId?: string) => {
    if (SMALL) { askMain('command', 'tab.new'); return; }
    const view = ide.layoutRef.current.view;
    if (view === 'bots') {
      openNewChatTab(paneId ? { target: { paneId } } : {});
      return;
    }
    if (paneId) ide.updateWorkbench(state => focusPane(state, paneId));
    if (view === 'im') { setPaletteOpen(true); return; }
    ide.showView('files');
    window.setTimeout(() => {
      const field = document.querySelector<HTMLInputElement>('[data-testid="files-search"]');
      if (field) field.focus(); else setPaletteOpen(true);
    });
  }, [ide, openNewChatTab]);
  /** Whether a closed tab can come back. */
  const canReopen = (ref: TabRef): boolean => ref.kind === 'new-chat'
    || (!(ref.kind === 'chat' && sessionCanonRef.current.facts.get(ref.sessionId)?.disposition === 'archived') && placeExists(placeFacts, { place: placeOf(ref) }));
  const reopenTab = () => { if (SMALL) askMain('command', 'tab.reopen'); else ide.reopen(canReopen); };
  noteWaitingRef.current = ref => {
    toast({
      message: appT('tabs.openedIn').replace('{view}', appT(VIEW_LABEL[viewOf(ref)])),
      action: { label: appT('tabs.show'), run: () => { navIntentRef.current(); ide.open(ref, {}, {}); } },
    });
  };

  /** A tool of Panel 2 on the screen, at the tab used last, or at a new one when
   *  it has none (R5-D2). Preview shows its own empty state. */
  const showTool = (view: RightPanelView) => {
    ide.setRightView(view);
    if (view !== 'preview') activateRail(view);
  };
  const terminalsRef = useRef<TerminalMoves | null>(null);
  const showToolRef = useRef(showTool);
  showToolRef.current = showTool;
  const toggleRight = useCallback((view: RightPanelView) => {
    retireSettingsScrollRef.current();
    if (nextPanel2View(ide.layoutRef.current.right.view, view) === null) {
      ide.setRightView(null);
      return;
    }
    // Somebody opens the Browser: it comes to this window.
    if (view === 'browser' && browserElsewhere && withBrowser(() => pressModeRef.current(view))) return;
    if (view === 'files') { openFilesRef.current(); return; }
    // And the terminals of the session in front.
    if (view === 'terminal' && terminalsRef.current?.fetch(activeSessionIdRef.current, () => showToolRef.current(view))) return;
    showToolRef.current(view);
  }, [browserElsewhere, ide, withBrowser]);

  /** The buttons and keys of the modes. While an agent works in a Browser that
   *  isn't on screen, the Browser's leads to the tab an agent used last. It
   *  looks at the moment of the click: with nobody at work any more it does
   *  what it always does. */
  const pressMode = useCallback((view: RightPanelView) => {
    const agentTab = view === 'browser' && ide.layoutRef.current.right.view !== 'browser' ? latestAgentTab() : null;
    if (agentTab) showBrowserTab(agentTab);
    else toggleRight(view);
  }, [ide, showBrowserTab, toggleRight]);
  const pressModeRef = useRef(pressMode);
  pressModeRef.current = pressMode;

  /** Files: the view, or in a small window Panel 2. There it begins in the folder of the session or the file in front. */
  const openFiles = () => {
    if (!SMALL) { ide.showView('files'); return; }
    const front = activeTab(focusedPane(ide.layoutRef.current.views.bots))?.ref;
    const session = front?.kind === 'chat' ? findSession(front.sessionId) : undefined, here = workingTrees.filter(({ id }) => !id.startsWith('remote:'));
    const tree = session ? here.find(({ id }) => id === viewedWorkingTreeId(session)) : front?.kind === 'file' ? longestRootMatch(here, pathOfFile(front)) : undefined;
    filesTree.startIn(tree?.path ?? null);
    ide.setRightView('files');
  };
  const openFilesRef = useRef(openFiles);
  openFilesRef.current = openFiles;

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
    const tab = tabOnScreen(ide.layoutRef.current);
    if (!tab || ONE_PANE) return;
    if (workbenchOf(ide.layoutRef.current).panes.length === 2) ide.updateWorkbench(state => splitTab(state, tab.id));
    else splitRightTab(tab);
  }, [ide, splitRightTab]);

  /** Changes or History of the session in front, beside it. */
  const showGitBeside = (page: SessionGitSubtab) => {
    const front = activeTab(focusedPane(ide.layoutRef.current.views.bots))?.ref;
    const session = front?.kind === 'chat' ? findSession(front.sessionId) : undefined;
    if (!session || botBySession.has(session.id)) {
      toast({ message: appT(front?.kind === 'bot' || session ? 'git.beside.bot' : 'git.beside.noSession') });
      return;
    }
    const treeId = viewedWorkingTreeId(session);
    if (!workingTrees.find(tree => tree.id === treeId)?.branch) {
      toast({ message: appT('git.beside.noRepo').replace('{name}', session.name || appT('coding.session.untitled')) });
      return;
    }
    if (ide.layoutRef.current.view !== 'bots' || pageOf(ide.layoutRef.current)) ide.showView('bots');
    setSessionSide(session.id, 'git');
    setSessionGitSubtab(session.id, page);
  };
  const showGitBesideRef = useRef(showGitBeside);
  showGitBesideRef.current = showGitBeside;

  const handleKeymapCommand = useCallback((command: AppCommand) => {
    const at = placeOfCommand(command);
    if (at !== 'here') { if (at === 'main') askMain('command', command); return; }
    if (command === 'app.settings') {
      openSettings();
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
      ide.setSidebarOpen(!ide.sidebarOpen);
      return;
    }
    if (command === 'layout.togglePanel2' || command === 'layout.togglePanel3') {
      toggleRightPanel();
      return;
    }
    if (command === 'tool.files') {
      if (SMALL) pressMode('files'); else openFilesRef.current();
      return;
    }
    if (command === 'tool.diffs' || command === 'tool.history') {
      showGitBesideRef.current(command === 'tool.diffs' ? 'diff' : 'history');
      return;
    }
    if (command === 'tool.browser' || command === 'tool.terminal') {
      pressMode(command === 'tool.browser' ? 'browser' : 'terminal');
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
    if (command === 'session.archive') {
      if (activeSessionId) ops.dispatch('session.archive', { sessionId: activeSessionId, archived: true });
      return;
    }
    if (command === 'session.previous' || command === 'session.next') {
      const round = displaySessions.filter(session => !isHidden(session));
      if (round.length === 0) return;
      const current = round.findIndex(session => session.id === activeSessionId);
      const delta = command === 'session.previous' ? -1 : 1;
      const next = current < 0
        ? 0
        : (current + delta + round.length) % round.length;
      openExistingSession({ sessionId: round[next]!.id });
      return;
    }
    if (command === 'workbench.previousTab' || command === 'workbench.nextTab') {
      if (!pageOf(ide.layoutRef.current)) ide.updateWorkbench(state => cycleTab(state, command === 'workbench.previousTab' ? -1 : 1));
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
      // The Browser and the Terminal: only from inside, their own tab in front.
      const view = ide.layoutRef.current.right.view;
      const tools = view === 'browser' ? 'browser' : view === 'terminal' ? 'term' : null;
      const at = document.activeElement;
      if (tools && (at && at !== document.body ? at.closest('[data-testid="right-panel"]') : activeSurfaceRef.current === 'tools')) {
        const id = activeTabByGroup[tools];
        if (id) sheetActions.closeTab(id);
        return;
      }
      // A page has no tab: it only makes room for what is under it.
      const tab = tabOnScreen(ide.layoutRef.current);
      if (tab) closeTabWithEffects(tab); else leavePage();
      return;
    }
    if (command === 'navigation.back' && canGoBack) navigateHistory(-1);
    if (command === 'navigation.forward' && canGoForward) navigateHistory(1);
    if (command === 'session.rename') {
      const tab = tabOnScreen(ide.layoutRef.current);
      if (tab?.ref.kind === 'bot') {
        const botId = tab.ref.botId;
        const target = bots?.find(candidate => candidate.id === botId);
        if (target) { setRenameBot(target); return; }
      }
      handleRenameStart();
    }
  }, [
    activeSessionId, activeTabByGroup, bots, canGoBack, canGoForward, closeActivePreviewTab, closeTabWithEffects, displaySessions,
    handleRenameStart, handleToggleSideChat, ide, leavePage, navigateHistory, openExistingSession, openNewChatTab, openSettings,
    ops, sheetActions, pressMode, toggleRightPanel,
  ]);

  // An older desktop app also sends "keep": every tab stays open, so nothing happens.
  tabCommandRef.current = action => {
    if (action === 'new') openNewTab();
    else if (action === 'reopen') reopenTab();
    else if (action === 'close') handleKeymapCommand('workbench.closeTab');
    else if (action === 'next' || action === 'previous') handleKeymapCommand(`workbench.${action}Tab`);
  };

  useAppShortcuts({
    authenticated: runtimeAuthStatus === 'authenticated',
    activeSessionId,
    sessionsRef,
    ops,
    paletteOpen,
    disabled: hasPendingScheduleConfirmation,
    setPaletteOpen,
    onCommand: handleKeymapCommand,
    onScope: ide.showView,
    onNewTab: openNewTab,
    onReopenTab: reopenTab,
  });

  const terminals = useTerminals({ tabs: allWbTabs, front: activeTabByGroup.term ?? null, shown: rightView === 'terminal', add: addTerminals, forget: letTabGo });
  terminalsRef.current = terminals;
  const { openInNewWindow, beyond, showThere } = useWindows({
    ide, nav, terminals, conversations: hostConversations, t: appT, asked: askedRef,
    documents: {
      find: id => allWbTabs.find(tab => tab.id === id),
      add: document => setWbTabs(previous => [...previous.filter(tab => tab.id !== document.id), document]),
      close: id => sheetActions.closeTab(id),
    },
    plans: { of: sessionId => planStateBySession[sessionId], set: (sessionId, plan) => setPlanStateBySession(previous => ({ [sessionId]: plan, ...previous })) },
    showTerminal: () => showToolRef.current('terminal'),
    isArchived: sessionId => sessionCanonRef.current.facts.get(sessionId)?.disposition === 'archived' || findSession(sessionId)?.archived === 1,
    isStarting: tab => creatingSession && pendingNewChatRef.current?.tabId === tab.id,
    readArchived: sessionId => goToSession({ sessionId, allowArchivedReadOnly: true }),
    openSession: openExistingSession,
    land: (channelId, kind) => botLandingRef.current(channelId, kind),
    startSession, openSettings, openSignIn, openPage,
    openSetting: (key, anchorId) => openSettingsSection(key as NavKey | SettingsItemKey, anchorId),
    openFound: openSearchTarget,
    command: handleKeymapCommand,
    tabCommand: action => tabCommandRef.current(action),
    closeTabs: closeTabsWithEffects,
    busy: () => operationStore.getPendingRuns().length > 0 || sentOnTheWay() > 0 || outboxBusy(),
  });
  showThereRef.current = showThere;

  // ⌘\ opens the focused tab in the other pane; the mouse's back/forward
  // buttons walk history.
  useEffect(() => {
    if (runtimeAuthStatus !== 'authenticated') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || ofInputMethod(event)) return;
      if (comboMatches(event, FIXED_KEYS['tab.split'])) {
        event.preventDefault();
        const box = messageBoxOf(event.target);
        if (box) leaveBox(box);
        splitFocusedTab();
      }
    };
    const onMouse = (event: MouseEvent) => {
      if (event.defaultPrevented) return; // the Browser panel took it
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
      const { view } = ide.layoutRef.current;
      ide.showView(view === 'files' ? 'bots' : view);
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
      onOpenAgents={() => openSettings('agents')}
      onOpenSignIn={openSignIn}
    />
  );

  // The right panel: reopened after a restart with a fresh terminal or
  // browser tab, unless the window gets its own terminals back; closing a
  // tool's last tab closes the panel.
  const rightRestoredRef = useRef(false);
  useEffect(() => {
    if (rightRestoredRef.current || runtimeAuthStatus !== 'authenticated') return;
    const view = ide.layoutRef.current.right.view;
    // The new terminal of a small window is its session's, and begins in that one's folder.
    const front = activeTab(focusedPane(ide.layoutRef.current.views.bots))?.ref.kind;
    if (view === 'terminal' && !terminals.back) return;
    if (SMALL && view === 'terminal' && front === 'chat' && !(activeSession && workingTrees.length > 0)) return;
    rightRestoredRef.current = true;
    if (view === 'browser' && !window.gianDesktop?.browser) ide.setRightView(null);
    else if (view === 'browser' || view === 'terminal') activateRail(view);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtimeAuthStatus, terminals.back, SMALL && !!activeSession && workingTrees.length > 0]);
  // Only a mode's own last tab closing collapses Panel 2: switching to a
  // mode with fewer tabs (Preview has none yet) must not.
  const toolGroup = rightView === 'terminal' ? 'term' : rightView === 'browser' ? 'browser' : null;
  const toolTabCount = toolGroup ? allWbTabs.filter(tab => tab.group === toolGroup).length : 0;
  const toolTabCountRef = useRef({ view: rightView, count: toolTabCount });
  useEffect(() => {
    const previous = toolTabCountRef.current;
    toolTabCountRef.current = { view: rightView, count: toolTabCount };
    // The tabs of a Browser that went to another window aren't closed.
    if (toolGroup && previous.view === rightView && previous.count > 0 && toolTabCount === 0 && !(toolGroup === 'browser' && browserElsewhere)) ide.setRightView(null);
  }, [browserElsewhere, ide, rightView, toolGroup, toolTabCount]);
  // The Browser comes to this window while its place is open: as with the
  // button, there is a tab. The note stays over it until the page is there, so
  // the place is never empty.
  const browserPlaceEmpty = rightView === 'browser' && browserElsewhere;
  const [browserLanding, setBrowserLanding] = useState(false);
  const browserLanded = useCallback(() => { setBrowserLanding(false); }, []);
  const browserWasElsewhere = useRef(browserPlaceEmpty);
  useLayoutEffect(() => {
    const came = browserWasElsewhere.current && !browserPlaceEmpty && rightView === 'browser';
    browserWasElsewhere.current = browserPlaceEmpty;
    if (browserPlaceEmpty) setBrowserLanding(true);
    else if (rightView !== 'browser') setBrowserLanding(false);
    if (!came) return;
    if (toolTabCount === 0) addBrowserTab();
    const limit = setTimeout(browserLanded, 3 * HANDOVER_LIMIT);
    return () => { clearTimeout(limit); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browserPlaceEmpty, rightView]);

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
    open: (sessionId, at) => openChatTab(sessionId, { allowArchivedReadOnly: true, at }),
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
    open: (sessionId, options) => openChatTab(sessionId, options.split
      ? { target: 'other', relativeTo: ide.layoutRef.current.views.bots.focusedPaneId } : {}),
    splitSide: () => otherPaneSide(ide.layoutRef.current.views.bots, ide.layoutRef.current.views.bots.focusedPaneId),
    rename: sessionId => runWhenActive(sessionId, () => handleRenameStart()),
    fork: sessionId => {
      const session = findSession(sessionId);
      if (!session || session.completed_at != null || botBySession.has(sessionId)) return null;
      return forkEntryForSession(session);
    },
    markUnread: sessionId => ops.dispatch('session.setUnread', { sessionId, unread: true }),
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
  const conversationMenuFor = (session: Session, paneId: string | null): MenuEntry[] => {
    const isActive = session.id === activeSessionId;
    const side = paneId ? otherPaneSide(wb, paneId) : 'right';
    const bot = botBySession.get(session.id);
    const resolvedMenu: import('./presentation/chat-chrome.js').SessionMenuActions | null = isActive && sessionMenu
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
          onOpenMemory: () => ide.open({ kind: 'memory', botId: bot.id, path: BOT_MEMORY_CORE }, {
            target: 'other',
            relativeTo: paneId ?? paneOfChat(session.id) ?? wb.focusedPaneId,
          }),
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
      onPinSummary: () => openPanelTab(session.id, { kind: 'summary' }, paneId),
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
    : kind === 'sidechat' ? 'sidechat.title'
    : kind === 'plan' ? 'sheet.tab.plan'
    : 'ide.tab.detail';

  // ─── Tabs: title, icon, dot ────────────────────────────────────────────
  const describe = (ref: TabRef | PageRef): TabDescription => {
    const id = tabKey(ref);
    switch (ref.kind) {
      case 'chat': {
        const session = findSession(ref.sessionId);
        const bot = botBySession.get(ref.sessionId);
        return {
          title: session?.name || bot?.name || appT('coding.session.untitled'),
          icon: bot
            ? <BotAvatar bot={bot} size={16} />
            : <AgentLogo proxy={(session?.proxy_plugin_id ?? session?.executor ?? null) as ProductExecutor | null} fallback={session?.agent_name || session?.executor || ''} size={16} />,
          dot: sessionTabDot(session, onScreen().sessions.has(ref.sessionId)),
        };
      }
      case 'panel': {
        const session = findSession(ref.sessionId);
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
          title: ref.connectorId ? (ref.name ?? appT('ide.tab.connector')) : (ref.entryId && ref.name) || appT('ide.view.connectors'),
          icon: <Plug size={16} aria-hidden />,
        };
      case 'agents':
        return { title: appT('ide.view.agents'), icon: <Cpu size={16} aria-hidden /> };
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
        return {
          title: ref.path.split('/').at(-1) ?? ref.path,
          icon: <DocIcon kind={fileIcoKind(ref.path)} size={16} />,
          dot: dirtyTabs.has(id) ? 'dirty' : null,
          tooltip: pathOfFile(ref),
        };
      }
      case 'attachment':
        return { title: ref.name, icon: <DocIcon kind={ATTACHMENT_ICON[previewKind(ref.name, ref.type ?? '')]} size={16} /> };
      case 'conversation':
      case 'im':
        return describeHostTab(hostConversations, ref, bots ?? [], appT, conversationsLoading && ref.kind === 'conversation'
          ? recentPlaces().find(row => recentKey(row.target) === tabKey(ref))?.name || appT('sheet.loading') : undefined);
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
          dot: dirtyTabs.has(id) ? 'dirty' : null,
          tooltip: bot ? `${bot.name} · ${ref.path}` : ref.path,
        };
      }
    }
  };

  const describeTab = (tab: Tab): TabDescription => describe(tab.ref);

  const reopenEntry = (): MenuEntry =>
    ({ id: 'reopen', label: appT('tabs.reopen'), icon: RotateCcw, shortcut: 'tab.reopen', disabled: !lastClosed(wb, canReopen), onSelect: reopenTab });
  /** What the menu of a file's tab has, in the window and in Panel 2. */
  const fileEntries = (ref: Extract<TabRef, { kind: 'file' }>): MenuEntry[] => {
    const absolute = pathOfFile(ref);
    const file = ref.workingTreeId === null ? { absolutePath: ref.path } : { workingTreeId: ref.workingTreeId, path: ref.path };
    return [
      { id: 'show-in-files', label: appT('files.showInFiles'), onSelect: () => { openFiles(); showInFiles(absolute, appT); } },
      { id: 'copy-path', label: appT('sheet.copyPath'), onSelect: () => { try { void navigator.clipboard?.writeText(absolute); } catch { /* clipboard blocked */ } } },
      { id: 'open-external', label: appT('editor.openExternal'), onSelect: () => ops.dispatch('files.openExternal', { ...file, target: { kind: 'builtin', builtin: 'default' } }) },
      { id: 'reveal', label: appT('coding.sidebar.ws.reveal'), onSelect: () => ops.dispatch('files.openExternal', { ...file, target: { kind: 'builtin', builtin: 'finder' } }) },
    ];
  };
  /** What a small window leaves to the main one. */
  const stripEntries = (pane: Pane): MenuEntry[] => (SMALL ? [] : [
    { id: 'new-tab', label: appT('tabs.new'), icon: Plus, shortcut: 'tab.new', onSelect: () => openNewTab(pane.id) },
    reopenEntry(),
    { kind: 'separator', id: 'sep-new' },
  ]);
  const tabMenu = (tab: Tab, pane: Pane): MenuEntry[] => {
    const index = pane.tabs.findIndex(candidate => candidate.id === tab.id);
    const side = otherPaneSide(wb, pane.id);
    const move = (to: number) => () => ide.updateWorkbench(state => moveTab(state, tab.id, pane.id, to));
    const entries: MenuEntry[] = [
      ...stripEntries(pane),
      { id: 'close', label: appT('tabs.close'), shortcut: 'workbench.closeTab', onSelect: () => closeTabWithEffects(tab) },
      { id: 'close-others', label: appT('tabs.closeOthers'), disabled: pane.tabs.length < 2, onSelect: () => closeTabsWithEffects(pane.tabs.filter(candidate => candidate.id !== tab.id)) },
      { id: 'close-right', label: appT('tabs.closeRight'), disabled: index === pane.tabs.length - 1, onSelect: () => closeTabsWithEffects(pane.tabs.slice(index + 1)) },
      { id: 'close-all', label: appT('tabs.closeAll'), onSelect: () => closeTabsWithEffects(pane.tabs) },
      { kind: 'separator', id: 'sep-close' },
    ];
    if (pane.tabs.length > 1) entries.push(
      { id: 'move-back', label: appT('tabs.moveBack'), disabled: index === 0, onSelect: move(index - 1) },
      { id: 'move-on', label: appT('tabs.moveOn'), disabled: index === pane.tabs.length - 1, onSelect: move(index + 1) },
    );
    if (!ONE_PANE) entries.push(wb.panes.length === 2 ? {
      id: 'split',
      label: appT(side === 'left' ? 'tabs.moveLeft' : 'tabs.moveRight'),
      icon: Columns2,
      shortcut: 'tab.split',
      onSelect: () => ide.updateWorkbench(state => splitTab(state, tab.id)),
    } : {
      id: 'split',
      label: appT('tabs.splitRight'),
      icon: Columns2,
      shortcut: 'tab.split',
      onSelect: () => splitRightTab(tab),
    });
    // Alone in a small window it has that already.
    if (HAS_WINDOWS && !(SMALL && pane.tabs.length === 1)) entries.push({ id: 'new-window', label: appT('tabs.newWindow'), icon: AppWindow, onSelect: () => { void openInNewWindow(tab); } });
    if (tab.ref.kind === 'file') entries.push({ kind: 'separator', id: 'sep-file' }, ...fileEntries(tab.ref));
    if (tab.ref.kind === 'chat') {
      const session = findSession(tab.ref.sessionId);
      if (session) {
        entries.push({ kind: 'separator', id: 'sep-chat' });
        if (canMarkUnread(session)) {
          entries.push({ id: 'mark-unread', label: appT('rowMenu.markUnread'), onSelect: () => ops.dispatch('session.setUnread', { sessionId: session.id, unread: true }) });
        }
        if (!botBySession.has(session.id)) entries.push({
          id: 'pin-summary',
          label: appT(ONE_PANE ? 'convMenu.pinSummary' : side === 'left' ? 'convMenu.pinSummaryLeft' : 'convMenu.pinSummaryRight'),
          onSelect: () => openPanelTab(session.id, { kind: 'summary' }, pane.id),
        });
      }
    }
    return entries;
  };
  const stripMenu = (pane: Pane): MenuEntry[] => [
    ...stripEntries(pane),
    { id: 'close-all', label: appT('tabs.closeAll'), disabled: pane.tabs.length === 0, onSelect: () => closeTabsWithEffects(pane.tabs) },
  ];

  // ─── Tab contents ──────────────────────────────────────────────────────
  /** `beside`: in the right pane of a bot's page or its DM. */
  const renderChatTab = (session: Session, pane: Pane, focused: boolean, beside: 'page' | 'dm' | null = null) => {
    const isActive = session.id === activeSessionId;
    // A bot's own session is what its page shows: its Workers open in the right
    // pane of that page.
    const bot = botBySession.get(session.id);
    const directory: SessionDirectory = {
      find: sessionDirectory.find,
      open: (sessionId, at) => {
        if (bot && !at && sessionDirectory.find(sessionId)?.created_by_session_id === session.id) setBotWorker(bot.id, sessionId);
        else openChatTab(sessionId, { target: 'other', relativeTo: pane.id, allowArchivedReadOnly: true, at });
      },
      openHere: sessionId => openChatTab(sessionId, { target: { paneId: pane.id }, allowArchivedReadOnly: true }),
      ...(beside === 'page' ? {} : { openBot: openInBot }),
      otherSide: bot ? 'right' : otherPaneSide(wb, pane.id),
    };
    // 0.8 (Rev 3 §1, mock 8): a session has its Status, Files and Git beside
    // it; its files, diffs and commits open in Panel 2 › Preview. A bot's own
    // session is what its page shows (renderBotPage).
    const isNonBotSession = !botBySession.has(session.id);
    const treeId = isNonBotSession ? viewedWorkingTreeId(session) : null;
    const tree = treeId ? workingTrees.find(candidate => candidate.id === treeId) ?? null : null;
    const conversation = (
      <>
        <ShowsSession sessionId={session.id} />
        <ConversationTab
          key={session.id}
          session={session}
          workspace={displayWorkspaces.find(candidate => candidate.id === session.workspace_id) ?? null}
          items={itemsBySession[session.id] ?? []}
          history={historyBySession[session.id]}
          pending={pendingBySession[session.id] ?? false}
          queue={queueBySession[session.id] ?? []}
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
          onReopen={() => { ops.dispatch('task.reopenSubtask', { sessionId: session.id }); }}
          onOpenAgents={() => openSettings('agents')}
          signedOutWays={{
            signIn: openSignIn,
            newSession: (from, text) => startSession({ workspaceId: from.workspace_id, text, agentId: from.agent_id ?? null }),
          }}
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
      </>
    );
    return (
      <ChatChromeContext.Provider value={chatChrome}>
        {isNonBotSession ? (
          <SessionFrame
            session={session}
            beside={beside !== null}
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
              onPickFolder: pickFolder,
            } : null}
            onOpenFile={(path, permanent) => openPathInPreview(session.id, path, permanent)}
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
                  selectedSha={shownCommit(treeId)}
                  onOpenCommit={commit => {
                    if (treeId) openDocInPreview(null, false, () => openCommitInSheet({ workingTreeId: treeId, ...commit }));
                  }}
                />
              </Suspense>
            )}
          >
            {conversation}
          </SessionFrame>
        ) : conversation}
      </ChatChromeContext.Provider>
    );
  };

  // 0.8 Automations and Connectors & MCP (M6/M7): where their rows lead.
  const automationLinks: AutomationLinks = {
    openRun: openScheduledTurn,
    openTarget: target => {
      if (target.kind === 'bot') openBot(target.bot.id);
      else openChatTab(target.sessionId, { allowArchivedReadOnly: true });
    },
  };
  const renderAgents = (props: { focusAgent?: typeof agentFocus; keeps?: string }) => (
    <Suspense fallback={null}>
      <AgentsView
        layout="settings"
        ws={ws}
        terminalPreferences={displayConfig?.terminal ?? DEFAULT_TERMINAL_PREFERENCES}
        {...props}
      />
    </Suspense>
  );
  const navigateSettings = (next: SettingsLocation) => { openSettings(next.section); };
  placeActionsRef.current = {
    conversations: hostConversations,
    rightView,
    showView: view => ide.showView(view, { quiet: true }),
    open: ref => {
      if (isPage(ref)) { if (ref.kind !== 'settings') openPage(ref); return; }
      const bot = dmBotOf(ref);
      if (bot) openBotDm(bot.id); else if (ref.kind === 'bot') openBot(ref.botId); else ide.open(ref);
    },
    isArchived: sessionId => sessionCanonRef.current.facts.get(sessionId)?.disposition === 'archived',
    openSession: sessionId => openExistingSession({ sessionId, allowArchivedReadOnly: true }),
    openSettings,
    openFile: file => openInPreview(file, false),
    closeFile: () => ide.setRightView(beforePreviewRef.current),
  };
  placeWordsRef.current = {
    conversations: hostConversations,
    bots,
    trees: workingTrees,
    session: findSession,
    repoName: session => displayWorkspaces.find(workspace => workspace.id === session.workspace_id)?.name ?? null,
    describe,
    t: appT,
  };
  const renderSheetSlot = (sheetTab: SheetTab) => {
    if (sheetTab.kind === 'workspace') {
      const wsForTab = displayWorkspaces.find(candidate => candidate.id === sheetTab.wsId) ?? null;
      return (
        <Suspense fallback={null}>
          <WorkspacePage
            workspace={wsForTab}
            ws={ws}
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

  /** What a bot's page can do. */
  const botActions = (bot: BotView, pane: Pane, tab: Tab): BotPageActions => ({
    openDm: () => openBotDm(bot.id),
    openMemory: (path, mode) => ide.open({
      kind: 'memory', botId: bot.id, path: path || BOT_MEMORY_CORE, ...(mode ? { mode } : {}),
    }, { target: 'other', relativeTo: pane.id }),
    openSession: sessionId => openChatTab(sessionId, { allowArchivedReadOnly: true }),
    openMessage: entryId => { void openNotedMessage(bot.id, entryId); },
    editInstructions: () => setInstructionsBot(bot),
    rename: () => setRenameBot(bot),
    pause: () => { void pauseBot(bot.id, !bot.pausedAt).then(next => { putBot(next); invalidateBot(next.id); })
      .catch(err => toast({ kind: 'error', message: err instanceof Error ? err.message : String(err) })); },
    delete: () => { void deleteBotWithConfirm(bot, () => closeTabWithEffects(tab)); },
    openAutomationsSettings: () => openSettings('automations'),
    openConnectorsSettings: () => openSettings('connectors'),
  });

  /** A Worker beside a bot's page or its DM. One the app doesn't list (it is
   *  archived) is read first. */
  const renderWorker = (sessionId: string, pane: Pane, focused: boolean, beside: 'page' | 'dm') => {
    const worker = findSession(sessionId);
    return worker ? renderChatTab(worker, pane, focused, beside)
      : workersGone.has(sessionId) ? <div className="pane-note" data-testid="worker-gone"><p>{appT('ide.chat.unavailable')}</p></div>
      : <BotActivitySkeleton />;
  };

  const renderBotPage = (bot: BotView, tab: Tab, pane: Pane, focused: boolean) => {
    const botSession = bot.sessionId ? findSession(bot.sessionId) : null;
    const sessionNote = bot.conversationError
      ? <div className="pane-note"><p>{appT('bots8.noConversation')}</p></div>
      : <BotActivitySkeleton />;
    return (
      <BotPageTab
        bot={bot}
        sessions={displaySessions}
        workspaceName={displayWorkspaces.find(candidate => candidate.id === bot.workspaceId)?.name ?? null}
        workspaces={displayWorkspaces}
        waiting={botWaits.get(bot.id) ?? 0}
        // Beside itself in Panel 2 it is another tab.
        back={pane.id === SPLIT_PANE ? null : wayBack(bot.id)}
        activity={botSession ? renderChatTab(botSession, pane, focused) : sessionNote}
        renderWorker={sessionId => renderWorker(sessionId, pane, focused, 'page')}
        actions={botActions(bot, pane, tab)}
      />
    );
  };

  const renderTab = (tab: Tab, pane: Pane, focused: boolean) => (
    <ErrorBoundary key={tab.id}>
      <ViewContent render={() => renderTabContent(tab, pane, focused)} />
    </ErrorBoundary>
  );

  const conversationNote = (
    <div className="pane-note" data-testid="conversation-unavailable" aria-busy={imProbe === 'pending'}><p>{appT(imProbe === 'pending' ? 'sheet.loading' : 'ide.chat.unavailable')}</p></div>
  );
  /** A request of a Host that names no place for it, answered on the page that shows it. */
  const resolveDecision: AnswerActions['onResolve'] = action => sessionMainHandlers.onApprove(action.sessionId, action.approvalId, action.decision, undefined,
    action.nativeOptionId ? { nativeOptionId: action.nativeOptionId } : undefined);
  const renderTabContent = (tab: Tab, pane: Pane, focused: boolean) => {
    const ref = tab.ref;
    switch (ref.kind) {
      case 'chat': {
        const session = findSession(ref.sessionId);
        if (!session) {
          return (
            <div className="pane-note" data-testid="chat-unavailable" aria-busy={!sessionSnapshotReadyRef.current}>
              <p>{appT(sessionSnapshotReadyRef.current ? 'ide.chat.unavailable' : 'sheet.loading')}</p>
              {sessionSnapshotReadyRef.current && (
                <Button size="sm" onClick={() => openChatTab(ref.sessionId, { allowArchivedReadOnly: true })}>
                  {appT('ide.chat.openReadOnly')}
                </Button>
              )}
            </div>
          );
        }
        // A Host without conversations: the bot's own session is its page.
        const bot = botBySession.get(session.id);
        return bot ? renderBotPage(bot, tab, pane, focused) : renderChatTab(session, pane, focused);
      }
      case 'panel': {
        const session = findSession(ref.sessionId);
        if (!session) return <div className="pane-note" aria-busy={!sessionSnapshotReadyRef.current}><p>{appT(sessionSnapshotReadyRef.current ? 'chatPanel.unavailable' : 'sheet.loading')}</p></div>;
        return (
          <LinkBehaviorProvider openFileInSheet={(path, permanent, line) => openPathInPreview(null, path, permanent, line)}
                                openRelativeFileHref={openRelativeFileHref} openUrlInBrowser={openUrlInBrowser}>
            <FileRefRehypeContext.Provider value={session.id === activeSessionId ? fileRehype : null}>
              <SessionDirectoryContext.Provider value={sessionDirectory}>
              <PanelTab
                session={session}
                request={ref.panel as ChatPanelRequest}
                items={itemsBySession[session.id] ?? []}
                plan={planStateBySession[session.id]}
                onShowLastTurn={(turn, path) => openDocInPreview(session.id, false, () => showLastTurnChanges(session, turn, path))}
                onOpenChat={request => ide.open({ kind: 'panel', sessionId: session.id, panel: request as PanelRequestLike }, { target: { paneId: pane.id } })}
                onClose={() => closeTabWithEffects(tab)}
              />
              </SessionDirectoryContext.Provider>
            </FileRefRehypeContext.Provider>
          </LinkBehaviorProvider>
        );
      }
      case 'doc': {
        const sheetTab = ref.docId ? allWbTabs.find(candidate => candidate.id === ref.docId) : undefined;
        if (!sheetTab) {
          return (
            <div className="pane-note"><p className="pane-note-path">{ref.path ?? ref.name}</p></div>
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
              onOpenParent={() => openChatTab(ref.parentSessionId, { target: 'other', relativeTo: pane.id })}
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
            line={ref.line ?? null}
            lineNonce={0}
            externalEditors={displayConfig?.external_editors ?? []}
            openApps={displayConfig?.open_apps}
            installedApps={apps}
            onOpenWith={openWorkingTreeFileWith}
            onConfigureEditors={() => openSettingsSection('openwith')}
          />
        );
      case 'attachment':
        return <AttachmentPreviewView key={tab.id} name={ref.name} url={ref.url} {...(ref.type ? { type: ref.type } : {})} {...(ref.size !== undefined && { size: ref.size })} />;
      case 'conversation':
        return hostConversations ? (
          <HostConversationTab
            key={tab.id}
            runtime={hostConversations}
            channelId={ref.channelId}
            active={focused}
            bots={bots ?? []}
            agentOf={sessionId => findSession(sessionId)?.proxy_plugin_id ?? null}
            onOpenWorker={sessionId => openChatTab(sessionId)}
            onResolve={resolveDecision}
            onOpenChannel={channelId => ide.open({ kind: 'conversation', channelId })}
            onOpenInBot={openInBot}
            onGone={() => closeTabWithEffects(tab)}
            waits={botWaits}
            onSearchEverywhere={searchEverywhere}
            translation={systemConfig?.translation ?? null}
            workerPane={sessionId => <><WorkerBeside sessionId={sessionId} />{renderWorker(sessionId, pane, focused, 'dm')}</>}
            onMessageBot={botId => {
              const dm = dmChannelForBot(botId, hostConversations.store.getSnapshot().directory);
              if (dm) ide.open({ kind: 'conversation', channelId: dm });
              else openBotDm(botId);
            }}
          />
        ) : (
          conversationNote
        );
      case 'im':
        if (!hostConversations) return conversationNote;
        if (ref.view === 'threads') {
          return <HostThreadsTab runtime={hostConversations} bots={bots ?? []} onOpenWorker={sessionId => openChatTab(sessionId)} onResolve={resolveDecision} onOpen={thread => {
            hostConversations.requestThread(thread.channelId, thread.root.id);
            ide.open({ kind: 'conversation', channelId: thread.channelId }, { target: { paneId: pane.id } });
          }} />;
        }
        {
          const openAt = (channelId: string, at: { rootId: string | null; entryId: string | null }) => {
            openConversationAt(hostConversations, channelId, at);
            ide.open({ kind: 'conversation', channelId }, { target: { paneId: pane.id } });
          };
          return ref.view === 'later'
            ? <HostLaterTab runtime={hostConversations} bots={bots ?? []} onOpenAt={openAt} />
            : <HostDraftsTab runtime={hostConversations} bots={bots ?? []} onOpenAt={openAt} />;
        }
      case 'bot': {
        const bot = bots?.find(candidate => candidate.id === ref.botId);
        if (!bot) return <div className="pane-note" data-testid="bot-unavailable"><p>{appT('bots8.unavailable')}</p></div>;
        return renderBotPage(bot, tab, pane, focused);
      }
      case 'memory':
        return (
          <BotMemoryTab
            tabId={tab.id}
            botId={ref.botId}
            path={ref.path}
            initialMode={ref.mode}
            onOpenFile={path => ide.open({ kind: 'memory', botId: ref.botId, path }, { target: { paneId: pane.id } })}
          />
        );
      case 'new-chat':
        // It starts with the folder and the words of last time: not before the folders are there.
        if (workspaces.length === 0 && !sessionSnapshotReadyRef.current) return <div className="pane-note" aria-busy><p>{appT('sheet.loading')}</p></div>;
        return (
          <CodingView
            workspaces={displayWorkspaces}
            onNewWorkspace={() => setWsDialog({ kind: 'create' })}
            openNewForWorkspace={newSessionForWs}
            onConsumeOpenNewForWorkspace={() => setNewSessionForWs(null)}
            openNewWithMessage={newSessionPrefill}
            openNewWithAgent={newSessionAgent}
            onConsumeOpenNewWithMessage={() => { setNewSessionPrefill(null); setNewSessionAgent(null); }}
            onCreateSession={(input) => {
              pendingNewChatRef.current = { tabId: tab.id };
              // The first message waits here until the Host names the session
              // it made for this request (use-app-socket.ts sends it then).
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
            onCloseNewChat={() => closeTabWithEffects(tab)}
            onOpenSignIn={openSignIn}
          />
        );
    }
  };

  // ─── Pages without a tab ───────────────────────────────────────────────
  // Its list and an open form stay when something else is picked in it.
  const renderPage = (ref: PageRef) => (
    <ErrorBoundary key={ref.kind}>
      <ViewContent render={() => renderPageContent(ref)} />
    </ErrorBoundary>
  );
  const renderPageContent = (ref: PageRef) => {
    switch (ref.kind) {
      case 'settings':
        return (
          <SettingsView
            location={settingsLocation}
            config={displayConfig}
            patch={patchSettings}
            onNavigate={navigateSettings}
            host={{
              appData: {
                apps, terminalOptions, workspaces: displayWorkspaces,
                onNewWorkspace: () => setWsDialog({ kind: 'create' }),
                onEditWorkspace: workspace => setWsDialog({ kind: 'edit', workspace }),
              },
              renderAgents: () => renderAgents({ focusAgent: agentFocus }),
              renderAutomations: () => <AutomationsSettingsPage bots={bots ?? []} sessions={displaySessions} links={automationLinks} />,
              renderConnectors: () => <ConnectorsPage bots={bots} sessions={displaySessions} onOpenBot={openBot} />,
              identity,
              onSignOut: signOut,
            }}
          />
        );
      case 'agents':
        return (
          <AgentsPageChromeProvider value={{ config: displayConfig, openUpdates: () => openSettings('updates'), openDelegation: () => openSettings('delegation') }}>
            {renderAgents({ keeps: 'agents-page' })}
          </AgentsPageChromeProvider>
        );
      case 'automations':
        return (
          <AutomationsSettingsPage
            bots={bots ?? []}
            sessions={displaySessions}
            links={automationLinks}
            place={{ id: ref.scheduleId ?? null, show: (scheduleId, name) => openPage({ kind: 'automations', scheduleId, ...(name ? { name } : {}) }) }}
            onSchedules={schedules => setScheduleNames(previous => {
              let changed = false;
              const next = { ...previous };
              for (const schedule of schedules) {
                if (next[schedule.id] !== schedule.name) { next[schedule.id] = schedule.name; changed = true; }
              }
              return changed ? next : previous;
            })}
          />
        );
      case 'connectors':
        return (
          <ConnectorsPage
            bots={bots}
            sessions={displaySessions}
            onOpenBot={openBot}
            place={{ id: ref.entryId ?? null, show: (entryId, name) => openPage({ kind: 'connectors', entryId, ...(name ? { name } : {}) }) }}
            binding={ref.connectorId ?? null}
          />
        );
    }
  };

  const recentChats = displaySessions
    .filter(session => session.archived === 0 && !isHidden(session))
    .slice()
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))
    .slice(0, 5);
  const renderEmpty = (pane: Pane) => (
    last ? null : wb.panes.length === 1 && gettingStarted && viewId !== 'files' ? (
      <main className="main guide-main has-guide">{gettingStarted}</main>
    ) : (
      <div className="pane-empty" data-testid={`pane-empty-${pane.id}`}>
        <p>{appT(`ide.empty.${viewId}`)}</p>
        {/* Sessions to go on with, when their list is folded away. */}
        {viewId === 'bots' && recentChats.length > 0 && !ide.sidebarOpen && (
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
  // The rail (views.ts): IM, Bots and Files show their tabs and their list; the
  // others are pages, where they were left.
  const selectRail = (item: RailItem) => {
    if (item === 'im' || item === 'bots' || item === 'files') { ide.showView(item); return; }
    // Its list too: also over the page, where there is no room beside it.
    if (item === 'settings') openSettings(undefined, () => ide.setSidebarOpen(true));
    else { cancelNavigationIntent(); ide.showPage(item); ide.setSidebarOpen(true); }
  };
  const messagesList = hostConversations ? (
    <HostConversationsSidebar
      runtime={hostConversations}
      bots={bots ?? []}
      waits={botWaits}
      activeKey={hostActiveKey}
      actions={{
        openChannel: channelId => ide.open({ kind: 'conversation', channelId }),
        openThreads: () => ide.open({ kind: 'im', view: 'threads' }),
        openLater: () => ide.open({ kind: 'im', view: 'later' }),
        openDrafts: () => ide.open({ kind: 'im', view: 'drafts' }),
        openBotDm,
        openInBot,
        openBotQuestion: botId => openBotDm(botId, undefined, channelId => hostConversations.requestQuestion(channelId)),
      }}
    />
  ) : (
    <ImUnavailable
      state={imProbe === 'unavailable' ? 'unavailable' : 'pending'}
      onOpenBots={() => ide.showView('bots')}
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
          openBot(botId);
        },
        newSession: () => handleKeymapCommand('session.new'),
        renameBot: bot => setRenameBot(bot),
        openWorker: (sessionId, botId) => {
          openBot(botId);
          setBotWorker(botId, sessionId);
        },
        openSession: sessionId => openExistingSession({ sessionId, requestedListMode: 'sessions' }),
        pinSession: sessionMainHandlers.onPin,
        archiveSession: sessionId => sessionMainHandlers.onArchive(sessionId, true),
      }}
    />
  );
  const fileTools = displayConfig?.tools?.files ?? DEFAULT_TOOL_PREFERENCES.files;
  const showSettingsOfFiles = () => navigateSettings({ section: 'files' });
  const frontOfFiles = activeTab(focusedPane(SMALL ? views.bots : views.files))?.ref;
  const frontFile = frontOfFiles?.kind === 'file' ? pathOfFile(frontOfFiles) : null;
  const filesView = (
    <FilesView
      nav={filesNav}
      options={{ hidden: fileTools.show_hidden_files, ignored: fileTools.show_ignored_files, reveal: fileTools.reveal_active_file, openOn: fileTools.open_on }}
      front={frontFile}
      onOpenFile={openFromFiles}
      onNewSession={newSessionIn}
    />
  );
  const filesActions = (
    <FilesActions front={frontFile} hidden={fileTools.show_hidden_files} onSettings={showSettingsOfFiles}
                  onHidden={show_hidden_files => { if (displayConfig) toolPreferences(displayConfig, patchSettings).update('files', { show_hidden_files }); }} />
  );
  const inSettings = shownPage?.kind === 'settings';
  const sidebar = inSettings ? (
    <SettingsNav active={settingsLocation.section} onSelect={openSettings} identity={identity} />
  )
    : viewId === 'im' ? messagesList : viewId === 'bots' ? botsList : filesView;

  /** A tab of Preview looks like the same thing in the window's tabs. */
  const previewFace = ({ ref }: PreviewTab): TabFace => {
    switch (ref.kind) {
      case 'file':
      case 'sidechat': return describe(ref);
      case 'doc': return { ...describe({ kind: 'doc', docId: ref.docId, name: ref.name, ...(ref.path ? { path: ref.path } : {}) }), title: ref.name };
      case 'split': {
        const face = describe(ref.tab);
        return { ...face, title: appT('tabs.splitTitle').replace('{name}', face.title) };
      }
      case 'attachment': return { title: ref.name, icon: <DocIcon kind={ATTACHMENT_ICON[previewKind(ref.name, ref.type ?? '')]} size={16} /> };
    }
  };
  const renderPreviewTab = (tab: PreviewTab): ReactNode => {
    const ref = tab.ref;
    switch (ref.kind) {
      case 'file':
        return (
          <FileEditorTab
            key={tab.id}
            tabId={previewPageId(tab)}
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
              onOpenParent={() => openChatTab(ref.parentSessionId)}
              onClosed={sidechatId => { handleSideChatClosed(sidechatId); updatePreview(state => closePreview(state, tab.id)); }}
            />
          </LinkBehaviorContext.Provider>
        );
      case 'split': {
        // A second, live render of the Panel 1 tab. Its own pane id keeps
        // focus, keyboard and "open beside" in Panel 1's hands.
        const duplicate: Tab = { ...makeTab(ref.tab), id: `split:${ref.key}` };
        const pane: Pane = { id: SPLIT_PANE, tabs: [duplicate], activeTabId: duplicate.id, recent: [duplicate.id] };
        return <div key={tab.id} className="p8-split" data-testid="preview-split">{renderTab(duplicate, pane, false)}</div>;
      }
      case 'attachment':
        return <AttachmentPreviewView key={tab.id} name={ref.name} url={ref.url} {...(ref.type ? { type: ref.type } : {})} {...(ref.size !== undefined && { size: ref.size })} />;
    }
  };

  // Browser tab owner badges: the Session that opened each tab, by title.
  // (Plain object: this part of the shell renders after the auth early returns.)
  const browserOwners = {
    activeSessionId,
    label: (sessionId: string) => findSession(sessionId)?.name?.trim() || botBySession.get(sessionId)?.name.trim() || null,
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
                onPlaced={browserLanded}
                visible={rightView === 'browser'
                  && !browserElsewhere
                  && activeTabByGroup.browser === sheetTab.id
                  && !zoomImage
                  && !hasPendingScheduleConfirmation
                  && feedbackState.confirms.length === 0}
              />
            );
          }
          if (sheetTab.kind === 'term') {
            return (
              <TerminalTab profile={sheetTab.terminalProfile}>
                <Suspense fallback={null}>
                  <Terminal
                    instanceKey={`term:${sheetTab.id}`}
                    preferences={displayConfig?.terminal ?? DEFAULT_TERMINAL_PREFERENCES}
                    wire={makeWorkbenchWire(ws, sheetTab.id, sheetTab.terminalProfile ?? {}, sheetTab.came ? undefined : ops.dispatch)}
                    onOpenLink={desktopBridge()?.browser ? openConversationUrl : undefined}
                  />
                </Suspense>
              </TerminalTab>
            );
          }
          return null;
        }}
      />
      {rightView === 'browser' && (browserPlaceEmpty || browserLanding) && <BrowserElsewhere landing={!browserPlaceEmpty} onBring={() => { withBrowser(() => {}); }} />}
      {rightView === 'files' && (
        <div className="p2-files" data-testid="panel2-files">
          <div className="side-top"><h2 className="side-title">{appT('ide.view.files')}</h2>{filesActions}</div>
          {filesView}
        </div>
      )}
      {(rightView === 'preview' || previewUnsaved) && (
        <PreviewPanel
          hidden={rightView !== 'preview'}
          face={previewFace}
          menu={tab => (tab.ref.kind === 'file' ? fileEntries(tab.ref) : [])}
          render={renderPreviewTab}
          onFocus={() => { activeSurfaceRef.current = 'preview'; }}
          onEmptied={() => {
            activeSurfaceRef.current = 'workbench';
            ide.setRightView(null);
          }}
          onClose={closablePreviewTabs}
        />
      )}
    </Suspense>
  );

  // Settings has "← Back" over its list (Rev 2 B2.3): to what is under it.
  const sideTitle = shownPage ? describe({ kind: shownPage.kind } as PageRef).title : appT(viewId === 'bots' ? 'shell.scope.botsTitle' : VIEW_LABEL[viewId]);
  const under = ide.layout.over.at(-2);
  const underTab = activeTab(focusedPane(wb));
  const settingsBack = inSettings ? {
    go: leavePage,
    to: under ? describe({ kind: under } as PageRef).title : [appT(VIEW_LABEL[viewId]), ...(underTab ? [describeTab(underTab).title] : [])].join(' · '),
  } : null;
  const workbench = { describe: describeTab, renderTab, renderEmpty, tabMenu, stripMenu, onClose: closeTabWithEffects, beyond };
  const focusWorkbench = () => { activeSurfaceRef.current = 'workbench'; };
  const focusRightPanel = () => { activeSurfaceRef.current = ide.layoutRef.current.right.view === 'preview' ? 'preview' : 'tools'; };
  const railItem: RailItem = shownPage?.kind ?? viewId;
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
    <MenuProvider>
    <ConversationMenuHost
      entriesFor={sessionId => {
        const session = findSession(sessionId);
        return session ? conversationMenuFor(session, paneOfChat(sessionId)) : [];
      }}
      prepare={runWhenActive}
    >
    <ChatRowActionsContext.Provider value={chatRowActions}>
    <div
      className={`app ide-app${SMALL ? ' small-window' : ''}`}
      data-testid="app-shell"
      data-mode={mode}
      data-session-id={selectedSessionId ?? ''}
      data-explicit-list={explicitListMode ?? ''}
      data-schedule-focus={focusScheduleRun ? `${focusScheduleRun.sessionId}:${focusScheduleRun.runId}` : ''}
      data-connection={wsState === 'open' && authed ? 'ready' : wsState}
    >
      {terminals.back && <WindowReport tabs={Object.values(views).flatMap(state => state.panes.flatMap(pane => pane.tabs.map(tab => tab.id)))}
                    name={shownPage || !underTab ? sideTitle : describeTab(underTab).title} terminals={terminals.all} />}
      {!SMALL && <Topbar
        onOpenSearch={() => setPaletteOpen(true)}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        onBack={() => navigateHistory(-1)}
        onForward={() => navigateHistory(1)}
        history={(
          <HistoryMenu
            here={recentTargets(here)}
            exists={target => placeExists(placeFacts, target)}
            gone={target => placeGone(placeFacts, target)}
            describe={target => (placeWordsRef.current ? describePlace(placeWordsRef.current, target) : null)}
            onOpen={target => {
              cancelNavigationIntent();
              if (placeActionsRef.current) openRecent(placeActionsRef.current, target);
            }}
            onClear={nav.clear}
          />
        )}
        panel2View={rightView}
        onSelectPanel2={pressMode}
        agentName={browserOwners.label}
        browserAvailable={!!window.gianDesktop?.browser}
      />}
      <ImageLightbox image={zoomImage} onClose={() => setZoomImage(null)} />
      {unsavedClose && (
        <UnsavedChangesDialog
          names={unsavedClose.dirty.map(tab => ('ephemeral' in tab ? previewFace(tab) : describeTab(tab)).title)}
          onSave={async () => {
            for (const tab of unsavedClose.dirty) {
              if (!(await saveDirtyTab('ephemeral' in tab ? previewPageId(tab) : tab.id))) return false;
            }
            unsavedClose.close();
            setUnsavedClose(null);
            return true;
          }}
          onDontSave={() => { unsavedClose.close(); setUnsavedClose(null); }}
          onCancel={() => { unsavedClose.keep?.(); setUnsavedClose(null); }}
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
          onChanged={() => {
            if (wsDialog.kind === 'create' && wsDialog.session) try { localStorage.setItem('gian.new-session.return.v1', '1'); } catch { /* best-effort */ }
            handleWorkspaceListChanged();
          }}
        />
      )}
      <BotDeleteHost />
      {scheduleSession && (
        <NewAutomationDialog
          bots={bots ?? []}
          sessions={displaySessions}
          fixedSession={scheduleSession}
          onClose={() => setScheduleSession(null)}
          onCreated={created => toast({ kind: 'success', message: appT('auto8.new.scheduled').replace('{name}', created.name).replace('{session}', scheduleSession.name ?? appT('coding.session.untitled')) })}
        />
      )}
      {paletteOpen && <Suspense fallback={null}><CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        sessions={displaySessions}
        workspaces={displayWorkspaces}
        context={{
          hasActiveSession: activeSessionId != null,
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
        {...(paletteWords !== null ? { initialQuery: paletteWords, initialKind: 'im' as const } : {})}
        conversations={hostConversations?.store.getSnapshot().directory.map(entry => {
          const { title, icon } = describe({ kind: 'conversation', channelId: entry.channelId });
          return { id: entry.channelId, title, icon };
        }) ?? []}
        conversationsFirst={viewId === 'im' || underTab?.ref.kind === 'conversation'}
        onOpenConversation={channelId => { setPaletteOpen(false); ide.open({ kind: 'conversation', channelId }); }}
        onOpenMessage={hostConversations ? hit => {
          setPaletteOpen(false);
          openConversationAt(hostConversations, hit.channelId, hit);
          ide.open({ kind: 'conversation', channelId: hit.channelId });
        } : undefined}
      /></Suspense>}
      <PreviewRouteContext.Provider value={previewRoute}>
      <MessageFilesProvider>
      <ScreenReports sessions={sessionById} ops={ops} ready={wsState === 'open' && authed} locale={locale} />
      <GroupSlotsProvider runtime={groupRuntime}>
      {SMALL ? <SmallShell ide={ide} workbench={workbench} rightPanel={rightPanel} onFocusWorkbench={focusWorkbench} onFocusRightPanel={focusRightPanel} rowEnd={(
        <>
          <HostStatusChip wsState={wsState} wsAttempt={wsAttempt} authed={authed} runner={runner} onRetry={() => ws.connect()} />
          <PanelModes view={rightView} onSelect={pressMode} agentName={browserOwners.label} browserAvailable={!!window.gianDesktop?.browser} />
        </>
      )} /> : <IdeShell
        ide={ide}
        rail={(
          <SideRail
            active={railItem}
            sidebarOpen={ide.sidebarOpen}
            onSelect={selectRail}
            onToggleSidebar={() => ide.setSidebarOpen(!ide.sidebarOpen)}
            imUnread={imNews.unread}
            imBadge={imNews.count}
            botsBadge={botsNeedsYouCount(bots ?? [], displaySessions)}
            foot={chips}
            avatar={(
              <AvatarQuickPopover
                connected={wsState === 'open' && authed}
                onOpenProfile={() => navigateSettings({ section: 'profile' })}
                onOpenAppearance={() => navigateSettings({ section: 'appearance' })}
                {...(displayConfig ? { appearance: { config: displayConfig, onPatch: patchSettings } } : {})}
              />
            )}
          />
        )}
        sidebar={sidebar}
        sideTitle={sideTitle}
        sideActions={viewId === 'bots' && !shownPage
          ? <BotsNewButton onNewSession={() => handleKeymapCommand('session.new')} />
          : viewId === 'files' && !shownPage ? filesActions : null}
        onFocusWorkbench={focusWorkbench}
        onFocusRightPanel={focusRightPanel}
        back={settingsBack}
        page={{ render: renderPage, place: ref => (ref.kind === 'settings' ? `settings:${settingsLocation.section}` : tabKey(ref)) }}
        workbench={{ ...workbench, onNewTab: pane => openNewTab(pane.id) }}
        rightPanel={rightPanel}
      />}
      </GroupSlotsProvider>
      </MessageFilesProvider>
      </PreviewRouteContext.Provider>
      <ScheduleConfirmationHost here={confirmsHere} />
      <Toaster />
    </div>
    </ChatRowActionsContext.Provider>
    </ConversationMenuHost>
    </MenuProvider>
    </ScheduleOpenContext.Provider>
    </ImageZoomContext.Provider>
    </OperationDispatcherProvider>
    </OperationStoreProvider>
    </ChatChromeContext.Provider>
    </SessionDirectoryContext.Provider>
    </LocaleProvider>
  );
}
