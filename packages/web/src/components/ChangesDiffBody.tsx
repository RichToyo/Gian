/**
 * All changes of a session on one page (Preview): a row of tools, then every
 * file of the scope chosen in the session's Git pane, each with its lines
 * (DiffFile). A click on a file there jumps here (the store's anchor). What is
 * loaded, folded and how far it is scrolled stays while the tab is open.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronsDownUp, ChevronsUpDown, GitCompare } from 'lucide-react';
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
} from '../controllers/use-changes-diff.js';
import { useReviewFileNavigation } from '../controllers/use-review-file-navigation.js';
import { DiffFile, type FilePatch } from './DiffBody.js';
import { DiffStats, DiffViewControls, FileNavigationControls, useDiffViewPreferences } from './DiffViewControls.js';
import { ToolRow, changeMark } from './DocParts.js';
import { matchChangedFilePath } from '../presentation/turn-diff.js';
import { Button, EmptyLine, EmptyState, IconButton } from '../ui/index.js';

/** The changed-file list carries no binary flag (unlike the history read
 *  model), so binary is detected from the loaded patch text itself. */
function isBinaryPatch(diff: string): boolean {
  return /^Binary files .* differ$/m.test(diff) || /^GIT binary patch$/m.test(diff);
}

const IDLE: FilePatch = { status: 'idle', diff: null };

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
  const scrollRef = useRef<HTMLDivElement>(null);
  const [pendingAnchor, setPendingAnchor] = useState<ChangesDiffAnchor | null>(null);
  const filePaths = useMemo(() => state.files.map(file => file.path), [state.files]);
  const expandFile = useCallback((path: string) => {
    if (workingTreeId && state.collapsed[path]) {
      toggleChangesDiffCollapsed(workingTreeId, path, ownerSessionId);
    }
  }, [workingTreeId, ownerSessionId, state.collapsed]);
  const fileNavigation = useReviewFileNavigation(scrollRef, filePaths, expandFile);

  useEffect(() => {
    if (workingTreeId) ensureChangesDiffLoaded(workingTreeId, ownerSessionId);
  }, [workingTreeId, ownerSessionId]);

  const ready = state.status === 'ready' || state.files.length > 0;
  useEffect(() => {
    if (ready && scrollRef.current) scrollRef.current.scrollTop = state.bodyScrollTop;
  }, [workingTreeId, ownerSessionId, ready]);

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
    const el = scrollRef.current?.querySelector(`.cs-file[data-path="${CSS.escape(resolvedPath)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'start' });
    const patch = state.patches[resolvedPath];
    if (patch && (patch.status === 'loaded' || patch.status === 'error')) setPendingAnchor(null);
  }, [pendingAnchor, state.patches, state.files, state.status, state.collapsed, workingTreeId, ownerSessionId]);

  if (!workingTreeId) return <EmptyState kind="unavailable" icon={<GitCompare />} title={t('changes.diff.noTree')} data-testid="changes-diff-empty" />;
  if (state.status === 'error') {
    return (
      <EmptyState kind="unavailable" role="alert" title={state.error ?? t('changes.diff.loadFailed')}
                  action={<Button size="sm" onClick={() => refreshChangesDiff(workingTreeId, ownerSessionId)}>{t('sheet.retry')}</Button>} />
    );
  }
  if (!ready) return <EmptyLine middle busy>{t('common.loading')}</EmptyLine>;

  const allCollapsed = state.files.length > 0 && state.files.every(f => state.collapsed[f.path] === true);
  return (
    <>
      <ToolRow>
        <DiffStats files={state.files} />
        <span className="tool-gap" />
        <span className="tool-actions">
          <FileNavigationControls {...fileNavigation} />
          <IconButton size="composer" icon={allCollapsed ? <ChevronsUpDown /> : <ChevronsDownUp />} label={allCollapsed ? t('history.expandAll') : t('history.collapseAll')}
            onClick={() => setAllChangesDiffCollapsed(workingTreeId, !allCollapsed, ownerSessionId)} />
          <DiffViewControls split={split} wrap={wrap} onToggleSplit={toggleSplit} onToggleWrap={toggleWrap} />
        </span>
      </ToolRow>
      {state.files.length === 0 ? <EmptyLine middle>{t('changes.empty')}</EmptyLine> : (
        <div className="doc-body cs-files" ref={scrollRef}
             onScroll={event => saveChangesBodyScroll(workingTreeId, event.currentTarget.scrollTop, ownerSessionId)}>
          {state.files.map(file => {
            const patch = state.patches[file.path] ?? IDLE;
            return (
              <DiffFile
                key={file.path}
                path={file.path}
                kind={changeMark(file.kind)}
                added={file.added}
                removed={file.removed}
                binary={patch.status === 'loaded' && patch.diff !== null && isBinaryPatch(patch.diff)}
                patch={patch}
                collapsed={state.collapsed[file.path] ?? false}
                split={split}
                wrap={wrap}
                onToggle={() => toggleChangesDiffCollapsed(workingTreeId, file.path, ownerSessionId)}
                onLoad={() => (patch.status === 'error' ? retryChangesDiffPatch : ensureChangesDiffPatch)(workingTreeId, file.path, ownerSessionId)}
              />
            );
          })}
        </div>
      )}
    </>
  );
}
