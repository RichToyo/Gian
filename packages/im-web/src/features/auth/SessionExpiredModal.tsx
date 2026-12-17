import { useState } from 'react';
import { useSession } from '../../stores/session';
import { OtpInput } from '../../components/OtpInput';
import { LOGIN_ERROR } from './LoginPage';

export function SessionExpiredModal() {
  const { expired, session, login, dismissExpired, logout } = useSession();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  if (!expired || !session) return null;
  const submit = async (value?: string) => {
    try {
      const next = await login({ company: session.company.name, password, totp_code: value ?? code });
      if (next.member.id !== session.member.id) localStorage.removeItem('im.lastRoute');
      dismissExpired(); setPassword(''); setCode('');
    } catch { setError(LOGIN_ERROR); setCode(''); }
  };
  return <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-labelledby="expired-title"><h2 id="expired-title">Session expired</h2><p>For your security, sign in again. Your composer drafts are preserved.</p>{error && <div role="alert" className="error-banner">{error}</div>}<label>Password<input type="password" value={password} onChange={event => setPassword(event.target.value)} autoFocus /></label><OtpInput value={code} onChange={setCode} onComplete={value => void submit(value)} autoFocus={false} /><button className="primary" onClick={() => void submit()}>Sign in again</button><button className="text-button" onClick={() => void logout()}>Sign out completely</button></section></div>;
}
