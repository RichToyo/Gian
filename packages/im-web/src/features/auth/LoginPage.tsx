import { useEffect, useState, type FormEvent } from 'react';
import { Link, useRouter } from '../../app/router';
import { ApiError } from '../../api/http';
import { useSession } from '../../stores/session';
import { OtpInput, formatRecoveryCode } from '../../components/OtpInput';
import { AuthLayout, AuthNotice } from './AuthLayout';

export const LOGIN_ERROR = 'Invalid company, password, or verification code.';

export function LoginPage() {
  const { login, session } = useSession();
  const { navigate } = useRouter();
  const [company, setCompany] = useState(() => localStorage.getItem('im.lastCompany') ?? '');
  const [password, setPassword] = useState('');
  const [otp, setOtp] = useState('');
  const [recovery, setRecovery] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [countdown, setCountdown] = useState(0);
  useEffect(() => {
    if (!countdown) return;
    const timer = setInterval(() => setCountdown(value => Math.max(0, value - 1)), 1000);
    return () => clearInterval(timer);
  }, [countdown]);
  useEffect(() => {
    if (session) navigate(session.must_rebind_totp ? '/rebind-totp' : '/admin/overview', true);
  }, [session, navigate]);
  const submit = async (event?: FormEvent, completedOtp?: string) => {
    event?.preventDefault();
    if (busy || countdown || !company || !password || (!recovery && (completedOtp ?? otp).length !== 6)) return;
    setBusy(true);
    setError('');
    try {
      const next = await login({
        company,
        password,
        ...(recovery ? { recovery_code: recoveryCode } : { totp_code: completedOtp ?? otp }),
      });
      navigate(next.must_rebind_totp ? '/rebind-totp' : '/admin/overview', true);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 429) setCountdown(cause.retryAfter || 60);
      else setError(LOGIN_ERROR);
      setOtp('');
    } finally { setBusy(false); }
  };
  return <AuthLayout title="Sign in to the Admin Console" sub="Manage your Gian-IM server, Hosts and bot employees.">
    <form onSubmit={submit}>
      {error && <AuthNotice>{error}</AuthNotice>}
      {countdown > 0 && <AuthNotice tone="warn">Too many attempts. Try again in {Math.floor(countdown / 60)}:{String(countdown % 60).padStart(2, '0')}.</AuthNotice>}
      <label className="fl">Company name<span className="field box"><input value={company} onChange={event => setCompany(event.target.value)} autoComplete="organization" required readOnly={busy} /></span></label>
      <label className="fl">Password<span className="field box"><input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" required readOnly={busy} onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} /></span></label>
      {recovery ? <label className="fl">Recovery code<span className="field box"><input className="mono" value={recoveryCode} onChange={event => setRecoveryCode(formatRecoveryCode(event.target.value))} autoFocus required readOnly={busy} /></span></label>
        : <OtpInput value={otp} onChange={setOtp} onComplete={code => { if (password && company) void submit(undefined, code); }} disabled={busy} autoFocus={false} />}
      <button className="btn primary wide" type="submit" disabled={busy || countdown > 0}>{busy ? 'Verifying…' : countdown ? `Try again in ${countdown}s` : recovery ? 'Sign in with recovery code' : 'Sign in'}</button>
      <div className="auth-alt"><button type="button" className="linkbtn" onClick={() => { setRecovery(!recovery); setError(''); }}>{recovery ? 'Use authenticator code' : 'Use a recovery code'}</button></div>
    </form>
    <div className="auth-links"><span className="muted">First time here?</span><Link to="/setup">Set up a new server</Link></div>
  </AuthLayout>;
}
