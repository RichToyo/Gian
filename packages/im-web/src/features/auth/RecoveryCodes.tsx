import { useState } from 'react';

export function RecoveryCodes({ codes, onDone, doneLabel = 'Open the Admin Console' }: { codes: string[]; onDone: () => void; doneLabel?: string }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = codes.join('\n');
  return <section className="recovery-codes" aria-label="Recovery codes">
    <p>Each code works once if you lose your authenticator. They will not be shown again.</p>
    <div className="codes">{codes.map(code => <code key={code}>{code}</code>)}</div>
    <div className="toolbar">
      <button type="button" className="btn sm" onClick={() => { void navigator.clipboard?.writeText(text); setCopied(true); }}>{copied ? 'Copied' : 'Copy all'}</button>
      <button type="button" className="btn sm" onClick={() => { const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'gian-im-recovery-codes.txt'; anchor.click(); URL.revokeObjectURL(url); }}>Download</button>
    </div>
    <label className="check"><input type="checkbox" checked={saved} onChange={event => setSaved(event.target.checked)} />I saved these codes in a safe place</label>
    <button type="button" className="btn primary wide" disabled={!saved} onClick={onDone}>{doneLabel}</button>
  </section>;
}
