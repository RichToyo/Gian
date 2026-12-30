import { useEffect, useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { formatDayTime, type Session, type Workspace } from '@gian/shared';
import { loadArchivedSessions } from '../api.js';
import { confirm } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatch, useOperationRun } from '../operations/use-operations.js';
import type { OperationName } from '../operations/types.js';
import { agentLook } from '../transcript/authors.js';
import { hostTime } from '../utils/host-time.js';
import { Alert, Button, EmptyLine, IconButton, Row, Section } from '../ui/index.js';

// Archived sessions (a workspace's page → Archived): lists this
// workspace's archived Gian sessions and offers Restore (unarchive → back to
// the session sidebar) and Delete (permanent) per row.
//
// Phase 3a: both actions dispatch the WS-backed session.archive /
// session.delete operations (the socket is available app-wide and this pane
// renders inside the App's operation providers) instead of the REST
// setSessionArchived/deleteSession helpers — one policy path per command,
// request-correlated results, and the duplicate pending destructive guard.
// The REST duplicates were dropped from api.ts with this migration (the git
// pane's inline DELETE fetch at spaces-git-pane.tsx is separate Phase 3b
// scope). The pane's own list is query state: it refreshes once the run
// confirms (the canonical session:updated/session:deleted broadcasts update
// the App-level lists independently).
export function ArchivedSessionsPane({
  workspace,
  onChange,
}: {
  workspace: Workspace;
  onChange: () => void;
}) {
  const t = useT();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const refreshGeneration = useRef(0);

  async function refresh() {
    const generation = ++refreshGeneration.current;
    setLoading(true);
    try {
      const list = await loadArchivedSessions();
      if (generation !== refreshGeneration.current) return;
      setSessions(list.filter(s => s.workspace_id === workspace.id));
      setError(null);
    } catch (thrown) {
      if (generation !== refreshGeneration.current) return;
      setError(thrown instanceof Error ? thrown.message : 'Failed to load archived sessions');
    } finally {
      if (generation === refreshGeneration.current) setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    return () => { refreshGeneration.current += 1; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id]);

  return (
    <Section about={t('spaces.archived.about')}>
      {error && <Alert small tone="danger" action={<Button size="sm" onClick={() => void refresh()}>{t('sheet.retry')}</Button>}>{error}</Alert>}
      {(loading || sessions.length === 0) && <EmptyLine busy={loading}>{t(loading ? 'common.loading' : 'spaces.archived.none')}</EmptyLine>}
      {sessions.map(s => (
        <ArchivedRow
          key={s.id}
          session={s}
          onSettled={failure => {
            setError(failure);
            if (!failure) {
              void refresh();
              onChange();
            }
          }}
        />
      ))}
    </Section>
  );
}

/** One archived row + its Restore/Delete actions. Tracks the dispatched
 *  operation run so the buttons stay pending until the correlated result,
 *  then reports the outcome upward (`onSettled(errorMessage | null)`). */
function ArchivedRow({
  session: s,
  onSettled,
}: {
  session: Session;
  onSettled: (error: string | null) => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const [run, setRun] = useState<{ runId: string; name: OperationName } | null>(null);
  const opRun = useOperationRun(run?.runId);
  const busy = opRun?.phase === 'pending' || opRun?.phase === 'optimistic';

  useEffect(() => {
    if (!run || !opRun) return;
    if (opRun.phase === 'confirmed') {
      setRun(null);
      onSettled(null);
    } else if (opRun.phase === 'failed') {
      const name = run.name;
      setRun(null);
      onSettled(opRun.error ?? (name === 'session.delete' ? 'Delete failed' : 'Restore failed'));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opRun?.phase]);

  async function handleRestore() {
    const dispatched = dispatch('session.archive', { sessionId: s.id, archived: false });
    setRun({ runId: dispatched.id, name: 'session.archive' });
  }

  async function handleDelete() {
    const label = s.name ?? s.id.slice(0, 8);
    if (!(await confirm({
      message: `Delete archived session "${label}"?\nThis removes the session and its history permanently and cannot be undone.`,
      danger: true,
      confirmLabel: 'Delete',
    }))) return;
    const dispatched = dispatch('session.delete', { sessionId: s.id });
    setRun({ runId: dispatched.id, name: 'session.delete' });
  }

  return (
    <Row
      className="is-line"
      data-testid={`archived-session-${s.id}`}
      label={s.name ?? t('coding.session.untitled')}
      help={[agentLook(s).name, s.branch, hostTime(s.updated_at) ? formatDayTime(hostTime(s.updated_at)) : null].filter(Boolean).join(' · ')}
      control={(
        <>
          <IconButton size="sm" icon={<Trash2 />} label={t('common.delete')} data-testid={`archived-delete-${s.id}`} disabled={busy} onClick={() => void handleDelete()} />
          <Button size="sm" data-testid={`archived-restore-${s.id}`} disabled={busy} onClick={() => void handleRestore()}>{t('spaces.archived.restore')}</Button>
        </>
      )}
    />
  );
}
