import { useCallback, useEffect, useMemo, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { AuditEvent } from '../api/contract';
import { adminApi, type AuditResponse } from './api';
import { Badge, Empty, errorMessage, formatDate, Loading, metadataSummary, Notice } from './ui';

export function AuditModule() {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [actor, setActor] = useState('');
  const [action, setAction] = useState('');
  const [result, setResult] = useState('');
  const [range, setRange] = useState('7');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async (cursor?: string) => {
    if (!cursor) setLoading(true);
    const from = new Date(Date.now() - Number(range) * 86400000).toISOString();
    const params = new URLSearchParams({ from });
    if (actor) params.set('actor', actor);
    if (action) params.set('action', action);
    if (cursor) params.set('cursor', cursor);
    try {
      const response = await adminApi<AuditResponse>(`/admin/audit?${params}`);
      setEvents(current => cursor ? [...current, ...response.events] : response.events);
      setNextCursor(response.next_cursor);
      setError('');
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setLoading(false); }
  }, [actor, action, range]);
  useEffect(() => { void load(); }, [load]);

  const filtered = useMemo(() => events.filter(event => !result || event.result === result), [events, result]);
  const failedToday = events.filter(event => event.action === 'auth.login_failed' && event.result === 'failure' && new Date(event.created_at).toDateString() === new Date().toDateString()).length;
  const applyFailedFilter = () => { setAction('auth.login_failed'); setResult('failure'); setRange('1'); };
  const rows = (event: AuditEvent) => <><td>{formatDate(event.created_at)}</td><td><strong>{event.action}</strong><span className="admin-subline">{metadataSummary(event.changes)}</span></td><td>{event.actor_id ?? 'System'}</td><td>{event.target_type ? `${event.target_type}: ${event.target_id ?? ''}` : 'None'}</td><td><Badge tone={event.result === 'success' ? 'success' : 'danger'}>{event.result}</Badge></td></>;

  return <>
    <div className="admin-page-heading"><div><h1>Audit & Security</h1><p>Append-only, redacted company activity</p></div></div>
    <button className="admin-metric" onClick={applyFailedFilter}><ShieldAlert size={22} /><span><strong>{failedToday}</strong><small>Failed logins in the loaded range for today</small></span><span>Apply filter</span></button>
    <div className="admin-toolbar admin-filters"><label>Range<select aria-label="Time range" value={range} onChange={event => setRange(event.target.value)}><option value="1">Today</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option></select></label>
      <label>Event type<select aria-label="Event type" value={action} onChange={event => setAction(event.target.value)}><option value="">All events</option><option value="auth.login_failed">Failed login</option><option value="invite.created">Invite created</option><option value="settings.updated">Settings updated</option><option value="member.offboarded">Member offboarded</option><option value="channel.updated">Channel changed</option></select></label>
      <label>Outcome<select aria-label="Outcome" value={result} onChange={event => setResult(event.target.value)}><option value="">All outcomes</option><option value="success">Success</option><option value="failure">Failure</option></select></label>
      <input aria-label="Actor ID" placeholder="Actor ID" value={actor} onChange={event => setActor(event.target.value)} /></div>
    {error && <Notice>{error}</Notice>}
    {loading ? <Loading /> : !filtered.length ? <Empty>No events match these filters.</Empty> : <>
      <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Timestamp</th><th>Event and metadata</th><th>Actor</th><th>Target</th><th>Outcome</th></tr></thead><tbody>{filtered.map(event => <tr key={event.id}>{rows(event)}</tr>)}</tbody></table></div>
      <div className="admin-card-list">{filtered.map(event => <article className="admin-card" key={event.id}><strong>{event.action} <Badge tone={event.result === 'success' ? 'success' : 'danger'}>{event.result}</Badge></strong><span>{formatDate(event.created_at)} · {event.actor_id ?? 'System'}</span><span>{event.target_type ?? 'No target'} · {metadataSummary(event.changes)}</span></article>)}</div>
    </>}
    {nextCursor && <button className="admin-button admin-load-more" onClick={() => void load(nextCursor)}>Load more</button>}
  </>;
}
