import { useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { loadTree, loadCommits, loadAllFiles } from '../api.js';
import type { TreeEntry, ChangedEntry, BranchCommit, WorkingTree, ChangeScope } from '../api.js';
import {
  ensureChangesDiffLoaded,
  refreshChangesDiff,
  requestChangesDiffAnchor,
  saveChangesInspectorScroll,
  setChangesDiffBase,
  setChangesDiffCommit,
  setChangesDiffScope,
  setChangesDiffSession,
  toggleChangesFolder,
  useChangesDiffState,
} from '../controllers/use-changes-diff.js';
import { attachChangesDiffContext } from '../controllers/changes-diff-context.js';
import {
  filesInspectorOwnerKey,
  refreshFilesInspector,
  saveFilesInspectorScroll,
  setFilesInspectorQuery,
  toggleFilesFolder,
  useFilesInspectorState,
} from '../controllers/use-files-inspector.js';
import { gitIndexEntityKey } from '../operations/git.js';
import { fileIcoKind } from '../editor/file-kind.js';
import { useOperationDispatch, useOperationRun, usePendingOperations } from '../operations/use-operations.js';
import { useT } from '../i18n/index.js';
import { DocIcon } from '../workbench/doc-icon.js';
import { OPENS } from '../workbench/open-gesture.js';
import { Button, EmptyLine, EmptyState, IconButton, SearchInput, tip, tipIfCut, useMenuButton, type MenuEntry } from '../ui/index.js';
import { changeMark, FileMark, FilePath, LineCounts } from './DocParts.js';

// App.tsx routes the 'workspaces' / 'settings' inspector kinds to dedicated
// components; the generic Inspector below only handles the working-tree-scoped
// 'files' / 'changes' tabs.
export type InspectorTab = 'files' | 'changes';

/** A row of the tree starts a level further in for each folder around it. */
const indent = (depth: number) => ({ paddingLeft: 4 + depth * 16 });

interface Props {
  tab: InspectorTab;
  workingTreeId: string | null;
  /** Used to resolve the root folder's display name (basename of the
   *  working tree's path). Without this the root would have to fall back
   *  to its UUID, which reads as noise. */
  workingTrees: WorkingTree[];
  /** Files tab: open file source in Sheet. permanent=true for double-click. */
  onOpenFile: (path: string, permanent: boolean) => void;
  /** Active session — forwarded to the host on the Last-turn scope, whose
   *  `ws:`/`ext:` trees don't carry a session of their own. */
  activeSessionId?: string | null;
  /** True when an active session is bound to this working tree, so git-action
   *  prompts can be dropped into its composer. False → footer buttons disabled. */
  canCommit: boolean;
  /** Drop a prompt into the active session's composer (NOT auto-sent — the user
   *  reviews/edits before sending). Used by Commit / Push / Create PR. */
  onComposePrompt: (text: string) => void;
  /** Changes tab: open the Changes diff viewer in Panel 2 › Preview when a file leaf is clicked. */
  onOpenChangesDiff?: (path: string) => void;
}

export function Inspector({ tab, workingTreeId, workingTrees, onOpenFile, activeSessionId, canCommit, onComposePrompt, onOpenChangesDiff }: Props) {
  if (tab === 'files') {
    return (
      <FilesInspector
        workingTreeId={workingTreeId}
        activeSessionId={activeSessionId}
        workingTrees={workingTrees}
        onOpenFile={onOpenFile}
      />
    );
  }
  return <ChangesInspector workingTreeId={workingTreeId} activeSessionId={activeSessionId} canCommit={canCommit} onComposePrompt={onComposePrompt} onOpenChangesDiff={onOpenChangesDiff} />;
}

// ─── Files Inspector ────────────────────────────────────────────────────────
function FilesInspector({
  workingTreeId,
  activeSessionId,
  workingTrees,
  onOpenFile,
}: {
  workingTreeId: string | null;
  activeSessionId?: string | null;
  workingTrees: WorkingTree[];
  onOpenFile: (p: string, perm: boolean) => void;
}) {
  const t = useT();
  const ownerKey = filesInspectorOwnerKey(activeSessionId, workingTreeId)
    ?? (workingTreeId ? JSON.stringify([null, workingTreeId]) : null);
  const viewState = useFilesInspectorState(ownerKey);
  const { query, reloadRevision } = viewState;
  // Whole-tree file index, fetched lazily the first time the user searches.
  // null = not loaded yet; [] = loaded-and-empty.
  const [allFiles, setAllFiles] = useState<string[] | null>(null);
  const [loadingAll, setLoadingAll] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const wt = workingTreeId ? workingTrees.find(w => w.id === workingTreeId) : null;
  const rootName = wt ? (wt.path.split('/').pop() || wt.path) : 'Root';
  const q = query.trim().toLowerCase();

  // Invalidate the cached index when the working tree changes or the user
  // hits refresh — the previous tree's paths no longer apply.
  useEffect(() => { setAllFiles(null); }, [workingTreeId, reloadRevision]);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = viewState.scrollTop;
  }, [ownerKey]);

  // Fetch the recursive index on first search for the current tree.
  useEffect(() => {
    if (!q || !workingTreeId || allFiles !== null) return;
    let cancelled = false;
    setLoadingAll(true);
    void loadAllFiles(workingTreeId).then(list => {
      if (cancelled) return;
      setAllFiles(list);
      setLoadingAll(false);
    });
    return () => { cancelled = true; };
  }, [q, workingTreeId, allFiles]);

  const matches = q && allFiles
    ? allFiles.filter(p => p.toLowerCase().includes(q)).slice(0, 500)
    : [];

  return (
    <aside className="inspector">
      <div className="insp-tools">
        <SearchInput size="sm" className="insp-search" value={query} placeholder={t('inspector.files.search')}
                     onValueChange={value => { if (ownerKey) setFilesInspectorQuery(ownerKey, value); }} />
        <IconButton size="composer" icon={<RefreshCw />} label={t('common.refresh')}
                    onClick={() => { if (ownerKey) refreshFilesInspector(ownerKey); }} />
      </div>
      <div className="insp-scroll" ref={scrollRef} data-files-root={wt?.path}
           onScroll={e => { if (ownerKey) saveFilesInspectorScroll(ownerKey, e.currentTarget.scrollTop); }}>
        {!workingTreeId ? (
          <EmptyLine>{t('history.noTree')}</EmptyLine>
        ) : q ? (
          <div className="tree">
            {loadingAll && allFiles === null ? (
              <EmptyLine busy>{t('inspector.files.searching')}</EmptyLine>
            ) : matches.length === 0 ? (
              <EmptyLine>{t('inspector.files.noMatch')}</EmptyLine>
            ) : (
              matches.map(p => <SearchHit key={p} path={p} onOpenFile={onOpenFile} />)
            )}
          </div>
        ) : (
          <div className="tree">
            <TreeFolder
              // Key on the working tree (not just reloadKey) so switching
              // workspace remounts the whole tree — otherwise the root folder
              // keeps the previous tree's cached `entries` and never reloads.
              key={`${ownerKey}:${reloadRevision}`}
              ownerKey={ownerKey!}
              workingTreeId={workingTreeId}
              relPath=""
              name={rootName}
              depth={0}
              openInitial
              onOpenFile={onOpenFile}
            />
          </div>
        )}
      </div>
    </aside>
  );
}

// Flat search result: the file's name after its folder.
function SearchHit({ path, onOpenFile }: { path: string; onOpenFile: (p: string, perm: boolean) => void }) {
  return (
    <button type="button" className="tree-item" data-file-path={path} {...OPENS} onClick={() => onOpenFile(path, false)} onDoubleClick={() => onOpenFile(path, true)}>
      <DocIcon kind={fileIcoKind(path)} />
      <FilePath path={path} />
    </button>
  );
}

function TreeFolder({
  ownerKey,
  workingTreeId,
  relPath,
  name,
  depth,
  openInitial = false,
  onOpenFile,
}: {
  ownerKey: string;
  workingTreeId: string;
  relPath: string;
  name: string;
  depth: number;
  openInitial?: boolean;
  onOpenFile: (path: string, permanent: boolean) => void;
}) {
  const t = useT();
  const viewState = useFilesInspectorState(ownerKey);
  const open = viewState.folderOpen[relPath] ?? openInitial;
  const [entries, setEntries] = useState<TreeEntry[] | null>(null);

  useEffect(() => {
    if (!open || entries !== null) return;
    let cancelled = false;
    void loadTree(workingTreeId, relPath).then(list => {
      if (!cancelled) {
        const sorted = list.slice().sort((a, b) => {
          if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        setEntries(sorted);
      }
    });
    return () => { cancelled = true; };
  }, [open, entries, workingTreeId, relPath]);

  return (
    <>
      <button type="button" className="tree-item folder" aria-expanded={open} style={indent(depth)}
              onClick={() => toggleFilesFolder(ownerKey, relPath, openInitial)}>
        <ChevronRight className="tree-caret" aria-hidden />
        <span className="tree-name">{name}</span>
      </button>
      {/* Row-level loader while loadTree is in flight (proposal §4.5) — the
          expand must not wait silently. */}
      {open && entries === null && <EmptyLine busy>{t('inspector.files.loading')}</EmptyLine>}
      {open && entries && (
        <>
          {entries.map(e => e.type === 'dir' ? (
            <TreeFolder
              key={e.path}
              ownerKey={ownerKey}
              workingTreeId={workingTreeId}
              relPath={e.path}
              name={e.name}
              depth={depth + 1}
              onOpenFile={onOpenFile}
            />
          ) : (
            <TreeFile
              key={e.path}
              name={e.name}
              path={e.path}
              depth={depth + 1}
              onOpenFile={onOpenFile}
            />
          ))}
        </>
      )}
    </>
  );
}

function TreeFile({
  name,
  path,
  depth,
  onOpenFile,
}: {
  name: string;
  path: string;
  depth: number;
  onOpenFile: (p: string, perm: boolean) => void;
}) {
  return (
    <button type="button" className="tree-item"
         data-file-path={path}
         style={indent(depth + 1)}
         {...OPENS}
         onClick={() => onOpenFile(path, false)}
         onDoubleClick={() => onOpenFile(path, true)}
         {...tip(path)}>
      <DocIcon kind={fileIcoKind(name)} />
      <span className="tree-name">{name}</span>
    </button>
  );
}

// ─── Changes Inspector ──────────────────────────────────────────────────────
// Click a changed file → panel 2's singleton Changes multi-diff view jumps to
// that file's block (expand + scroll). All scope/list state lives in the
// use-changes-diff store (keyed by working tree); this component is a view
// over it. The changed files are presented as a collapsible file tree (built
// client-side from the flat /changed list), reusing the FILES tree chrome.

interface ChangeNode {
  /** Path segment (folder or file basename). */
  name: string;
  /** Full relative path up to and including this node. */
  path: string;
  /** Set only on file leaves. */
  entry?: ChangedEntry;
  children: ChangeNode[];
}

/** Build a nested folder/file tree from the flat changed-file list. */
function buildChangeTree(entries: ChangedEntry[]): ChangeNode {
  const root: ChangeNode = { name: '', path: '', children: [] };
  for (const e of entries) {
    const parts = e.path.split('/');
    let node = root;
    let acc = '';
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i]!;
      acc = acc ? `${acc}/${seg}` : seg;
      let child = node.children.find(c => c.name === seg);
      if (!child) {
        child = { name: seg, path: acc, children: [] };
        node.children.push(child);
      }
      if (i === parts.length - 1) child.entry = e;
      node = child;
    }
  }
  sortChangeNodes(root.children);
  return root;
}

/** Folders (no entry) first, then files; each group alphabetical. Recurses. */
function sortChangeNodes(nodes: ChangeNode[]): void {
  nodes.sort((a, b) => {
    const af = a.entry ? 1 : 0;
    const bf = b.entry ? 1 : 0;
    if (af !== bf) return af - bf;
    return a.name.localeCompare(b.name);
  });
  for (const n of nodes) if (!n.entry) sortChangeNodes(n.children);
}

interface ChangeTreeProps {
  workingTreeId: string;
  ownerSessionId?: string | null;
  folderOpen: Readonly<Record<string, boolean>>;
  scope: ChangeScope;
  busyPath: string | null;
  /** Jump panel 2's Changes multi-diff view to this file's diff block. */
  onReveal: (path: string) => void;
  onToggleStage: (e: ReactMouseEvent, c: ChangedEntry) => void;
  t: (key: string) => string;
}

function ChangeTreeNode({ node, depth, ctx }: { node: ChangeNode; depth: number; ctx: ChangeTreeProps }) {
  if (node.entry) return <ChangeLeaf entry={node.entry} name={node.name} depth={depth} ctx={ctx} />;
  return <ChangeFolder node={node} depth={depth} ctx={ctx} />;
}

function ChangeFolder({ node, depth, ctx }: { node: ChangeNode; depth: number; ctx: ChangeTreeProps }) {
  const open = ctx.folderOpen[node.path] ?? true;
  return (
    <>
      <button
        type="button"
        className="tree-item folder"
        aria-expanded={open}
        style={indent(depth)}
        onClick={() => toggleChangesFolder(ctx.workingTreeId, node.path, ctx.ownerSessionId)}
        {...tip(node.path)}
      >
        <ChevronRight className="tree-caret" aria-hidden />
        <span className="tree-name">{node.name}</span>
      </button>
      {open && node.children.map(ch => (
        <ChangeTreeNode key={ch.path} node={ch} depth={depth + 1} ctx={ctx} />
      ))}
    </>
  );
}

function ChangeLeaf({ entry, name, depth, ctx }: { entry: ChangedEntry; name: string; depth: number; ctx: ChangeTreeProps }) {
  return (
    <div className={`tree-line${entry.staged ? ' staged' : ''}`}>
      <button type="button" className="tree-item changes-leaf" style={indent(depth + 1)} {...tip(entry.path)} onClick={() => ctx.onReveal(entry.path)}>
        <FileMark kind={changeMark(entry.kind)} />
        <span className="tree-name">{name}</span>
        <LineCounts added={entry.added} removed={entry.removed} />
      </button>
      {/* Stage/unstage only applies to the working-tree scopes — committed
          (commit/branch) and last-turn diffs have no staging concept. */}
      {(ctx.scope === 'unstaged' || ctx.scope === 'staged') && (
        <Button
          size="sm"
          className="changes-stage"
          disabled={ctx.workingTreeId.startsWith('remote:') || ctx.busyPath === entry.path}
          {...tip(ctx.workingTreeId.startsWith('remote:') ? ctx.t('remote.gitReadOnly') : undefined)}
          onClick={e => ctx.onToggleStage(e, entry)}
        >
          {entry.staged ? ctx.t('changes.unstage') : ctx.t('changes.stage')}
        </Button>
      )}
    </div>
  );
}

// The diff-source scopes offered in the Changes picker, in the user's order:
// Last Turn pinned first, then the working-tree slices (All changes / Added /
// Unadded), then the history scopes (Committed, Branch). The menu is FLAT —
// commit/base picking happens on a second row under the header (Codex's
// two-row Review UI), not in a nested submenu.
const SCOPE_OPTIONS: ReadonlyArray<{ value: ChangeScope; key: string }> = [
  { value: 'lastturn', key: 'changes.scope.lastTurn' },
  { value: 'all', key: 'changes.scope.uncommitted' },
  { value: 'staged', key: 'changes.scope.staged' },
  { value: 'unstaged', key: 'changes.scope.unstaged' },
  { value: 'commit', key: 'changes.scope.commit' },
  { value: 'branch', key: 'changes.scope.branch' },
];
// Scope groups separated by a hairline in the menu: Last Turn | working-tree
// slices | history scopes.
const SCOPE_SEP_BEFORE: ReadonlySet<ChangeScope> = new Set(['all', 'commit']);

function ChangesInspector({
  workingTreeId,
  activeSessionId,
  canCommit,
  onComposePrompt,
  onOpenChangesDiff,
}: {
  workingTreeId: string | null;
  activeSessionId?: string | null;
  canCommit: boolean;
  onComposePrompt: (text: string) => void;
  onOpenChangesDiff?: (path: string) => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  // Scope, pinned commit/base, last-turn target and the changed-file list all
  // live in the use-changes-diff store (keyed by Session + working tree) —
  // shared with panel 2's multi-diff view and surviving inspector unmounts.
  const diffState = useChangesDiffState(workingTreeId, activeSessionId);
  const { scope, commitSha, baseBranch, branchList: branches } = diffState;
  const changes = diffState.files;
  // Stage/unstage busy state is derived from the in-flight git.stage /
  // git.unstage runs (Phase 3b — the runs replaced the local busyPath flag);
  // the tracked run reloads the changed list once the index write confirms.
  const [stageRunId, setStageRunId] = useState<string>();
  const stageRun = useOperationRun(stageRunId);
  const pendingRuns = usePendingOperations();
  // `git:<wt>:` — the entity-key prefix for this tree's stage/unstage runs
  // (see gitIndexEntityKey in operations/git.ts).
  const indexPrefix = workingTreeId ? gitIndexEntityKey(workingTreeId, '') : null;
  const busyRun = pendingRuns.find(run =>
    (run.name === 'git.stage' || run.name === 'git.unstage')
    && (indexPrefix ? run.entityKey.startsWith(indexPrefix) : false));
  const busyPath = busyRun && indexPrefix
    ? busyRun.entityKey.slice(indexPrefix.length)
    : null;
  // Second-row pickers (Codex's two-row Review UI — no nested dropdowns): the
  // Committed row pins a commit (null = HEAD's delta), the Branch row pins a
  // compare base (null = repository remote default). Commit choices are local
  // picker data; branch choices and pinned values live in the shared store.
  const [commits, setCommits] = useState<BranchCommit[]>([]);
  const [commitsLoaded, setCommitsLoaded] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Forward the active session — the Last-turn scope's fallback for trees
  // that carry no session of their own. Declared BEFORE the ensure effect so
  // the first list load already carries it (store updates are synchronous).
  useEffect(() => {
    if (workingTreeId) {
      setChangesDiffSession(
        workingTreeId,
        activeSessionId ?? null,
        activeSessionId,
      );
    }
  }, [workingTreeId, activeSessionId]);

  useEffect(() => {
    if (workingTreeId) ensureChangesDiffLoaded(workingTreeId, activeSessionId);
  }, [workingTreeId, activeSessionId]);

  useEffect(() => {
    setCommits([]);
    setCommitsLoaded(false);
  }, [workingTreeId, activeSessionId]);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = diffState.inspectorScrollTop;
  }, [workingTreeId, activeSessionId]);

  useEffect(() => {
    if (scope !== 'commit' || !workingTreeId || commitsLoaded) return;
    let cancelled = false;
    void loadCommits(workingTreeId).then(list => {
      if (cancelled) return;
      setCommits(list);
      setCommitsLoaded(true);
    });
    return () => { cancelled = true; };
  }, [scope, workingTreeId, commitsLoaded]);

  function pickScope(next: ChangeScope) {
    if (!workingTreeId) return;
    setChangesDiffScope(workingTreeId, next, activeSessionId);
  }

  function pickBase(branch: string | null) {
    if (!workingTreeId) return;
    setChangesDiffBase(workingTreeId, branch, activeSessionId);
  }

  const tree = buildChangeTree(changes);
  const defaultBaseSelected = baseBranch === null || baseBranch === branches?.base;

  // Stage/unstage settle: the confirmed index write reloads the changed-file
  // list (the pre-migration await-then-reload); failures toast from the
  // definition (operations/git.ts) and just clear the tracked run here.
  useEffect(() => {
    if (!stageRun) return;
    if (stageRun.phase === 'confirmed') {
      setStageRunId(undefined);
      if (workingTreeId) refreshChangesDiff(workingTreeId, activeSessionId);
    } else if (stageRun.phase === 'failed' || stageRun.phase === 'timed-out') {
      setStageRunId(undefined);
    }
  }, [stageRun?.phase]);

  function toggleStage(e: ReactMouseEvent, c: ChangedEntry) {
    e.stopPropagation();
    if (!workingTreeId || workingTreeId.startsWith('remote:')) return;
    setStageRunId(dispatch(c.staged ? 'git.unstage' : 'git.stage', {
      workingTreeId,
      path: c.path,
    }).id);
  }

  // Compose a git-action prompt and drop it into the active session composer.
  // Never auto-sent — the selected executor runs git once the user
  // reviews and sends. Keeps Gian's Changes panel free of any git write path.
  function fire(promptKey: string) {
    onComposePrompt(t(promptKey));
  }

  const scopes = useMenuButton(() => SCOPE_OPTIONS.flatMap((option): MenuEntry[] => [
    ...(SCOPE_SEP_BEFORE.has(option.value) ? [{ kind: 'separator' as const, id: `sep-${option.value}` }] : []),
    { id: option.value, label: t(option.key), radio: true, checked: scope === option.value, onSelect: () => pickScope(option.value) },
  ]), { label: t('changes.scope.title'), align: 'end' });
  const pickCommit = (sha: string | null) => { if (workingTreeId) setChangesDiffCommit(workingTreeId, sha, activeSessionId); };
  const bases = useMenuButton(() => (scope === 'branch' ? [
    { id: 'default', label: branches?.base ?? '…', radio: true, checked: defaultBaseSelected, onSelect: () => pickBase(null) },
    ...(branches?.branches ?? []).filter(branch => branch !== branches?.base).map(branch => ({
      id: `branch-${branch}`, label: branch, radio: true, checked: (baseBranch ?? branches?.base) === branch, onSelect: () => pickBase(branch),
    })),
  ] : [
    { id: 'latest', label: t('changes.scope.latestCommit'), radio: true, checked: commitSha === null, onSelect: () => pickCommit(null) },
    ...(commitsLoaded && commits.length === 0 ? [{ kind: 'note' as const, id: 'none', label: t('changes.scope.noCommits') }] : []),
    ...commits.map(commit => ({
      id: commit.sha, label: commit.subject, hint: commit.rel, tip: `${commit.subject}\n${commit.sha}`, words: commit.sha,
      radio: true, checked: commitSha === commit.sha, onSelect: () => pickCommit(commit.sha),
    })),
  ]), {
    label: t(scope === 'branch' ? 'changes.scope.branch' : 'changes.scope.commit'),
    align: 'end',
    filter: { placeholder: t(scope === 'branch' ? 'changes.scope.searchBranches' : 'changes.scope.searchCommits'), empty: t('menu.none') },
  });
  const commit = useMenuButton(() => [
    { id: 'commit', label: t('changes.commit'), onSelect: () => fire('changes.prompt.commit') },
    { id: 'commit-push', label: t('changes.commitAndPush'), onSelect: () => fire('changes.prompt.commitAndPush') },
  ], { label: t('changes.commitOrPush'), side: 'above' });

  // Attach the current scope's diff as a pastedText context chip in the
  // active session's composer (never auto-sent). Loads any per-file patches
  // the lazy panel-2 view hasn't fetched yet.
  const [attaching, setAttaching] = useState(false);
  async function attachDiff() {
    if (!workingTreeId || !activeSessionId) return;
    setAttaching(true);
    try {
      await attachChangesDiffContext(workingTreeId, activeSessionId);
    } finally {
      setAttaching(false);
    }
  }

  return (
    <aside className="inspector">
      {/* What is compared; for a branch or a commit, with which one. */}
      <div className="insp-tools">
        <Button variant="ghost" size="sm" className="insp-pick" data-testid="changes-scope" {...tip(t('changes.scope.title'))} {...scopes.button}>
          {t(SCOPE_OPTIONS.find(o => o.value === scope)?.key ?? 'changes.scope.branch')}
          <ChevronDown aria-hidden />
        </Button>
        {scopes.menu}
        <span className="tool-gap" />
        {scope === 'branch' && <><span className="insp-from">{branches?.head ?? '…'}</span><span aria-hidden>→</span></>}
        {(scope === 'branch' || scope === 'commit') && (
          <Button variant="ghost" size="sm" className="insp-pick" data-testid="changes-base" {...tipIfCut()} {...bases.button}>
            <span className="insp-pick-text">
              {scope === 'branch'
                ? (baseBranch ?? branches?.base ?? '…')
                : (commitSha
                    ? `${commitSha.slice(0, 7)} ${commits.find(cm => cm.sha === commitSha)?.subject ?? ''}`.trim()
                    : t('changes.scope.latestCommit'))}
            </span>
            <ChevronDown aria-hidden />
          </Button>
        )}
        {bases.menu}
      </div>
      <div className="insp-scroll" ref={scrollRef}
           onScroll={e => {
             if (workingTreeId) saveChangesInspectorScroll(
               workingTreeId,
               e.currentTarget.scrollTop,
               activeSessionId,
             );
           }}>
        {diffState.status === 'error' ? (
          <EmptyState kind="unavailable" title={t('changes.diff.loadFailed')}
                      action={<Button onClick={() => { if (workingTreeId) refreshChangesDiff(workingTreeId, activeSessionId); }}>{t('common.retry')}</Button>} />
        ) : changes.length === 0 ? (
          <EmptyLine>{t('changes.empty')}</EmptyLine>
        ) : (
          <div className="tree">
            {tree.children.map(node => (
              <ChangeTreeNode
                key={node.path}
                node={node}
                depth={0}
                ctx={{
                  workingTreeId: workingTreeId!,
                  ownerSessionId: activeSessionId,
                  folderOpen: diffState.folderOpen,
                  scope,
                  busyPath,
                  onReveal: path => {
                    if (workingTreeId) requestChangesDiffAnchor(workingTreeId, path, activeSessionId);
                    onOpenChangesDiff?.(path);
                  },
                  onToggleStage: (e, c) => { void toggleStage(e, c); },
                  t,
                }}
              />
            ))}
          </div>
        )}
      </div>
      <div className="changes-foot">
        <div className="changes-actions">
          <Button size="sm" variant="primary" disabled={!canCommit} {...tip(canCommit ? undefined : t('changes.needSession'))} {...commit.button}>
            {t('changes.commitOrPush')}
            <ChevronDown aria-hidden />
          </Button>
          {commit.menu}
          <Button size="sm"
            disabled={!canCommit || attaching || changes.length === 0}
            {...tip(canCommit ? t('changes.attachDiffTitle') : t('changes.needSession'))}
            onClick={() => { void attachDiff(); }}>
            {t('changes.attachDiff')}
          </Button>
          <Button size="sm" disabled={!canCommit} {...tip(canCommit ? undefined : t('changes.needSession'))} onClick={() => fire('changes.prompt.createPr')}>
            {t('changes.createPr')}
          </Button>
        </div>
      </div>
    </aside>
  );
}
