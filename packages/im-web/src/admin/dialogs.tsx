import { useEffect, useState, type FormEvent } from 'react';
import { OtpInput } from '../components/OtpInput';
import { RecoveryCodes } from '../features/auth/RecoveryCodes';
import { adminApi, errorMessage } from './api';
import { date, until } from './model';
import type { ApnsConfig, CreateInviteResponse } from './types';
import { Icon, Modal } from './ui';

function ErrorNote({ error }: { error: string }) {
  return error ? <div className="callout danger" role="alert"><Icon name="triangle-alert" /><div>{error}</div></div> : null;
}

const TTL = [{ label: '1 hour', seconds: 3600 }, { label: '24 hours', seconds: 86400 }, { label: '7 days', seconds: 604800 }];

export function CreateInviteDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (result: CreateInviteResponse) => void }) {
  const [name, setName] = useState('');
  const [ttl, setTtl] = useState(86400);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    try {
      onCreated(await adminApi.createInvite({ purpose: 'desktop_enrollment', target_name: name.trim() || null, target_handle: null, target_member_id: null, ttl_seconds: ttl }));
    } catch (reason) { setError(errorMessage(reason)); setBusy(false); }
  };
  return <Modal title="New enrollment code" icon="ticket" tone="accent" onClose={onClose} busy={busy}>
    <p>A one-time code enrolls one Mac or iPhone to your account. The full code is shown only once.</p>
    <form onSubmit={submit}>
      <label className="fl">Device name (optional)<span className="field box"><input value={name} onChange={event => setName(event.target.value)} placeholder="New Mac" maxLength={80} data-autofocus /></span></label>
      <div className="fl"><span id="ttl-label">Expires after</span><div className="seg" role="radiogroup" aria-labelledby="ttl-label">{TTL.map(option =>
        <button type="button" role="radio" aria-checked={ttl === option.seconds} key={option.seconds} className={ttl === option.seconds ? 'on' : ''} onClick={() => setTtl(option.seconds)}>{option.label}</button>)}</div></div>
      <ErrorNote error={error} />
      <div className="acts"><button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="submit" className="btn primary" disabled={busy}><Icon name="ticket" size="sm" />{busy ? 'Creating…' : 'Create code'}</button></div>
    </form>
  </Modal>;
}

export function InviteReadyDialog({ result, onClose, onRevoke }: { result: CreateInviteResponse; onClose: () => void; onRevoke: () => Promise<void> }) {
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(timer); }, []);
  const created = new Date(result.invite.created_at).getTime();
  const expires = new Date(result.invite.expires_at).getTime();
  const left = Number.isFinite(created) && Number.isFinite(expires) && expires > created ? Math.max(0, Math.min(1, (expires - now) / (expires - created))) : 1;
  const C = 2 * Math.PI * 18;
  const copy = async () => {
    try { await navigator.clipboard.writeText(result.code); setCopied(true); } catch { setCopied(false); }
  };
  return <Modal title="Enrollment code ready" icon="ticket" tone="accent" onClose={onClose}>
    <p>Paste it on the new device in <b>Gian › Settings › Company IM › Enroll</b>. This is the only time the full code is shown.</p>
    <div className="code"><span className="v" data-testid="invite-code">{result.code}</span><div className="r"><button type="button" className="btn primary" onClick={() => void copy()} data-autofocus><Icon name={copied ? 'check' : 'copy'} size="sm" />{copied ? 'Copied' : 'Copy'}</button></div></div>
    <div className="ch"><svg className="ring" viewBox="0 0 44 44" aria-hidden="true"><circle className="bg" cx="22" cy="22" r="18" /><circle className="fg" cx="22" cy="22" r="18" strokeDasharray={C} strokeDashoffset={C * (1 - left)} transform="rotate(-90 22 22)" /></svg>
      <div><b>Expires {until(result.invite.expires_at, now)}</b><div className="muted">{date(result.invite.expires_at, true)} · single use{result.invite.target_name ? ` · for “${result.invite.target_name}”` : ''}</div></div>
      <div className="r"><button type="button" className="btn ghost sm" onClick={() => void onRevoke()}>Revoke</button></div></div>
    <div className="acts"><button type="button" className="btn" onClick={onClose}>Done</button></div>
  </Modal>;
}

export function ApnsDialog({ current, onClose, onSaved }: { current?: ApnsConfig; onClose: () => void; onSaved: (config: ApnsConfig) => void }) {
  const [teamId, setTeamId] = useState(current?.team_id ?? '');
  const [keyId, setKeyId] = useState(current?.key_id ?? '');
  const [topic, setTopic] = useState(current?.topic ?? '');
  const [environment, setEnvironment] = useState(current?.environment === 'sandbox' ? 'sandbox' : 'production');
  const [key, setKey] = useState<{ name: string; text: string } | null>(null);
  const [totp, setTotp] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const needsKey = !current?.has_p8_key;
  const valid = teamId.trim() && keyId.trim() && topic.trim() && (!needsKey || key) && totp.length === 6;
  const pick = async (file: File | undefined) => {
    setError('');
    if (!file) { setKey(null); return; }
    const text = await file.text();
    if (!text.includes('PRIVATE KEY')) { setKey(null); setError('That file doesn’t look like an APNs .p8 key.'); return; }
    setKey({ name: file.name, text });
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true); setError('');
    try {
      onSaved(await adminApi.updateApns({ team_id: teamId.trim(), key_id: keyId.trim(), topic: topic.trim(), environment, ...(key ? { p8_key: key.text } : {}), totp_code: totp }));
    } catch (reason) { setError(errorMessage(reason)); setTotp(''); setBusy(false); }
  };
  return <Modal title="Push (APNs) configuration" icon="bell-ring" tone="accent" onClose={onClose} busy={busy}>
    <p>Gian-IM signs pushes to Gian iOS with your Apple key. The key is write-only: it is never shown again or sent back to the browser.</p>
    <form onSubmit={submit}>
      <div className="row2">
        <label className="fl">Team ID<span className="field box"><input className="mono" value={teamId} onChange={event => setTeamId(event.target.value)} autoComplete="off" spellCheck={false} data-autofocus /></span></label>
        <label className="fl">Key ID<span className="field box"><input className="mono" value={keyId} onChange={event => setKeyId(event.target.value)} autoComplete="off" spellCheck={false} /></span></label>
      </div>
      <label className="fl">Topic (bundle ID)<span className="field box"><input className="mono" value={topic} onChange={event => setTopic(event.target.value)} autoComplete="off" spellCheck={false} placeholder="app.gian.ios" /></span></label>
      <div className="fl"><span id="apns-env">Environment</span><div className="seg" role="radiogroup" aria-labelledby="apns-env">{(['production', 'sandbox'] as const).map(value =>
        <button type="button" role="radio" aria-checked={environment === value} key={value} className={environment === value ? 'on' : ''} onClick={() => setEnvironment(value)}>{value === 'production' ? 'Production' : 'Sandbox'}</button>)}</div></div>
      <label className="fl">{current?.has_p8_key ? 'Replace key (.p8, optional)' : 'Key (.p8)'}
        <span className="field box"><Icon name="upload" size="sm" /><input type="file" accept=".p8" onChange={event => void pick(event.target.files?.[0])} aria-describedby="p8-hint" /></span>
        <span className="hint" id="p8-hint">{key ? `${key.name} selected. It is sent once and never displayed.` : current?.has_p8_key ? 'A key is on file. Leave empty to keep it.' : 'Download it from Apple Developer › Keys.'}</span></label>
      <OtpInput value={totp} onChange={setTotp} disabled={busy} autoFocus={false} label="Authenticator code" />
      <ErrorNote error={error} />
      <div className="acts"><button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="submit" className="btn primary" disabled={!valid || busy}>{busy ? 'Saving…' : 'Save configuration'}</button></div>
    </form>
  </Modal>;
}

export function ChangePasswordDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lengthOk = next.length >= 15 && next.length <= 128;
  const valid = current && lengthOk && next === again;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true); setError('');
    try { await adminApi.changePassword({ current_password: current, new_password: next }); onDone(); }
    catch (reason) { setError(errorMessage(reason)); setBusy(false); }
  };
  return <Modal title="Change password" icon="key-round" tone="accent" onClose={onClose} busy={busy}>
    <form onSubmit={submit}>
      <label className="fl">Current password<span className="field box"><input type="password" value={current} onChange={event => setCurrent(event.target.value)} autoComplete="current-password" data-autofocus /></span></label>
      <label className="fl">New password<span className="field box"><input type="password" value={next} onChange={event => setNext(event.target.value)} autoComplete="new-password" minLength={15} maxLength={128} /></span>
        <span className="hint">15 to 128 characters.{next && !lengthOk ? ` ${next.length} so far.` : ''}</span></label>
      <label className="fl">Confirm new password<span className="field box"><input type="password" value={again} onChange={event => setAgain(event.target.value)} autoComplete="new-password" /></span>
        {again && next !== again && <span className="hint">The passwords don’t match yet.</span>}</label>
      <ErrorNote error={error} />
      <div className="acts"><button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="submit" className="btn primary" disabled={!valid || busy}>{busy ? 'Saving…' : 'Change password'}</button></div>
    </form>
  </Modal>;
}

export function RecoveryDialog({ onClose }: { onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!password || totp.length !== 6 || busy) return;
    setBusy(true); setError('');
    try { setCodes((await adminApi.regenerateRecovery(password, totp)).recovery_codes ?? []); }
    catch (reason) { setError(errorMessage(reason)); setTotp(''); }
    finally { setBusy(false); }
  };
  return <Modal title={codes ? 'New recovery codes' : 'Regenerate recovery codes'} icon="shield-check" tone="accent" onClose={onClose} busy={busy}>
    {codes ? <RecoveryCodes codes={codes} onDone={onClose} doneLabel="Done" /> : <>
      <p>Your old recovery codes stop working as soon as new ones are created.</p>
      <form onSubmit={submit}>
        <label className="fl">Password<span className="field box"><input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" data-autofocus /></span></label>
        <OtpInput value={totp} onChange={setTotp} disabled={busy} autoFocus={false} label="Authenticator code" />
        <ErrorNote error={error} />
        <div className="acts"><button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!password || totp.length !== 6 || busy}>{busy ? 'Working…' : 'Regenerate'}</button></div>
      </form></>}
  </Modal>;
}

