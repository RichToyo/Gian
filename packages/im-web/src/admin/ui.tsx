import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { ApiError } from '../api/http';
import { OtpInput } from '../components/OtpInput';

export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'success' | 'danger' | 'warning' | 'accent' }) {
  return <span className={`admin-badge ${tone}`}>{children}</span>;
}

export function Notice({ children, tone = 'error' }: { children: ReactNode; tone?: 'error' | 'success' }) {
  return <div className={`admin-notice ${tone}`} role={tone === 'error' ? 'alert' : 'status'}>{children}</div>;
}

export function Loading() {
  return <div className="admin-loading" aria-label="Loading"><span /><span /><span /><span /></div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="admin-empty">{children}</div>;
}

export function errorMessage(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 429) return `Too many attempts. Try again${error.retryAfter ? ` in ${error.retryAfter} seconds` : ' later'}.`;
    if (error.code === 'INVALID_CREDENTIALS') return 'The authenticator code is invalid. Check your device time and try again.';
    if (error.code === 'FORBIDDEN') return 'You do not have permission to perform this action.';
    if (error.code === 'CONFLICT') return 'This action conflicts with the current state. Refresh and try again.';
    if (error.detail) return `${error.code}: ${error.detail}`;
    if (error.code && error.code !== 'REQUEST_FAILED') return `Request failed (${error.code}).`;
  }
  return error instanceof Error && error.message === 'Failed to fetch' ? 'Unable to connect. Check your network and try again.' : 'The request could not be completed. Try again.';
}

interface DangerRequest {
  title: string;
  impact: string;
  confirmLabel: string;
  totp?: boolean;
  confirmationText?: string;
  confirmationLabel?: string;
  onConfirm: (totp: string) => Promise<void>;
}

export function ConfirmDangerDialog({ request, onClose }: { request: DangerRequest; onClose: () => void }) {
  const [totp, setTotp] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const listener = (event: KeyboardEvent) => { if (event.key === 'Escape' && !busy) onClose(); };
    document.addEventListener('keydown', listener);
    return () => document.removeEventListener('keydown', listener);
  }, [busy, onClose]);
  const valid = (!request.totp || totp.length === 6) && (!request.confirmationText || confirmation === request.confirmationText);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    try { await request.onConfirm(totp); onClose(); }
    catch (reason) { setError(errorMessage(reason)); setTotp(''); }
    finally { setBusy(false); }
  };
  return <div className="admin-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <section className="admin-modal" role="dialog" aria-modal="true" aria-labelledby="danger-title">
      <button className="admin-icon-button admin-modal-close" aria-label="Close dialog" onClick={onClose} disabled={busy}><X size={18} /></button>
      <AlertTriangle className="admin-danger-icon" size={24} />
      <h2 id="danger-title">{request.title}</h2>
      <p className="admin-impact">{request.impact}</p>
      <form onSubmit={submit}>
        {request.confirmationText && <label className="admin-field">{request.confirmationLabel ?? `Type ${request.confirmationText} to confirm`}
          <input value={confirmation} onChange={event => setConfirmation(event.target.value)} disabled={busy} autoComplete="off" />
        </label>}
        {request.totp && <OtpInput value={totp} onChange={setTotp} disabled={busy} label="Confirm with your authenticator code" />}
        {error && <Notice>{error}</Notice>}
        <div className="admin-modal-actions">
          <button type="button" className="admin-button" onClick={onClose} disabled={busy} autoFocus>Cancel</button>
          <button className="admin-button danger solid" disabled={!valid || busy}>{busy ? 'Working...' : request.confirmLabel}</button>
        </div>
      </form>
    </section>
  </div>;
}

export type { DangerRequest };

export function formatDate(value: string | null | undefined) {
  if (!value) return 'Never';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export function metadataSummary(changes: Record<string, { before: unknown; after: unknown }>) {
  const entries = Object.entries(changes);
  if (!entries.length) return 'No recorded changes';
  return entries.map(([key, value]) => `${key}: ${String(value.before)} to ${String(value.after)}`).join('; ');
}
