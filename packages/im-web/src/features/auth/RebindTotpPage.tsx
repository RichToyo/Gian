import { useState, type FormEvent } from 'react';
import { useRouter } from '../../app/router';
import { api, isMock } from '../../api/http';
import { OtpInput } from '../../components/OtpInput';
import { useSession } from '../../stores/session';
import { AuthLayout, AuthNotice } from './AuthLayout';

export function RebindTotpPage() {
  const { session, refresh } = useSession();
  const { navigate } = useRouter();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const submit = async (value?: string, event?: FormEvent) => {
    event?.preventDefault();
    if (!password || (value ?? code).length !== 6) return;
    try {
      if (!isMock) await api('/auth/totp/rebind', { method: 'POST', body: JSON.stringify({ password, totp_code: value ?? code }) });
      await refresh(); navigate('/admin/overview', true);
    } catch { setError('Re-binding failed. Check your password and code.'); setCode(''); }
  };
  return <AuthLayout title="Re-bind your authenticator" sub={<>A recovery code was used. Confirm a new authenticator before continuing{session ? `, ${session.member.display_name}` : ''}.</>}>
    <form onSubmit={event => void submit(undefined, event)}>
      {error && <AuthNotice>{error}</AuthNotice>}
      <label className="fl">Password<span className="field box"><input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" /></span></label>
      <OtpInput value={code} onChange={setCode} onComplete={value => void submit(value)} autoFocus={false} />
      <button className="btn primary wide" type="submit">Confirm and continue</button>
    </form>
  </AuthLayout>;
}
