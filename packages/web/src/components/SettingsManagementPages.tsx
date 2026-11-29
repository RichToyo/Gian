import { useEffect, useMemo, useState } from 'react';
import type { Session, Workspace } from '@gian/shared';
import { loadArchivedSessions } from '../api.js';
import { confirm, toast } from '../feedback.js';
import {
  useOperationDispatch,
  useOperationStore,
  waitForRunSettle,
} from '../operations/use-operations.js';
import { useT } from '../i18n/index.js';

const ICONS = {
  archive: 'M21 8v13H3V8 M1 3h22v5H1z M10 12h4',
  search: 'M21 21l-4.3-4.3 M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0z',
  trash: 'M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13',
} as const;

function Icon({ path, size = 16 }: { path: string; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor"
         strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={path} />
    </svg>
  );
}

function PageHeading({ title, action }: { title: string; action?: React.ReactNode }) {
  return (
    <div className="settings-page-heading">
      <h2>{title}</h2>
      {action}
    </div>
  );
}

function SearchField({ value, onChange, placeholder }: {
  value: string;
  onChange(value: string): void;
  placeholder: string;
}) {
  return (
    <label className="settings-search">
      <Icon path={ICONS.search} size={17} />
      <input value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder} />
    </label>
  );
}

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

export function SettingsArchivePage({ workspaces, active = true }: { workspaces: Workspace[]; active?: boolean }) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const store = useOperationStore();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [query, setQuery] = useState('');
  const [agent, setAgent] = useState('none');
  const [workspaceId, setWorkspaceId] = useState('none');
  const [loading, setLoading] = useState(active);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());

  const refresh = async () => {
    setLoading(true);
    try {
      setSessions(await loadArchivedSessions());
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : t('settings.archive.loadFailed') });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { if (active) void refresh(); }, [active]);

  const agents = useMemo(() => [...new Set(sessions.map(session =>
    session.agent_name || session.executor))].sort(), [sessions]);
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

  return (
    <section className="settings-page archive-page" data-testid="settings-archive-page">
      <PageHeading title={t('settings.archive.title')} />
      <div className="management-toolbar">
        <SearchField value={query} onChange={setQuery} placeholder={t('settings.archive.search')} />
        <select value={agent} onChange={event => setAgent(event.target.value)} aria-label={t('settings.archive.agentFilter')}>
          <option value="none">{t('settings.archive.selectAgent')}</option>
          <option value="all">{t('settings.archive.allAgents')}</option>
          {agents.map(value => <option key={value} value={value}>{value}</option>)}
        </select>
        <select value={workspaceId} onChange={event => setWorkspaceId(event.target.value)} aria-label={t('settings.archive.workspaceFilter')}>
          <option value="none">{t('settings.archive.selectWorkspace')}</option>
          <option value="all">{t('settings.archive.allWorkspaces')}</option>
          {workspaces.filter(workspace => workspace.name !== '__gian_root__').map(workspace => (
            <option key={workspace.id} value={workspace.id}>{workspace.name}</option>
          ))}
          <option value="unfiled">{t('coding.sidebar.section.unfiled')}</option>
        </select>
      </div>
      {loading ? <ManagementEmpty>{t('common.loading')}</ManagementEmpty>
        : groups.length === 0 ? <ManagementEmpty>{t('settings.archive.empty')}</ManagementEmpty>
          : groups.map(group => (
            <ManagementGroup key={group.key} name={group.name} count={group.sessions.length} countLabel={t('settings.archive.chats')}>
              {group.sessions.map(session => (
                <div className="management-row" key={session.id}>
                  <div className="management-row-copy">
                    <strong>{displaySessionName(session)}</strong>
                    <span>{session.agent_name || session.executor} · {displayDate(session.updated_at)}</span>
                  </div>
                  <div className="management-row-actions">
                    <button className="iconbtn management-trash" title={t('common.delete')} aria-label={t('common.delete')}
                            disabled={busyIds.has(session.id)} onClick={() => void run(session, 'delete')}>
                      <Icon path={ICONS.trash} />
                    </button>
                    <button className="btn sm secondary management-primary-action" disabled={busyIds.has(session.id)}
                            onClick={() => void run(session, 'restore')}>
                      {t('settings.archive.unarchive')}
                    </button>
                  </div>
                </div>
              ))}
            </ManagementGroup>
          ))}
    </section>
  );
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

function ManagementGroup({ name, count, countLabel, children }: {
  name: string;
  count: number;
  countLabel: string;
  children: React.ReactNode;
}) {
  return (
    <section className="management-group">
      <div className="management-group-heading">
        <strong>{name}</strong>
        <span>{count} {countLabel}</span>
      </div>
      <div className="management-list">{children}</div>
    </section>
  );
}

function ManagementEmpty({ children }: { children: React.ReactNode }) {
  return <div className="management-empty">{children}</div>;
}
