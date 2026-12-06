import { Suspense, lazy } from 'react';
import { Ellipsis, FolderOpen, FolderPlus, Pencil, Trash2 } from 'lucide-react';
import type { Workspace } from '@gian/shared';
import type { WorkingTree } from '../../api.js';
import { useT } from '../../i18n/index.js';
import { confirm } from '../../feedback.js';
import { useOperationDispatchOptional } from '../../operations/use-operations.js';
import { useAnchoredMenu, type ContextMenuEntry } from '../ContextMenu.js';
import { worktreeDisplayName } from '../../presentation/wt-view.js';
import { Inspector } from '../Inspector.js';
import { SideHead } from './SideHead.js';

const HistoryInspector = lazy(() =>
  import('../HistoryInspector.js').then(module => ({ default: module.HistoryInspector })));

/** The three sidebar views of one working tree, each with its own
 *  activity-bar icon (owner 2026-12-05). */
export type FilesPage = 'files' | 'changes' | 'history';

const PAGE_TITLE: Record<FilesPage, string> = {
  files: 'ide.view.files',
  changes: 'ide.view.changes',
  history: 'ide.view.history',
};

/** A workspace and worktree chosen by hand in the Files, Changes or History
 *  view (one pick shared by all three); null follows the focused
 *  conversation. */
export interface FilesPick {
  workspaceId: string;
  workingTreeId: string;
}

const PICK_KEY = 'gian.files.pick';

export function readFilesPick(): FilesPick | null {
  try {
    const raw = localStorage.getItem(PICK_KEY);
    const value = raw ? JSON.parse(raw) as Partial<FilesPick> : null;
    return value && typeof value.workspaceId === 'string' && typeof value.workingTreeId === 'string'
      ? { workspaceId: value.workspaceId, workingTreeId: value.workingTreeId }
      : null;
  } catch {
    return null;
  }
}

export function writeFilesPick(pick: FilesPick | null): void {
  try {
    if (pick) localStorage.setItem(PICK_KEY, JSON.stringify(pick));
    else localStorage.removeItem(PICK_KEY);
  } catch { /* storage disabled */ }
}

/** The working tree the Files, Changes and History views show: the one
 *  picked by hand, else the focused conversation's. The conversation's own
 *  state (Last turn, the git-action prompts dropped into its composer) only
 *  applies while the view shows that conversation's tree. */
export function shownWorkingTree(
  pick: FilesPick | null,
  followedTreeId: string | null,
  activeSessionId: string | null,
): { workingTreeId: string | null; ownerSessionId: string | null; followsFocus: boolean } {
  const workingTreeId = pick?.workingTreeId ?? followedTreeId;
  const followsFocus = workingTreeId === followedTreeId;
  return { workingTreeId, ownerSessionId: followsFocus ? activeSessionId : null, followsFocus };
}

/**
 * The Files, Changes and History sidebar views (one activity-bar icon
 * each): the file tree, the changed files and the commits of one working
 * tree — picked by hand, or following the focused conversation. Picking a
 * file opens it in the editor.
 */
export function FilesView({
  page = 'files',
  workingTreeId,
  workingTrees,
  revealFile,
  activeSessionId,
  selectedCommitSha,
  onOpenFile,
  onOpenCommit,
  canCommit,
  onComposePrompt,
  workspaces = [],
  pick = null,
  onPick,
  onNewWorkspace,
  onEditWorkspace,
}: {
  page?: FilesPage;
  /** The focused conversation's working tree (followed without a pick). */
  workingTreeId: string | null;
  workingTrees: WorkingTree[];
  revealFile: { workingTreeId: string; path: string; requestId: number } | null;
  activeSessionId: string | null;
  selectedCommitSha: string | null;
  onOpenFile: (path: string, permanent: boolean) => void;
  onOpenCommit: (commit: { sha: string; subject?: string }) => void;
  canCommit: boolean;
  onComposePrompt: (text: string) => void;
  /** Workspaces the pickers offer (manual pick). */
  workspaces?: Workspace[];
  pick?: FilesPick | null;
  onPick?: (pick: FilesPick | null) => void;
  /** The repo menu beside the pickers (Files only): New repo… and, for the
   *  repo shown, Edit / Reveal in Finder / Remove (moved here from the old
   *  Repos groups of the Messages list, owner 2026-12-05). */
  onNewWorkspace?: () => void;
  onEditWorkspace?: (workspace: Workspace) => void;
}) {
  const t = useT();
  const shown = shownWorkingTree(pick, workingTreeId, activeSessionId);
  return (
    <section className={`sv sv-files sv-${page}`} data-testid={`${page}-view`}>
      <SideHead title={t(PAGE_TITLE[page])} />
      {onPick && (
        <FilesPicker
          workspaces={workspaces}
          workingTrees={workingTrees}
          pick={pick}
          followedTreeId={workingTreeId}
          onPick={onPick}
          {...(onNewWorkspace ? { onNewWorkspace } : {})}
          {...(onEditWorkspace ? { onEditWorkspace } : {})}
          repoMenu={page === 'files'}
        />
      )}
      <div className="files-view-body">
        {page === 'history' ? (
          <Suspense fallback={null}>
            <HistoryInspector
              workingTreeId={shown.workingTreeId}
              ownerSessionId={shown.ownerSessionId}
              selectedSha={selectedCommitSha}
              onOpenCommit={onOpenCommit}
            />
          </Suspense>
        ) : page === 'changes' ? (
          <Inspector
            key={`changes:${shown.workingTreeId ?? ''}`}
            tab="changes"
            workingTreeId={shown.workingTreeId}
            workingTrees={workingTrees}
            revealFile={revealFile}
            activeSessionId={shown.ownerSessionId}
            onOpenFile={onOpenFile}
            // Commit or push / Attach diff / Create PR go to the focused
            // conversation, so only for that conversation's own tree.
            canCommit={canCommit && shown.followsFocus}
            onComposePrompt={onComposePrompt}
          />
        ) : (
          <Inspector
            key={`files:${shown.workingTreeId ?? ''}`}
            tab="files"
            workingTreeId={shown.workingTreeId}
            workingTrees={workingTrees}
            revealFile={revealFile}
            activeSessionId={activeSessionId}
            onOpenFile={onOpenFile}
            canCommit={canCommit}
            onComposePrompt={onComposePrompt}
          />
        )}
      </div>
    </section>
  );
}

/** Workspace and worktree pickers at the top of the view (and, in Files,
 *  the repo menu). The first workspace entry follows the focused
 *  conversation's working tree. */
function FilesPicker({ workspaces, workingTrees, pick, followedTreeId, onPick, onNewWorkspace, onEditWorkspace, repoMenu }: {
  workspaces: Workspace[];
  workingTrees: WorkingTree[];
  pick: FilesPick | null;
  followedTreeId: string | null;
  onPick: (pick: FilesPick | null) => void;
  onNewWorkspace?: () => void;
  onEditWorkspace?: (workspace: Workspace) => void;
  repoMenu: boolean;
}) {
  const t = useT();
  const dispatch = useOperationDispatchOptional();
  const openMenu = useAnchoredMenu();
  const followed = followedTreeId ? workingTrees.find(tree => tree.id === followedTreeId) ?? null : null;
  const workspaceId = pick?.workspaceId ?? followed?.workspace_id ?? '';
  const trees = workingTrees.filter(tree => tree.workspace_id === workspaceId && !tree.id.startsWith('remote:'));
  const treeId = pick?.workingTreeId ?? followed?.id ?? '';
  const treeLabel = (tree: WorkingTree) => (tree.branch ? `${worktreeDisplayName(tree)} · ${tree.branch}` : worktreeDisplayName(tree));
  return (
    <div className="files-pick" data-testid="files-pick">
      <select
        className="files-pick-select"
        aria-label={t('files.pick.workspace')}
        data-testid="files-pick-workspace"
        value={pick ? pick.workspaceId : ''}
        onChange={event => {
          const next = event.target.value;
          if (!next) { onPick(null); return; }
          const primary = workingTrees.find(tree => tree.workspace_id === next && tree.kind === 'workspace')
            ?? workingTrees.find(tree => tree.workspace_id === next);
          onPick(primary ? { workspaceId: next, workingTreeId: primary.id } : { workspaceId: next, workingTreeId: `ws:${next}` });
        }}
      >
        <option value="">{followed ? `${t('files.pick.follow')} · ${followed.workspace_name}` : t('files.pick.follow')}</option>
        {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
      </select>
      <select
        className="files-pick-select"
        aria-label={t('files.pick.worktree')}
        data-testid="files-pick-worktree"
        value={treeId}
        disabled={trees.length === 0}
        onChange={event => onPick({ workspaceId, workingTreeId: event.target.value })}
      >
        {!trees.some(tree => tree.id === treeId) && <option value={treeId}>{followed ? treeLabel(followed) : '—'}</option>}
        {trees.map(tree => <option key={tree.id} value={tree.id}>{treeLabel(tree)}</option>)}
      </select>
      {repoMenu && <button
        type="button"
        className="ib files-pick-menu"
        data-testid="files-repo-menu"
        aria-label={t('coding.sidebar.ws.menu')}
        title={t('coding.sidebar.ws.menu')}
        aria-haspopup="menu"
        onClick={event => {
          const workspace = workspaces.find(candidate => candidate.id === workspaceId);
          const entries: ContextMenuEntry[] = [];
          if (onNewWorkspace) entries.push({ id: 'repo-new', label: t('messages.newRepo'), icon: FolderPlus, onSelect: onNewWorkspace });
          if (workspace) {
            if (onNewWorkspace) entries.push({ kind: 'separator', id: 'repo-sep' });
            if (onEditWorkspace) {
              entries.push({ id: 'repo-edit', label: t('coding.sidebar.ws.edit'), icon: Pencil, onSelect: () => onEditWorkspace(workspace) });
            }
            entries.push(
              {
                id: 'repo-reveal',
                label: t('coding.sidebar.ws.reveal'),
                icon: FolderOpen,
                // Whole-tree reveal rides the shared external-open operation.
                onSelect: () => dispatch?.('files.openExternal', {
                  workingTreeId: `ws:${workspace.id}`,
                  path: '',
                  target: { kind: 'reveal' },
                }),
              },
              { kind: 'separator', id: 'repo-sep-remove' },
              {
                id: 'repo-remove',
                label: t('coding.sidebar.ws.remove'),
                icon: Trash2,
                danger: true,
                onSelect: () => {
                  void confirm({
                    title: t('coding.sidebar.ws.remove.title'),
                    message: t('coding.sidebar.ws.remove.message').replace('{name}', workspace.name),
                    confirmLabel: t('coding.sidebar.ws.remove.confirm'),
                    danger: true,
                  }).then(accepted => {
                    if (!accepted) return;
                    if (pick?.workspaceId === workspace.id) onPick(null);
                    dispatch?.('workspace.delete', { workspaceId: workspace.id });
                  });
                },
              },
            );
          }
          openMenu(event.currentTarget, entries);
        }}
      >
        <Ellipsis size={16} aria-hidden />
      </button>}
    </div>
  );
}
