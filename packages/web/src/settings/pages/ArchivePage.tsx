import { useEffect, useMemo, useState } from 'react';
import { Search, Trash2 } from 'lucide-react';
import type { Session, Workspace } from '@gian/shared';
import { loadArchivedSessions } from '../../api.js';
import { confirm, toast } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import {
  useOperationDispatchOptional,
  useOperationStoreOptional,
  waitForRunSettle,
} from '../../operations/use-operations.js';
import { Button, Card, IconButton, Row, Section, Select } from '../../ui/index.js';
import { useSettingsAppData } from '../host.js';
import type { SettingsPageProps } from '../registry.js';
import { SettingsPageBody } from './page-kit.js';

function workspaceLabel(workspaces: Workspace[], id: string | null): string {
  return workspaces.find(workspace => workspace.id === id)?.name ?? 'Unfiled';
}

function displaySessionName(session: Session): string {
  return session.name?.trim() || `Session ${session.id.slice(0, 8)}`;
}

function displayDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('en', {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(date);
}

function groupSessions(sessions: Session[], workspaces: Workspace[]) {
  const order = new Map(workspaces.map((workspace, index) => [workspace.id, index]));
  const grouped = new Map<string, Session[]>();
  for (const session of sessions) {
    const key = session.workspace_id ?? 'unfiled';
    grouped.set(key, [...(grouped.get(key) ?? []), session]);
  }
  return [...grouped.entries()]
    .sort(([left], [right]) => (order.get(left) ?? Number.MAX_SAFE_INTEGER) - (order.get(right) ?? Number.MAX_SAFE_INTEGER))
    .map(([key, items]) => ({ key, name: workspaceLabel(workspaces, key === 'unfiled' ? null : key), sessions: items }));
}

/**
 * Settings › Archive (v0.8.2 WS-3b; audit S-10): archived chats with a
 * search and Agent / Repo filters, grouped by workspace, in the page
 * column like every other page. Unarchive and Delete go through the
 * `session.archive` and `session.delete` operations. Nothing is listed
 * until both filters are picked. Was General › More › Archive.
 */
export function ArchivePage({ config }: SettingsPageProps) {
  return (
    <SettingsPageBody testId="settings8-archive" sections={['archive']} config={config}>
      {() => <ArchiveBody />}
    </SettingsPageBody>
  );
}

function ArchiveBody() {
  const t = useT();
  const { workspaces } = useSettingsAppData();
  const dispatch = useOperationDispatchOptional();
  const store = useOperationStoreOptional();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [query, setQuery] = useState('');
  const [agent, setAgent] = useState('none');
  const [workspaceId, setWorkspaceId] = useState('none');
  const [loading, setLoading] = useState(true);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    let alive = true;
    setLoading(true);
    loadArchivedSessions()
      .then(items => { if (alive) setSessions(items); })
      .catch(error => {
        if (alive) toast({ kind: 'error', message: error instanceof Error ? error.message : t('settings.archive.loadFailed') });
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
    // Loaded once per visit, as before; `t` only words the error.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const agents = useMemo(() => [...new Set(sessions.map(session => session.agent_name || session.executor))].sort(), [sessions]);
  const filtered = sessions.filter(session => {
    if (agent === 'none' || workspaceId === 'none') return false;
    const needle = query.trim().toLocaleLowerCase();
    if (needle && !displaySessionName(session).toLocaleLowerCase().includes(needle)) return false;
    if (agent !== 'all' && (session.agent_name || session.executor) !== agent) return false;
    if (workspaceId !== 'all' && (session.workspace_id ?? 'unfiled') !== workspaceId) return false;
    return true;
  });
  const groups = groupSessions(filtered, workspaces);

  async function run(session: Session, action: 'restore' | 'delete') {
    if (!dispatch || !store) return;
    if (action === 'delete') {
      const accepted = await confirm({
        title: t('settings.archive.deleteTitle'),
        message: t('settings.archive.deleteMessage').replace('{name}', displaySessionName(session)),
        confirmLabel: t('common.delete'),
        danger: true,
      });
      if (!accepted) return;
    }
    setBusyIds(current => new Set(current).add(session.id));
    const operation = action === 'restore'
      ? dispatch('session.archive', { sessionId: session.id, archived: false })
      : dispatch('session.delete', { sessionId: session.id });
    const settled = await waitForRunSettle(store, operation.id);
    setBusyIds(current => {
      const next = new Set(current);
      next.delete(session.id);
      return next;
    });
    if (settled.phase !== 'confirmed') {
      toast({ kind: 'error', message: settled.error ?? t('settings.archive.actionFailed') });
      return;
    }
    setSessions(current => current.filter(candidate => candidate.id !== session.id));
  }

  const count = (n: number) => (n === 1 ? t('settings8.archive.count.one') : t('settings8.archive.count.many').replace('{n}', String(n)));

  return (
    <div id="settings-section-archive" data-settings-section="archive" data-testid="settings-archive-page">
      <div className="set-toolbar">
        <label className="set-search set-search-grow">
          <Search aria-hidden />
          <input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder={t('settings.archive.search')} />
        </label>
        <Select size="sm" value={agent} onChange={event => setAgent(event.target.value)} aria-label={t('settings.archive.agentFilter')}>
          <option value="none">{t('settings.archive.selectAgent')}</option>
          <option value="all">{t('settings.archive.allAgents')}</option>
          {agents.map(value => <option key={value} value={value}>{value}</option>)}
        </Select>
        <Select size="sm" value={workspaceId} onChange={event => setWorkspaceId(event.target.value)} aria-label={t('settings.archive.workspaceFilter')}>
          <option value="none">{t('settings.archive.selectWorkspace')}</option>
          <option value="all">{t('settings.archive.allWorkspaces')}</option>
          {workspaces.filter(workspace => workspace.name !== '__gian_root__').map(workspace => (
            <option key={workspace.id} value={workspace.id}>{workspace.name}</option>
          ))}
          <option value="unfiled">{t('coding.sidebar.section.unfiled')}</option>
        </Select>
      </div>
      {loading || groups.length === 0 ? (
        <Section>
          <Card variant="padded" className="set-empty-card">
            {loading ? t('common.loading') : t('settings.archive.empty')}
          </Card>
        </Section>
      ) : groups.map(group => (
        <Section key={group.key} title={group.name} aside={count(group.sessions.length)}>
          <Card>
            {group.sessions.map(session => (
              <Row
                key={session.id}
                className="management-row"
                label={displaySessionName(session)}
                help={`${session.agent_name || session.executor} · ${displayDate(session.updated_at)}`}
                control={(
                  <div className="management-row-actions">
                    <IconButton
                      size="sm"
                      className="management-trash"
                      label={t('common.delete')}
                      icon={<Trash2 size={14} />}
                      disabled={busyIds.has(session.id) || !dispatch}
                      onClick={() => void run(session, 'delete')}
                    />
                    <Button
                      size="sm"
                      className="management-primary-action"
                      disabled={busyIds.has(session.id) || !dispatch}
                      onClick={() => void run(session, 'restore')}
                    >
                      {t('settings.archive.unarchive')}
                    </Button>
                  </div>
                )}
              />
            ))}
          </Card>
        </Section>
      ))}
    </div>
  );
}
