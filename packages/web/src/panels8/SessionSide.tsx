import { useState, type KeyboardEvent as ReactKeyboardEvent, useSyncExternalStore, type ReactNode } from 'react';
import { Activity, FolderOpen, GitBranch, House, MessageCircle } from 'lucide-react';
import { ConversationPage } from '../components/ConversationPage.js';
import { SessionHead, type HeadOf } from '../components/SessionHead.js';
import { botWorker } from '../botsv8/bot-worker.js';
import { useT } from '../i18n/index.js';
import { FolderBar, FolderListing, type FolderNav, type FolderOverlay } from './FolderBar.js';
import { homeOf, setSessionFolder, useSessionFolder } from './folder-nav.js';
import { ContentTabs, Segmented, cx, tip } from '../ui/index.js';
import { carries } from '../workbench/carry.js';
import '../styles/panels-v08.css';
import { comboMatches, FIXED_KEYS } from '../shortcut-prefs.js';

/**
 * What stands beside a session's conversation, in its one right pane:
 * **Status** (Plan, Subagents, changed files, overview), **Files** (the tree of
 * its folder) and **Git** (Diff and History).
 */
export type SessionSideKind = 'status' | 'file' | 'git';
export type SessionGitSubtab = 'diff' | 'history';

const sides = new Map<string, SessionSideKind>();
const gitSubtabs = new Map<string, SessionGitSubtab>();
const listeners = new Set<() => void>();
/** A session's own tab, and the Worker open on its bot's page. */
carries<{ of: string; side: SessionSideKind | null; git: SessionGitSubtab }>('side', {
  pack: ref => {
    const of = ref.kind === 'chat' ? ref.sessionId : ref.kind === 'bot' ? botWorker(ref.botId) : null;
    return of === null || !sides.has(of) ? undefined : { of, side: sessionSide(of), git: sessionGitSubtab(of) };
  },
  unpack: ({ of, side, git }) => { setSessionSide(of, side); setSessionGitSubtab(of, git); },
});
let revision = 0;

export function sessionSide(sessionId: string): SessionSideKind | null {
  return sides.get(sessionId) ?? null;
}

export function setSessionSide(sessionId: string, side: SessionSideKind | null): void {
  if (side) {
    sides.set(sessionId, side);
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

/** What each session shows beside its conversation, and again when that changes. */
export function useSessionSides(): (sessionId: string) => SessionSideKind | null {
  useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener); },
    () => revision,
    () => revision,
  );
  return sessionSide;
}

export function __resetSessionSidesForTests(): void {
  sides.clear();
  gitSubtabs.clear();
  revision += 1;
}

type SessionTab = 'chat' | SessionSideKind;

/**
 * The page of a session (v0.8.5): its header, the tabs "Chat, Status, Files,
 * Git" (question 70), and what they show beside the conversation. In the right
 * pane of another page (`beside`: a Worker of a bot) it has no header of its
 * own: that pane's says the name.
 */
export function SessionFrame({
  session,
  beside = false,
  root,
  branchLine,
  filesAvailable = true,
  gitAvailable = true,
  renderStatus,
  renderFiles,
  renderGitDiff,
  renderGitHistory,
  folderNav,
  onOpenFile,
  children,
}: {
  session: HeadOf;
  beside?: boolean;
  /** The tree's path, shown as the breadcrumb under Files. */
  root: string | null;
  branchLine?: string | null;
  filesAvailable?: boolean;
  /** Git needs a repository; without one its tab is grey and says so. */
  gitAvailable?: boolean;
  renderStatus: () => ReactNode;
  renderFiles: () => ReactNode;
  /** Git › Diff (working tree changes). */
  renderGitDiff: () => ReactNode;
  /** Git › History (commit log). */
  renderGitHistory: () => ReactNode;
  folderNav?: FolderNav | null;
  /** A file picked in a folder other than the Session's own. */
  onOpenFile?: (path: string, permanent: boolean) => void;
  children: ReactNode;
}) {
  const t = useT();
  const sessionId = session.id;
  const side = useSessionSide(sessionId);
  const gitSubtab = useSessionGitSubtab(sessionId);
  const folder = useSessionFolder(sessionId);
  const [overlay, setOverlay] = useState<FolderOverlay>(null);
  const nav = folderNav && root ? folderNav : null;
  const current = folder ?? root;
  const away = !!nav && !!folder;
  const home = homeOf(nav?.root ?? root);

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (!nav || event.defaultPrevented || !comboMatches(event.nativeEvent, FIXED_KEYS['folder.goto'])) return;
    event.preventDefault();
    if (side !== 'file') setSessionSide(sessionId, 'file');
    setOverlay('goto');
  };

  const items = [
    { key: 'chat' as const, label: t('panels8.chat'), icon: MessageCircle, testId: 'session-side-tab-chat' },
    { key: 'status' as const, label: t('panels8.status'), icon: Activity, testId: 'session-side-tab-status' },
    { key: 'file' as const, label: t('panels8.file'), icon: FolderOpen, testId: 'session-side-tab-file', ...(filesAvailable ? {} : { off: t('panels8.filesUnavailable') }) },
    { key: 'git' as const, label: t('panels8.git'), icon: GitBranch, testId: 'session-side-tab-git', ...(gitAvailable ? {} : { off: t('panels8.gitUnavailable') }) },
  ];

  const body: Record<SessionSideKind, () => ReactNode> = {
    status: renderStatus,
    file: () => (
      <>
        {nav && current && (
          <FolderBar nav={nav} current={current} home={home} overlay={overlay} setOverlay={setOverlay}
                     onGo={path => setSessionFolder(sessionId, path, nav.root)} testId="session-side-root" />
        )}
        {!nav && root && (
          <div className="s8-crumb" data-testid="session-side-root" {...tip(root)}>
            <House aria-hidden />
            <span>{root.replace(/^\/Users\/[^/]+/, '~')}</span>
          </div>
        )}
        <div className={cx('s8-side-body', overlay && 'dimmed')}>
          {away
            ? <FolderListing path={folder!} trees={nav!.trees} onOpenFile={onOpenFile ?? (() => undefined)}
                             onNavigate={path => setSessionFolder(sessionId, path, nav!.root)}
                             onHome={() => setSessionFolder(sessionId, null)} />
            : renderFiles()}
        </div>
        {branchLine && !away && <footer className="s8-side-foot"><GitBranch aria-hidden />{branchLine}</footer>}
      </>
    ),
    git: () => (
      <>
        <div className="s8-subtabs" data-testid="session-git-subtabs">
          <Segmented role="tablist" size="sm" label={t('panels8.git')} value={gitSubtab} testIdPrefix="session-git-tab"
                     options={(['diff', 'history'] as const).map(page => ({ value: page, label: t(`panels8.git.${page}`) }))}
                     onValueChange={page => setSessionGitSubtab(sessionId, page)} />
        </div>
        <div className="s8-side-body" data-testid={`session-git-body-${gitSubtab}`}>
          {gitSubtab === 'diff' ? renderGitDiff() : renderGitHistory()}
        </div>
        {branchLine && <footer className="s8-side-foot"><GitBranch aria-hidden />{branchLine}</footer>}
      </>
    ),
  };

  return (
    <ConversationPage
      testId="session-frame"
      onKeyDown={onKeyDown}
      {...(beside ? {} : { head: (inert: boolean) => <SessionHead session={session} inert={inert} /> })}
      tabs={inert => (
        <ContentTabs<SessionTab> label={t('panels8.sessionSide')} items={items} active={side ?? 'chat'} inert={inert} testId="session-side-tabs"
          // The open one again closes it, as in an IM conversation.
          onSelect={key => setSessionSide(sessionId, key === 'chat' || key === side ? null : key)} />
      )}
      pane={side && {
        widthId: 'panel-side-session',
        title: t(`panels8.${side}`),
        testId: `session-side-${side}-panel`,
        titleTestId: 'session-side-title',
        closeTestId: 'session-side-close',
        closeCommand: 'layer.close',
        coverLabel: t('panels8.backToChat'),
        onClose: () => setSessionSide(sessionId, null),
        children: body[side](),
      }}
    >
      {children}
    </ConversationPage>
  );
}
