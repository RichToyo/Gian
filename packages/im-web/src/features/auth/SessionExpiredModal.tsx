import { useRef, useState, type FormEvent } from 'react';
import { useSession } from '../../stores/session';
import { OtpInput } from '../../components/OtpInput';
import { LOGIN_ERROR } from './LoginPage';
import { AuthNotice } from './AuthLayout';
import { useFocusTrap } from '../../admin/ui';

export function SessionExpiredModal() {
  const { expired, session } = useSession();
  if (!expired || !session) return null;
  return <ExpiredDialog />;
}

function ExpiredDialog() {
  const { session, login, dismissExpired, logout } = useSession();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, () => undefined);
  const submit = async (value?: string, event?: FormEvent) => {
    event?.preventDefault();
    if (!session) return;
    try {
      const next = await login({ company: session.company.name, password, totp_code: value ?? code });
      if (next.member.id !== session.member.id) localStorage.removeItem('im.lastRoute');
      dismissExpired(); setPassword(''); setCode('');
    } catch { setError(LOGIN_ERROR); setCode(''); }
  };
  return <div className="scrim"><div className="modal" role="dialog" aria-modal="true" aria-labelledby="expired-title" ref={ref}>
    <h2 id="expired-title">Session expired</h2><p>For your security, sign in again to keep working in the Admin Console.</p>
    <form onSubmit={event => void submit(undefined, event)}>
      {error && <AuthNotice>{error}</AuthNotice>}
      <label className="fl">Password<span className="field box"><input type="password" value={password} onChange={event => setPassword(event.target.value)} data-autofocus /></span></label>
      <OtpInput value={code} onChange={setCode} onComplete={value => void submit(value)} autoFocus={false} />
      <div className="acts"><button type="button" className="btn ghost" onClick={() => void logout()}>Sign out</button><button type="submit" className="btn primary">Sign in again</button></div>
    </form>
  </div></div>;
}
