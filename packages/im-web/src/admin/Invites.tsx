import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Copy, MailPlus, Monitor, Globe } from 'lucide-react';
import type { Invite, Settings } from '../api/contract';
import { adminApi, type CreateInviteResponse, type InvitesResponse, type SettingsResponse } from './api';
import { Badge, ConfirmDangerDialog, Empty, errorMessage, formatDate, Loading, Notice, type DangerRequest } from './ui';

export function InvitesModule({ notify }: { notify: (message: string) => void }) {
  const [invites, setInvites] = useState<Invite[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [status, setStatus] = useState('unused');
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [plaintext, setPlaintext] = useState<CreateInviteResponse | null>(null);
  const [danger, setDanger] = useState<DangerRequest | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const [inviteResponse, settingsResponse] = await Promise.all([
        adminApi<InvitesResponse>(`/admin/invites?status=${status}`),
        adminApi<SettingsResponse>('/admin/settings'),
      ]);
      setInvites(inviteResponse.invites);
      setSettings(settingsResponse.settings);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setLoading(false); }
  }, [status]);
  useEffect(() => { void load(); }, [load]);

  const toggleRegistration = async () => {
    if (!settings) return;
    const allow_registration = !settings.allow_registration;
    try {
      const response = await adminApi<SettingsResponse>('/admin/settings', { method: 'PATCH', body: JSON.stringify({ allow_registration }) });
      setSettings(response.settings);
      notify(allow_registration ? 'Invite registration enabled.' : 'Invite registration disabled.');
    } catch (reason) { notify(errorMessage(reason)); }
  };
  const revoke = (invite: Invite) => setDanger({
    title: 'Revoke this invite?',
    impact: `The unused ${invite.purpose === 'web_register' ? 'Web registration' : 'Desktop enrollment'} code ending in ${invite.code_suffix} will stop working immediately.`,
    confirmLabel: 'Revoke invite',
    onConfirm: async () => {
      await adminApi(`/admin/invites/${invite.id}/revoke`, { method: 'POST' });
      notify('Invite revoked. Recorded in the audit log.');
      await load();
    },
  });

  return <>
    <div className="admin-page-heading"><div><h1>Invites & Registration</h1><p>Issue separate, single-purpose access codes</p></div><button className="admin-button primary" onClick={() => setCreating(true)}><MailPlus size={16} /> Create invite</button></div>
    <div className="admin-setting-row"><div><strong>Allow member registration with an invite</strong><p>Turning this off does not affect existing members.</p></div>
      <button className={`admin-toggle ${settings?.allow_registration ? 'on' : ''}`} role="switch" aria-checked={settings?.allow_registration ?? false} aria-label="Allow invite registration" onClick={() => void toggleRegistration()} disabled={!settings}><span /></button></div>
    <div className="admin-toolbar"><label>Status <select value={status} onChange={event => { setLoading(true); setStatus(event.target.value); }}><option value="all">All</option><option value="unused">Unused</option><option value="used">Used</option><option value="expired">Expired</option><option value="revoked">Revoked</option></select></label></div>
    {error && <Notice>{error} <button className="admin-link" onClick={() => void load()}>Retry</button></Notice>}
    {loading ? <Loading /> : !invites.length ? <Empty>No invites in this state.</Empty> : <>
      <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Purpose</th><th>Target</th><th>Code</th><th>Expires</th><th>Status</th><th /></tr></thead><tbody>
        {invites.map(invite => <tr key={invite.id}><td>{invite.purpose === 'web_register' ? <Globe size={15} /> : <Monitor size={15} />} {invite.purpose === 'web_register' ? 'Web registration' : 'Desktop enrollment'}</td>
          <td>{invite.target_name ?? invite.target_handle ?? 'Any eligible user'}</td><td><code>••••-{invite.code_suffix}</code></td><td>{formatDate(invite.expires_at)}</td><td><Badge tone={invite.status === 'unused' ? 'accent' : invite.status === 'used' ? 'success' : 'neutral'}>{invite.status}</Badge></td>
          <td>{invite.status === 'unused' && <button className="admin-link danger-text" onClick={() => revoke(invite)}>Revoke</button>}</td></tr>)}</tbody></table></div>
      <div className="admin-card-list">{invites.map(invite => <article className="admin-card" key={invite.id}><strong>{invite.purpose === 'web_register' ? 'Web registration' : 'Desktop enrollment'} <Badge>{invite.status}</Badge></strong><span>{invite.target_name ?? 'Any eligible user'} · Code ending {invite.code_suffix}</span><span>Expires {formatDate(invite.expires_at)}</span>{invite.status === 'unused' && <button className="admin-button danger" onClick={() => revoke(invite)}>Revoke invite</button>}</article>)}</div>
    </>}
    {creating && <CreateInviteDialog onClose={() => setCreating(false)} onCreated={response => { setCreating(false); setPlaintext(response); void load(); }} />}
    {plaintext && <div className="admin-modal-backdrop"><section className="admin-modal" role="dialog" aria-modal="true" aria-labelledby="invite-code-title"><h2 id="invite-code-title">Copy this invite now</h2>
      <Notice tone="success">The plaintext code is shown only once. It cannot be recovered after you dismiss this dialog.</Notice>
      <div className="admin-invite-code"><code>{plaintext.code}</code><button className="admin-button" onClick={() => { void navigator.clipboard.writeText(plaintext.code); notify('Invite code copied.'); }}><Copy size={16} /> Copy</button></div>
      <p>{plaintext.invite.purpose === 'web_register' ? 'For Remote Web member registration only.' : 'For Gian Desktop device enrollment only.'} Invite purposes are not interchangeable.</p>
      <div className="admin-modal-actions"><button className="admin-button primary" onClick={() => setPlaintext(null)}>Done</button></div></section></div>}
    {danger && <ConfirmDangerDialog request={danger} onClose={() => setDanger(null)} />}
  </>;
}

function CreateInviteDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (response: CreateInviteResponse) => void }) {
  const purpose = 'desktop_enrollment' as const;
  const [ttl, setTtl] = useState(86400);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const response = await adminApi<CreateInviteResponse>('/admin/invites', {
        method: 'POST',
        body: JSON.stringify({ purpose, target_name: null, target_handle: null, target_member_id: null, ttl_seconds: ttl }),
      });
      onCreated(response);
    } catch (reason) { setError(errorMessage(reason)); setBusy(false); }
  };
  return <div className="admin-modal-backdrop"><section className="admin-modal" role="dialog" aria-modal="true" aria-labelledby="create-invite-title"><h2 id="create-invite-title">Add a Desktop device</h2>
    <form onSubmit={submit}><fieldset className="admin-purpose"><legend>Purpose</legend>
      <label className="selected"><input type="radio" name="purpose" value="desktop_enrollment" checked readOnly /><Monitor size={18} /><span><strong>Gian Desktop enrollment</strong><small>The enrolled Desktop device will be attached to your account.</small></span></label></fieldset>
      <label className="admin-field">Expiry<select value={ttl} onChange={event => setTtl(Number(event.target.value))}><option value={3600}>1 hour</option><option value={86400}>24 hours</option><option value={604800}>7 days</option></select></label>
      {error && <Notice>{error}</Notice>}<div className="admin-modal-actions"><button type="button" className="admin-button" onClick={onClose} disabled={busy}>Cancel</button><button className="admin-button primary" disabled={busy}>{busy ? 'Creating...' : 'Create invite'}</button></div></form></section></div>;
}
