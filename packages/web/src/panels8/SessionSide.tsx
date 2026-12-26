import { createContext, useContext, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, useSyncExternalStore, type ReactNode } from 'react';
import { Activity, FolderOpen, GitBranch, House } from 'lucide-react';
import { PanelSideDrawer, PANEL_SIDE_DEFAULT_WIDTH } from '../components/PanelSideDrawer.js';
import { PanelSideTabs } from '../components/PanelSideTabs.js';
import { useT } from '../i18n/index.js';
import { FolderBar, FolderListing, type FolderNav, type FolderOverlay } from './FolderBar.js';
import { homeOf, setSessionFolder, useSessionFolder } from './folder-nav.js';
import '../styles/panels-v08.css';

/**
 * A Session's unified 0.8 Panel inner sidebar: **Status** (Plan, Subagents,
 * Diff / Changed files, overview), **Files** (workspace tree), and **Git**
 * (inner sub-tabs: Diff and History). Strictly ONE sidebar slot per session.
 */
export type SessionSideKind = 'status' | 'file' | 'git';
export type SessionGitSubtab = 'diff' | 'history';

const LAST_TAB_KEY = 'gian.v08.sessionSide.lastTab';
const sides = new Map<string, SessionSideKind>();
const gitSubtabs = new Map<string, SessionGitSubtab>();
const listeners = new Set<() => void>();
let revision = 0;

function readLastSessionTab(): SessionSideKind {
  try {
    const raw = localStorage.getItem(LAST_TAB_KEY);
    if (raw === 'status' || raw === 'file' || raw === 'git') return raw;
  } catch { /* ignore */ }
  return 'status';
}

function writeLastSessionTab(kind: SessionSideKind): void {
  try { localStorage.setItem(LAST_TAB_KEY, kind); } catch { /* ignore */ }
}

export function lastSessionSideTab(): SessionSideKind {
  return readLastSessionTab();
}

export function sessionSide(sessionId: string): SessionSideKind | null {
  return sides.get(sessionId) ?? null;
}

export function setSessionSide(sessionId: string, side: SessionSideKind | null): void {
  if (side) {
    sides.set(sessionId, side);
    writeLastSessionTab(side);
  } else {
    sides.delete(sessionId);
  }
  revision += 1;
  for (const listener of listeners) listener();
}

export function sessionGitSubtab(sessionId: string): SessionGitSubtab {
  return gitSubtabs.get(sessionId) ?? 'diff';
}

export function setSessionGitSubtab(sessionId: string, subtab: SessionGitSubtab): void {
  gitSubtabs.set(sessionId, subtab);
  revision += 1;
  for (const listener of listeners) listener();
}

export function useSessionSide(sessionId: string): SessionSideKind | null {
  useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener); },
    () => revision,
    () => revision,
  );
  return sessionSide(sessionId);
}

export function useSessionGitSubtab(sessionId: string): SessionGitSubtab {
  useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener); },
    () => revision,
    () => revision,
  );
  return sessionGitSubtab(sessionId);
}

/** Any Session has a sidebar open. */
export function useAnySessionSide(): boolean {
  useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener); },
    () => revision,
    () => revision,
  );
  return sides.size > 0;
}

export function __resetSessionSidesForTests(): void {
  sides.clear();
  gitSubtabs.clear();
  revision += 1;
}

/** True inside `SessionFrame`: tells `SessionMain` to suppress its legacy 0.7
 *  standalone `ChatStatus` drawer trigger and `StatusPanel` overlay so Session
 *  has strictly ONE unified 0.8 sidebar. */
const SessionSideEmbeddedContext = createContext(false);

export function useSessionSideEmbedded(): boolean {
  return useContext(SessionSideEmbeddedContext);
}

/** What a chat header shows on its right for a Session (the Status | Files |
 *  Git sidebar tabs), provided by the App; absent for bots and in tests. */
export const SessionHeadToolsContext = createContext<((sessionId: string) => ReactNode) | null>(null);

export function useSessionHeadTools(sessionId: string): ReactNode {
  const render = useContext(SessionHeadToolsContext);
  return render ? render(sessionId) : null;
}

/**
 * A Session's sidebar tabs (0.8 UI v2): `Status | Files | Git` at the top
 * right of the chat head's row, never covered by the sidebar and never
 * duplicated inside it. Clicking a tab opens the sidebar on it (or switches
 * to it); clicking the active tab closes the sidebar.
 */
export function SessionSideTabs({
  sessionId,
  filesAvailable = true,
  gitAvailable = true,
}: {
  sessionId: string;
  filesAvailable?: boolean;
  /** Git needs a repository; a plain folder disables it with a tooltip. */
  gitAvailable?: boolean;
}) {
  const t = useT();
  const side = useSessionSide(sessionId);
  return (
    <PanelSideTabs<SessionSideKind>
      className="s8-side-tabs"
      label={t('panels8.sessionSide')}
      testId="session-side-tabs"
      active={side}
      onSelect={next => setSessionSide(sessionId, next)}
      items={[
        { key: 'status', label: t('panels8.status'), icon: Activity, testId: 'session-side-tab-status' },
        {
          key: 'file', label: t('panels8.file'), icon: FolderOpen, testId: 'session-side-tab-file',
          disabled: !filesAvailable, ...(filesAvailable ? {} : { title: t('panels8.filesUnavailable') }),
        },
        {
          key: 'git', label: t('panels8.git'), icon: GitBranch, testId: 'session-side-tab-git',
          disabled: !gitAvailable, ...(gitAvailable ? {} : { title: t('panels8.gitUnavailable') }),
        },
      ]}
    />
  );
}

/**
 * The Session conversation and its unified 0.8 Panel inner sidebar
 * (`Status` | `Files` | `Git` with inner `Diff` | `History` sub-tabs).
 */
export function SessionFrame({
  sessionId,
  root,
  branchLine,
  renderStatus,
  renderFiles,
  renderGitDiff,
  renderGitHistory,
  renderGit,
  folderNav,
  onOpenFile,
  children,
}: {
  sessionId: string;
  /** The tree's path, shown as the breadcrumb under Files. */
  root: string | null;
  branchLine?: string | null;
  /** Availability of Files / Git for this Session: the head's tabs
   *  (`SessionSideTabs`) disable what is unavailable; kept on the frame so
   *  callers describe the Session in one place. */
  filesAvailable?: boolean;
  gitAvailable?: boolean;
  renderStatus?: () => ReactNode;
  renderFiles: () => ReactNode;
  /** Git › Diff sub-tab (working tree changes). */
  renderGitDiff?: () => ReactNode;
  /** Git › History sub-tab (commit log). */
  renderGitHistory?: () => ReactNode;
  /** Legacy fallback if caller passes a combined `renderGit`. */
  renderGit?: () => ReactNode;
  folderNav?: FolderNav | null;
  /** A file picked in a folder other than the Session's own. */
  onOpenFile?: (path: string, permanent: boolean) => void;
  children: ReactNode;
}) {
  const t = useT();
  const side = useSessionSide(sessionId);
  const gitSubtab = useSessionGitSubtab(sessionId);
  const folder = useSessionFolder(sessionId);
  const [overlay, setOverlay] = useState<FolderOverlay>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const nav = folderNav && root ? folderNav : null;
  const current = folder ?? root;
  const away = !!nav && !!folder;
  const home = homeOf(nav?.root ?? root);

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (!nav || !(event.metaKey || event.ctrlKey) || !event.shiftKey || event.key.toLowerCase() !== 'g') return;
    event.preventDefault();
    if (side !== 'file') setSessionSide(sessionId, 'file');
    setOverlay('goto');
  };

  const tabLabel = side === 'status'
    ? t('panels8.status')
    : side === 'file'
      ? t('panels8.file')
      : t('panels8.git');

  const hasSplitGit = Boolean(renderGitDiff || renderGitHistory);

  return (
    <SessionSideEmbeddedContext.Provider value={true}>
      <div
        className={`s8-frame${side ? ' has-side' : ''}`}
        ref={frameRef}
        data-testid="session-frame"
        onKeyDown={onKeyDown}
      >
        <div className="s8-chat">{children}</div>
        {side && (
          <PanelSideDrawer
            hostRef={frameRef}
            storageId="panel-side-session"
            scope="session-side"
            defaultWidth={PANEL_SIDE_DEFAULT_WIDTH}
            ariaLabel={tabLabel}
            testId={`session-side-${side}-panel`}
            className="s8-drawer"
            title={tabLabel}
            titleTestId="session-side-title"
            closeLabel={t('panels8.sessionSide.hide')}
            closeTestId="session-side-close"
            onClose={() => setSessionSide(sessionId, null)}
          >
            {side === 'status' && (
              renderStatus ? renderStatus() : <div className="psd-status-body" data-testid="session-status-body" />
            )}

            {side === 'file' && (
              <>
                {nav && current && (
                  <FolderBar nav={nav} current={current} home={home} overlay={overlay} setOverlay={setOverlay}
                             onGo={path => setSessionFolder(sessionId, path, nav.root)} testId="session-side-root" />
                )}
                {!nav && root && (
                  <div className="s8-crumb" data-testid="session-side-root" title={root}>
                    <House aria-hidden />
                    <span>{root.replace(/^\/Users\/[^/]+/, '~')}</span>
                  </div>
                )}
                <div className={`psd-inspector-body s8-side-body${overlay ? ' dimmed' : ''}`}>
                  {away
                    ? <FolderListing path={folder!} trees={nav!.trees} onOpenFile={onOpenFile ?? (() => undefined)}
                                     onNavigate={path => setSessionFolder(sessionId, path, nav!.root)}
                                     onHome={() => setSessionFolder(sessionId, null)} />
                    : renderFiles()}
                </div>
                {branchLine && !away && <footer className="s8-side-foot"><GitBranch aria-hidden />{branchLine}</footer>}
              </>
            )}

            {side === 'git' && (
              <>
                {hasSplitGit && (
                  <div className="psd-subtabs" data-testid="session-git-subtabs">
                    <div className="seg8 sm psd-subtabs-seg" role="tablist" aria-label={t('panels8.git')}>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={gitSubtab === 'diff'}
                        className={gitSubtab === 'diff' ? 'on' : ''}
                        data-testid="session-git-tab-diff"
                        onClick={() => setSessionGitSubtab(sessionId, 'diff')}
                      >
                        {t('panels8.git.diff')}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={gitSubtab === 'history'}
                        className={gitSubtab === 'history' ? 'on' : ''}
                        data-testid="session-git-tab-history"
                        onClick={() => setSessionGitSubtab(sessionId, 'history')}
                      >
                        {t('panels8.git.history')}
                      </button>
                    </div>
                  </div>
                )}
                <div className="psd-inspector-body s8-side-body" data-testid={hasSplitGit ? `session-git-body-${gitSubtab}` : 'session-git-body'}>
                  {hasSplitGit
                    ? (gitSubtab === 'diff' ? renderGitDiff?.() : renderGitHistory?.())
                    : renderGit?.()}
                </div>
                {branchLine && <footer className="s8-side-foot"><GitBranch aria-hidden />{branchLine}</footer>}
              </>
            )}
          </PanelSideDrawer>
        )}
      </div>
    </SessionSideEmbeddedContext.Provider>
  );
}
