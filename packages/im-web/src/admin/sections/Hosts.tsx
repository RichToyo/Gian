import { useState, type FormEvent } from 'react';
import { adminApi, errorMessage } from '../api';
import { useConsole } from '../context';
import { ago, date, duration, hostState, inviteState, num, plural, until, type HostState } from '../model';
import type { AdminDevice, Invite } from '../types';
import { Gate, Icon, PageHead, Pill, Switch } from '../ui';
import { Av, Card, hostIcon, useJumpTarget } from './shared';

const STATE_PILL: Record<HostState, { tone?: 'ok' | 'warn' | 'danger'; label: string }> = {
  online: { tone: 'ok', label: 'Online' }, offline: { label: 'Offline' }, stale: { tone: 'warn', label: 'Stale' }, revoked: { tone: 'danger', label: 'Unenrolled' }, unknown: { label: 'Unknown' },
};
const platformLabel = (platform: string) => platform === 'ios' ? 'iOS' : platform === 'macos' ? 'macOS' : platform || 'Unknown platform';

export function HostsSection() {
  const ctx = useConsole();
  const { devices, bots, actions, session } = ctx;
  const [showRevoked, setShowRevoked] = useState(false);
  const all = devices.res.data ?? [];
  const active = all.filter(device => !device.revoked_at);
  const revoked = all.filter(device => device.revoked_at);
  const online = active.filter(device => hostState(device) === 'online').length;
  const stale = active.find(device => hostState(device) === 'stale');
  const staleBots = stale ? (bots.res.data ?? []).filter(bot => bot.host_device_id === stale.id && bot.member.status !== 'offboarded') : [];
  const create = <button type="button" className="btn primary" onClick={actions.newInvite}><Icon name="ticket" />New enrollment code</button>;

  return <div className="page">
    <PageHead title="Hosts & Enrollment" sub={devices.res.data ? active.length ? `${plural(active.length, 'device')} enrolled to @${session.member.handle} · ${online} online` : 'No devices enrolled yet' : 'Macs and iPhones enrolled to your account'} actions={active.length ? create : undefined} />
    <Gate res={devices.res} what="The Hosts list" onRetry={() => void devices.reload()}>{() => active.length === 0 ? <>
      <div className="empty"><div className="art"><Icon name="laptop" /></div><h2>Enroll your first Host</h2>
        <p>A Host is a Mac (or your iPhone) running Gian. Once it’s enrolled, its bots show up in Bot Employees and can talk on this server.</p>
        <div className="steps"><div><b>1</b>Create a one-time code</div><div><b>2</b>Paste it in Gian › Settings › Company IM</div><div><b>3</b>The Host appears here</div></div>
        <button type="button" className="btn primary" onClick={actions.newInvite}><Icon name="ticket" />Create enrollment code</button></div>
      <Policy />
    </> : <>
      {stale && <div className="callout warn"><Icon name="clock" /><div><b>{stale.label} hasn’t checked in for {ago(stale.last_active_at).replace(' ago', '')}</b>
        {staleBots.length ? `It still hosts ${plural(staleBots.length, 'bot')} (${staleBots.map(bot => bot.member.display_name).join(', ')}). ` : ''}Unenroll it to revoke its credentials.</div>
        <div className="r"><button type="button" className="btn danger sm" onClick={() => actions.unenroll(stale)}>Unenroll</button></div></div>}
      <section className="card pad0" aria-label="Enrolled devices">
        <div className="lhead" aria-hidden="true"><span className="main">Device</span><span className="col">Status</span><span className="col">Last heartbeat</span><span className="col w80">Bots</span><span className="col">Enrolled</span><span className="acts-sp" /></div>
        <div className="list">{active.map(device => <HostRow key={device.id} device={device} />)}</div>
        {revoked.length > 0 && <div className="ch"><button type="button" className="btn ghost sm" onClick={() => setShowRevoked(!showRevoked)} aria-expanded={showRevoked}>{plural(revoked.length, 'unenrolled device')} · {showRevoked ? 'Hide' : 'Show'}</button></div>}
        {showRevoked && <div className="list">{revoked.map(device => <div className="li dim" key={device.id}><Av icon={hostIcon(device)} /><div className="main"><b>{device.label}</b><small>{platformLabel(device.platform)} · unenrolled {date(device.revoked_at)}</small></div></div>)}</div>}
      </section>
      <div className="grid g-main">
        <Codes />
        <Policy />
      </div>
    </>}</Gate>
  </div>;
}

function HostRow({ device }: { device: AdminDevice }) {
  const { actions, highlight, devices, notify } = useConsole();
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState(device.label);
  const [busy, setBusy] = useState(false);
  const ref = useJumpTarget(highlight === device.id);
  const state = hostState(device);
  const pill = STATE_PILL[state];
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const next = label.trim();
    if (!next || next === device.label) { setEditing(false); setLabel(device.label); return; }
    setBusy(true);
    try {
      const result = await adminApi.renameDevice(device.id, next);
      devices.set(list => list.map(item => item.id === device.id ? { ...item, ...(result?.device ?? {}), label: result?.device?.label ?? next } : item));
      notify(`Renamed to ${next}`);
      setEditing(false);
    } catch (error) { notify(errorMessage(error)); }
    finally { setBusy(false); }
  };
  return <div className={`li${highlight === device.id ? ' sel' : ''}`} ref={ref} id={device.id}>
    <Av icon={hostIcon(device)} />
    <div className="main">{editing ? <form className="rename" onSubmit={save} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setEditing(false); setLabel(device.label); } }}>
      <span className="field box"><input value={label} onChange={event => setLabel(event.target.value)} aria-label={`New label for ${device.label}`} maxLength={80} autoFocus disabled={busy} /></span>
      <button type="submit" className="btn primary sm" disabled={busy}>Save</button><button type="button" className="btn ghost sm" onClick={() => { setEditing(false); setLabel(device.label); }}>Cancel</button></form>
      : <b>{device.label}<button type="button" className="btn ghost icon sm" onClick={() => setEditing(true)} aria-label={`Rename ${device.label}`} title="Rename"><Icon name="pencil" size="sm" /></button></b>}
      <small>{platformLabel(device.platform)} · {device.id}</small>
      <small className="m-meta">{pill.label} · {ago(device.last_active_at)} · {plural(device.bot_count ?? 0, 'bot')}</small></div>
    <span className="col"><Pill tone={pill.tone}>{pill.label}</Pill></span>
    <span className="col">{ago(device.last_active_at)}</span><span className="col w80">{num(device.bot_count)}</span><span className="col">{date(device.enrolled_at)}</span>
    <span className="acts wrap-m"><button type="button" className={`btn sm ${state === 'online' ? 'ghost' : 'danger'}`} onClick={() => actions.unenroll(device)}>Unenroll</button></span>
  </div>;
}

function Codes() {
  const { invites, notify, confirm } = useConsole();
  const revoke = (invite: Invite) => confirm({
    title: `Revoke code ····-${invite.code_suffix}?`, icon: 'ticket', confirmLabel: 'Revoke code',
    body: 'The code stops working right away. Devices already enrolled with other codes are not affected.',
    onConfirm: async () => {
      await adminApi.revokeInvite(invite.id);
      notify(`Code ····-${invite.code_suffix} revoked`);
      void invites.reload();
    },
  });
  return <Card title="Enrollment codes" pad0 right={<span className="muted">One-time · shown in full only once</span>}>
    <Gate res={invites.res} what="Enrollment codes" onRetry={() => void invites.reload()}>{list => {
      const codes = list.filter(invite => invite.purpose === 'desktop_enrollment').slice(0, 8);
      return codes.length ? <div className="list">{codes.map(invite => {
        const state = inviteState(invite);
        return <div className="li" key={invite.id}><Av icon="ticket" /><div className="main"><b><span className="mono">····-{invite.code_suffix}</span>
          {state === 'active' ? <Pill tone="accent">Active</Pill> : state === 'used' ? <Pill tone="ok">Used</Pill> : state === 'revoked' ? <Pill tone="danger">Revoked</Pill> : <Pill>Expired</Pill>}</b>
          <small>{invite.target_name || 'Any device'} · created {date(invite.created_at, true)}</small></div>
          <span className="col w160 hide-m">{state === 'active' ? `Expires ${until(invite.expires_at)}` : state === 'expired' ? `Expired ${date(invite.expires_at)}` : ''}</span>
          <span className="acts auto">{state === 'active' && <button type="button" className="btn danger sm" onClick={() => revoke(invite)}>Revoke</button>}</span></div>;
      })}</div> : <div className="empty sm"><p>No enrollment codes yet.</p></div>;
    }}</Gate>
  </Card>;
}

function Policy() {
  const { settings, status, notify } = useConsole();
  const limits = status.res.data?.limits;
  const toggle = async (next: boolean) => {
    settings.set(value => ({ ...value, allow_new_devices: next }));
    try { const saved = await adminApi.updateSettings({ allow_new_devices: next }); settings.set(() => saved); notify(next ? 'New devices can enroll' : 'New enrollments are paused'); }
    catch (error) { settings.set(value => ({ ...value, allow_new_devices: !next })); notify(errorMessage(error)); }
  };
  return <Card title="Enrollment policy" icon="shield-check">
    <Gate res={settings.res} what="Enrollment policy" onRetry={() => void settings.reload()}>{value => <>
      <div className="ch"><div><b>Allow new devices</b><div className="muted">Codes can enroll Macs and iPhones</div></div><div className="r"><Switch on={Boolean(value.allow_new_devices)} label="Allow new devices" onChange={next => void toggle(next)} /></div></div>
      <dl className="kv"><dt>Default expiry</dt><dd>24 hours</dd><dt>Uses</dt><dd>1 (single use)</dd>
        <dt>Rate limit</dt><dd>{limits?.enroll_rate_limit_max !== undefined ? `${num(limits.enroll_rate_limit_max)} attempts / ${duration(limits.enroll_rate_limit_window_seconds)} / IP` : '—'}</dd></dl>
    </>}</Gate>
  </Card>;
}
