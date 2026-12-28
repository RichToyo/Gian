import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { EllipsisVertical, GitBranch } from 'lucide-react';
import type { Workspace } from '@gian/shared';
import {
  loadBranches,
  loadRepoInfo,
  loadWorkspaceTrees,
} from '../api.js';
import type {
  LocalBranch,
  PendingGitOp,
  RepoInfo,
  WorkspaceTree,
} from '../api.js';
import { confirm, toast } from '../feedback.js';
import {
  gitAbortEntityKey,
  gitFetchEntityKey,
} from '../operations/git.js';
import {
  useOperationDispatch,
  useOperationPending,
  useOperationRun,
} from '../operations/use-operations.js';
import type { OperationName } from '../operations/types.js';
import { elementIsLayoutHidden } from '../components/sheet-model.js';
import { GitHubMark } from '../components/GitHubMark.js';
import { useT } from '../i18n/index.js';
import type { GianWs } from '../ws.js';
import { relTime } from './session-list-status.js';
import { Alert, Button, ButtonLink, Chip, EmptyLine, FieldError, IconButton, Row, Section, Status, tip, tipIfCut, useMenuButton } from '../ui/index.js';

/** The working-tree inventory id (search contract shared/search.ts) for a
 *  tree row: main → ws:<workspace>, session-linked → wt:<session>, external
 *  → ext:<workspace>:base64url(path). The ext id is ENCODED from the row's
 *  own known path — the target's path is never decoded for navigation. */
function base64UrlPath(path: string): string {
  const bytes = new TextEncoder().encode(path);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function inventoryTreeId(
  workspaceId: string,
  tree: WorkspaceTree | null,
  branchWorktreePath: string | null,
): string | null {
  if (tree?.kind === 'main') return `ws:${workspaceId}`;
  if (tree?.session?.id) return `wt:${tree.session.id}`;
  const path = tree?.kind === 'worktree' ? tree.path : branchWorktreePath;
  return path ? `ext:${workspaceId}:${base64UrlPath(path)}` : null;
}

export function GitPane({
  workspace,
  ws,
  onOpenClaudeMd,
  onChange,
  focusTreeId,
  focusNonce = 0,
  focusVisible = true,
  children,
}: {
  workspace: Workspace;
  ws: GianWs;
  onOpenClaudeMd: () => void;
  onChange: () => void;
  /** Search deep link (Issue #168): the working-tree inventory id
   *  (ws:/wt:/ext:) to scroll to and flash once the tree list loads. */
  focusTreeId?: string | null;
  /** Changes on every deep link, including a repeat of the same tree. */
  focusNonce?: number;
  /** False while the sheet is hidden. Do not scroll a row that is not on screen. */
  focusVisible?: boolean;
  /** Between what Git waits for and what it has: the page's first section. */
  children?: ReactNode;
}) {
  const [repo, setRepo] = useState<RepoInfo | null>(null);
  const [branches, setBranches] = useState<LocalBranch[]>([]);
  const [trees, setTrees] = useState<WorkspaceTree[]>([]);
  const paneRef = useRef<HTMLDivElement>(null);
  const [branchesLoaded, setBranchesLoaded] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const t = useT();
  const dispatch = useOperationDispatch();
  // Fetch busy state is the in-flight git.fetch run (Phase 3b); the tracked
  // run id lets the settle effect pick up the fetchedAt result / error.
  const fetching = useOperationPending(gitFetchEntityKey(workspace.id), 'git.fetch');
  const [fetchRunId, setFetchRunId] = useState<string>();
  const fetchRun = useOperationRun(fetchRunId);

  const refresh = useCallback(async () => {
    const [r, b, tr] = await Promise.all([
      loadRepoInfo(workspace.id),
      loadBranches(workspace.id),
      loadWorkspaceTrees(workspace.id),
    ]);
    setRepo(r);
    setBranches(b);
    setTrees(tr);
    setBranchesLoaded(true);
  }, [workspace.id]);

  useEffect(() => {
    setBranchesLoaded(false);
    void refresh();
  }, [refresh]);

  // Live refresh: host pushes `workspace:git-updated` after fetch / branch /
  // merge / drop / session-delete. Filter by workspace_id so other workspaces'
  // events don't trigger re-fetches in this pane.
  useEffect(() => {
    const off = ws.onMessage(msg => {
      if (msg.type === 'workspace:git-updated' && msg.workspace_id === workspace.id) {
        void refresh();
      }
    });
    return off;
  }, [ws, workspace.id, refresh]);

  // Search deep link: scroll+flash only once the row exists AND the pane is
  // actually visible. A repeat of the same tree bumps focusNonce so the
  // effect runs again. A hidden sheet (display:none / hidden) must not
  // consume the request.
  useEffect(() => {
    if (!focusTreeId || !branchesLoaded || !focusVisible) return;
    const row = paneRef.current?.querySelector(`[data-wt-id="${CSS.escape(focusTreeId)}"]`);
    if (!(row instanceof HTMLElement) || elementIsLayoutHidden(row)) return;
    row.scrollIntoView({ block: 'center' });
    row.classList.add('find-target-flash');
    const timer = window.setTimeout(() => row.classList.remove('find-target-flash'), 1600);
    return () => window.clearTimeout(timer);
  }, [focusTreeId, focusNonce, branchesLoaded, trees, focusVisible]);

  // Worktree-side info (dirty count, CLAUDE.md) lives in `trees`; key by path.
  const treesByPath = useMemo(() => {
    const m = new Map<string, WorkspaceTree>();
    for (const t of trees) m.set(t.path, t);
    return m;
  }, [trees]);

  // Main worktree first, then other worktrees, then bare branches.
  const filtered = useMemo(() => {
    return [...branches].sort((a, b) => {
      const aIsMain = a.worktreePath === workspace.path ? 0 : 1;
      const bIsMain = b.worktreePath === workspace.path ? 0 : 1;
      if (aIsMain !== bIsMain) return aIsMain - bIsMain;
      const aHasTree = a.worktreePath ? 0 : 1;
      const bHasTree = b.worktreePath ? 0 : 1;
      if (aHasTree !== bHasTree) return aHasTree - bHasTree;
      return a.name.localeCompare(b.name);
    });
  }, [branches, workspace.path]);

  function handleFetch() {
    setFetchError(null);
    setFetchRunId(dispatch('git.fetch', { workspaceId: workspace.id }).id);
  }

  // Fetch settle: on confirm, stamp the fetch time and refresh the pane (the
  // host also broadcasts workspace:git-updated); on failure, inline the
  // run's error (the definition deliberately does not toast — see
  // operations/git.ts).
  useEffect(() => {
    if (!fetchRun) return;
    if (fetchRun.phase === 'confirmed') {
      setFetchedAt((fetchRun.result as { fetchedAt?: string } | undefined)?.fetchedAt ?? new Date().toISOString());
      setFetchRunId(undefined);
      void refresh();
    } else if (fetchRun.phase === 'failed') {
      setFetchError(fetchRun.error ?? t('spaces.git.fetchFailed'));
      setFetchRunId(undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchRun?.phase]);

  const remoteHref = repo?.git.remote
    ? (repo.git.remote.startsWith('http') ? repo.git.remote : `https://${repo.git.remote}`)
    : null;

  return (
    <div ref={paneRef} className="ws-git">
      {repo?.git.pendingOp && (
        <PendingOpBanner
          op={repo.git.pendingOp}
          workspaceId={workspace.id}
          workspacePath={workspace.path}
        />
      )}
      {children}
      <Section title={t('spaces.git.remote')}>
        <Row
          className="is-line"
          label={repo?.git.remote || t('spaces.git.noRemote')}
          help={fetchedAt && `${t('spaces.git.fetched')} ${relTime(fetchedAt)}`}
          control={(
            <>
              {remoteHref && (
                <ButtonLink size="sm" variant="ghost" icon={<GitHubMark />} href={remoteHref} target="_blank" rel="noreferrer">{t('spaces.git.viewGitHub')}</ButtonLink>
              )}
              <Button size="sm" busy={fetching} disabled={!repo?.git.isRepo} onClick={handleFetch} {...tip('git fetch --prune --all')}>
                {t(fetching ? 'spaces.git.fetching' : 'spaces.git.fetch')}
              </Button>
            </>
          )}
        />
        {fetchError && <FieldError>{fetchError}</FieldError>}
      </Section>

      <Section title={t('spaces.git.branches')}>
        {filtered.map(b => (
          <BranchRow
            key={b.name}
            branch={b}
            tree={b.worktreePath ? treesByPath.get(b.worktreePath) ?? null : null}
            isMainTree={b.worktreePath === workspace.path}
            inventoryId={inventoryTreeId(
              workspace.id,
              b.worktreePath ? treesByPath.get(b.worktreePath) ?? null : null,
              b.worktreePath,
            )}
            onOpenClaudeMd={b.worktreePath === workspace.path ? onOpenClaudeMd : undefined}
            onRefresh={() => { void refresh(); onChange(); }}
          />
        ))}
        {branches.length === 0 && <EmptyLine busy={!branchesLoaded}>{t(branchesLoaded ? 'spaces.git.noLocalBranches' : 'spaces.git.loadingBranches')}</EmptyLine>}
      </Section>
    </div>
  );
}

function PendingOpBanner({
  op,
  workspaceId,
  workspacePath,
}: {
  op: PendingGitOp;
  workspaceId: string;
  workspacePath: string;
}) {
  const dispatch = useOperationDispatch();
  // Busy = the in-flight git.abortPendingOp run (Phase 3b); the tracked run
  // id surfaces the failure inline.
  const busy = useOperationPending(gitAbortEntityKey(workspaceId), 'git.abortPendingOp');
  const [abortRunId, setAbortRunId] = useState<string>();
  const abortRun = useOperationRun(abortRunId);
  const [error, setError] = useState<string | null>(null);
  const verb: Record<PendingGitOp['kind'], string> = {
    'merge': 'Merge',
    'rebase': 'Rebase',
    'cherry-pick': 'Cherry-pick',
    'revert': 'Revert',
  };
  const opName = verb[op.kind];

  useEffect(() => {
    if (abortRun?.phase !== 'failed') return;
    setError(abortRun.error ?? 'Abort failed');
    setAbortRunId(undefined);
  }, [abortRun?.phase, abortRun?.error]);

  async function handleAbort() {
    if (!(await confirm({
      message: `Run "git ${op.kind} --abort" in ${workspacePath}?\nThis discards conflict resolution work in progress and rewinds the index.`,
      danger: true,
      losesText: true,
    }))) return;
    setError(null);
    setAbortRunId(dispatch('git.abortPendingOp', { workspaceId }).id);
    // Host broadcasts workspace:git-updated → GitPane refreshes; banner
    // disappears once `repo.git.pendingOp` flips to null.
  }

  return (
    <Alert tone="warning" role="alert" title={<>{opName} in progress</>} action={(
      <Button size="sm" onClick={() => void handleAbort()} disabled={busy} {...tip(`git ${op.kind} --abort`)}>
        {busy ? 'Aborting…' : `Abort ${op.kind}`}
      </Button>
    )}>
      The workspace tree is in the middle of a <span className="mono">git {op.kind}</span> that
      hit conflicts. Resolve the conflicts in your editor and commit, or abort to rewind.
      {' '}New Gian sessions on this workspace will see the half-merged state.
      {error && <FieldError>{error}</FieldError>}
    </Alert>
  );
}

function BranchRow({ branch, tree, isMainTree, inventoryId, onOpenClaudeMd, onRefresh }: {
  branch: LocalBranch;
  tree: WorkspaceTree | null;
  isMainTree: boolean;
  /** Working-tree inventory id (ws:/wt:/ext:) — search deep-link anchor. */
  inventoryId?: string | null;
  onOpenClaudeMd?: () => void;
  onRefresh: () => void;
}) {
  const t = useT();
  const onWorktree = !!branch.worktreePath;
  const modified = tree?.modifiedCount ?? 0;
  // Where it is checked out: the session or the folder that has it.
  const where = tree?.label && tree.label !== branch.name ? tree.label : branch.worktreePath;
  return (
    <Row
      className="is-line"
      inline
      data-wt-id={inventoryId ?? undefined}
      leading={<GitBranch aria-hidden />}
      label={<>{branch.name}{onWorktree && <> <Chip>{t(isMainTree ? 'spaces.git.mainTree' : 'spaces.git.worktree')}</Chip></>}</>}
      help={where && <span {...tipIfCut(branch.worktreePath ?? where)}>{where}</span>}
      control={(
        <>
          {onWorktree
            ? <Status state={tree?.isDirty ? 'changed' : 'off'}>{tree?.isDirty ? `${modified} ${t('spaces.git.changed')}` : t('spaces.git.clean')}</Status>
            : branch.lastCommit?.age && <span className="ui-row-help">{branch.lastCommit.age}</span>}
          <BranchRowKebab
            branch={branch}
            tree={tree}
            isMainTree={isMainTree}
            onOpenClaudeMd={onOpenClaudeMd}
            onRefresh={onRefresh}
          />
        </>
      )}
    />
  );
}

function BranchRowKebab({
  branch,
  tree,
  isMainTree,
  onOpenClaudeMd,
  onRefresh,
}: {
  branch: LocalBranch;
  tree: WorkspaceTree | null;
  isMainTree: boolean;
  onOpenClaudeMd?: () => void;
  onRefresh: () => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  // Phase 3b: every action dispatches an operation. The tracked run drives
  // the item busy labels and the settle behavior (refresh on
  // confirm). Busy is derived from the run, not a local flag.
  const [action, setAction] = useState<{ runId: string; kind: 'reveal' | 'merge' | 'drop' | 'delete' } | null>(null);
  const actionRun = useOperationRun(action?.runId);
  const busy = actionRun?.phase === 'pending' || actionRun?.phase === 'optimistic' ? (action?.kind ?? null) : null;
  useEffect(() => {
    if (!action || !actionRun) return;
    if (actionRun.phase === 'confirmed') {
      setAction(null);
      onRefresh();
      return;
    }
    if (actionRun.phase === 'failed') {
      // merge/drop failures toast from their definitions (operations/session.ts)
      // and a reveal failure toasts from files.openExternal — only the
      // session.delete failure (WS, no definition toast) is told here.
      if (action.kind === 'delete') toast({ kind: 'error', message: actionRun.error ?? t('spaces.git.deleteFailed') });
      setAction(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actionRun?.phase]);

  function dispatchAction(kind: 'reveal' | 'merge' | 'drop' | 'delete', name: OperationName, input: unknown): void {
    setAction({ runId: dispatch(name, input).id, kind });
  }

  function handleReveal() {
    if (!tree) return;
    dispatchAction('reveal', 'files.openExternal', {
      workingTreeId: tree.id,
      path: '',
      target: { kind: 'reveal' },
    });
  }

  async function handleMerge() {
    if (!branch.session) return;
    const sid = branch.session.id;
    if (!(await confirm({
      message: `${t('spaces.git.confirmMerge')} "${branch.name}"?\n${t('spaces.git.confirmMergeHelp')}`,
      confirmLabel: t('spaces.git.confirmMerge'),
    }))) return;
    dispatchAction('merge', 'session.merge', { sessionId: sid });
  }

  async function handleDrop() {
    if (!branch.session) return;
    const sid = branch.session.id;
    if (!(await confirm({
      message: `${t('spaces.git.confirmDiscard')} "${branch.name}"?\n${t('spaces.git.confirmDiscardHelp')}`,
      danger: true,
      confirmLabel: t('spaces.git.confirmDiscard'),
    }))) return;
    dispatchAction('drop', 'session.drop', { sessionId: sid });
  }

  async function handleDelete() {
    if (!branch.session) return;
    const sid = branch.session.id;
    const label = branch.name;
    if (!(await confirm({
      message: `${t('spaces.git.confirmDelete')} "${label}"?\n${t('spaces.git.confirmDeleteHelp')} (${sid.slice(0, 8)}…)`,
      danger: true,
      confirmLabel: t('spaces.git.confirmDelete'),
    }))) return;
    // Phase 3b dedupe (inventory §4.1): the pre-migration inline DELETE fetch
    // duplicated the session-delete transport — this pane renders inside the
    // App's operation providers, so it dispatches the same WS-backed
    // session.delete operation as every other delete entry point.
    dispatchAction('delete', 'session.delete', { sessionId: sid });
  }

  // A branch that is checked out nowhere has nothing to do with it here.
  const none = !tree && !(isMainTree && onOpenClaudeMd) && !branch.session;
  const { button, menu } = useMenuButton(() => [
    ...(tree ? [{ id: 'reveal', label: t(busy === 'reveal' ? 'spaces.git.opening' : 'spaces.git.openInFinder'), disabled: busy !== null, onSelect: handleReveal }] : []),
    ...(isMainTree && onOpenClaudeMd ? [{ id: 'claude-md', label: t('spaces.git.editClaudeMd'), onSelect: onOpenClaudeMd }] : []),
    ...(branch.session ? [
      { kind: 'separator' as const, id: 'sep-branch' },
      { id: 'merge', label: t(busy === 'merge' ? 'spaces.git.merging' : 'spaces.git.mergeToBase'), tip: 'git checkout base && git merge --no-ff', disabled: busy !== null, onSelect: () => { void handleMerge(); } },
      { id: 'discard', label: t(busy === 'drop' ? 'spaces.git.discarding' : 'spaces.git.discardWorktree'), tip: t('spaces.git.discardWorktreeTitle'), disabled: busy !== null, onSelect: () => { void handleDrop(); } },
      { kind: 'separator' as const, id: 'sep-delete' },
      { id: 'delete', label: t(busy === 'delete' ? 'common.deleting' : 'spaces.git.deleteWorktreeSession'), tip: t('spaces.git.deleteWorktreeTitle'), danger: true, disabled: busy !== null, onSelect: () => { void handleDelete(); } },
    ] : []),
  ], { label: t('spaces.git.moreActions'), align: 'end' });

  return none ? null : (
    <>
      <IconButton size="sm" icon={<EllipsisVertical />} label={t('spaces.git.moreActions')} {...button} />
      {menu}
    </>
  );
}
