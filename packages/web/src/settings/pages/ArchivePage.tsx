import { useEffect, useMemo, useRef, useState } from 'react';
import { Search, Trash2 } from 'lucide-react';
import { formatDayTime, type Session } from '@gian/shared';
import { loadArchivedSessions } from '../../api.js';
import { confirm, toast } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import {
  useOperationDispatchOptional,
  useOperationStoreOptional,
  waitForRunSettle,
} from '../../operations/use-operations.js';
import { hostTime } from '../../utils/host-time.js';
import { Button, EmptyLine, IconButton, Input, Row, Section, Select } from '../../ui/index.js';
import { useSettingsAppData } from '../host.js';
import type { SettingsPageProps } from '../registry.js';
import { SettingsPageBody } from './page-kit.js';

function displaySessionName(session: Session): string {
  return session.name?.trim() || `Session ${session.id.slice(0, 8)}`;
}


/** How many rows a large archive gets at a time. */
const STEP = 50;

/** The first rows of a long list, and more of them each time its end comes
 *  near. `of` changes with what is listed: then it starts over. */
function useSteps(total: number, of: string) {
  const [{ shown, list }, setSteps] = useState({ shown: STEP, list: of });
  const now = list === of ? shown : STEP;
  const end = useRef<HTMLButtonElement>(null);
  const more = () => setSteps({ shown: now + STEP, list: of });
  const next = useRef(more);
  next.current = more;
  useEffect(() => {
    if (!end.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) next.current(); }, { rootMargin: '400px 0px' });
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [now, of, total]);
  return { shown: Math.min(now, total), end, more };
}

/**
 * Settings › Archive (v0.8.2 WS-3b; audit S-10): every archived chat, the
 * last one archived first (v0.8.5). A search and two filters, by Agent and by
 * Repo, make it less. Unarchive and Delete go through the `session.archive`
 * and `session.delete` operations.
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
  const [agent, setAgent] = useState('all');
  const [workspaceId, setWorkspaceId] = useState('all');
  const [loading, setLoading] = useState(true);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    let alive = true;
    setLoading(true);
    loadArchivedSessions()
      .then(items => { if (alive) setSessions([...items].sort((a, b) => hostTime(b.updated_at) - hostTime(a.updated_at))); })
      .catch(error => {
        if (alive) toast({ kind: 'error', message: error instanceof Error ? error.message : t('settings.archive.loadFailed') });
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
    // Loaded once per visit, as before; `t` only words the error.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const agents = useMemo(() => [...new Set(sessions.map(session => session.agent_name || session.executor))].sort(), [sessions]);
  const needle = query.trim().toLocaleLowerCase();
  const filtered = sessions.filter(session => {
    if (needle && !displaySessionName(session).toLocaleLowerCase().includes(needle)) return false;
    if (agent !== 'all' && (session.agent_name || session.executor) !== agent) return false;
    if (workspaceId !== 'all' && (session.workspace_id ?? 'unfiled') !== workspaceId) return false;
    return true;
  });
  const steps = useSteps(filtered.length, `${agent}\n${workspaceId}\n${needle}`);
  const repoOf = (id: string | null) => workspaces.find(workspace => workspace.id === id)?.name ?? t('coding.sidebar.section.unfiled');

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
        <Input className="set-search-grow" type="search" icon={<Search aria-hidden />} value={query} onChange={event => setQuery(event.target.value)} placeholder={t('settings.archive.search')} />
        <Select value={agent} onValueChange={setAgent} aria-label={t('settings.archive.agentFilter')} options={[
          { value: 'all', label: t('settings.archive.allAgents') },
          ...agents.map(value => ({ value, label: value })),
        ]} />
        <Select value={workspaceId} onValueChange={setWorkspaceId} aria-label={t('settings.archive.workspaceFilter')} options={[
          { value: 'all', label: t('settings.archive.allWorkspaces') },
          ...workspaces.filter(workspace => workspace.name !== '__gian_root__').map(workspace => ({ value: workspace.id, label: workspace.name })),
          { value: 'unfiled', label: t('coding.sidebar.section.unfiled') },
        ]} />
      </div>
      <Section aside={!loading && filtered.length > 0 && count(filtered.length)}>
        {(loading || filtered.length === 0) && (
          <EmptyLine busy={loading}>{t(loading ? 'common.loading' : sessions.length === 0 ? 'settings.archive.none' : 'settings.archive.empty')}</EmptyLine>
        )}
        {filtered.slice(0, steps.shown).map(session => (
          <Row
            key={session.id}
            className="is-line"
            label={displaySessionName(session)}
            help={[session.agent_name || session.executor, repoOf(session.workspace_id), hostTime(session.updated_at) ? formatDayTime(hostTime(session.updated_at)) : null].filter(Boolean).join(' · ')}
            control={(
              <>
                <IconButton
                  size="sm"
                  label={t('common.delete')}
                  icon={<Trash2 />}
                  disabled={busyIds.has(session.id) || !dispatch}
                  onClick={() => void run(session, 'delete')}
                />
                <Button
                  size="sm"
                  disabled={busyIds.has(session.id) || !dispatch}
                  onClick={() => void run(session, 'restore')}
                >
                  {t('settings.archive.unarchive')}
                </Button>
              </>
            )}
          />
        ))}
        {steps.shown < filtered.length && (
          <Button ref={steps.end} size="sm" variant="ghost" data-testid="archive-more" onClick={steps.more}>
            {t('settings.archive.more').replace('{n}', String(filtered.length - steps.shown))}
          </Button>
        )}
      </Section>
    </div>
  );
}
