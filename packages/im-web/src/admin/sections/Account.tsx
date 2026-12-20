import { useState, type FormEvent } from 'react';
import { adminApi, errorMessage } from '../api';
import { useConsole } from '../context';
import { ago, date, initials, plural, until } from '../model';
import type { AuditEvent, Settings } from '../types';
import { Gate, PageHead, Pill, Switch, useResource } from '../ui';
import { Av, Card, LimitsList, useJumpTarget } from './shared';

const MiB = 1024 * 1024;
const MAX_ATTACHMENT_MB = 100;

export function AccountSection() {
  const ctx = useConsole();
  const { session, actions } = ctx;
  return <div className="page">
    <PageHead title="Account & Security" sub="Owner profile, sign-in, sessions and server limits" />
    <div className="grid g2">
      <section className="card" aria-label="Owner profile">
        <div className="ch"><Av className="lg round" color="var(--c-ember)" text={initials(session.member.display_name)} src={session.member.avatar_url} alt={session.member.display_name} />
          <div><h2>{session.member.display_name}</h2><div className="muted">@{session.member.handle} · Owner of {session.company.name}</div></div></div>
        <dl className="kv"><dt>Member ID</dt><dd className="mono">{session.member.id}</dd><dt>Company</dt><dd>{session.company.name}</dd>
          <dt>This session</dt><dd>Expires {until(session.expires_at)}</dd></dl>
        <div className="ch"><div><b>Appearance</b><div className="muted">System follows your device setting</div></div><div className="r">
          <div className="seg" role="radiogroup" aria-label="Theme">{(['system', 'light', 'dark'] as const).map(choice =>
            <button type="button" role="radio" aria-checked={ctx.themeChoice === choice} key={choice} className={ctx.themeChoice === choice ? 'on' : ''} onClick={() => ctx.setTheme(choice)}>{choice[0]!.toUpperCase() + choice.slice(1)}</button>)}</div></div></div>
      </section>
      <Card title="Sign-in" icon="key-round">
        <div className="list noav">
          <div className="li"><div className="main"><b>Password</b><small>15 to 128 characters</small></div><span className="acts auto"><button type="button" className="btn sm" onClick={actions.changePassword}>Change</button></span></div>
          <div className="li"><div className="main"><b>Authenticator (TOTP)<Pill tone="ok">On</Pill></b><small>Required to sign in, offboard and delete</small></div></div>
          <div className="li"><div className="main"><b>Recovery codes</b><small>Each works once if you lose your authenticator</small></div><span className="acts auto"><button type="button" className="btn sm" onClick={actions.regenerateRecovery}>Regenerate</button></span></div>
        </div>
      </Card>
    </div>
    <Sessions />
    <div className="grid g2">
      <Limits />
      <Audit />
    </div>
  </div>;
}

function Sessions() {
  const { ownerId, actions, notify } = useConsole();
  const sessions = useResource(() => adminApi.sessions(ownerId), [ownerId]);
  const revoke = async (id: string, label: string) => {
    try { await adminApi.revokeSession(id); notify(`${label} signed out`); } catch (error) { notify(errorMessage(error)); }
    void sessions.reload();
  };
  return <Card title="Active sessions" pad0 right={<button type="button" className="btn danger sm" onClick={actions.signOutAll}>Sign out all</button>}>
    <Gate res={sessions.res} what="Session management" onRetry={() => void sessions.reload()}>{list => <>
      {list.length ? <div className="list">{list.map(item => {
        const ios = /ios|iphone/i.test(`${item.device_label} ${item.user_agent ?? ''}`);
        return <div className="li" key={item.id}><Av icon={ios ? 'smartphone' : 'globe'} /><div className="main"><b>{item.device_label || 'Unknown browser'}{item.current && <Pill tone="accent">This browser</Pill>}</b><small>{item.ip ?? 'Unknown IP'}</small>
          <small className="m-meta">Active {ago(item.last_active_at)} · expires {until(item.expires_at)}</small></div>
          <span className="col w200">Signed in {date(item.created_at, true)}</span><span className="col w160">Active {ago(item.last_active_at)}</span><span className="col w160">Expires {until(item.expires_at)}</span>
          <span className="acts auto">{!item.current && <button type="button" className="btn ghost sm" onClick={() => void revoke(item.id, item.device_label)}>Revoke</button>}</span></div>;
      })}</div> : <div className="empty sm"><p>No active sessions.</p></div>}
      <div className="ch"><span className="muted">Sessions end after 30 min idle or 12 h in total.</span></div>
    </>}</Gate>
  </Card>;
}

function Limits() {
  const { settings, status, notify } = useConsole();
  const [mb, setMb] = useState<string | null>(null);
  const save = async (update: Partial<Settings>, message: string) => {
    const before = settings.res.data;
    settings.set(value => ({ ...value, ...update }));
    try { const saved = await adminApi.updateSettings(update); settings.set(() => saved); notify(message); return true; }
    catch (error) { if (before) settings.set(() => before); notify(errorMessage(error)); return false; }
  };
  return <Card title="Server limits" icon="sliders-horizontal">
    <Gate res={settings.res} what="Server settings" onRetry={() => void settings.reload()}>{value => {
      const current = String(Math.round((value.max_attachment_bytes ?? 0) / MiB) || '');
      const draft = mb ?? current;
      const parsed = Number(draft);
      const valid = Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_ATTACHMENT_MB;
      const submit = async (event: FormEvent) => { event.preventDefault(); if (valid && draft !== current && await save({ max_attachment_bytes: parsed * MiB }, `Max attachment size is now ${parsed} MB`)) setMb(null); };
      return <>
        <form className="ch" onSubmit={submit}><div><b>Max attachment size</b><div className="muted">1 – {MAX_ATTACHMENT_MB} MB</div></div><div className="r">
          <span className="field box narrow"><input inputMode="numeric" value={draft} onChange={event => setMb(event.target.value.replace(/\D/g, ''))} aria-label="Maximum attachment size in MB" /><span>MB</span></span>
          {draft !== current && <button type="submit" className="btn primary sm" disabled={!valid}>Save</button>}</div></form>
        <div className="ch"><div><b>Open registration</b><div className="muted">Invited people can create Web accounts</div></div><div className="r"><Switch on={Boolean(value.allow_registration)} label="Open registration" onChange={next => void save({ allow_registration: next }, next ? 'Registration opened' : 'Registration closed')} /></div></div>
        <div className="ch"><div><b>Allow new devices</b><div className="muted">Enrollment codes can be redeemed</div></div><div className="r"><Switch on={Boolean(value.allow_new_devices)} label="Allow new devices (limits)" onChange={next => void save({ allow_new_devices: next }, next ? 'New devices can enroll' : 'New enrollments are paused')} /></div></div>
        {status.res.state === 'ready' && <><LimitsList status={status.res.data} /><div className="muted">Read-only rows come from the server environment.</div></>}
      </>;
    }}</Gate>
  </Card>;
}

const auditLabel = (event: AuditEvent) => [event.target_type, event.target_id].filter(Boolean).join(' ') || '—';

function Audit() {
  const { highlight } = useConsole();
  const [failures, setFailures] = useState(false);
  const audit = useResource(() => adminApi.audit(failures ? 'result=failure' : ''), [failures]);
  const ref = useJumpTarget(highlight === 'audit');
  const failed = audit.res.data?.summary?.failed_logins_today;
  return <div ref={ref}><Card title="Audit log" pad0 id="audit" right={<>{typeof failed === 'number' && failed > 0 && <Pill tone="warn">{plural(failed, 'failed sign-in')} today</Pill>}
    <div className="seg" role="radiogroup" aria-label="Audit filter"><button type="button" role="radio" aria-checked={!failures} className={!failures ? 'on' : ''} onClick={() => setFailures(false)}>All</button>
      <button type="button" role="radio" aria-checked={failures} className={failures ? 'on' : ''} onClick={() => setFailures(true)}>Failures</button></div></>}>
    <Gate res={audit.res} what="The audit log" onRetry={() => void audit.reload()}>{data => data.events.length ? <div className="list">{data.events.slice(0, 12).map(event =>
      <div className="li" key={event.id}><Av icon={event.result === 'failure' ? 'circle-x' : 'circle-check'} /><div className="main"><b className="mono">{event.action}</b><small>{auditLabel(event)}{event.ip ? ` · ${event.ip}` : ''}</small></div>
        <span className="col w80 r">{ago(event.created_at)}</span></div>)}</div> : <div className="empty sm"><p>No audit events{failures ? ' with failures' : ''}.</p></div>}</Gate>
  </Card></div>;
}
