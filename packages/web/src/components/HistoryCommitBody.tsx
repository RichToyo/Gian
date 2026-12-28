/**
 * One commit (Preview): a row of tools, its words, and every file with its lines
 * (DiffFile), each asked for when it comes near, never all at once. A merge is
 * compared with its first parent and a first commit with nothing, as the Host
 * says (`detail.base`). What is loaded stays while the tab is open.
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { ChevronsDownUp, ChevronsUpDown, Copy, EllipsisVertical, GitCompare } from 'lucide-react';
import {
  loadGitHistoryCommit,
  loadGitHistoryFileDiff,
  type GitHistoryChangedFile,
} from '../api.js';
import {
  getHistoryCommitState,
  historyCommitOwnerKey,
  patchHistoryCommitState,
  saveHistoryCommitScroll,
  setHistoryCommitCollapsed,
  setHistoryCommitFileState,
  useHistoryCommitState,
} from '../controllers/use-history-commit.js';
import { formatDayTime } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { toast } from '../feedback.js';
import { relTime } from '../views/session-list-status.js';
import { useReviewFileNavigation } from '../controllers/use-review-file-navigation.js';
import { DiffFile, type FilePatch } from './DiffBody.js';
import { DiffStats, DiffViewControls, FileNavigationControls, useDiffViewPreferences } from './DiffViewControls.js';
import { ToolRow, type FileMarkKind } from './DocParts.js';
import type { SheetTab } from './sheet-model.js';
import { Banner, Button, EmptyState, IconButton, tip, useMenuButton } from '../ui/index.js';

/** What happened to a file, as the Host says it. */
const MARK: Partial<Record<GitHistoryChangedFile['status'], FileMarkKind>> = {
  added: 'added', deleted: 'deleted', renamed: 'renamed', copied: 'copied', 'type-changed': 'type', modified: 'modified',
};
const IDLE: FilePatch = { status: 'idle', diff: null };

export function HistoryCommitBody({ tab }: { tab: SheetTab }) {
  const t = useT();
  const workingTreeId = tab.workingTreeId ?? null;
  const sha = tab.commitSha ?? '';
  const ownerKey = historyCommitOwnerKey(tab.sessionId, workingTreeId, sha)
    ?? JSON.stringify([null, tab.id, workingTreeId, sha]);
  const viewState = useHistoryCommitState(ownerKey);
  const { detail, loadError, loading, collapsed } = viewState;
  const scrollRef = useRef<HTMLDivElement>(null);
  const { wrap, split, toggleWrap, toggleSplit } = useDiffViewPreferences();
  const filePaths = useMemo(() => detail?.files.map(file => file.path) ?? [], [detail]);
  const expandFile = useCallback((path: string) => {
    if (collapsed[path]) setHistoryCommitCollapsed(ownerKey, path, false);
  }, [ownerKey, collapsed]);
  const fileNavigation = useReviewFileNavigation(scrollRef, filePaths, expandFile);

  const load = useCallback(() => {
    if (!workingTreeId || !sha) {
      patchHistoryCommitState(ownerKey, {
        requested: true,
        loading: false,
        loadError: t('history.loadFailed'),
      });
      return;
    }
    patchHistoryCommitState(ownerKey, {
      requested: true,
      loading: true,
      loadError: null,
      detail: null,
    });
    loadGitHistoryCommit(workingTreeId, sha)
      .then(d => {
        patchHistoryCommitState(ownerKey, { detail: d, loading: false });
      })
      .catch(err => {
        patchHistoryCommitState(ownerKey, {
          loadError: err instanceof Error ? err.message : String(err),
          loading: false,
        });
      });
  }, [ownerKey, workingTreeId, sha, t]);

  useEffect(() => {
    if (!getHistoryCommitState(ownerKey).requested) load();
  }, [ownerKey, load]);

  const ready = detail !== null;
  useEffect(() => {
    if (ready && scrollRef.current) scrollRef.current.scrollTop = getHistoryCommitState(ownerKey).scrollTop;
  }, [ownerKey, ready]);

  const loadFile = (path: string) => {
    if (!workingTreeId || ['loading', 'loaded'].includes(getHistoryCommitState(ownerKey).files[path]?.status ?? 'idle')) return;
    setHistoryCommitFileState(ownerKey, path, { status: 'loading', diff: null });
    loadGitHistoryFileDiff(workingTreeId, sha, path)
      .then(diff => setHistoryCommitFileState(ownerKey, path, { status: 'loaded', diff }))
      .catch(() => setHistoryCommitFileState(ownerKey, path, { status: 'error', diff: null }));
  };

  function copy(text: string, key: string): void {
    try { void navigator.clipboard?.writeText(text).catch(() => undefined); } catch { /* clipboard blocked */ }
    toast({ kind: 'success', message: t(key) });
  }

  const more = useMenuButton(() => [
    { id: 'copy-sha', label: t('history.copySha'), icon: Copy, onSelect: () => copy(sha, 'history.copied.sha') },
    { id: 'copy-subject', label: t('history.copySubject'), icon: Copy, onSelect: () => copy(detail?.subject ?? '', 'history.copied.subject') },
  ], { label: t('sheet.more'), align: 'end' });

  const short = sha.slice(0, 7);
  const allCollapsed = !!detail && detail.files.length > 0
    && detail.files.every(file => collapsed[file.path] === true);

  function toggleAllFiles(): void {
    if (!detail) return;
    if (allCollapsed) {
      patchHistoryCommitState(ownerKey, { collapsed: {} });
    } else {
      const next: Record<string, boolean> = {};
      detail.files.forEach(file => { next[file.path] = true; });
      patchHistoryCommitState(ownerKey, { collapsed: next });
    }
  }

  return (
    <>
      {tab.orphaned && (
        <Banner tone="warning" role="alert"><b>{t('history.orphaned.title')}</b> {t('history.orphaned.sub')}</Banner>
      )}
      {loading ? (
        <div className="sk" role="status" aria-label={t('common.loading')}>
          {[46, 64, 38].map(width => <span key={width} className="sk-line" style={{ width: `${width}%` }} />)}
        </div>
      ) : loadError ? (
        <EmptyState kind="unavailable" role="alert" title={loadError} action={<Button size="sm" onClick={load}>{t('sheet.retry')}</Button>} />
      ) : detail ? (
        <>
          <ToolRow>
            <DiffStats files={detail.files} />
            <span className="tool-gap" />
            <span className="tool-actions">
              <FileNavigationControls {...fileNavigation} />
              <IconButton size="composer" icon={allCollapsed ? <ChevronsUpDown /> : <ChevronsDownUp />} label={allCollapsed ? t('history.expandAll') : t('history.collapseAll')}
                onClick={toggleAllFiles} />
              <DiffViewControls split={split} wrap={wrap} onToggleSplit={toggleSplit} onToggleWrap={toggleWrap} />
              <IconButton size="composer" icon={<EllipsisVertical />} label={t('sheet.more')} {...more.button} />
              {more.menu}
            </span>
          </ToolRow>
          <div className="doc-body cs-files" ref={scrollRef} onScroll={event => saveHistoryCommitScroll(ownerKey, event.currentTarget.scrollTop)}>
            <header className="cs-head">
              <h2 className="cs-subject">{detail.subject}</h2>
              <div className="cs-meta">
                <button type="button" className="cs-sha-btn" {...tip(t('history.copySha'))} onClick={() => copy(sha, 'history.copied.sha')}>
                  {short}<Copy aria-hidden />
                </button>
                <span className="cs-author">{detail.author.name}</span>
                <span {...tip(detail.committedAt)}>{t('history.committed')} {formatDayTime(Date.parse(detail.committedAt))} · {relTime(detail.committedAt)}</span>
                {(detail.isMerge || detail.isRoot) && (
                  <span className="cs-base" {...tip(t(detail.isMerge ? 'history.base.mergeTitle' : 'history.base.rootTitle'))}>
                    <GitCompare aria-hidden />
                    {detail.isMerge ? <>{t('history.base.merge')} <b>{detail.base.slice(0, 7)}</b></> : t('history.base.root')}
                  </span>
                )}
              </div>
            </header>
            {detail.files.map(file => {
              const state = viewState.files[file.path];
              return (
                <DiffFile
                  key={`${ownerKey}:${file.oldPath ?? ''}->${file.path}`}
                  path={file.path}
                  from={file.oldPath}
                  kind={file.binary ? 'binary' : MARK[file.status] ?? 'unknown'}
                  added={file.added}
                  removed={file.removed}
                  binary={file.binary}
                  patch={state ? { status: state.status, diff: state.diff?.diff ?? null, truncated: state.diff?.truncated } : IDLE}
                  collapsed={collapsed[file.path] ?? false}
                  split={split}
                  wrap={wrap}
                  onToggle={() => setHistoryCommitCollapsed(ownerKey, file.path, !(collapsed[file.path] ?? false))}
                  onLoad={() => loadFile(file.path)}
                />
              );
            })}
          </div>
        </>
      ) : null}
    </>
  );
}
