import { useState } from 'react';

export function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const text = codes.join('\n');
  return <section className="recovery-codes"><h2>Save your recovery codes</h2><p>Each code works once. They will not be shown again.</p><div className="code-grid">{codes.map(code => <code key={code}>{code}</code>)}</div><div className="button-row">
    <button type="button" onClick={() => navigator.clipboard?.writeText(text)}>Copy all</button>
    <button type="button" onClick={() => { const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'gian-im-recovery-codes.txt'; anchor.click(); URL.revokeObjectURL(url); }}>Download</button>
  </div><label className="check"><input type="checkbox" checked={saved} onChange={event => setSaved(event.target.checked)} />I saved these codes in a safe place</label><button className="primary" disabled={!saved} onClick={onDone}>Enter Gian IM</button></section>;
}
