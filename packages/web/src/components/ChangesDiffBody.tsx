/**
 * Diffs rail — panel 2: the singleton multi-file diff view (Sheet 'changes'
 * tab body). Same UX shape as HistoryCommitBody: every file of the current
 * scope is a collapsible diff block, patches load LAZILY per file
 * (IntersectionObserver), per-block error + retry, binary/truncation notes.
 *
 * - The scope itself lives in controllers/use-changes-diff.ts (owned by the
 *   panel-3 Changes inspector); this body is a read view over that store —
 *   switch the scope in the inspector and this view follows.
 * - The diffs group stays mounted in its slot, so loaded patches and scroll
 *   survive rail switches.
 * - An inspector row click lands here as a store anchor request: expand the
 *   file's block and scroll it into view (again once its patch settles).
 * - stacked⇄side-by-side and word-wrap share their persisted preference with
 *   the History commit body.
 * - the stats/actions header stays pinned; previous/next follows the file
 *   nearest that header while the body scrolls.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronsDownUp, ChevronsUpDown, FileIcon, GitCompare, TriangleAlert } from 'lucide-react';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import type { ChangedEntry } from '../api.js';
import { useT } from '../i18n/index.js';
import {
  consumeChangesDiffAnchor,
  ensureChangesDiffLoaded,
  ensureChangesDiffPatch,
  refreshChangesDiff,
  retryChangesDiffPatch,
  saveChangesBodyScroll,
  setAllChangesDiffCollapsed,
  toggleChangesDiffCollapsed,
  useChangesDiffState,
  type ChangesDiffAnchor,
  type ChangesDiffPatch,
} from '../controllers/use-changes-diff.js';
import { useReviewFileNavigation } from '../controllers/use-review-file-navigation.js';
import {
  DiffViewControls,
  FileNavigationControls,
  useDiffViewPreferences,
} from './DiffViewControls.js';
import { DiffBody } from './Sheet.js';
import { matchChangedFilePath } from '../presentation/turn-diff.js';

/** Status badge for one changed file — letter + color double-code the kind
 *  (never color alone). ChangedEntry kinds map onto the history badge set. */
function statusBadge(file: ChangedEntry): { cls: string; txt: string } {
  switch (file.kind) {
    case 'create': return { cls: 'add', txt: 'A' };
    case 'delete': return { cls: 'del', txt: 'D' };
    case 'rename': return { cls: 'ren', txt: 'R' };
    default: return { cls: 'mod', txt: 'M' };
  }
}

/** The changed-file list carries no binary flag (unlike the history read
 *  model), so binary is detected from the loaded patch text itself. */
function isBinaryPatch(diff: string): boolean {
  return /^Binary files .* differ$/m.test(diff) || /^GIT binary patch$/m.test(diff);
}

const IDLE_PATCH: ChangesDiffPatch = { status: 'idle', diff: null, truncated: false };

function ChangesFileDiffBlock({
  workingTreeId,
  ownerSessionId,
  file,
  patch,
  split,
  wrap,
  collapsed,
  onToggle,
}: {
  workingTreeId: string;
  ownerSessionId: string | null;
  file: ChangedEntry;
  patch: ChangesDiffPatch | undefined;
  split: boolean;
  wrap: boolean;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const t = useT();
  const anchorRef = useRef<HTMLDivElement>(null);
  const state = patch ?? IDLE_PATCH;

  /* Viewport trigger: load when the placeholder scrolls near the visible
   *  area. The store dedupes in-flight/loaded requests, so a re-fired
   *  observer or a re-expand is safe. */
  useEffect(() => {
    if (collapsed || state.status !== 'idle') return;
    const el = anchorRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      ensureChangesDiffPatch(workingTreeId, file.path, ownerSessionId);
      return;
    }
    const io = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) {
        io.disconnect();
        ensureChangesDiffPatch(workingTreeId, file.path, ownerSessionId);
      }
    }, { rootMargin: '240px' });
    io.observe(el);
    return () => io.disconnect();
  }, [collapsed, state.status, workingTreeId, ownerSessionId, file.path]);

  const badge = statusBadge(file);
  const binary = state.status === 'loaded' && state.diff !== null && isBinaryPatch(state.diff);
  const body: React.ReactNode = collapsed ? null : state.status === 'loading' || state.status === 'idle' ? (
    <div className="cs-file-body" ref={anchorRef}>
      <div className="sk" aria-label={t('history.file.loading')}>
        <span className="sk-line hunk" />
        <span className="sk-line" style={{ width: '88%' }} />
        <span className="sk-line" style={{ width: '72%' }} />
        <span className="sk-line" style={{ width: '81%' }} />
      </div>
    </div>
  ) : state.status === 'error' ? (
    <div className="cs-file-body">
      <div className="cs-file-note err" role="alert">
        <TriangleAlert size={ICON_SIZE_SMALL} aria-hidden />
        <span style={{ flex: 1, minWidth: 0 }}>{t('history.file.failed')}</span>
        <button className="btn secondary sm"
                onClick={e => { e.stopPropagation(); retryChangesDiffPatch(workingTreeId, file.path, ownerSessionId); }}>
          {t('common.retry')}
        </button>
      </div>
    </div>
  ) : binary ? (
    <div className="cs-file-body">
      <div className="cs-file-note">
        <FileIcon size={ICON_SIZE_SMALL} aria-hidden />
        <span>{t('history.file.binary')}</span>
      </div>
    </div>
  ) : (
    <div className="cs-file-body">
      {state.truncated && (
        <div className="cs-file-note warn" role="status">
          <TriangleAlert size={ICON_SIZE_SMALL} aria-hidden />
          <span>{t('history.file.truncated')}</span>
        </div>
      )}
      {state.diff !== null && <DiffBody diffText={state.diff} path={file.path} split={split} wrap={wrap} />}
    </div>
  );

  return (
    <div className={`cs-file${collapsed ? ' collapsed' : ''}`} data-path={file.path}>
      <div className="cs-file-head" role="button" tabIndex={0} aria-expanded={!collapsed}
           title={file.path}
           onClick={onToggle}
           onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(); } }}>
        <span className="caret"><ChevronDown size={ICON_SIZE_SMALL} aria-hidden /></span>
        <span className={`cs-badge ${badge.cls}`}>{badge.txt}</span>
        <span className="cs-file-path">{file.path}</span>
        <span className="stat">
          {file.added > 0 && <span className="add">+{file.added}</span>}
          {file.removed > 0 && <span className="del">−{file.removed}</span>}
        </span>
      </div>
      {body}
    </div>
  );
}

export function ChangesDiffBody({
  workingTreeId,
  ownerSessionId = null,
}: {
  workingTreeId: string | null;
  ownerSessionId?: string | null;
}) {
  const t = useT();
  const state = useChangesDiffState(workingTreeId, ownerSessionId);
  const { wrap, split, toggleWrap, toggleSplit } = useDiffViewPreferences();
  const rootRef = useRef<HTMLDivElement>(null);
  const [pendingAnchor, setPendingAnchor] = useState<ChangesDiffAnchor | null>(null);
  const filePaths = useMemo(() => state.files.map(file => file.path), [state.files]);
  const expandFile = useCallback((path: string) => {
    if (workingTreeId && state.collapsed[path]) {
      toggleChangesDiffCollapsed(workingTreeId, path, ownerSessionId);
    }
  }, [workingTreeId, ownerSessionId, state.collapsed]);
  const fileNavigation = useReviewFileNavigation(rootRef, filePaths, expandFile);

  useEffect(() => {
    if (workingTreeId) ensureChangesDiffLoaded(workingTreeId, ownerSessionId);
  }, [workingTreeId, ownerSessionId]);

  useEffect(() => {
    const scroller = rootRef.current?.closest<HTMLElement>('.sheet-content');
    if (scroller) scroller.scrollTop = state.bodyScrollTop;
  }, [workingTreeId, ownerSessionId]);

  useEffect(() => {
    const scroller = rootRef.current?.closest<HTMLElement>('.sheet-content');
    if (!scroller || !workingTreeId) return;
    const onScroll = () => saveChangesBodyScroll(
      workingTreeId,
      scroller.scrollTop,
      ownerSessionId,
    );
    scroller.addEventListener('scroll', onScroll);
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [workingTreeId, ownerSessionId]);

  // Anchor intake: take the store's one-shot request, then scroll — once now
  // (the block may still be a skeleton) and again when the target patch
  // settles (loaded/error), because the block's height changes then.
  const anchor = state.anchor;
  useEffect(() => {
    if (!anchor || !workingTreeId) return;
    consumeChangesDiffAnchor(workingTreeId, anchor.requestId, ownerSessionId);
    setPendingAnchor(anchor);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor?.requestId, workingTreeId, ownerSessionId]);

  useEffect(() => {
    if (!pendingAnchor || !workingTreeId) return;
    // The chip sends the RAW transcript path (absolute for Claude, possibly
    // `a/`-`b/` prefixed); the list carries host-normalized paths. Resolve
    // before looking up blocks, patches, or collapse state.
    const resolvedPath = matchChangedFilePath(
      pendingAnchor.path,
      state.files.map(file => file.path),
    );
    if (!resolvedPath) {
      // The scope's list may still be loading; give up only once a ready
      // list genuinely lacks the file.
      if (state.status === 'ready') setPendingAnchor(null);
      return;
    }
    if (state.collapsed[resolvedPath]) {
      toggleChangesDiffCollapsed(workingTreeId, resolvedPath, ownerSessionId);
      return;
    }
    const el = rootRef.current?.querySelector(`.cs-file[data-path="${CSS.escape(resolvedPath)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'start' });
    const patch = state.patches[resolvedPath];
    if (patch && (patch.status === 'loaded' || patch.status === 'error')) setPendingAnchor(null);
  }, [pendingAnchor, state.patches, state.files, state.status, state.collapsed, workingTreeId, ownerSessionId]);

  if (!workingTreeId) {
    return (
      <div className="cs-root">
        <div className="sheet-empty history-empty" data-testid="changes-diff-empty">
          <GitCompare className="fpe-icon" size={32} aria-hidden />
          <span className="fpe-title">{t('changes.diff.noTree')}</span>
        </div>
      </div>
    );
  }

  const totals = state.files.reduce(
    (acc, f) => ({ add: acc.add + f.added, del: acc.del + f.removed }),
    { add: 0, del: 0 },
  );
  const allCollapsed = state.files.length > 0
    && state.files.every(f => state.collapsed[f.path] === true);

  return (
    <div className={`cs-root${wrap ? '' : ' cs-nowrap'}`} ref={rootRef}>
      {state.status !== 'ready' && state.status !== 'error' && state.files.length === 0 ? (
        <div className="sheet-empty">
          <span className="spinner" aria-hidden="true" /> {t('common.loading')}
        </div>
      ) : state.status === 'error' ? (
        <div className="sheet-empty">
          {state.error ?? t('changes.diff.loadFailed')}
          <button className="btn sm secondary" type="button"
                  onClick={() => refreshChangesDiff(workingTreeId, ownerSessionId)}>
            {t('sheet.retry')}
          </button>
        </div>
      ) : (
        <>
          <div className="cs-pinned-head">
            <div className="cs-toolbar">
              <span className="cs-stats">
                <span className="files">{state.files.length} {t('changes.files')}</span>
                <span className="add">+{totals.add}</span>
                <span className="del">−{totals.del}</span>
              </span>
              <span className="cs-actions">
                <FileNavigationControls
                  canPrevious={fileNavigation.canPrevious}
                  canNext={fileNavigation.canNext}
                  onPrevious={fileNavigation.previous}
                  onNext={fileNavigation.next}
                />
                <button className="sheet-tabs-act"
                        title={allCollapsed ? t('history.expandAll') : t('history.collapseAll')}
                        aria-label={allCollapsed ? t('history.expandAll') : t('history.collapseAll')}
                        onClick={() => setAllChangesDiffCollapsed(workingTreeId, !allCollapsed, ownerSessionId)}>
                  {allCollapsed ? <ChevronsUpDown aria-hidden /> : <ChevronsDownUp aria-hidden />}
                </button>
                <DiffViewControls split={split} wrap={wrap}
                                  onToggleSplit={toggleSplit} onToggleWrap={toggleWrap} />
              </span>
            </div>
          </div>
          {state.files.length === 0 ? (
            <div className="sheet-empty">{t('changes.empty')}</div>
          ) : (
            <div className="cs-files">
              {state.files.map(f => (
                <ChangesFileDiffBlock
                  key={f.path}
                  workingTreeId={workingTreeId}
                  ownerSessionId={ownerSessionId}
                  file={f}
                  patch={state.patches[f.path]}
                  split={split}
                  wrap={wrap}
                  collapsed={state.collapsed[f.path] ?? false}
                  onToggle={() => toggleChangesDiffCollapsed(workingTreeId, f.path, ownerSessionId)}
                />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
