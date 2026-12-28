/**
 * Git History — panel 3 (Inspector): commit timeline with a slim DAG graph,
 * search, branch/author filters, refs chips, Sync, and cursor
 * pagination. Visual + interaction baseline: design/git-history/index.html.
 *
 * All view state lives in controllers/use-history.ts keyed by workingTreeId
 * (this component unmounts on rail collapse without losing anything), and the
 * Sync refreshes local history first; its Fetch mutation goes through the
 * registered `git.historyFetch` operation —
 * everything else on this surface is read-only (Issue #3).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, HistoryIcon, Lock, RefreshCw, Search, X } from 'lucide-react';
import type { GitHistoryCommit, GitHistoryRef } from '../api.js';
import { useT } from '../i18n/index.js';
import {
  dismissHistoryMoved,
  ensureHistoryLoaded,
  loadMoreHistory,
  refreshHistory,
  setHistoryAuthor,
  setHistoryQuery,
  setHistoryRef,
  clearHistoryFilters,
  saveHistoryScroll,
  useHistoryState,
} from '../controllers/use-history.js';
import {
  assignHistoryLanes,
  graphRowWidth,
  laneX,
  type HistoryGraphRow,
} from '../presentation/history-graph.js';
import { relTime } from '../views/session-list-status.js';
import {
  gitHistoryFetchEntityKey,
  lastGitHistoryFetchFailure,
} from '../operations/git-history.js';
import {
  useOperationDispatch,
  useOperationRun,
  usePendingOperations,
} from '../operations/use-operations.js';
import { Alert, Button, EmptyLine, EmptyState, IconButton, SearchInput, Spinner, Status, tip, useMenuButton, type MenuEntry } from '../ui/index.js';

/* ---- graph geometry (node center y=14; lane x / widths live in
 *  history-graph.ts so the lane model and its geometry stay together) ---- */
/* Chain palette (Air-style): colors follow the branch chain, not the lane —
 * lane 0's main line is always --lane-1 (blue); each freshly claimed branch
 * chain takes the next entry and keeps it until its lane ends. Tokens per
 * theme live in tokens.css. */
const LANE_COLOR = [
  'var(--lane-1)', 'var(--lane-2)', 'var(--lane-3)', 'var(--lane-4)',
  'var(--lane-5)', 'var(--lane-6)', 'var(--lane-7)', 'var(--lane-8)',
];
const laneColor = (i: number): string => LANE_COLOR[i % LANE_COLOR.length]!;
const CY = 14;
const ROWH = 28;

function GraphCell({ row, width, head, merge, selected }: { row: HistoryGraphRow; width: number; head: boolean; merge: boolean; selected: boolean }) {
  const x = laneX(row.lane);
  const col = laneColor(row.color);
  /* Air-style nodes: ordinary commits are solid dots in their chain color;
   * only merges and the HEAD commit stay hollow rings (HEAD adds the outer
   * ring). Selection always fills the node. */
  const filled = selected || (!head && !merge);
  return (
    <svg width={width} height={ROWH} aria-hidden="true">
      {row.linesTop.map(l => (
        <line key={`t${l.lane}`} x1={laneX(l.lane)} y1={0} x2={laneX(l.lane)} y2={CY}
              style={{ stroke: laneColor(l.color), strokeWidth: 1.5 }} />
      ))}
      {row.linesBottom.map(l => (
        <line key={`b${l.lane}`} x1={laneX(l.lane)} y1={CY} x2={laneX(l.lane)} y2={ROWH}
              style={{ stroke: laneColor(l.color), strokeWidth: 1.5 }} />
      ))}
      {row.curves.map((c, i) => c.dir === 'down' ? (
        <path key={i}
              d={`M ${laneX(c.fromLane)} ${CY} L ${laneX(c.fromLane)} ${CY + 3} C ${laneX(c.fromLane)} ${CY + 10}, ${laneX(c.toLane)} ${ROWH - 7}, ${laneX(c.toLane)} ${ROWH}`}
              style={{ fill: 'none', stroke: laneColor(c.color), strokeWidth: 1.5 }} />
      ) : (
        <path key={i}
              d={`M ${laneX(c.fromLane)} 0 C ${laneX(c.fromLane)} ${CY - 8}, ${laneX(c.toLane)} ${CY - 6}, ${laneX(c.toLane)} ${CY}`}
              style={{ fill: 'none', stroke: laneColor(c.color), strokeWidth: 1.5 }} />
      ))}
      {head && (
        <circle cx={x} cy={CY} r={6.2}
                className="h-node head-ring"
                style={{ fill: 'none', stroke: col, strokeOpacity: 0.45, strokeWidth: 1.5 }} />
      )}
      <circle cx={x} cy={CY} r={3.5}
              className={`h-node ${filled ? 'fill' : 'hollow'}`}
              style={{ fill: filled ? col : 'var(--surface)', stroke: col, strokeWidth: 1.5 }} />
    </svg>
  );
}

interface Props {
  workingTreeId: string | null;
  ownerSessionId?: string | null;
  /** Full sha of the commit shown in the active history tab for THIS tree —
   *  the selected row. Null when no commit is open. */
  selectedSha: string | null;
  onOpenCommit: (commit: { sha: string; subject: string }) => void;
}

export function HistoryInspector({
  workingTreeId,
  ownerSessionId = null,
  selectedSha,
  onOpenCommit,
}: Props) {
  const t = useT();
  const ownerKey = JSON.stringify([ownerSessionId, workingTreeId]);
  const state = useHistoryState(workingTreeId, ownerSessionId);
  const dispatch = useOperationDispatch();
  const scrollRef = useRef<HTMLDivElement>(null);

  /* Local, ephemeral UI state (not worth persisting per tree). */
  const [searchDraftState, setSearchDraftState] = useState<{
    ownerKey: string;
    value: string;
  } | null>(null);
  const [focusState, setFocusState] = useState<{ ownerKey: string; sha: string } | null>(null);
  const [fetchNoteState, setFetchNoteState] = useState<{
    ownerKey: string;
    note: null | { kind: 'ok' | 'auth' | 'err' | 'unknown'; message?: string };
  } | null>(null);
  const [fetchAttempt, setFetchAttempt] = useState<{
    ownerKey: string;
    runId: string;
  } | null>(null);
  const fetchRun = useOperationRun(
    fetchAttempt?.ownerKey === ownerKey ? fetchAttempt.runId : undefined,
  );
  const searchDraft = searchDraftState?.ownerKey === ownerKey
    ? searchDraftState.value
    : null;
  const focusSha = focusState?.ownerKey === ownerKey ? focusState.sha : null;
  const fetchNote = fetchNoteState?.ownerKey === ownerKey ? fetchNoteState.note : null;
  const fetchEntityKey = workingTreeId ? gitHistoryFetchEntityKey(workingTreeId) : null;
  const pendingRuns = usePendingOperations(fetchEntityKey ?? undefined);
  const fetchPending = pendingRuns.some(run => run.name === 'git.historyFetch');

  useEffect(() => {
    if (workingTreeId) ensureHistoryLoaded(workingTreeId, ownerSessionId);
  }, [workingTreeId, ownerSessionId]);

  useEffect(() => {
  }, [ownerKey]);

  function setFetchNote(note: null | { kind: 'ok' | 'auth' | 'err' | 'unknown'; message?: string }): void {
    if (!workingTreeId) return;
    setFetchNoteState({ ownerKey, note });
  }

  /* Restore the tree's scroll position on mount / tree switch. */
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = state.scrollTop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);

  /* Fetch outcome → status bar (pending is derived from the store above). */
  const fetchPhase = fetchRun?.phase;
  useEffect(() => {
    if (!fetchPhase || !workingTreeId || fetchAttempt?.ownerKey !== ownerKey) return;
    if (fetchPhase === 'confirmed') {
      const refsChanged = (fetchRun?.result as { refsChanged?: boolean } | undefined)?.refsChanged;
      // refsChanged already triggered reconcileHistoryAfterFetch inside the
      // operation (mount-independent); the bar just reports it.
      setFetchNote(refsChanged
        ? { kind: 'ok', message: t('history.fetch.changed') }
        : { kind: 'ok', message: t('history.fetch.upToDate') });
    } else if (fetchPhase === 'failed') {
      const failure = lastGitHistoryFetchFailure(workingTreeId);
      if (failure?.unknownOutcome) {
        setFetchNote({ kind: 'unknown' });
      } else if (failure?.code === 'git_authentication_failed') {
        setFetchNote({ kind: 'auth', message: failure.message });
      } else {
        setFetchNote({ kind: 'err', message: failure?.message ?? fetchRun?.error });
      }
    } else if (fetchPhase === 'timed-out') {
      setFetchNote({ kind: 'unknown' });
    }
    // `fetchRun` result/error are immutable once this phase settles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchPhase, workingTreeId, ownerKey, fetchAttempt?.ownerKey]);

  /* Auto-dismiss the success note. */
  useEffect(() => {
    if (fetchNote?.kind !== 'ok') return;
    const timer = setTimeout(() => setFetchNote(null), 4000);
    return () => clearTimeout(timer);
  }, [fetchNote]);

  function runFetch(): void {
    if (!workingTreeId || fetchPending || workingTreeId.startsWith('remote:')) return;
    setFetchNote(null);
    const run = dispatch('git.historyFetch', { workingTreeId });
    setFetchAttempt({ ownerKey, runId: run.id });
  }

  function runRefresh(): void {
    if (!workingTreeId) return;
    if (fetchNote?.kind === 'unknown') setFetchNote(null);
    refreshHistory(workingTreeId, ownerSessionId);
  }

  function runSync(): void {
    if (!workingTreeId || fetchPending) return;
    // Show local commits without waiting for the network. A successful Fetch
    // reconciles page 1 again after remote refs have been updated.
    refreshHistory(workingTreeId, ownerSessionId);
    runFetch();
  }

  /* Search input is instant locally, debounced into the store (which refetches). */
  useEffect(() => {
    if (searchDraft === null || !workingTreeId) return;
    const timer = setTimeout(() => setHistoryQuery(
      workingTreeId,
      searchDraft,
      ownerSessionId,
    ), 300);
    return () => clearTimeout(timer);
  }, [searchDraft, workingTreeId, ownerSessionId]);

  const graphRows = useMemo(() => assignHistoryLanes(state.items), [state.items]);
  /* Each row's svg is exactly as wide as its own rightmost dot/curve
   * (graphRowWidth) — lane x-positions are absolute, so dots stay aligned
   * across rows while the subject text hugs its own row's dots instead of a
   * shared gutter sized by the deepest merge anywhere in the list. */

  /* Infinite scroll: a sentinel below the list auto-fetches the next cursor
   * page when it scrolls into view (same IO pattern as the lazy file diffs).
   * Manual retry stays for a failed page; the end-of-history count stays. */
  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !workingTreeId || !state.nextCursor || state.loadingMore || state.loadMoreError) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) {
        loadMoreHistory(workingTreeId, ownerSessionId);
      }
    }, { root: scrollRef.current, rootMargin: '120px' });
    io.observe(el);
    return () => io.disconnect();
    // A failed page never auto-retries — the error row keeps a manual Retry.
  }, [workingTreeId, ownerSessionId, state.nextCursor, state.loadingMore, state.loadMoreError, state.items.length]);

  const headSha = state.headSha;

  function openCommit(commit: GitHistoryCommit): void {
    onOpenCommit({ sha: commit.sha, subject: commit.subject });
  }

  function onListKeyDown(e: React.KeyboardEvent, commit: GitHistoryCommit): void {
    const items = state.items;
    const idx = items.findIndex(c => c.sha === commit.sha);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = items[idx + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) {
        setFocusState({ ownerKey, sha: next.sha });
        scrollRef.current
          ?.querySelector<HTMLElement>(`.h-row[data-sha="${next.sha.slice(0, 7)}"]`)
          ?.focus();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      openCommit(commit);
    }
  }

  function refChips(commit: GitHistoryCommit, chainColor: number): React.ReactNode {
    const isHead = headSha === commit.sha;
    const refs: Array<{ n: string; t: 'head' | GitHistoryRef['kind'] }> = [
      ...(isHead ? [{ n: 'HEAD', t: 'head' as const }] : []),
      ...commit.refs.map(r => ({ n: r.shortName, t: r.kind })),
    ];
    if (refs.length === 0) return null;
    const shown = refs.slice(0, 2);
    const rest = refs.slice(2);
    return (
      <>
        {shown.map(r => (
          <span key={`${r.t}:${r.n}`}
                className={`h-ref ${r.t === 'head' ? 'head' : `lane-${(chainColor % LANE_COLOR.length) + 1}`}`}
                {...tip(r.t === 'head' ? t('history.refs.head') : `${r.t} ref: ${r.n}`)}>
            <span className="n">{r.n}</span>
          </span>
        ))}
        {rest.length > 0 && (
          <span className="h-ref more" {...tip(rest.map(r => r.n).join(', '))}>+{rest.length}</span>
        )}
      </>
    );
  }

  const query = searchDraft ?? state.query;
  const filtersActive = !!(state.ref || state.author || state.query);
  const refLabel = state.ref
    ? state.availableRefs.find(r => r.name === state.ref)?.shortName ?? state.ref
    : t('history.filter.branch');
  const authorLabel = state.author
    ? state.availableAuthors.find(a => a.email === state.author)?.name ?? state.author
    : t('history.filter.authors');
  const pickRef = (name: string | null) => { if (workingTreeId) setHistoryRef(workingTreeId, name, ownerSessionId); };
  const refs = useMenuButton(() => [
    { id: 'all', label: t('history.filter.allBranches'), radio: true, checked: !state.ref, onSelect: () => pickRef(null) },
    ...(['local', 'remote', 'tag'] as const).flatMap((kind): MenuEntry[] => [
      { kind: 'separator', id: `sep-${kind}` },
      ...state.availableRefs.filter(ref => ref.kind === kind).map(ref => ({
        id: ref.name, label: ref.shortName, tip: ref.name, radio: true, checked: state.ref === ref.name,
        ...(kind !== 'local' && { hint: kind }), onSelect: () => pickRef(ref.name),
      })),
    ]),
  ], { label: t('history.filter.branchTitle'), filter: { placeholder: t('history.filter.searchRefs'), empty: t('menu.none') } });
  const pickAuthor = (email: string | null) => { if (workingTreeId) setHistoryAuthor(workingTreeId, email, ownerSessionId); };
  const authors = useMenuButton(() => [
    { id: 'all', label: t('history.filter.allAuthors'), radio: true, checked: !state.author, onSelect: () => pickAuthor(null) },
    ...state.availableAuthors.map(author => ({
      id: author.email, label: author.name, hint: author.email, words: author.email, tip: `${author.name}\n${author.email}`,
      radio: true, checked: state.author === author.email, onSelect: () => pickAuthor(author.email),
    })),
  ], { label: t('history.filter.authorTitle'), filter: { placeholder: t('history.filter.searchAuthors'), empty: t('menu.none') } });

  return (
    <aside className="inspector" aria-label={t('dock.history')}>
      {fetchPending && (
        <Alert small tone="neutral" className="h-fetchbar" icon={<Spinner />}>{t('history.fetch.pending')}</Alert>
      )}
      {/* "History changed" over the list says it already. */}
      {!fetchPending && fetchNote?.kind === 'ok' && !state.moved && (
        <Alert small tone="success" className="h-fetchbar"
               action={<IconButton size="sm" icon={<X />} label={t('common.dismiss')} onClick={() => setFetchNote(null)} />}>
          {fetchNote.message}
        </Alert>
      )}
      {!fetchPending && fetchNote?.kind === 'auth' && (
        <Alert small tone="danger" className="h-fetchbar" icon={<Lock />} title={t('history.fetch.authFailed')}
               action={<Button size="sm" onClick={runSync}>{t('common.retry')}</Button>}>
          {fetchNote.message}
        </Alert>
      )}
      {!fetchPending && fetchNote?.kind === 'err' && (
        <Alert small tone="danger" className="h-fetchbar" title={t('history.fetch.failed')}
               action={<Button size="sm" onClick={runSync}>{t('common.retry')}</Button>}>
          {fetchNote.message}
        </Alert>
      )}
      {!fetchPending && fetchNote?.kind === 'unknown' && (
        <Alert small tone="warning" className="h-fetchbar" title={t('history.fetch.unknown')}
               action={<Button size="sm" onClick={runRefresh}>{t('history.refresh')}</Button>}>
          {t('history.fetch.unknownSub')}
        </Alert>
      )}

      {workingTreeId && state.currentRef === null && state.headSha !== null && (
        <Alert small tone="warning" className="h-fetchbar" data-testid="history-detached">{t('history.detached')} <code>{state.headSha.slice(0, 7)}</code></Alert>
      )}

      <div className="insp-tools">
        <SearchInput size="sm" className="insp-search" value={query} placeholder={t('history.search')} disabled={!workingTreeId}
                     onValueChange={value => {
                       if (!workingTreeId) return;
                       setSearchDraftState({ ownerKey, value });
                       // Emptied by its button: at once, not after a pause in typing.
                       if (value === '') setHistoryQuery(workingTreeId, '', ownerSessionId);
                     }} />
        <IconButton size="composer" icon={<><RefreshCw />{state.moved && <Status state="update" as="dot" beside small className="nudge" />}</>} label={t('history.sync.title')}
                    hint={workingTreeId?.startsWith('remote:') ? t('remote.gitReadOnly') : undefined} data-testid="history-sync"
                    onClick={runSync} disabled={!workingTreeId || fetchPending || workingTreeId.startsWith('remote:')} />
      </div>
      <div className="insp-tools">
        <Button variant="ghost" size="sm" className={`insp-pick${state.ref ? ' on' : ''}`} {...tip(t('history.filter.branchTitle'))} {...refs.button}>
          <span className="insp-pick-text">{refLabel}</span>
          <ChevronDown aria-hidden />
        </Button>
        {refs.menu}
        <Button variant="ghost" size="sm" className={`insp-pick${state.author ? ' on' : ''}`} {...tip(t('history.filter.authorTitle'))} {...authors.button}>
          <span className="insp-pick-text">{authorLabel}</span>
          <ChevronDown aria-hidden />
        </Button>
        {authors.menu}
      </div>

      <div className="insp-scroll" ref={scrollRef}
           onScroll={e => workingTreeId && saveHistoryScroll(
             workingTreeId,
             e.currentTarget.scrollTop,
             ownerSessionId,
           )}>
        {!workingTreeId ? (
          <EmptyLine>{t('history.noTree')}</EmptyLine>
        ) : state.moved && (
          <Alert small tone="warning" className="h-moved" action={<Button size="sm" onClick={() => dismissHistoryMoved(workingTreeId, ownerSessionId)}>{t('common.dismiss')}</Button>}>
            {t('history.moved')}
          </Alert>
        )}

        {workingTreeId && state.status === 'loading' && state.items.length === 0 && (
          <EmptyLine busy>{t('history.loading')}</EmptyLine>
        )}
        {workingTreeId && state.status === 'error' && state.items.length === 0 && (
          <EmptyState kind="unavailable" title={t('history.loadFailed')} description={state.error ?? undefined}
                      action={<Button onClick={runRefresh}>{t('common.retry')}</Button>} />
        )}
        {workingTreeId && state.status === 'error' && state.items.length > 0 && (
          <Alert small tone="danger" className="h-fetchbar" action={<Button size="sm" onClick={runRefresh}>{t('common.retry')}</Button>} {...tip(state.error ?? undefined)}>
            {t('history.loadFailed')}
          </Alert>
        )}
        {workingTreeId && state.status === 'ready' && state.snapshot === null && (
          <EmptyState icon={<HistoryIcon />} title={t('history.empty.title')} description={t('history.empty.sub')} />
        )}
        {workingTreeId && state.status !== 'idle' && state.snapshot !== null && state.items.length === 0 && state.status === 'ready' && (
          <EmptyState kind="no-results" icon={<Search />} title={`${t('history.noMatch')}${state.query ? ` “${state.query}”` : ''}`} description={t('history.noMatchSub')}
                      action={filtersActive && (
                        <Button onClick={() => {
                          setSearchDraftState({ ownerKey, value: '' });
                          clearHistoryFilters(workingTreeId, ownerSessionId);
                        }}>
                          {t('history.filter.clear')}
                        </Button>
                      )} />
        )}

        {state.items.length > 0 && (
          <div className="h-list" role="listbox" aria-label={t('history.listbox')}>
            {state.items.map((commit, i) => (
              <div
                key={commit.sha}
                className={`h-row${selectedSha === commit.sha ? ' sel' : ''}`}
                role="option"
                aria-selected={selectedSha === commit.sha}
                tabIndex={(focusSha ?? selectedSha ?? state.items[0]?.sha) === commit.sha ? 0 : -1}
                data-sha={commit.sha.slice(0, 7)}
                {...tip(`${commit.subject} — ${commit.sha.slice(0, 7)} · ${commit.author.name} · ${relTime(commit.authoredAt)}`)}
                onClick={() => openCommit(commit)}
                onKeyDown={e => onListKeyDown(e, commit)}
                onFocus={() => setFocusState({ ownerKey, sha: commit.sha })}
              >
                <span className="g">
                  <GraphCell row={graphRows[i]!} width={graphRowWidth(graphRows[i]!)} head={headSha === commit.sha}
                             merge={commit.isMerge} selected={selectedSha === commit.sha} />
                </span>
                <span className="l1">
                  <span className="subject">{commit.subject}</span>
                  {commit.bodyPreview ? <span className="desc">{commit.bodyPreview}</span> : null}
                  {(() => {
                    const chips = refChips(commit, graphRows[i]!.color);
                    return chips ? <span className="refs">{chips}</span> : null;
                  })()}
                </span>
              </div>
            ))}
          </div>
        )}

        {workingTreeId && state.items.length > 0 && (
          <div className="h-foot">
            {state.loadMoreError ? (
              <Alert small tone="danger" action={<Button size="sm" onClick={() => loadMoreHistory(workingTreeId, ownerSessionId)}>{t('common.retry')}</Button>}>
                {t('history.loadMoreFailed')}
              </Alert>
            ) : state.nextCursor ? (
              <>
                <div className="h-sentinel" ref={sentinelRef} aria-hidden="true" />
                {state.loadingMore && (
                  <EmptyLine busy role="status">{t('history.loadingMore')}</EmptyLine>
                )}
              </>
            ) : null}
            <span className="count">
              {t('history.count').replace('{n}', String(state.items.length))}{state.nextCursor ? '' : ` · ${t('history.countEnd')}`}
            </span>
          </div>
        )}
      </div>
    </aside>
  );
}
