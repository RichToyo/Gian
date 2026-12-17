import { useState, type FormEvent } from 'react';
import { api, isMock } from '../../api/http';
import type { SetupResponse, TOTPSetupResponse } from '../../api/contract';
import { OtpInput } from '../../components/OtpInput';
import { RecoveryCodes } from './RecoveryCodes';
import { useRouter } from '../../app/router';

export function SetupPage({ invite = false }: { invite?: boolean }) {
  const { navigate } = useRouter();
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
      const result = await post<SetupResponse>(invite ? '/auth/register/verify' : '/auth/bootstrap/verify-token', invite ? { invite: token } : { token });
      setSetupId(result.setup_id ?? 'mock-setup'); setStep(1);
    } catch { setError(invite ? 'This invite is invalid, expired, revoked, or used.' : 'The initialization token is invalid or expired.'); }
  };
  const account = async (event: FormEvent) => {
    event.preventDefault();
    if (password.length < 15 || password !== confirmation) { setError('Passwords must match and contain 15 to 128 characters.'); return; }
    try {
      await post(invite ? '/auth/register' : '/auth/bootstrap', { setup_id: setupId, ...(!invite ? { company_name: company } : {}), display_name: name, handle, email: email || null, password });
      const result = await post<TOTPSetupResponse>('/auth/totp/setup', { setup_id: setupId });
      setTotp(isMock ? { secret: 'MOCKSECRET', otpauth_url: '', qr_code_data_url: '' } : result); setStep(2);
    } catch { setError('Account setup failed. Check your details and try again.'); }
  };
  const confirm = async (value?: string) => {
    if ((value ?? code).length !== 6) return;
    try {
      const result = await post<{ recovery_codes: string[] }>('/auth/totp/confirm', { setup_id: setupId, code: value ?? code });
      setCodes(result.recovery_codes ?? Array.from({ length: 10 }, (_, index) => `CODE${index + 1}-SAFE`)); setStep(3);
    } catch { setError('The code did not match. Check your device time.'); setCode(''); }
  };
  return <main className="auth-page"><div className="auth-card setup-card"><h1>{invite ? 'Join your company' : 'Set up Gian IM'}</h1><div className="stepper">{['Token', 'Account', 'Authenticator', 'Recovery'].map((label, index) => <span className={index <= step ? 'active' : ''} key={label}>{index + 1}. {label}</span>)}</div>{error && <div role="alert" className="error-banner">{error}</div>}
    {step === 0 && <form onSubmit={verify}><p>Enter the one-time {invite ? 'invite' : 'initialization'} code. Never share it in a URL.</p><label>{invite ? 'Invite code' : 'Init token'}<input className="mono" value={token} onChange={event => setToken(event.target.value)} autoFocus required /></label><button className="primary">Continue</button></form>}
    {step === 1 && <form onSubmit={account}>{!invite && <label>Company name<input value={company} onChange={event => setCompany(event.target.value)} required /></label>}<label>Display name<input value={name} onChange={event => setName(event.target.value)} required /></label><label>Handle<input value={handle} onChange={event => setHandle(event.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ''))} required /></label><label>Email (optional)<input type="email" value={email} onChange={event => setEmail(event.target.value)} /></label><label>Password<input type="password" minLength={15} maxLength={128} value={password} onChange={event => setPassword(event.target.value)} autoComplete="new-password" required /></label><label>Confirm password<input type="password" value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="new-password" required /></label><button className="primary">Create account</button></form>}
    {step === 2 && <section><h2>Connect your authenticator</h2>{totp?.qr_code_data_url && <img className="qr" src={totp.qr_code_data_url} alt="Authenticator QR code" />}<p>Manual key: <code>{totp?.secret}</code></p><OtpInput value={code} onChange={setCode} onComplete={value => void confirm(value)} /><button className="primary" onClick={() => void confirm()}>Confirm authenticator</button></section>}
    {step === 3 && <RecoveryCodes codes={codes} onDone={() => navigate('/', true)} />}
  </div></main>;
}
