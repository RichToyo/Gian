import { useEffect, useState, type FormEvent } from 'react';
import { Link, useRouter } from '../../app/router';
import { ApiError } from '../../api/http';
import { useSession } from '../../stores/session';
import { OtpInput, formatRecoveryCode } from '../../components/OtpInput';

export const LOGIN_ERROR = 'Invalid company, password, or verification code.';

export function LoginPage() {
  const { login, session } = useSession();
  const { navigate } = useRouter();
  const [company, setCompany] = useState(() => localStorage.getItem('im.lastCompany') ?? '');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [otp, setOtp] = useState('');
  const [recovery, setRecovery] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [member, setMember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [countdown, setCountdown] = useState(0);
  useEffect(() => {
    if (!countdown) return;
    const timer = setInterval(() => setCountdown(value => Math.max(0, value - 1)), 1000);
    return () => clearInterval(timer);
  }, [countdown]);
  useEffect(() => {
    if (session) navigate(session.must_rebind_totp ? '/rebind-totp' : '/', true);
  }, [session, navigate]);
  const submit = async (event?: FormEvent, completedOtp?: string) => {
    event?.preventDefault();
    if (busy || countdown || !company || !password || (!recovery && (completedOtp ?? otp).length !== 6)) return;
    setBusy(true);
    setError('');
    try {
      const next = await login({
        company,
        ...(member ? { identifier } : {}),
        password,
        ...(recovery ? { recovery_code: recoveryCode } : { totp_code: completedOtp ?? otp }),
      });
      navigate(next.must_rebind_totp ? '/rebind-totp' : '/', true);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 429) setCountdown(cause.retryAfter || 60);
      else setError(LOGIN_ERROR);
      setOtp('');
    } finally { setBusy(false); }
  };
  return <main className="auth-page"><form className="auth-card" onSubmit={submit}>
    <div className="brand-mark">G</div><h1>Sign in to Gian IM</h1><p className="muted">Your company, wherever you are.</p>
    {error && <div role="alert" className="error-banner">{error}</div>}
    {countdown > 0 && <div role="alert" className="warning-banner">Too many attempts. Try again in {Math.floor(countdown / 60)}:{String(countdown % 60).padStart(2, '0')}.</div>}
    <label>Company name<input value={company} onChange={event => setCompany(event.target.value)} autoComplete="organization" required readOnly={busy} /></label>
    {member && <label>Member identifier<input value={identifier} onChange={event => setIdentifier(event.target.value)} autoComplete="username" required readOnly={busy} /></label>}
    <label>Password<input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" required readOnly={busy} onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} /></label>
    {recovery ? <label>Recovery code<input className="mono" value={recoveryCode} onChange={event => setRecoveryCode(formatRecoveryCode(event.target.value))} autoFocus required readOnly={busy} /></label>
      : <OtpInput value={otp} onChange={setOtp} onComplete={code => { if (password && company) void submit(undefined, code); }} disabled={busy} />}
    <button className="primary" type="submit" disabled={busy || countdown > 0}>{busy ? 'Verifying...' : countdown ? `Try again in ${countdown}s` : recovery ? 'Sign in with recovery code' : 'Sign in'}</button>
    <button type="button" className="text-button" onClick={() => { setRecovery(!recovery); setError(''); }}>{recovery ? 'Use authenticator code' : 'Use recovery code'}</button>
    <button type="button" className="text-button" onClick={() => setMember(!member)}>{member ? 'Sign in as owner' : 'Sign in as member'}</button>
    <div className="auth-links"><Link to="/join">Register with an invite</Link><Link to="/setup">Set up a new server</Link></div>
  </form></main>;
}
