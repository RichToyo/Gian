import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Building2, Upload } from 'lucide-react';
import type { Settings } from '../api/contract';
import { adminApi, type SettingsResponse } from './api';
import { errorMessage, Loading, Notice } from './ui';

export function SettingsModule({ notify }: { notify: (message: string) => void }) {
  const [saved, setSaved] = useState<Settings | null>(null);
  const [form, setForm] = useState<Settings | null>(null);
  const [sizeMb, setSizeMb] = useState('25');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => { void adminApi<SettingsResponse>('/admin/settings').then(response => { setSaved(response.settings); setForm(response.settings); setSizeMb(String(response.settings.max_attachment_bytes / 1048576)); }).catch(reason => setError(errorMessage(reason))); }, []);
  const dirty = Boolean(form && saved && (form.name !== saved.name || form.allow_registration !== saved.allow_registration || form.allow_new_devices !== saved.allow_new_devices || Math.round(Number(sizeMb) * 1048576) !== saved.max_attachment_bytes));
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (dirty) event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  if (!form || !saved) return error ? <Notice>{error}</Notice> : <Loading />;
  const update = <K extends keyof Settings>(key: K, value: Settings[K]) => setForm(current => current ? { ...current, [key]: value } : current);
  const discard = () => { setForm(saved); setSizeMb(String(saved.max_attachment_bytes / 1048576)); setError(''); };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const megabytes = Number(sizeMb);
    if (!form.name.trim() || !Number.isFinite(megabytes) || megabytes < 1) { setError('Enter a company name and an attachment limit of at least 1 MB.'); return; }
    setSaving(true); setError('');
    try {
      const response = await adminApi<SettingsResponse>('/admin/settings', { method: 'PATCH', body: JSON.stringify({ name: form.name.trim(), allow_registration: form.allow_registration, allow_new_devices: form.allow_new_devices, max_attachment_bytes: Math.round(megabytes * 1048576) }) });
      setSaved(response.settings); setForm(response.settings); setSizeMb(String(response.settings.max_attachment_bytes / 1048576)); notify('Company settings saved.');
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setSaving(false); }
  };
  const uploadLogo = async (file?: File) => {
    if (!file) return;
    if (file.size > 1048576 || !file.type.startsWith('image/')) { setError('Choose an image no larger than 1 MB.'); return; }
    const body = new FormData(); body.append('logo', file);
    try {
      const response = await adminApi<SettingsResponse>('/admin/settings/logo', { method: 'POST', body });
      setSaved(response.settings); setForm(response.settings); notify('Company logo updated.');
    } catch (reason) { setError(errorMessage(reason)); }
  };
  const removeLogo = async () => {
    try { const response = await adminApi<SettingsResponse>('/admin/settings/logo', { method: 'DELETE' }); setSaved(response.settings); setForm(response.settings); notify('Company logo removed.'); }
    catch (reason) { setError(errorMessage(reason)); }
  };
  return <>
    <div className="admin-page-heading"><div><h1>Company Settings</h1><p>Identity, enrollment policy, and attachment limits</p></div></div>
    {error && <Notice>{error}</Notice>}
    <form className="admin-settings-form" onSubmit={submit}>
      <section className="admin-settings-section"><h2>Company identity</h2><div className="admin-logo-row"><div className="admin-logo-preview">{form.logo_url ? <img src={form.logo_url} alt="Company logo" /> : <Building2 size={32} />}</div><div><input ref={fileInput} className="admin-visually-hidden" type="file" accept="image/png,image/jpeg,image/svg+xml,image/webp" onChange={event => void uploadLogo(event.target.files?.[0])} /><button type="button" className="admin-button" onClick={() => fileInput.current?.click()}><Upload size={16} /> Upload logo</button>{form.logo_url && <button type="button" className="admin-button" onClick={() => void removeLogo()}>Remove</button>}<p>PNG, JPG, SVG, or WebP. Maximum 1 MB.</p></div></div>
        <label className="admin-field">Company display name<input required maxLength={64} value={form.name} onChange={event => update('name', event.target.value)} /></label></section>
      <section className="admin-settings-section"><h2>Access policy</h2><div className="admin-setting-row"><div><strong>Allow new member registration</strong><p>New members still require a valid Web registration invite.</p></div><button type="button" className={`admin-toggle ${form.allow_registration ? 'on' : ''}`} role="switch" aria-checked={form.allow_registration} aria-label="Allow new member registration" onClick={() => update('allow_registration', !form.allow_registration)}><span /></button></div>
        <div className="admin-setting-row"><div><strong>Allow new Gian Desktop devices</strong><p>Existing signed devices remain connected when disabled.</p></div><button type="button" className={`admin-toggle ${form.allow_new_devices ? 'on' : ''}`} role="switch" aria-checked={form.allow_new_devices} aria-label="Allow new Desktop devices" onClick={() => update('allow_new_devices', !form.allow_new_devices)}><span /></button></div></section>
      <section className="admin-settings-section"><h2>Attachments</h2><label className="admin-field">Maximum attachment size<div className="admin-unit-input"><input aria-label="Maximum attachment size in MB" type="number" min="1" step="1" required value={sizeMb} onChange={event => setSizeMb(event.target.value)} /><span>MB</span></div></label><p className="admin-helper">Stored as {Number(sizeMb) >= 1 ? Math.round(Number(sizeMb) * 1048576).toLocaleString('en-US') : '0'} bytes.</p></section>
      {dirty && <div className="admin-save-bar" role="status"><span>You have unsaved changes</span><button type="button" className="admin-button" onClick={discard} disabled={saving}>Discard</button><button className="admin-button primary" disabled={saving}>{saving ? 'Saving...' : 'Save changes'}</button></div>}
    </form>
  </>;
}
