import { useState } from 'react';
import { useRouter } from '../../app/router';
import { api, isMock } from '../../api/http';
import { OtpInput } from '../../components/OtpInput';
import { useSession } from '../../stores/session';

export function RebindTotpPage() {
  const { session, refresh } = useSession();
  const { navigate } = useRouter();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const submit = async (value?: string) => {
    if (!password || (value ?? code).length !== 6) return;
    try {
      if (!isMock) await api('/auth/totp/rebind', { method: 'POST', body: JSON.stringify({ password, totp_code: value ?? code }) });
      await refresh(); navigate('/', true);
    } catch { setError('Re-binding failed. Check your password and code.'); setCode(''); }
  };
  return <main className="auth-page"><div className="auth-card"><h1>Re-bind your authenticator</h1><p>A recovery code was used. Confirm a new authenticator before continuing{session ? `, ${session.member.display_name}` : ''}.</p>{error && <div role="alert" className="error-banner">{error}</div>}<label>Password<input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" /></label><OtpInput value={code} onChange={setCode} onComplete={value => void submit(value)} /><button className="primary" onClick={() => void submit()}>Confirm and continue</button></div></main>;
}
