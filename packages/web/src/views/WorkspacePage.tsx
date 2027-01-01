import { useEffect, useRef, useState } from 'react';
import { Archive, Folder, LayoutList, Pencil, Trash2 } from 'lucide-react';
import { formatDayTime, isHidden, type Session, type Workspace } from '@gian/shared';
import { loadClaudeMd, loadSessions } from '../api.js';
import { RightPane, useRightPaneForm } from '../components/RightPane.js';
import { confirm, toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatch, useOperationRun } from '../operations/use-operations.js';
import { hostTime } from '../utils/host-time.js';
import type { GianWs } from '../ws.js';
import { ArchivedSessionsPane } from './spaces-archived-sessions.js';
import { GitPane } from './spaces-git-pane.js';
import { Alert, Button, ContentHead, ContentTabs, EmptyLine, NameField, PageBody, Row, Section, TextArea, tipIfCut, useMenuButton, type ContentTab } from '../ui/index.js';
import '../styles/workspace-page.css';

type WorkspaceTab = 'overview' | 'archived';
const TABS: readonly ContentTab<WorkspaceTab>[] = [
  { key: 'overview', label: 'spaces.tab.overview', icon: LayoutList },
  { key: 'archived', label: 'spaces.tab.archived', icon: Archive },
];

/**
 * A workspace, in a tab of the window (v0.8.5: under the one header and tabs,
 * as the page of an agent): its folder, what Git has of it, its archived
 * sessions, and its CLAUDE.md in the pane at the right. The search opens it.
 */
export function WorkspacePage({ workspace, ws, onChange, focusTreeId, focusNonce, focusVisible }: {
  workspace: Workspace | null;
  ws: GianWs;
  onChange: () => void;
  /** Search deep link: exact working-tree inventory id for the Git pane. */
  focusTreeId?: string | null;
  focusNonce?: number;
  /** False while the tab that shows it is hidden. */
  focusVisible?: boolean;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const hostRef = useRef<HTMLDivElement>(null);
  const form = useRightPaneForm(hostRef);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [naming, setNaming] = useState(false);
  const [tab, setTab] = useState<WorkspaceTab>('overview');
  const [claudeMd, setClaudeMd] = useState(false);
  // What the editor has that is not saved: closing the pane asks first.
  const dirty = useRef(false);
  // Delete runs as a pending operation (Phase 3a): `deleting` reflects the
  // in-flight run (and blocks a duplicate submission), a failure surfaces on
  // the page from the run's error. The list converges via the definition's
  // canonical reconcile (remove + refetch).
  const [deleteRunId, setDeleteRunId] = useState<string | undefined>(undefined);
  const deleteRun = useOperationRun(deleteRunId);
  const deleting = deleteRun?.phase === 'pending';
  const id = workspace?.id;
  useEffect(() => { void loadSessions().then(setSessions); }, [id]);
  // Nothing of one workspace stays on the page of the next.
  useEffect(() => { setDeleteRunId(undefined); setNaming(false); setClaudeMd(false); dirty.current = false; }, [id]);
  useEffect(() => {
    if (deleteRun?.phase === 'confirmed') { setDeleteRunId(undefined); onChange(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deleteRun?.phase]);

  const menu = useMenuButton(() => [
    { id: 'rename', label: t('spaces.menu.rename'), icon: Pencil, onSelect: () => setNaming(true) },
    { kind: 'separator', id: 'sep' },
    { id: 'delete', label: t(deleting ? 'common.deleting' : 'spaces.menu.delete'), icon: Trash2, danger: true, disabled: deleting, onSelect: () => { void remove(); } },
  ], { label: t('spaces.menu.more') });

  if (!workspace) {
    return <div className="right-pane-page page-entry"><EmptyLine middle>{t('spaces.detail.empty')}</EmptyLine></div>;
  }

  function rename(name: string) {
    setNaming(false);
    // Optimistic rename (Phase 3a): the overlay reflects immediately; the
    // reconcile patches canonical state from the REST response (no host
    // broadcast for workspace PATCH).
    dispatch('workspace.rename', { workspaceId: workspace!.id, name });
  }

  async function remove() {
    // Delete always succeeds now (2026-08-06): sessions keep their history
    // and move to the rail's Unfiled group. Confirm first — the
    // previous 409 blocker doubled as the accidental-delete guard.
    const { id: workspaceId, name } = workspace!;
    const n = sessions.filter(session => session.workspace_id === workspaceId && !isHidden(session)).length;
    const message = t(n === 0 ? 'spaces.delete.none' : n === 1 ? 'spaces.delete.one' : 'spaces.delete.many').replace('{n}', String(n));
    if (!(await confirm({ title: t('spaces.delete.title').replace('{name}', name), message, danger: true, confirmLabel: t('common.delete') }))) return;
    setDeleteRunId(dispatch('workspace.delete', { workspaceId }).id);
  }

  async function closeClaudeMd() {
    if (dirty.current && !(await confirm({
      title: t('page.unsaved.title'), message: t('spaces.claudeMd.unsaved'), danger: true, losesText: true,
      confirmLabel: t('page.unsaved.discard'), cancelLabel: t('page.unsaved.keep'),
    }))) return;
    dirty.current = false;
    setClaudeMd(false);
  }

  const covered = claudeMd && form !== 'beside';
  const inert = claudeMd && form === 'page';
  const label = t('spaces.tabs').replace('{name}', workspace.name);
  return (
    <div className="right-pane-page page-entry" data-testid="workspace-page">
      <ContentHead
        mark={<Folder />}
        title={workspace.name}
        menu={menu}
        naming={naming && <NameField on="head" initial={workspace.name} label={t('spaces.menu.rename')} testId="workspace-name" onSubmit={rename} onCancel={() => setNaming(false)} />}
        titleTestId="workspace-more"
        inert={inert}
      >
        <span className="content-head-about" {...tipIfCut(workspace.path)}>{workspace.path}</span>
      </ContentHead>
      <ContentTabs label={label} items={TABS.map(entry => ({ ...entry, label: t(entry.label) }))} active={tab} onSelect={setTab} inert={inert} />
      <div className="right-pane-host" ref={hostRef}>
        <div className={`page-detail${covered ? ' right-pane-covered' : ''}`} inert={covered}>
          <PageBody key={`${workspace.id} ${tab}`} label={label} testId={`workspace-${tab}`}>
            {deleteRun?.phase === 'failed' && <Alert tone="danger" small data-testid="workspace-delete-error">{deleteRun.error ?? t('spaces.git.deleteFailed')}</Alert>}
            {tab === 'overview' ? (
              <GitPane
                workspace={workspace}
                ws={ws}
                onOpenClaudeMd={() => setClaudeMd(true)}
                onChange={onChange}
                focusTreeId={focusTreeId}
                focusNonce={focusNonce}
                focusVisible={focusVisible}
              >
                <Section title={t('spaces.about')}>
                  <Row label={t('spaces.about.created')} inline control={<span className="ui-row-value">{formatDayTime(hostTime(workspace.created_at))}</span>} />
                </Section>
              </GitPane>
            ) : <ArchivedSessionsPane workspace={workspace} onChange={onChange} />}
          </PageBody>
        </div>
        {claudeMd && (
          <RightPane hostRef={hostRef} form={form} widthId="workspace" title="CLAUDE.md" sub={workspace.name} testId="claude-md-pane" onClose={() => { void closeClaudeMd(); }}>
            <ClaudeMdEditor key={workspace.id} workspaceId={workspace.id} onDirty={now => { dirty.current = now; }} />
          </RightPane>
        )}
      </div>
    </div>
  );
}

/** CLAUDE.md of a workspace, in the pane at the right. */
export function ClaudeMdEditor({ workspaceId, onDirty }: { workspaceId: string; onDirty?: (dirty: boolean) => void }) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const [content, setContent] = useState<string>('');
  const [original, setOriginal] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // Save runs as a pending operation (Phase 3a): `saving` reflects the
  // in-flight run, success keeps the transient Saved indicator, failure
  // surfaces a toast.
  const [saveRunId, setSaveRunId] = useState<string | undefined>(undefined);
  const saveRun = useOperationRun(saveRunId);
  const saving = saveRun?.phase === 'pending';
  const [savedAt, setSavedAt] = useState<number | null>(null);
  // Content captured at dispatch time — the confirmed run restores THIS as
  // the clean baseline even if the user kept typing meanwhile.
  const savedContentRef = useRef<string>('');

  useEffect(() => {
    if (!saveRun) return;
    if (saveRun.phase === 'confirmed') {
      setOriginal(savedContentRef.current);
      setSavedAt(Date.now());
      setSaveRunId(undefined);
      setTimeout(() => setSavedAt(null), 2500);
    } else if (saveRun.phase === 'failed') {
      setSaveRunId(undefined);
      toast({ kind: 'error', message: t('spaces.claudeMd.saveFailed') });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveRun?.phase]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void loadClaudeMd(workspaceId)
      .then(c => {
        if (cancelled) return;
        setContent(c);
        setOriginal(c);
        setLoading(false);
      })
      .catch(error => {
        if (cancelled) return;
        // Preserve the last successfully loaded buffer. A failed read must
        // never turn unknown content into an apparently empty, saveable file.
        setLoadError(error instanceof Error ? error.message : String(error));
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [workspaceId, loadAttempt]);

  const dirty = content !== original;
  const told = useRef(onDirty);
  told.current = onDirty;
  useEffect(() => { told.current?.(dirty); }, [dirty]);

  function save() {
    savedContentRef.current = content;
    const run = dispatch('workspace.saveClaudeMd', { workspaceId, content });
    setSaveRunId(run.id);
  }

  return (
    <div className="claude-md">
      {loadError ? (
        <Alert tone="danger" title={t('sheet.loadFailed')} data-testid="claude-md-load-error"
               action={<Button size="sm" onClick={() => setLoadAttempt(attempt => attempt + 1)}>{t('sheet.retry')}</Button>}>
          {loadError}
        </Alert>
      ) : (
        <TextArea
          code
          aria-label="CLAUDE.md"
          value={loading ? '' : content}
          placeholder={t(loading ? 'common.loading' : 'spaces.claudeMd.placeholder')}
          disabled={loading}
          onChange={event => setContent(event.target.value)}
        />
      )}
      <footer>
        <span className="ui-field-help">{t(savedAt ? 'editor.saved' : 'spaces.claudeMd.symlink')}</span>
        <Button size="sm" variant="primary" disabled={loading || loadError !== null || !dirty || saving} onClick={save}>{t(saving ? 'common.saving' : 'common.save')}</Button>
      </footer>
    </div>
  );
}
