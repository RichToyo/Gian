import { unsupportedPreview } from '../editor/PreviewActions.js';
import { canQuickLook, prefersQuickLook } from '../presentation/quick-look.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import type {
  GianBrowserApi,
  GianBrowserProjectTarget,
  GianBrowserTabSnapshot,
  GianBrowserTabsSnapshot,
  Session,
  SystemConfig,
  TerminalPreferences,
  Workspace,
} from '@gian/shared';
import {
  loadAbsoluteFile,
  loadAllFiles,
  loadApps,
  loadDiff,
  loadFile,
  type WorkingTree,
} from '../api.js';
import {
  IMAGE_EXTS,
  openCategoryFor,
  type FileViewMode,
  type RailId,
  type SheetGroup,
  type SheetOpenWith,
  type SheetTab,
  type TerminalLaunchProfile,
} from '../components/sheet-model.js';
import type { OperationDispatcher } from '../operations/dispatcher.js';
import { buildFileRefIndex, makeFileLinkifyRehype } from '../transcript/linkify-files.js';
import { transcriptItemIdentity } from '../transcript/identity.js';
import type { DiffItem } from '../types.js';
import { longestRootMatch } from '../utils/paths.js';
import { resolveFilePanelRoute } from '../presentation/file-panel.js';
import { desktopBridge } from '../desktop-bridge.js';
import { HERE, SMALL } from '../workbench/this-window.js';
import { browserHere, useBrowserHere } from '../browser-here.js';
import {
  DEFAULT_BROWSER_TAB_NAME,
  findBlankBrowserTab,
  PENDING_BROWSER_TAB_URL,
} from '../presentation/browser-tabs.js';
import { classifyLink } from '@gian/chat-ui';
import { createBrowserUrlOpener } from '../links/open-url-in-browser.js';
import { readWtViewOverride, resolveViewedTreeId, writeWtViewOverride } from '../presentation/wt-view.js';
import type { ChatPanelRequest, ChatPanelTarget } from '../presentation/chat-panel.js';
import type { AppAuthStatus } from './use-app-auth.js';
import {
  resolveTerminalLaunchProfile,
  terminalLaunchLabel,
} from '../terminal-launch-profile.js';
import { getV08Prefs } from '../settings/prefs-adapter.js';

let terminalTabSequence = 0;

type SessionRailId = Extract<RailId, 'files' | 'diffs' | 'history'>;
type GlobalRailId = Exclude<RailId, SessionRailId>;
type SessionSheetGroup = Extract<SheetGroup, 'files' | 'diffs' | 'history'>;

const GLOBAL_TAB_OWNER = '__global__';
const SESSION_RAILS = new Set<SessionRailId>(['files', 'diffs', 'history']);
const SESSION_GROUPS = new Set<SessionSheetGroup>(['files', 'diffs', 'history']);
const ALL_GROUPS: readonly SheetGroup[] = [
  'files', 'diffs', 'history', 'term', 'browser', 'workspaces', 'settings',
];

function isSessionRail(rail: RailId): rail is SessionRailId {
  return SESSION_RAILS.has(rail as SessionRailId);
}

function isSessionGroup(group: SheetGroup): group is SessionSheetGroup {
  return SESSION_GROUPS.has(group as SessionSheetGroup);
}

function selfContainedGlobalRailForGroup(group: SheetGroup): GlobalRailId | null {
  switch (group) {
    case 'term': return 'terminal';
    case 'browser': return 'browser';
    default: return null;
  }
}

function tabBelongsToSession(tab: SheetTab, sessionId: string | null): boolean {
  return !isSessionGroup(tab.group) || (!!sessionId && tab.sessionId === sessionId);
}

type ActiveTabs = Partial<Record<SheetGroup, string | null>>;

function visibleActiveTabs(
  owners: Record<string, ActiveTabs>,
  sessionId: string | null,
): ActiveTabs {
  return {
    ...(owners[GLOBAL_TAB_OWNER] ?? {}),
    ...(sessionId ? owners[sessionId] ?? {} : {}),
  };
}

interface SessionWorkbenchScene {
  activeRail: SessionRailId | null;
  filesInspectorSuppressed: boolean;
}

const DEFAULT_SESSION_SCENE: SessionWorkbenchScene = {
  activeRail: null,
  filesInspectorSuppressed: false,
};

type WorkbenchForeground =
  | { kind: 'none' }
  | { kind: 'session' }
  | { kind: 'global'; rail: GlobalRailId };

function railStateKey(rail: RailId, sessionId: string | null): string | null {
  return isSessionRail(rail)
    ? (sessionId ? `session:${sessionId}:${rail}` : null)
    : `global:${rail}`;
}

function browserSheetTab(snapshot: GianBrowserTabSnapshot, existingCount: number): SheetTab {
  return {
    id: snapshot.id,
    group: 'browser',
    name: snapshot.state.title.trim()
      || (existingCount === 0 ? DEFAULT_BROWSER_TAB_NAME : `${DEFAULT_BROWSER_TAB_NAME} #${existingCount + 1}`),
    kind: 'browser',
    icoKind: 'browser',
    ico: '◎',
  };
}

interface UseWorkbenchInput {
  authStatus: AppAuthStatus;
  /** Operation dispatcher (Phase 3b): `term.close` on Sheet tab close and
   *  `files.openExternal` for the "Open with…" menu. */
  dispatch: OperationDispatcher['dispatch'];
  sessions: Session[];
  activeSessionId: string | null;
  activeSession: Session | null;
  activeWorkspace: Workspace | null;
  workspaces: Workspace[];
  workingTrees: WorkingTree[];
  terminalPreferences?: Readonly<TerminalPreferences>;
  terminalSystemShell?: string;
  conversationLinkTarget?: SystemConfig['conversation_link_target'];
  onShowBrowserPanel?: () => void;
  mode: string;
  t(key: string): string;
  /** User-facing rail, panel, or sheet visibility command. Settings deep-link
   *  scrolls subscribe so a newer surface command can retire them immediately. */
  onSurfaceCommand?: () => void;
  /** A tab was revealed (opened or brought forward) in its group. The IDE
   *  shell shows document groups as main-area tabs and follows this. */
  onRevealTab?: (group: SheetGroup, id: string) => void;
}

export function useWorkbench({
  authStatus,
  dispatch,
  sessions,
  activeSessionId,
  activeSession,
  activeWorkspace,
  workspaces,
  workingTrees,
  terminalPreferences = DEFAULT_TERMINAL_PREFERENCES,
  terminalSystemShell = '',
  conversationLinkTarget = 'system',
  onShowBrowserPanel,
  mode,
  t: appT,
  onSurfaceCommand,
  onRevealTab,
}: UseWorkbenchInput) {
  const onSurfaceCommandRef = useRef(onSurfaceCommand);
  onSurfaceCommandRef.current = onSurfaceCommand;
  const onRevealTabRef = useRef(onRevealTab);
  onRevealTabRef.current = onRevealTab;
  const noteSurfaceCommand = () => { onSurfaceCommandRef.current?.(); };
  const [wtView, setWtViewState] = useState<{ sessionId: string; wtId: string } | null>(null);
  /** Sets the view-level working-tree override AND persists it per session —
   *  an in-memory-only pick silently reverted to the primary checkout on
   *  reload (2026-08-06 user report). */
  const setWtView = useCallback((v: { sessionId: string; wtId: string } | null) => {
    setWtViewState(v);
    if (v) writeWtViewOverride(v.sessionId, v.wtId);
  }, []);
  const [apps, setApps] = useState<string[]>([]);
  // Files / Diffs / History tabs belong to the Session that opened them.
  // Global tabs stay in the same array without a sessionId so Terminal,
  // Browser, Workspaces, and Settings remain mounted while Sessions change.
  const [allWbTabs, setWbTabs] = useState<SheetTab[]>([]);
  const wbTabs = useMemo(
    () => allWbTabs.filter(tab => tabBelongsToSession(tab, activeSessionId)),
    [allWbTabs, activeSessionId],
  );
  const [activeTabsByOwner, setActiveTabsByOwner] =
    useState<Record<string, ActiveTabs>>({ [GLOBAL_TAB_OWNER]: {} });
  const activeTabByGroup = useMemo(
    () => visibleActiveTabs(activeTabsByOwner, activeSessionId),
    [activeTabsByOwner, activeSessionId],
  );
  const setActiveTabByGroup: Dispatch<SetStateAction<ActiveTabs>> = useCallback((action) => {
    const ownerSessionId = activeSessionId;
    setActiveTabsByOwner(previous => {
      const current = visibleActiveTabs(previous, ownerSessionId);
      const next = typeof action === 'function' ? action(current) : action;
      const globalTabs = { ...(previous[GLOBAL_TAB_OWNER] ?? {}) };
      for (const group of ALL_GROUPS) {
        if (!isSessionGroup(group)) globalTabs[group] = next[group] ?? null;
      }
      const owners: Record<string, ActiveTabs> = {
        ...previous,
        [GLOBAL_TAB_OWNER]: globalTabs,
      };
      if (ownerSessionId) {
        const sessionTabs = { ...(previous[ownerSessionId] ?? {}) };
        for (const group of ALL_GROUPS) {
          if (isSessionGroup(group)) sessionTabs[group] = next[group] ?? null;
        }
        owners[ownerSessionId] = sessionTabs;
      }
      return owners;
    });
  }, [activeSessionId]);
  const [viewState, setViewState] = useState<'main' | 'workbench' | 'both'>('main');
  const [sessionScenes, setSessionScenes] = useState<Record<string, SessionWorkbenchScene>>({});
  const sessionScene = activeSessionId
    ? sessionScenes[activeSessionId] ?? DEFAULT_SESSION_SCENE
    : DEFAULT_SESSION_SCENE;
  const patchSessionScene = useCallback((
    patch: Partial<SessionWorkbenchScene>
      | ((current: SessionWorkbenchScene) => Partial<SessionWorkbenchScene>),
  ) => {
    const ownerSessionId = activeSessionId;
    if (!ownerSessionId) return;
    setSessionScenes(previous => {
      const current = previous[ownerSessionId] ?? DEFAULT_SESSION_SCENE;
      const changes = typeof patch === 'function' ? patch(current) : patch;
      return { ...previous, [ownerSessionId]: { ...current, ...changes } };
    });
  }, [activeSessionId]);
  const [foreground, setForeground] = useState<WorkbenchForeground>({ kind: 'none' });
  const activeRail: RailId | null = foreground.kind === 'global'
    ? foreground.rail
    : foreground.kind === 'session'
      ? sessionScene.activeRail
      : null;
  const setActiveRail = useCallback((rail: RailId | null) => {
    onSurfaceCommandRef.current?.();
    if (rail === null) {
      // A global foreground is only an overlay. Dismissing it must not erase
      // the current Session's remembered Files / Diffs / History scene.
      setForeground({ kind: 'none' });
      return;
    }
    if (isSessionRail(rail)) {
      if (!activeSessionId) return;
      patchSessionScene({ activeRail: rail });
      setForeground({ kind: 'session' });
      return;
    }
    setForeground({ kind: 'global', rail });
  }, [activeSessionId, patchSessionScene]);
  const [railMemory, setRailMemory] =
    useState<Record<string, { tabId: string | null }>>({});
  const [p3CollapsedByRail, setP3CollapsedByRail] = useState<Record<string, boolean>>({});
  const activeRailStateKey = activeRail ? railStateKey(activeRail, activeSessionId) : null;
  const p3Collapsed = activeRailStateKey
    ? p3CollapsedByRail[activeRailStateKey] ?? false
    : false;
  const setRailP3Collapsed = useCallback((
    rail: RailId,
    ownerSessionId: string | null,
    action: SetStateAction<boolean>,
  ) => {
    const key = railStateKey(rail, ownerSessionId);
    if (!key) return;
    setP3CollapsedByRail(previous => {
      const current = previous[key] ?? false;
      const next = typeof action === 'function' ? action(current) : action;
      return current === next ? previous : { ...previous, [key]: next };
    });
  }, []);
  const setP3Collapsed: Dispatch<SetStateAction<boolean>> = useCallback((action) => {
    if (!activeRail) return;
    setRailP3Collapsed(activeRail, activeSessionId, action);
  }, [activeRail, activeSessionId, setRailP3Collapsed]);
  const filesInspectorSuppressed = sessionScene.filesInspectorSuppressed;
  const setFilesInspectorSuppressed = useCallback((suppressed: boolean) => {
    patchSessionScene({ filesInspectorSuppressed: suppressed });
  }, [patchSessionScene]);
  const workspaceFocusNonceRef = useRef(0);
  const [chatPanel, setChatPanelState] = useState<ChatPanelTarget | null>(null);
  // Panel details are ephemeral and never restored after navigation (side
  // chats are tabs of their own since 0.7.0).
  const restoreChatPanelForSession = useCallback((_sessionId: string | null) => {
    setChatPanelState(null);
  }, []);
  const setChatPanel: Dispatch<SetStateAction<ChatPanelTarget | null>> = setChatPanelState;

  useEffect(() => {
    restoreChatPanelForSession(mode === 'sessions' ? activeSessionId : null);
  }, [mode, activeSessionId, restoreChatPanelForSession]);

  function defaultWorkingTreeIdFor(sess: Session | null): string | null {
    if (sess) {
      if (sess.worktree_path) return `wt:${sess.id}`;
      return `ws:${sess.workspace_id}`;
    }
    if (workspaces.length > 0) return `ws:${workspaces[0]!.id}`;
    return null;
  }

  // View-level working-tree override (breadcrumb picker): affects Diffs,
  // Files, file previews/mentions, and the breadcrumb label. Execution and
  // terminal cwd stay bound to the session's own tree. Keyed by session id so
  // a stale override never leaks across sessions; the in-memory pick wins,
  // then the persisted override, then the session default.
  function viewedWorkingTreeId(sess: Session | null): string | null {
    if (!sess) return defaultWorkingTreeIdFor(null);
    return resolveViewedTreeId({
      sessionId: sess.id,
      inMemory: wtView,
      stored: readWtViewOverride(sess.id),
      trees: workingTrees,
      defaultId: defaultWorkingTreeIdFor(sess),
    });
  }

  // Load the installed-apps list once for the Sheet "Open with…" menu.
  useEffect(() => {
    if (authStatus !== 'authenticated') return;
    void loadApps().then(setApps);
  }, [authStatus]);

  // Resolve a Sheet file tab's absolute path back to a (working tree, rel)
  // pair, then route it to the host's open endpoint. Paths outside every
  // known tree use the attachments-only absolute Open channel — never
  // `vscode://`, which Electron drops.
  // Dispatch a resolved open target for a known (wt, rel) — Phase 3b: the
  // files.openExternal pending operation (a launch failure toasts from the
  // definition). Built-in Browser navigation stays a local desktop-view
  // action; opening an OS application remains an operation.
  function dispatchOpen(wt: { id: string }, rel: string, target: SheetOpenWith): void {
    if (target.kind === 'editor') {
      dispatch('files.openExternal', { workingTreeId: wt.id, path: rel, target: { kind: 'editor', editorId: target.id } });
      return;
    }
    if (target.kind === 'app') {
      dispatch('files.openExternal', { workingTreeId: wt.id, path: rel, target: { kind: 'app', app: target.app } });
      return;
    }
    if (target.name === 'browser') {
      window.open(`/api/working_trees/${encodeURIComponent(wt.id)}/raw?path=${encodeURIComponent(rel)}`, '_blank', 'noopener');
      return;
    }
    if (target.name === 'gian-browser') {
      openBrowserPreview({ workingTreeId: wt.id, path: rel });
      return;
    }
    dispatch('files.openExternal', { workingTreeId: wt.id, path: rel, target: { kind: 'builtin', builtin: target.name } }); // 'default' | 'finder' | 'terminal'
  }

  function dispatchAbsoluteOpen(abs: string, target: SheetOpenWith): void {
    if (target.kind === 'editor') {
      dispatch('files.openExternal', { absolutePath: abs, target: { kind: 'editor', editorId: target.id } });
      return;
    }
    if (target.kind === 'app') {
      dispatch('files.openExternal', { absolutePath: abs, target: { kind: 'app', app: target.app } });
      return;
    }
    if (target.name === 'browser') {
      window.open(`/api/files/raw?path=${encodeURIComponent(abs)}`, '_blank', 'noopener');
      return;
    }
    if (target.name === 'gian-browser') {
      openBrowserPreview({ absolutePath: abs });
      return;
    }
    dispatch('files.openExternal', { absolutePath: abs, target: { kind: 'builtin', builtin: target.name } });
  }

  function openWorkingTreeFileWith(workingTreeId: string | null, path: string, target: SheetOpenWith): void {
    if (workingTreeId === null) { dispatchAbsoluteOpen(path, target); return; }
    dispatchOpen({ id: workingTreeId }, path, target);
  }

  function handleOpenWith(tab: SheetTab, target: SheetOpenWith): void {
    const abs = tab.fullPath;
    if (!abs) return;
    // Authoritative: the tab's own working tree id. Fallback: the longest root
    // that actually contains `abs` (boundary-aware, longest wins) so a sibling
    // root can never shadow the real one.
    const wt = (tab.workingTreeId ? workingTrees.find(w => w.id === tab.workingTreeId) : undefined)
      ?? longestRootMatch(workingTrees, abs);
    if (!wt) {
      dispatchAbsoluteOpen(abs, target);
      return;
    }
    const rel = abs.slice(wt.path.replace(/\/+$/, '').length).replace(/^\/+/, '');
    dispatchOpen(wt, rel, target);
  }

  // File index for the active working tree — powers auto-linkification of file
  // mentions in transcript prose. Loaded once per working tree (the list is
  // stable enough within a session; created/deleted files refresh on switch).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [fileIndexAbs, setFileIndexAbs] = useState<{
    wtId: string;
    paths: ReadonlySet<string>;
    rehype: () => (tree: any) => void;
  } | null>(null);
  const fileIndexWtRef = useRef<string | null>(null);
  useEffect(() => {
    const wtId = viewedWorkingTreeId(activeSession);
    const wt = wtId ? workingTrees.find(w => w.id === wtId) : null;
    if (!wtId || !wt) { fileIndexWtRef.current = null; setFileIndexAbs(null); return; }
    if (fileIndexWtRef.current === wtId) return;
    fileIndexWtRef.current = wtId;
    const base = wt.path.replace(/\/+$/, '');
    let cancelled = false;
    void loadAllFiles(wtId).then(files => {
      if (cancelled || fileIndexWtRef.current !== wtId) return;
      const index = buildFileRefIndex(files, base);
      setFileIndexAbs({
        wtId,
        paths: new Set(files),
        rehype: makeFileLinkifyRehype(index, rel => `${base}/${rel}`),
      });
    });
    return () => { cancelled = true; };
  }, [activeSessionId, workingTrees, wtView]);
  const fileRehype = fileIndexAbs?.rehype ?? null;

  // Last URL the native Browser reported per tab id ('' = blank). Feeds the
  // blank-tab reuse in openBrowserPreview without async getState round-trips.
  const browserTabUrlsRef = useRef(new Map<string, string>());
  // Tab actions (memoised above the functions they call) reach these through
  // refs refreshed on every render.
  const addTerminalTabRef = useRef<() => void>(() => undefined);
  const createAndRevealBrowserTabRef = useRef<(onCreated?: (browser: GianBrowserApi, tabId: string) => void) => void>(() => undefined);
  const browserTabsRevisionRef = useRef(-1);
  const browser = useBrowserHere();
  // It is here once its tabs are known, too: until then its place looks as before.
  const [browserKnown, setBrowserKnown] = useState(() => !!browserHere());
  const browserElsewhere = !!desktopBridge()?.browser && !(browser && browserKnown);
  /** What waits for the Browser to come to this window. */
  const waitingForBrowserRef = useRef<Array<() => void>>([]);
  /** It went to another window at once: the note in its place says so. */
  const browserDidNotCome = () => { if (waitingForBrowserRef.current.splice(0).length > 0) onShowBrowserPanel?.(); };
  useEffect(() => {
    if (!browser) {
      // Its tabs went with it.
      browserTabUrlsRef.current = new Map();
      setBrowserKnown(false);
      setWbTabs(previous => previous.some(tab => tab.kind === 'browser') ? previous.filter(tab => tab.kind !== 'browser') : previous);
      return;
    }
    let active = true;
    let arriving = !browserKnown;
    browserTabsRevisionRef.current = -1;
    const synchronize = (registry: GianBrowserTabsSnapshot) => {
      if (!active || registry.revision <= browserTabsRevisionRef.current) return;
      browserTabsRevisionRef.current = registry.revision;
      const snapshots = registry.tabs;
      const ids = new Set(snapshots.map(snapshot => snapshot.id));
      const front = arriving ? registry.front : null;
      arriving = false;
      browserTabUrlsRef.current = new Map(
        snapshots.map(snapshot => [snapshot.id, snapshot.state.url]),
      );
      setWbTabs(previous => {
        const existing = new Map(
          previous.filter(tab => tab.kind === 'browser').map(tab => [tab.id, tab]),
        );
        const projected = snapshots.map((snapshot, index) => {
          const current = existing.get(snapshot.id);
          const next = browserSheetTab(snapshot, index);
          if (!current) return next;
          const name = snapshot.state.title.trim() || current.name;
          return name === current.name ? current : { ...current, name };
        });
        const next = [...previous.filter(tab => tab.kind !== 'browser'), ...projected];
        return next.length === previous.length && next.every((tab, index) => tab === previous[index])
          ? previous
          : next;
      });
      setActiveTabsByOwner(previous => {
        const global = { ...(previous[GLOBAL_TAB_OWNER] ?? {}) };
        // It comes with the tab that was in front in the other window.
        if (front && ids.has(front)) global.browser = front;
        else if (!global.browser || !ids.has(global.browser)) global.browser = snapshots[0]?.id ?? null;
        return { ...previous, [GLOBAL_TAB_OWNER]: global };
      });
      setBrowserKnown(true);
      if (snapshots.length === 0) {
        setForeground(current => current.kind === 'global' && current.rail === 'browser'
          ? { kind: 'none' }
          : current);
      }
    };
    const unsubscribe = browser.subscribeTabs(synchronize);
    const unsubscribePresentation = browser.subscribePresentationRequested(tabId => {
      setActiveTabsByOwner(previous => ({
        ...previous,
        [GLOBAL_TAB_OWNER]: {
          ...(previous[GLOBAL_TAB_OWNER] ?? {}),
          browser: tabId,
        },
      }));
      setForeground({ kind: 'global', rail: 'browser' });
      setViewState(current => current === 'main' ? 'both' : current);
    });
    void browser.listTabs().then(synchronize, () => {});
    return () => {
      active = false;
      browserDidNotCome();
      unsubscribe();
      unsubscribePresentation();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browser]);
  // It has come, and what is called now knows its tabs.
  useEffect(() => {
    if (browserElsewhere) return;
    for (const run of waitingForBrowserRef.current.splice(0)) run();
  }, [browserElsewhere]);

  /** Does it with the Browser in this window: brings it here first when another
   *  one has it. False when there is none to bring. */
  function withBrowser(run: () => void): boolean {
    const desktop = desktopBridge()?.browser;
    if (!desktop) return false;
    if (!browserElsewhere) { run(); return true; }
    if (!desktop.bring) return false;
    waitingForBrowserRef.current.push(run);
    void desktop.bring().then(came => { if (!came || !browserHere()) browserDidNotCome(); }, browserDidNotCome);
    return true;
  }

  useEffect(() => {
    if (!browser) return;
    return browser.subscribe((tabId, state) => {
      browserTabUrlsRef.current.set(tabId, state.url);
    });
  }, [browser]);

  // ─── Sheet (Workbench) actions ──────────────────────────────────────────
  // V2's openFileInSheet from design/gian-design-v2/js/app.jsx: single-click
  // a file = preview tab (one at a time, italic name); double-click or pin =
  // permanent. Settings is singleton; Terminal and Browser are additive.

  // Force viewState back to 'main' only when every Session-owned and global
  // tab is gone. Looking at the active Session's filtered tabs here would
  // close another Session's remembered workbench merely by switching away.
  useEffect(() => {
    if (viewState !== 'main' && allWbTabs.length === 0) {
      setViewState('main');
    }
  }, [viewState, allWbTabs.length]);

  /** Create the singleton Changes multi-diff tab if the diffs group doesn't
   *  have one. Non-stealing: an already-active text detail tab keeps the
   *  foreground; the new tab is only selected when the group has no
   *  selection. */
  function ensureChangesTab(): void {
    if (!activeSessionId) return;
    if (wbTabs.some(t => t.group === 'diffs' && t.kind === 'changes')) {
      setViewState(v => v === 'main' ? 'both' : v);
      return;
    }
    const tab: SheetTab = {
      id: `tab-changes-${activeSessionId}`,
      group: 'diffs',
      name: appT('inspector.changes'),
      kind: 'changes',
      icoKind: 'diff',
      ico: '±',
      preview: false,
      sessionId: activeSessionId,
    };
    setWbTabs(prev => prev.some(t =>
      t.group === 'diffs' && t.kind === 'changes' && t.sessionId === activeSessionId)
      ? prev
      : [...prev, tab]);
    setActiveTabByGroup(a => ({ ...a, diffs: a.diffs ?? tab.id }));
    setViewState(v => v === 'main' ? 'both' : v);
  }

  /** Diffs-rail entry (transcript "show changes" entries): opens
   *  the rail and puts the singleton Changes multi-diff tab in front,
   *  creating it on first use. The tab is a shell — its body reads the
   *  use-changes-diff store for the viewed working tree. */
  function showChangesDiff(): void {
    if (!activeSessionId) return;
    setChatPanelState(null);
    setActiveRail('diffs');
    const existing = wbTabs.find(t => t.group === 'diffs' && t.kind === 'changes');
    if (existing) {
      revealSheetTab('diffs', existing.id);
      return;
    }
    const tab: SheetTab = {
      id: `tab-changes-${activeSessionId}`,
      group: 'diffs',
      name: appT('inspector.changes'),
      kind: 'changes',
      icoKind: 'diff',
      ico: '±',
      preview: false,
      sessionId: activeSessionId,
    };
    setWbTabs(prev => prev.some(t =>
      t.group === 'diffs' && t.kind === 'changes' && t.sessionId === activeSessionId)
      ? prev
      : [...prev, tab]);
    revealSheetTab('diffs', tab.id);
  }

  // Auto-ensure the singleton Changes tab while the diffs rail is active with
  // a working tree — e.g. after the user closed it from a [Changes][text…]
  // strip. Without a working tree the rail keeps its ordinary empty state.
  useEffect(() => {
    if (activeRail !== 'diffs') return;
    if (!viewedWorkingTreeId(activeSession)) return;
    if (wbTabs.some(t => t.group === 'diffs' && t.kind === 'changes')) return;
    ensureChangesTab();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRail, wbTabs, activeSession, workingTrees]);

  /** The tab without what is in it: a terminal's shell goes on, and may be another window's now. */
  function letTabGo(id: string): void {
    const tab = wbTabs.find(t => t.id === id);
    const closingSelfContainedRail = tab ? selfContainedGlobalRailForGroup(tab.group) : null;
    if (tab && closingSelfContainedRail
      && !wbTabs.some(candidate => candidate.id !== id && candidate.group === tab.group)) {
      // Closing a global rail's final tab closes that foreground too.
      // Otherwise the Dock remains visually active with no Sheet body,
      // and the next click merely dismisses that ghost state instead of
      // opening a fresh Terminal/Browser (Issue #46).
      setForeground(current => current.kind === 'global' && current.rail === closingSelfContainedRail
        ? { kind: 'none' }
        : current);
    }
    setWbTabs(prev => {
      const closing = prev.find(t => t.id === id);
      const next = prev.filter(t => t.id !== id);
      if (closing) {
        setActiveTabByGroup(a => {
          if (a[closing.group] !== id) return a;
          const sib = next.find(t =>
            t.group === closing.group
            && (!isSessionGroup(closing.group) || t.sessionId === closing.sessionId));
          return { ...a, [closing.group]: sib ? sib.id : null };
        });
      }
      return next;
    });
  }

  const sheetActions = useMemo(() => {
    function syncFilesInspectorToTab(tab: SheetTab | undefined): void {
      if (tab?.group !== 'files' || tab.kind !== 'file') return;
      const currentWtId = viewedWorkingTreeId(activeSession);
      const locatable = !!tab.fileTreePath && tab.workingTreeId === currentWtId;
      setFilesInspectorSuppressed(!locatable);
    }

    return {
      activateTab: (id: string) => {
        const tab = wbTabs.find(t => t.id === id);
        if (!tab) return;
        syncFilesInspectorToTab(tab);
        setActiveTabByGroup(a => ({ ...a, [tab.group]: id }));
      },
      closeTab: (id: string) => {
        const tab = wbTabs.find(t => t.id === id);
        if (tab?.kind === 'term') {
          // Phase 3b: the PTY close dispatches the term.close operation; the
          // tab removal below stays local (tab close is policy `local`,
          // inventory §3).
          dispatch('term.close', { termId: id });
        }
        if (tab?.kind === 'browser') {
          browserTabUrlsRef.current.delete(id);
          void desktopBridge()?.browser?.closeTab(id);
        }
        if (tab?.group === 'files' && activeTabByGroup.files === id) {
          const sibling = wbTabs.find(t => t.group === 'files' && t.id !== id);
          if (sibling) syncFilesInspectorToTab(sibling);
          else setFilesInspectorSuppressed(false);
        }
        letTabGo(id);
      },
      pinTab: (id: string) =>
        setWbTabs(prev => prev.map(t => t.id === id ? { ...t, preview: false } : t)),
      setTabViewMode: (id: string, viewMode: FileViewMode) =>
        setWbTabs(prev => prev.map(t => t.id === id ? { ...t, viewMode } : t)),
      setTabName: (id: string, name: string) =>
        setWbTabs(prev => prev.map(t => (t.id === id && t.name !== name) ? { ...t, name } : t)),
      reorderTab: (id: string, index: number) =>
        setWbTabs(prev => {
          const moving = prev.find(t => t.id === id);
          if (!moving) return prev;
          const group = prev.filter(t => t.group === moving.group && t.id !== id);
          const at = Math.max(0, Math.min(index, group.length));
          const ordered = [...group.slice(0, at), moving, ...group.slice(at)];
          let next = 0;
          // The other groups keep their places; this group's slots take the
          // new order.
          const result = prev.map(t => (t.group === moving.group ? ordered[next++]! : t));
          return result.every((t, i) => t === prev[i]) ? prev : result;
        }),
      reloadTab: (id: string) => {
        void desktopBridge()?.browser?.reload(id);
      },
      duplicateTab: (id: string) => {
        const tab = wbTabs.find(t => t.id === id);
        if (tab?.kind === 'term') {
          addTerminalTabRef.current();
          return;
        }
        if (tab?.kind !== 'browser') return;
        const url = browserTabUrlsRef.current.get(id);
        setActiveRail('browser');
        createAndRevealBrowserTabRef.current(url ? (browser, newId) => { void browser.navigate(newId, url); } : undefined);
      },
      killTab: (id: string) => {
        const tab = wbTabs.find(t => t.id === id);
        if (tab?.kind === 'term') dispatch('term.close', { termId: id });
      },
    };
  }, [
    activeSession,
    activeSessionId,
    activeTabByGroup.files,
    wbTabs,
    workspaces,
    workingTrees,
    wtView,
    dispatch,
  ]);

  /** Rail → Sheet group mapping. */
  const GROUP_OF_RAIL: Record<RailId, SheetGroup | null> = {
    files: 'files',
    diffs: 'diffs',
    history: 'history',
    terminal: 'term',
    browser: 'browser',
    workspaces: 'workspaces',
    settings: 'settings',
  };

  /** Activate a tab in its group and make sure the Sheet is visible. */
  function revealSheetTab(group: SheetGroup, id: string): void {
    setActiveTabByGroup(a => ({ ...a, [group]: id }));
    setViewState(v => v === 'main' ? 'both' : v);
    onRevealTabRef.current?.(group, id);
  }

  /** Open a rail (no-op if already active). Lazily seeds the singleton
   *  content some rails need: the first terminal, the settings tab, the
   *  diffs rail's Changes multi-diff tab. */
  function activateRail(rail: RailId): void {
    if (isSessionRail(rail) && !activeSessionId) return;
    setChatPanelState(null);
    if (rail === 'files') setFilesInspectorSuppressed(false);
    setActiveRail(rail);
    if (rail === 'terminal' && !wbTabs.some(t => t.group === 'term')) {
      const tab = createTerminalTab(0);
      setWbTabs(prev => [...prev, tab]);
      revealSheetTab('term', tab.id);
      return;
    }
    if (rail === 'settings' && !wbTabs.some(t => t.group === 'settings')) {
      const tab: SheetTab = { id: 'tab-settings', group: 'settings', name: appT('sheet.tab.settings'), kind: 'settings', icoKind: 'gear', ico: '⚙' };
      setWbTabs(prev => [...prev, tab]);
      revealSheetTab('settings', tab.id);
      return;
    }
    if (rail === 'browser' && !wbTabs.some(t => t.group === 'browser')) {
      createAndRevealBrowserTab();
      return;
    }
    if (rail === 'diffs') {
      // Ensure the singleton Changes tab exists — but a plain rail activation
      // (dock click, railMemory restore) must NOT steal the active tab from
      // a text detail the user is reading; showChangesDiff() is the stealing
      // entry and is called explicitly by the show-changes flows.
      ensureChangesTab();
      return;
    }
    const group = GROUP_OF_RAIL[rail];
    if (group && wbTabs.some(t => t.group === group)) {
      setViewState(v => v === 'main' ? 'both' : v);
    }
  }

  /** Dock click: re-clicking the active rail collapses its panels and
   *  snapshots the scene into railMemory; clicking a rail opens/restores it. */
  function toggleRail(rail: RailId): void {
    if (isSessionRail(rail) && !activeSessionId) return;
    // Collapsing the active rail never reaches setActiveRail. A pending
    // settings scroll still has to die with this command.
    noteSurfaceCommand();
    if (chatPanel) {
      setChatPanelState(null);
      if (activeRail !== rail) activateRail(rail);
      else setViewState(v => v === 'main' ? 'both' : v);
      return;
    }
    if (activeRail === rail) {
      if (rail === 'files' && filesInspectorSuppressed) {
        setFilesInspectorSuppressed(false);
        setP3Collapsed(false);
        return;
      }
      const group = GROUP_OF_RAIL[rail];
      const memoryKey = railStateKey(rail, activeSessionId);
      if (memoryKey) {
        setRailMemory(memory => ({
          ...memory,
          [memoryKey]: { tabId: group ? (activeTabByGroup[group] ?? null) : null },
        }));
      }
      if (isSessionRail(rail)) {
        patchSessionScene({ activeRail: null });
        // Stay in Session-owned foreground mode even though this Session's
        // rail is closed. Switching Sessions must still restore the target
        // Session's independently remembered open/closed state.
        setForeground({ kind: 'session' });
      } else {
        setForeground({ kind: 'none' });
      }
      return;
    }
    const group = GROUP_OF_RAIL[rail];
    const memoryKey = railStateKey(rail, activeSessionId);
    const snap = memoryKey ? railMemory[memoryKey] : undefined;
    if (group && snap?.tabId && wbTabs.some(t => t.id === snap.tabId)) {
      setActiveTabByGroup(a => ({ ...a, [group]: snap.tabId! }));
    }
    activateRail(rail);
  }

  function fileToLines(content: string): Array<[string, string]> {
    return content.split('\n').map((line, i) => [String(i + 1), line]);
  }

  function extOf(name: string): SheetTab['icoKind'] {
    const m = name.match(/\.([a-z0-9]+)$/i);
    const ext = (m?.[1] ?? '').toLowerCase();
    if (ext === 'md' || ext === 'ts' || ext === 'tsx' || ext === 'json' || ext === 'css') return ext;
    return 'ts';
  }

  /** Insert a files-group tab with V2 preview semantics (single-click
   *  preview tab replaced in place; double-click/permanent promotes or
   *  stacks). */
  function insertFileTab(tabContent: Omit<SheetTab, 'id' | 'group' | 'preview'>, permanent: boolean, line?: number): void {
    const ownerSessionId = activeSessionId ?? undefined;
    setWbTabs(prev => {
      const existingPrev = prev.find(t =>
        t.group === 'files'
        && t.kind === 'file'
        && t.preview
        && t.sessionId === ownerSessionId);
      let tabs = [...prev];
      // Replace preview tab in place.
      if (existingPrev) {
        if (permanent && existingPrev.fullPath === tabContent.fullPath) {
          tabs = tabs.map(t => t.id === existingPrev.id ? { ...t, preview: false, scrollLine: line } : t);
          revealSheetTab('files', existingPrev.id);
          return tabs;
        }
        if (!permanent) {
          // Replace the preview tab's content WITHOUT spreading the old tab —
          // otherwise stale fields (e.g. an image tab's `rawSrc` or a text
          // tab's `lines`) leak into the new content and the body mis-renders.
          tabs = tabs.map(t => t.id === existingPrev.id ? {
            ...tabContent,
            id: t.id,
            group: t.group,
            preview: true,
            sessionId: ownerSessionId,
          } : t);
          revealSheetTab('files', existingPrev.id);
          return tabs;
        }
        // Permanent open of a different file: drop preview tab.
        tabs = tabs.filter(t => t.id !== existingPrev.id);
      }
      const id = `tab-${ownerSessionId ?? 'local'}-${Date.now()}`;
      const tab: SheetTab = {
        id,
        group: 'files',
        ...tabContent,
        preview: !permanent,
        sessionId: ownerSessionId,
      };
      tabs.push(tab);
      revealSheetTab('files', id);
      return tabs;
    });
  }

  /** Which tab an async fill belongs to. File previews use kind + path;
   *  transcript text fills use the stable event tab id. This prevents late
   *  loads from clobbering the same path under another tab. */
  interface TabMatch {
    kind: 'file' | 'text';
    fullPath?: string;
    id?: string;
    sessionId?: string;
  }

  function tabMatches(t: SheetTab, match: TabMatch): boolean {
    if (t.kind !== match.kind || t.fullPath !== match.fullPath) return false;
    if (match.sessionId && t.sessionId !== match.sessionId) return false;
    return !match.id || t.id === match.id;
  }

  /** Re-enter the loading state and re-run an async tab fill — the Sheet
   *  error body's retry affordance (proposal §4.5). */
  function retryTabLoad(match: TabMatch, fill: () => Promise<void>): void {
    setWbTabs(prev => prev.map(t => tabMatches(t, match) && t.loadError
      ? { ...t, loading: true, loadError: undefined, retryLoad: undefined }
      : t));
    void fill();
  }

  interface FileTabFill {
    wtId?: string;
    rel?: string;
    line?: number;
    icoKind: SheetTab['icoKind'];
    fullPath: string;
    sessionId?: string;
  }

  /** Async fill of a file tab created in the loading state: lines on
   *  success, an error state with retry on failure. Fills ONLY the tab this
   *  load belongs to (same kind + path, still loading — see TabMatch). */
  async function fillFileTab(fill: FileTabFill): Promise<void> {
    const match: TabMatch = {
      kind: 'file',
      fullPath: fill.fullPath,
      sessionId: fill.sessionId,
    };
    const file = fill.wtId && fill.rel
      ? await loadFile(fill.wtId, fill.rel)
      : await loadAbsoluteFile(fill.fullPath);
    setWbTabs(prev => prev.map(t => {
      if (!tabMatches(t, match) || !t.loading) return t;
      if (file && !file.content.includes('\0')) {
        // Preview-capable files (md) open with the rendered view by default —
        // but a line jump forces source view so the target line is visible.
        const initialViewMode: FileViewMode = fill.line != null ? 'source' : fill.icoKind === 'md' ? 'preview' : 'source';
        return { ...t, loading: undefined, lines: fileToLines(file.content), viewMode: initialViewMode, scrollLine: fill.line, loadError: undefined };
      }
      return {
        ...t,
        loading: undefined,
        loadError: appT('sheet.loadFailed'),
        retryLoad: () => retryTabLoad(match, () => fillFileTab(fill)),
      };
    }));
  }

  /** Open a file in the Sheet workbench (Phase 3+ replacement for the old
   *  preview drawer). Files in the current Files index also reveal their tree
   *  row; hidden/other-tree/unregistered files keep the inspector closed but
   *  still load a preview.
   *
   *  Query timing (Phase 3b, proposal §4.5): the tab is created and selected
   *  IMMEDIATELY with a loading body, then filled (or failed, with retry) —
   *  no silent wait for loadFile before the destination surface exists. */
  async function openFileInSheet(absPath: string, permanent: boolean = false, line?: number): Promise<void> {
    setChatPanelState(null);
    const ownerSessionId = activeSessionId;
    // Spreadsheets, documents, slides and media open in Quick Look on the
    // Mac; a source tab could only show their bytes.
    if (prefersQuickLook(absPath) && canQuickLook(absPath)) {
      const shown = await window.gianDesktop!.quickLook!(absPath).catch(() => 'denied' as const);
      if (shown === 'shown') return;
    }
    // Surface Files at click time, before any index request. A late index
    // response must never replace a Terminal/Browser the user opened while
    // this request was in flight.
    setActiveRail('files');
    const sess = sessions.find(s => s.id === ownerSessionId) ?? null;
    const wtId = sess ? viewedWorkingTreeId(sess) : null;
    const currentWt = wtId ? workingTrees.find(t => t.id === wtId) ?? null : null;
    let currentFiles: ReadonlySet<string> = new Set();
    if (currentWt) {
      currentFiles = fileIndexAbs?.wtId === currentWt.id
        ? fileIndexAbs.paths
        : new Set(await loadAllFiles(currentWt.id));
    }
    let route = resolveFilePanelRoute(absPath, currentWt, workingTrees, currentFiles);
    // Agent turns commonly create a file after the transcript link index was
    // first loaded. A cached miss inside the current tree gets one fresh check
    // before we classify it as panel-only.
    if (
      currentWt
      && fileIndexAbs?.wtId === currentWt.id
      && route.sourceTree?.id === currentWt.id
      && !route.inCurrentFiles
    ) {
      const files = await loadAllFiles(currentWt.id);
      currentFiles = new Set(files);
      const base = currentWt.path.replace(/\/+$/, '');
      const index = buildFileRefIndex(files, base);
      // This cache feeds the ACTIVE transcript renderer. If the user moved to
      // another tree while the refresh was in flight, keep the result scoped
      // to the tab routing below but do not overwrite the new tree's index.
      if (fileIndexWtRef.current === currentWt.id) {
        setFileIndexAbs({
          wtId: currentWt.id,
          paths: currentFiles,
          rehype: makeFileLinkifyRehype(index, fileRel => `${base}/${fileRel}`),
        });
      }
      route = resolveFilePanelRoute(absPath, currentWt, workingTrees, currentFiles);
    }
    const wt = route.sourceTree;
    const rel = route.sourceRel;
    const name = (rel ?? absPath).split('/').pop() || absPath;
    const fullPath = wt && rel
      ? `${wt.path.replace(/\/+$/, '')}/${rel}`
      : absPath;
    const icoKind = extOf(name);
    const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
    const rawUrl = wt && rel
      ? `/api/working_trees/${encodeURIComponent(wt.id)}/raw?path=${encodeURIComponent(rel)}`
      : `/api/files/raw?path=${encodeURIComponent(fullPath)}`;
    const isImage = IMAGE_EXTS.has(ext);

    setFilesInspectorSuppressed(!route.inCurrentFiles);
    if (route.inCurrentFiles && currentWt && route.revealRel) setRailP3Collapsed('files', ownerSessionId, false);

    // Try to promote existing tab. Re-set scrollLine so a fresh click on a
    // file-link (possibly a different line) re-jumps in the already-open tab.
    const existingPerm = wbTabs.find(t => t.group === 'files' && t.kind === 'file' && t.fullPath === fullPath && !t.preview);
    if (existingPerm) {
      setWbTabs(prev => prev.map(t => t.id === existingPerm.id ? {
        ...t,
        scrollLine: line,
        fileTreePath: route.revealRel ?? undefined,
      } : t));
      revealSheetTab('files', existingPerm.id);
      return;
    }

    // Images render straight from `/raw` via an <img> (no text load). PDF
    // stays a notice until the Sheet has a viewer. Everything else loads as
    // text — including absolute paths outside every registered tree.
    if (openCategoryFor(name) === 'pdf' || unsupportedPreview.test(fullPath)) {
      insertFileTab({
        name,
        kind: 'file' as const,
        icoKind,
        ico: '',
        fullPath,
        fileTreePath: route.revealRel ?? undefined,
        workingTreeId: wt?.id,
        loadError: appT('sheet.binary.notice'),
      }, permanent, line);
      return;
    }
    if (isImage) {
      insertFileTab({
        name,
        kind: 'file' as const,
        icoKind: 'img' as const,
        ico: '',
        rawSrc: rawUrl,
        fullPath,
        fileTreePath: route.revealRel ?? undefined,
        workingTreeId: wt?.id,
      }, permanent, line);
      return;
    }

    // Text file: create the tab NOW with a loading body, then fill it.
    insertFileTab({
      name,
      kind: 'file' as const,
      icoKind,
      ico: '',
      fullPath,
      fileTreePath: route.revealRel ?? undefined,
      workingTreeId: wt?.id,
      loading: true,
    }, permanent, line);
    void fillFileTab({
      wtId: wt?.id,
      rel: rel ?? undefined,
      line,
      icoKind,
      fullPath,
      ...(ownerSessionId ? { sessionId: ownerSessionId } : {}),
    });
  }

  /** Click-time fallback for relative-path markdown links that the render-time
   *  linkify pass did not resolve (the file was created after the once-loaded
   *  index, or the index never loaded). Resolves the href against the active
   *  session's working tree and opens it in the Sheet; `openFileInSheet`
   *  re-checks the tree with a fresh file list, so a file that exists on disk
   *  now opens even though the render-time index missed it. Absolute hrefs
   *  (rare in markdown) go straight through. */
  function openRelativeFileHref(href: string): void {
    let decoded: string;
    try {
      decoded = decodeURIComponent(href);
    } catch {
      decoded = href;
    }
    if (!decoded || decoded.startsWith('#')) return;
    // Same trailing `:N` line-suffix convention as linkify's refFromHref.
    const m = decoded.match(/^(.*?)(?::(\d+))?$/);
    const rel = (m?.[1] ?? decoded).replace(/^\.\//, '');
    if (!rel) return;
    const line = m?.[2] ? Number(m[2]) : undefined;
    let abs = rel;
    if (!rel.startsWith('/')) {
      const wtId = viewedWorkingTreeId(activeSession);
      const base = (wtId ? workingTrees.find(w => w.id === wtId)?.path : null)
        ?? activeWorkspace?.path
        ?? workspaces[0]?.path;
      if (!base) return;
      abs = `${base.replace(/\/+$/, '')}/${rel}`;
    }
    void openFileInSheet(abs, false, line);
  }

  /** Async fill of a transcript diff tab. Files whose event carried no hunks
   *  load their text from the working tree; when every needed load failed,
   *  the tab lands in the error state with retry. The assembled unified diff
   *  renders as a mono text body — panel-2 diff REVIEW lives in the singleton
   *  Changes multi-diff view; these tabs are ad-hoc event payloads. */
  async function fillTranscriptDiffTab(tabId: string, item: DiffItem, wtId: string, match: TabMatch): Promise<void> {
    const chunks = await Promise.all(item.files.map(async file => {
      if (file.hunks.length === 0) {
        const result = await loadDiff(wtId, file.path, 'all').catch(() => null);
        return { text: result?.diff ?? null, failed: result === null };
      }
      return {
        failed: false,
        text: [
          `diff --git a/${file.path} b/${file.path}`,
          `--- a/${file.path}`,
          `+++ b/${file.path}`,
          ...file.hunks.flatMap(hunk => [
            hunk.header,
            ...hunk.lines.map(line =>
              `${line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}${line.text}`),
          ]),
        ].join('\n'),
      } as { text: string | null; failed: boolean };
    }));
    const diffText = chunks.map(chunk => chunk.text).filter(Boolean).join('\n');
    const failed = chunks.some(chunk => chunk.failed);
    setWbTabs(prev => prev.map(t => {
      if (t.id !== tabId || !t.loading) return t;
      if (failed && !diffText) {
        return {
          ...t,
          loading: undefined,
          loadError: appT('sheet.loadFailed'),
          retryLoad: () => retryTabLoad(match, () => fillTranscriptDiffTab(tabId, item, wtId, match)),
        };
      }
      return { ...t, loading: undefined, text: diffText, loadError: undefined };
    }));
  }

  /** Route a transcript diff to the Diffs rail as a preview text tab holding
   *  the assembled unified diff. Native file_change events may contain full
   *  hunks or only changed paths; load missing text from the working tree so
   *  both shapes land in the same viewer.
   *
   *  Query timing (Phase 3b, proposal §4.5): the tab is created and selected
   *  IMMEDIATELY with a loading body, then filled (or failed, with retry). */
  async function openTranscriptDiffInSheet(item: DiffItem): Promise<void> {
    setChatPanelState(null);
    const ownerSessionId = activeSessionId;
    if (!ownerSessionId) return;
    const sess = sessions.find(s => s.id === ownerSessionId) ?? null;
    const wtId = sess ? defaultWorkingTreeIdFor(sess) : null;
    const wt = wtId ? workingTrees.find(t => t.id === wtId) : null;
    if (!wt || item.files.length === 0) return;

    const single = item.files.length === 1 ? item.files[0]! : null;
    const fullPath = single ? `${wt.path}/${single.path}` : undefined;
    const name = single
      ? single.path.split('/').pop() || single.path
      : `${item.files.length} files`;

    setActiveRail('diffs');
    const id = `tab-diff-event-${ownerSessionId}-${transcriptItemIdentity(item)}`;
    setWbTabs(prev => {
      const existing = prev.find(tab => tab.id === id);
      if (existing) {
        revealSheetTab('diffs', id);
        return prev;
      }
      const tab: SheetTab = {
        id,
        group: 'diffs',
        name,
        kind: 'text',
        textDiff: true,
        icoKind: 'diff',
        ico: '±',
        fullPath,
        workingTreeId: wt.id,
        sessionId: ownerSessionId,
        preview: true,
        loading: true,
      };
      revealSheetTab('diffs', id);
      // Preview replacement spans every 'diffs'-group preview tab (transcript
      // diff or level-3 text detail): one preview tab at a time. The
      // singleton Changes tab is never preview, so it always survives.
      const preview = prev.find(candidate =>
        candidate.group === 'diffs'
        && candidate.preview
        && candidate.sessionId === ownerSessionId);
      const base = preview ? prev.filter(candidate => candidate.id !== preview.id) : [...prev];
      return [...base, tab];
    });
    void fillTranscriptDiffTab(id, item, wt.id, {
      kind: 'text',
      fullPath,
      id,
      sessionId: ownerSessionId,
    });
  }

  /** Open a commit's change-set review in the Sheet workbench (History rail).
   *  History is a SINGLETON group: at most one commit tab exists — clicking
   *  another commit reuses that tab and replaces its identity in place (stale
   *  fields must not leak into the new commit), so the tab strip is hidden.
   *  Tab identity is {workingTreeId, full sha} — the short sha is only ever a
   *  label (git-history proposal §5). */
  function openCommitInSheet(input: { workingTreeId: string; sha: string; subject?: string }): void {
    if (!activeSessionId) return;
    const ownerSessionId = activeSessionId;
    setChatPanelState(null);
    setActiveRail('history');
    const name = input.subject ? `${input.sha.slice(0, 7)} · ${input.subject}` : input.sha.slice(0, 7);
    setWbTabs(prev => {
      const existing = prev.find(t =>
        t.group === 'history'
        && t.kind === 'commit'
        && t.sessionId === ownerSessionId);
      if (existing) {
        if (existing.commitSha === input.sha && existing.workingTreeId === input.workingTreeId) {
          revealSheetTab('history', existing.id);
          return prev;
        }
        const tabs = prev.map(t => t.id === existing.id
          ? { ...t, commitSha: input.sha, workingTreeId: input.workingTreeId, name, orphaned: undefined, preview: false }
          : t);
        revealSheetTab('history', existing.id);
        return tabs;
      }
      const id = `tab-commit-${ownerSessionId}-${Date.now()}`;
      const tab: SheetTab = {
        id,
        group: 'history',
        name,
        kind: 'commit',
        icoKind: 'commit',
        ico: '●',
        preview: false,
        commitSha: input.sha,
        workingTreeId: input.workingTreeId,
        sessionId: ownerSessionId,
      };
      revealSheetTab('history', id);
      return [...prev, tab];
    });
  }

  /** Mark history tabs whose commit is no longer reachable after a fetch
   *  (or clear the flag when it is). Called by App when a fetch reports
   *  refsChanged for the tab's tree. */
  function revalidateHistoryTabs(
    workingTreeId: string,
    unreachable: (sha: string) => boolean | undefined,
  ): void {
    setWbTabs(prev => prev.map(t =>
      t.group === 'history' && t.kind === 'commit' && t.workingTreeId === workingTreeId
        ? (() => {
            if (!t.commitSha) return t;
            const next = unreachable(t.commitSha);
            return next === undefined ? t : { ...t, orphaned: next };
          })()
        : t));
  }

  function openChatPanel(
    sessionId: string,
    request: ChatPanelRequest,
  ): void {
    noteSurfaceCommand();
    setChatPanelState({ ...request, sessionId });
    setViewState(v => v === 'workbench' ? 'both' : v);
  }

  addTerminalTabRef.current = () => addTerminalTab();
  createAndRevealBrowserTabRef.current = (onCreated) => createAndRevealBrowserTab(onCreated);

  /** Add a new terminal tab to the terminal group. Called by the `+` button
   *  at the right end of the terminal tabs strip. Always additive, and
   *  surfaces the terminal rail (un-collapsing it if needed). */
  function addTerminalTab(): void {
    const existingTerms = wbTabs.filter(t => t.kind === 'term').length;
    const tab = createTerminalTab(existingTerms);
    setActiveRail('terminal');
    setWbTabs(prev => [...prev, tab]);
    revealSheetTab('term', tab.id);
  }

  /** Add an independent native Browser tab with its own WebContentsView and
   * navigation history, parallel to Terminal's additive tab behavior. */
  function addBrowserTab(): void {
    setActiveRail('browser');
    createAndRevealBrowserTab();
  }

  function createAndRevealBrowserTab(
    onCreated?: (browser: GianBrowserApi, tabId: string) => void,
  ): void {
    const browser = browserHere();
    if (!browser) return;
    void browser.createTab({ sourceSessionId: activeSessionId, activate: true }).then(snapshot => {
      // Made while the Browser went to another window: it is there.
      if (!snapshot || !browserHere()) return;
      setWbTabs(previous => previous.some(tab => tab.id === snapshot.id)
        ? previous
        : [...previous, browserSheetTab(
          snapshot,
          previous.filter(tab => tab.kind === 'browser').length,
        )]);
      revealSheetTab('browser', snapshot.id);
      onCreated?.(browser, snapshot.id);
    });
  }

  function terminalLaunchProfile(): TerminalLaunchProfile {
    const wtId = defaultWorkingTreeIdFor(activeSession);
    const wtPath = wtId ? workingTrees.find(w => w.id === wtId)?.path : null;
    // No Session tree (IM, a bot): Settings › General › Default Workspace
    // when set (M10.2), else the workspace in view.
    const contextCwd = wtPath ?? getV08Prefs().defaultWorkspace ?? activeWorkspace?.path ?? workspaces[0]?.path ?? null;
    return resolveTerminalLaunchProfile(terminalPreferences, contextCwd);
  }

  function createTerminalTab(existingCount: number): SheetTab {
    terminalTabSequence += 1;
    const profile = terminalLaunchProfile();
    const base = terminalLaunchLabel(profile, terminalSystemShell);
    return {
      id: ['tab-term', Date.now(), terminalTabSequence, ...(SMALL ? [HERE] : [])].join('-'),
      group: 'term',
      name: existingCount === 0 ? base : `${base} #${existingCount + 1}`,
      kind: 'term',
      icoKind: 'term',
      ico: '$',
      terminalProfile: profile,
      ...(activeSessionId ? { ofSession: activeSessionId } : {}),
    };
  }

  /** Terminals that come from another window, or come back. */
  function addTerminals(tabs: SheetTab[], front: string | null): void {
    setWbTabs(previous => [...previous, ...tabs.filter(({ id }) => !previous.some(tab => tab.id === id))]);
    setActiveTabByGroup(active => (front || !active.term ? { ...active, term: front ?? tabs[0]!.id } : active));
  }

  /** Open a workspace's detail as a Workbench tab (zone 3). The list lives in
   *  the Inspector (zone 4); clicking a row replaces the group's single detail
   *  tab here (singleton — no stacking). `focusTreeId` deep-links an exact
   *  working-tree row in the Git pane (search contract inventory id). */
  function openWorkspaceInSheet(wsId: string, focusTreeId?: string): void {
    const ws = workspaces.find(w => w.id === wsId);
    if (!ws) return;
    // Same reveal as a dock rail: clear Side Chat / plan / tool detail, then
    // show the workspaces sheet. sheetVisible stays false while that detail
    // panel owns panel 2, so a search target would otherwise remain mounted
    // and hidden.
    activateRail('workspaces');
    const focusNonce = focusTreeId ? (workspaceFocusNonceRef.current += 1) : undefined;
    const tab: SheetTab = {
      id: `tab-ws-${wsId}`,
      group: 'workspaces',
      name: ws.name,
      kind: 'workspace',
      icoKind: 'grid',
      ico: '▣',
      wsId,
      ...(focusTreeId ? { workingTreeId: focusTreeId, focusNonce } : {}),
    };
    setWbTabs(prev => [...prev.filter(t => t.group !== 'workspaces'), tab]);
    revealSheetTab('workspaces', tab.id);
  }

  /** Open one project HTML file in a desktop Browser tab. A blank,
   *  never-navigated Browser tab is reused in place; a new tab is only minted
   *  when every existing Browser tab already shows content, so a link jump
   *  right after opening the Browser rail doesn't strand an empty tab. */
  function openProjectInBrowser(workingTreeId: string, path: string): void {
    openBrowserPreview({ workingTreeId, path });
  }

  function openBrowserPreview(target: GianBrowserProjectTarget): void {
    const browser = browserElsewhere ? undefined : browserHere();
    if (!browser) {
      if (desktopBridge()?.browser) {
        if (!withBrowser(() => browserActionsRef.current.openBrowserPreview(target))) onShowBrowserPanel?.();
        return;
      }
      const url = 'absolutePath' in target
        ? `/api/files/raw?path=${encodeURIComponent(target.absolutePath)}`
        : `/api/working_trees/${encodeURIComponent(target.workingTreeId)}/raw?path=${encodeURIComponent(target.path)}`;
      window.open(url, '_blank', 'noopener');
      return;
    }
    const reusableId = findBlankBrowserTab(wbTabs, browserTabUrlsRef.current);
    if (reusableId) {
      // Claim the tab synchronously so a second open in the same tick cannot
      // land on it before the navigation state event arrives.
      browserTabUrlsRef.current.set(reusableId, PENDING_BROWSER_TAB_URL);
      revealSheetTab('browser', reusableId);
      setActiveRail('browser');
      void browser.openProject(reusableId, target);
      return;
    }
    setActiveRail('browser');
    createAndRevealBrowserTab((createdBrowser, tabId) => {
      void createdBrowser.openProject(tabId, target);
    });
  }

  /** Bring the Browser on screen with this tab in front. */
  function showBrowserTab(tabId: string): void {
    revealSheetTab('browser', tabId);
    onShowBrowserPanel?.();
    setActiveRail('browser');
  }

  /** Open an arbitrary http(s) link (transcript, Sheet, user messages,
   *  Catalog docs) in a desktop Browser tab, sharing openBrowserPreview's
   *  blank-tab reuse. Returns false off-Electron so the link behavior falls
   *  back to a plain `_blank` window. */
  function openUrlInBrowser(url: string): boolean {
    if (browserElsewhere) return withBrowser(() => { browserActionsRef.current.openUrlInBrowser(url); });
    return createBrowserUrlOpener({
      tabs: wbTabs,
      urls: browserTabUrlsRef.current,
      claimTab: (tabId, target) => { browserTabUrlsRef.current.set(tabId, target); },
      revealBrowserTab: (tabId) => {
        if (tabId) showBrowserTab(tabId);
        else setActiveRail('browser');
      },
      createBrowserTab: navigate => createAndRevealBrowserTab((browser, tabId) => {
        navigate(browser, tabId);
        onShowBrowserPanel?.();
      }),
    })(url);
  }

  // What waited for the Browser runs with the tabs of the render it has come in.
  const browserActionsRef = useRef({ openBrowserPreview, openUrlInBrowser });
  browserActionsRef.current = { openBrowserPreview, openUrlInBrowser };

  function openConversationUrl(url: string, alternate = false): void {
    const link = classifyLink(url);
    if (link.kind !== 'web') return;
    const usePanel = alternate ? conversationLinkTarget === 'system' : conversationLinkTarget === 'gian';
    if (usePanel && openUrlInBrowser(new URL(link.href).href)) return;
    window.open(link.href, '_blank', 'noopener,noreferrer');
  }

  return {
    wtView,
    setWtView,
    apps,
    wbTabs,
    allWbTabs,
    setWbTabs,
    activeTabByGroup,
    setActiveTabByGroup,
    viewState,
    setViewState,
    activeRail,
    setActiveRail,
    p3Collapsed,
    setP3Collapsed,
    filesInspectorSuppressed,
    chatPanel,
    setChatPanel,
    restoreChatPanelForSession,
    fileRehype,
    sheetActions,
    GROUP_OF_RAIL,
    defaultWorkingTreeIdFor,
    viewedWorkingTreeId,
    handleOpenWith,
    openWorkingTreeFileWith,
    revealSheetTab,
    activateRail,
    toggleRail,
    openFileInSheet,
    openRelativeFileHref,
    showChangesDiff,
    openTranscriptDiffInSheet,
    openCommitInSheet,
    revalidateHistoryTabs,
    openChatPanel,
    addTerminalTab,
    addTerminals,
    letTabGo,
    addBrowserTab,
    openWorkspaceInSheet,
    openProjectInBrowser,
    openUrlInBrowser,
    openBrowserPreview,
    showBrowserTab,
    browserElsewhere,
    withBrowser,
    openConversationUrl,
  };
}
