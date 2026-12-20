import { useState, type FormEvent, type ReactNode } from 'react';
import { api, isMock } from '../../api/http';
import type { SetupResponse, TOTPSetupResponse } from '../../api/contract';
import { OtpInput } from '../../components/OtpInput';
import { RecoveryCodes } from './RecoveryCodes';
import { useRouter } from '../../app/router';
import { useSession } from '../../stores/session';
import { AuthLayout, AuthNotice } from './AuthLayout';

const STEPS = ['Token', 'Account', 'Authenticator', 'Recovery'];
const field = (label: string, input: ReactNode, hint?: string) => <label className="fl">{label}<span className="field box">{input}</span>{hint && <span className="hint">{hint}</span>}</label>;

export function SetupPage({ invite = false }: { invite?: boolean }) {
  const { navigate } = useRouter();
  const { completeLogin } = useSession();
  const [step, setStep] = useState(0);
  const [token, setToken] = useState('');
  const [setupId, setSetupId] = useState('');
  const [company, setCompany] = useState('');
  const [name, setName] = useState('');
  const [handle, setHandle] = useState(invite ? '' : 'owner');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [totp, setTotp] = useState<TOTPSetupResponse | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[]>([]);
  const [error, setError] = useState('');
  const post = async <T,>(path: string, body: unknown) => isMock ? body as T : api<T>(path, { method: 'POST', body: JSON.stringify(body) });
  const verify = async (event: FormEvent) => {
    event.preventDefault(); setError('');
    try {
      const result = await post<SetupResponse>(invite ? '/auth/register/verify-invite' : '/auth/bootstrap/verify-token', invite ? { invite: token } : { token });
      setSetupId(result.setup_id ?? 'mock-setup'); setStep(1);
    } catch { setError(invite ? 'This invite is invalid, expired, revoked, or used.' : 'The initialization token is invalid or expired.'); }
  };
  const account = async (event: FormEvent) => {
    event.preventDefault();
    if (password.length < 15 || password !== confirmation) { setError('Passwords must match and contain 15 to 128 characters.'); return; }
    setError('');
    try {
      await post(invite ? '/auth/register' : '/auth/bootstrap', { setup_id: setupId, ...(!invite ? { company_name: company } : {}), display_name: name, handle, email: email || null, password });
      const result = await post<TOTPSetupResponse>('/auth/totp/setup', { setup_id: setupId });
      setTotp(isMock ? { secret: 'MOCKSECRET', otpauth_url: '', qr_code_data_url: '' } : result); setStep(2);
    } catch { setError('Account setup failed. Check your details and try again.'); }
  };
  // POST /auth/totp/confirm set the session cookie. Load that session before
  // leaving, or the route guard still sees "signed out" and bounces to
  // /login. This runs when the recovery codes are saved, not right after the
  // confirm, so the guard can't skip the codes by redirecting early.
  const [finishing, setFinishing] = useState(false);
  const finish = async () => {
    if (finishing) return;
    setFinishing(true); setError('');
    try { await completeLogin(); navigate('/admin/overview', true); }
    catch { setError('Your account is ready, but signing in failed. Sign in with your password and authenticator code.'); setFinishing(false); }
  };
  const confirm = async (value?: string) => {
    if ((value ?? code).length !== 6) return;
    setError('');
    try {
      const result = await post<{ recovery_codes: string[] }>('/auth/totp/confirm', { setup_id: setupId, code: value ?? code });
      setCodes(result.recovery_codes ?? Array.from({ length: 10 }, (_, index) => `CODE${index + 1}-SAFE`)); setStep(3);
    } catch { setError('The code did not match. Check your device time.'); setCode(''); }
  };
  return <AuthLayout title={invite ? 'Join your company' : 'Set up your Gian-IM server'} sub={invite ? 'Create your account with a one-time invite.' : 'Create the Owner account for this server. It takes about two minutes.'}>
    <div className="stepper" aria-label="Setup progress">{STEPS.map((label, index) => <span className={index <= step ? 'on' : ''} key={label} aria-current={index === step ? 'step' : undefined}>{index + 1}. {label}</span>)}</div>
    {error && <AuthNotice>{error}</AuthNotice>}
    {step === 0 && <form onSubmit={verify}><p>Enter the one-time {invite ? 'invite' : 'initialization'} code. Never share it in a URL.</p>
      {field(invite ? 'Invite code' : 'Init token', <input className="mono" value={token} onChange={event => setToken(event.target.value)} autoFocus required />)}
      <button className="btn primary wide">Continue</button></form>}
    {step === 1 && <form onSubmit={account}>
      {!invite && field('Company name', <input value={company} onChange={event => setCompany(event.target.value)} required />)}
      {field('Display name', <input value={name} onChange={event => setName(event.target.value)} required />)}
      {field('Handle', <input value={handle} onChange={event => setHandle(event.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ''))} required />)}
      {field('Email (optional)', <input type="email" value={email} onChange={event => setEmail(event.target.value)} />)}
      {field('Password', <input type="password" minLength={15} maxLength={128} value={password} onChange={event => setPassword(event.target.value)} autoComplete="new-password" required />, '15 to 128 characters.')}
      {field('Confirm password', <input type="password" value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="new-password" required />)}
      <button className="btn primary wide">Create account</button></form>}
    {step === 2 && <section aria-label="Connect your authenticator"><h2>Connect your authenticator</h2>
      {totp?.qr_code_data_url && <img className="qr" src={totp.qr_code_data_url} alt="Authenticator QR code" />}
      <div className="fl">Manual key<code className="secret">{totp?.secret}</code></div>
      <OtpInput value={code} onChange={setCode} onComplete={value => void confirm(value)} />
      <button type="button" className="btn primary wide" onClick={() => void confirm()}>Confirm authenticator</button></section>}
    {step === 3 && <><h2>Save your recovery codes</h2><RecoveryCodes codes={codes} onDone={() => void finish()} />{error && <button type="button" className="btn wide" onClick={() => navigate('/login', true)}>Go to sign in</button>}</>}
  </AuthLayout>;
}
