import { useState } from 'react';
import { adminApi } from '../api';
import { useConsole } from '../context';
import { ago, bytes, clock, date, duration, hostState, num, plural, type AttentionItem } from '../model';
import { Gate, Icon, LoadError, NotAvailable, PageHead, Pill, Skeleton, useResource } from '../ui';
import type { LogFilter } from '../types';
import { Av, Card, LimitsList, hostIcon } from './shared';

// The server keeps only warn and error entries (and rejects level=info), so "All" is both.
const LEVELS: Array<{ id: LogFilter; label: string }> = [{ id: '', label: 'All' }, { id: 'error', label: 'Errors' }, { id: 'warn', label: 'Warnings' }];
const SHOWN = 8;

export function OverviewSection({ attention }: { attention: AttentionItem[] }) {
  const ctx = useConsole();
  const { status, devices, apns, actions } = ctx;
  const s = status.res.data;
  const unreachable = status.res.state === 'error';
  const deviceList = (devices.res.data ?? []).filter(device => !device.revoked_at);
  const states = deviceList.map(device => hostState(device));
  const online = states.filter(state => state === 'online').length;
  const offline = states.filter(state => state === 'offline').length;
  const stale = states.filter(state => state === 'stale').length;
  const ws = s?.ws_connections;
  const iphone = deviceList.find(device => device.platform === 'ios');
  const statusMissing = status.res.state === 'missing';

  return <div className="page">
    <PageHead title="Overview" sub={s ? `${location.host} · Gian-IM ${s.version ?? '—'} · commit ${s.commit ?? '—'}` : location.host}
      actions={<button type="button" className="btn ghost" onClick={actions.refreshAll}><Icon name="refresh-cw" />Refresh</button>} />
    {unreachable && <div className="callout danger" role="alert"><Icon name="wifi-off" /><div><b>Can’t reach {location.host}</b>
      {s && ctx.status.checkedAt ? `Numbers below are the last snapshot. The console retries every 15 s.` : 'The console retries every 15 s.'}</div>
      <div className="r"><button type="button" className="btn sm" onClick={() => void status.reload()}><Icon name="refresh-cw" size="sm" />Retry now</button></div></div>}

    <div className={`grid${unreachable && s ? ' stale' : ''}`}>
      <div className="grid g4">
        <div className="card stat"><div className="l"><span className={`dot ${s?.status === 'ok' ? 'ok' : s ? 'warn' : ''}`} />Server{s && s.status !== 'ok' && <Pill tone="warn">{s.status}</Pill>}</div>
          <div className="v">{s ? duration(s.uptime_seconds) : '—'}</div><div className="sub">{s?.started_at ? `Up since ${date(s.started_at, true)}` : statusMissing ? 'Status endpoint not deployed' : 'Uptime'}</div></div>
        <div className="card stat"><div className="l"><Icon name="radio" size="sm" />WebSocket connections</div><div className="v">{num(ws?.total)}</div>
          <div className="sub">{ws ? `${plural(ws.hosts ?? 0, 'Mac Host')} · ${plural(ws.ios ?? 0, 'iPhone')} · ${plural(ws.web ?? 0, 'browser')}` : '—'}</div></div>
        <div className="card stat"><div className="l"><Icon name="laptop" size="sm" />Hosts online</div>
          <div className="v">{devices.res.data ? <>{online}<small>/ {deviceList.length}</small></> : '—'}</div>
          <div className="sub">{devices.res.data ? [offline && `${offline} offline`, stale && `${stale} stale`].filter(Boolean).join(' · ') || 'All Hosts online' : '—'}</div></div>
        <div className="card stat"><div className="l"><Icon name="database" size="sm" />Database</div><div className="v">{typeof s?.db?.ping_ms === 'number' ? <>{s.db.ping_ms}<small>ms</small></> : '—'}</div>
          <div className="sub">{s?.db ? `${s.db.status === 'ok' ? 'OK' : s.db.status ?? '—'} · ${bytes(s.db.size_bytes)}` : '—'}</div></div>
      </div>
      {statusMissing && <NotAvailable what="Server status (uptime, connections, database)" />}

      <div className="grid g-main">
        <div className="grid">
          <NeedsAttention items={attention} loading={!devices.res.data && devices.res.state === 'loading'} />
          <Logs />
        </div>
        <div className="grid">
          <Card title="Hosts" pad0 right={<button type="button" className="btn ghost sm" onClick={() => ctx.go('/admin/hosts')}>Manage<Icon name="chevron-right" size="sm" /></button>}>
            <Gate res={devices.res} what="The Hosts list" onRetry={() => void devices.reload()}>{() => deviceList.length ? <div className="list">{deviceList.map(device => {
              const state = hostState(device);
              return <div className="li" key={device.id}><Av icon={hostIcon(device)} /><div className="main"><b>{device.label}</b><small>{plural(device.bot_count ?? 0, 'bot')} · {state === 'online' ? `heartbeat ${ago(device.last_active_at)}` : `last seen ${ago(device.last_active_at)}`}</small></div>
                <span className={`dot ${state === 'online' ? 'ok' : state === 'stale' ? 'warn' : ''}`} role="img" aria-label={state} /></div>;
            })}</div> : <div className="empty sm"><p>No Hosts enrolled yet.</p></div>}</Gate>
          </Card>
          <Card title="Push (APNs)" icon="bell-ring" right={apns.res.data ? apns.res.data.configured ? <Pill tone="ok" icon="check">Configured</Pill> : <Pill tone="warn">Not configured</Pill> : null}>
            <Gate res={apns.res} what="Push configuration" onRetry={() => void apns.reload()}>{config => config.configured ? <>
              <dl className="kv">
                <dt>Environment</dt><dd>{config.environment === 'sandbox' ? 'Sandbox' : config.environment === 'production' ? 'Production' : config.environment || '—'}</dd>
                <dt>Team · Key ID</dt><dd className="mono">{config.team_id || '—'} · {config.key_id || '—'}</dd>
                <dt>Topic</dt><dd className="mono">{config.topic || '—'}</dd>
                <dt>Signing key</dt><dd>{config.has_p8_key ? 'On file (write-only)' : 'Missing'}</dd>
                <dt>Last 24 h</dt><dd>{num(config.stats_24h?.sent)} sent · {num(config.stats_24h?.failed)} failed</dd>
                {config.updated_at && <><dt>Updated</dt><dd>{date(config.updated_at)}</dd></>}
              </dl>
              <div className="toolbar"><button type="button" className="btn primary sm" onClick={() => void actions.testPush()}><Icon name="send" size="sm" />Send test push</button>
                {iphone && <span className="muted">to {iphone.label}</span>}<div className="r"><button type="button" className="btn ghost sm" onClick={actions.editApns}>Edit</button></div></div>
            </> : <>
              <p className="t2">Gian iOS gets no notifications from this server until an Apple key is configured.</p>
              <div className="toolbar"><button type="button" className="btn primary sm" onClick={actions.editApns}><Icon name="bell-ring" size="sm" />Configure push</button></div>
            </>}</Gate>
          </Card>
          <Card title="Limits" icon="sliders-horizontal">
            {statusMissing ? <NotAvailable /> : status.res.data ? <LimitsList status={status.res.data} /> : status.res.state === 'error' ? <LoadError error={status.res.error} /> : <Skeleton />}
          </Card>
        </div>
      </div>
    </div>
  </div>;
}

function NeedsAttention({ items, loading }: { items: AttentionItem[]; loading: boolean }) {
  const { actions, go } = useConsole();
  const run = (item: AttentionItem) => {
    const action = item.action;
    if (action.kind === 'unenroll') actions.unenroll(action.device);
    else if (action.kind === 'offboard') actions.offboard(action.bot);
    else if (action.kind === 'go') go(action.to);
    else if (action.kind === 'backup') void actions.backupNow();
    else if (action.kind === 'apns') actions.editApns();
    else actions.deleteConversation(action.conversation);
  };
  return <Card title="Needs attention" icon="inbox" pad0 className="todo" id="attention" right={items.length ? <Pill tone={items.some(item => item.severity === 'danger') ? 'danger' : 'warn'}>{items.length}</Pill> : null}>
    {loading ? <Skeleton /> : items.length ? <div className="list" role="list">{items.map(item =>
      <div className="li" role="listitem" key={item.id} data-testid={`attention-${item.id}`}><span className={`sev ${item.severity}`} aria-label={item.severity} role="img" /><Icon name={item.icon} />
        <div className="main"><b>{item.title}</b><small>{item.detail}</small></div>
        <span className="acts auto"><button type="button" className={`btn sm${item.action.kind === 'unenroll' || item.action.kind === 'offboard' || item.action.kind === 'delete-conversation' ? ' danger' : ''}`} onClick={() => run(item)}>{item.actionLabel}</button></span></div>)}
    </div> : <div className="li"><span className="sev" /><Icon name="circle-check" /><div className="main"><b>All clear</b><small>Nothing needs your attention right now.</small></div></div>}
  </Card>;
}

function Logs() {
  const [level, setLevel] = useState<LogFilter>('');
  const [all, setAll] = useState(false);
  const logs = useResource(() => adminApi.logs(level, 50), [level]);
  const entries = logs.res.data ?? [];
  const errors = entries.filter(entry => entry.level === 'error').length;
  const warnings = entries.filter(entry => entry.level === 'warn').length;
  const shown = all ? entries : entries.slice(0, SHOWN);
  return <Card title="Recent server logs" pad0 right={logs.res.state !== 'missing' && <div className="seg" role="radiogroup" aria-label="Log level">{LEVELS.map(item =>
    <button type="button" role="radio" aria-checked={level === item.id} key={item.id} className={level === item.id ? 'on' : ''} onClick={() => { setLevel(item.id); setAll(false); }}>{item.label}</button>)}</div>}>
    <Gate res={logs.res} what="Server logs" onRetry={() => void logs.reload()}>{() => entries.length ? <>
      <div className="list">{shown.map((entry, index) => <div className="log" key={`${entry.timestamp}-${index}`} title={entry.detail}>
        <time dateTime={entry.timestamp}>{clock(entry.timestamp)}</time>
        <span className="lv"><Pill tone={entry.level === 'error' ? 'danger' : entry.level === 'warn' ? 'warn' : undefined}>{entry.level}</Pill></span>
        <span className="src">{entry.source}</span><span className="msg">{entry.message}</span></div>)}</div>
      <div className="ch"><span className="muted">Showing {shown.length} of the last {entries.length}{level ? '' : ` · ${plural(errors, 'error')}, ${plural(warnings, 'warning')}`}</span>
        {entries.length > SHOWN && <div className="r"><button type="button" className="btn ghost sm" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${entries.length}`}<Icon name="chevron-right" size="sm" /></button></div>}</div>
    </> : <div className="empty sm"><p>No {level ? `${LEVELS.find(item => item.id === level)?.label.toLowerCase()} ` : ''}log entries.</p></div>}</Gate>
  </Card>;
}
