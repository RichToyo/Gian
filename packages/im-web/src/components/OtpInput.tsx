import { useEffect, useId, useRef, useState } from 'react';

export function OtpInput({ value, onChange, onComplete, disabled = false, autoFocus = true, label = 'Authenticator code' }: {
  value: string;
  onChange: (value: string) => void;
  onComplete?: (value: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  label?: string;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const update = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 6);
    onChange(digits);
    clearTimeout(timer.current);
    if (digits.length === 6 && onComplete) timer.current = setTimeout(() => onComplete(digits), 150);
  };
  return <div className={`otp ${focused ? 'focused' : ''}`}>
    <label htmlFor={id}>{label}</label>
    <div className="otp-boxes" onClick={() => input.current?.focus()}>
      {Array.from({ length: 6 }, (_, index) => <span className={value[index] ? 'filled' : ''} key={index} aria-hidden>{value[index] ?? ''}</span>)}
    </div>
    <input ref={input} id={id} className="otp-native" aria-label={label} value={value} disabled={disabled} autoFocus={autoFocus}
      inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]*" maxLength={12}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onChange={event => update(event.target.value)}
      onPaste={event => { event.preventDefault(); update(event.clipboardData.getData('text')); }} />
  </div>;
}

export function formatRecoveryCode(value: string) {
  const clean = value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
  return clean.length > 5 ? `${clean.slice(0, 5)}-${clean.slice(5)}` : clean;
}
