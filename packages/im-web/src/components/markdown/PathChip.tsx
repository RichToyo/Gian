import { useState } from 'react';

export function PathChip({ path }: { path: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard?.writeText(path);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };
  return <button type="button" className="path-chip" onClick={copy} title="Desktop only. Click to copy this local path.">
    <code>{path}</code><span>Desktop only</span>{copied && <span>Copied</span>}
  </button>;
}

export const isLocalPath = (value: string) => /^(file:\/\/|~\/|\/Users\/|\/home\/|[A-Za-z]:[\\/]|gian:\/\/)/.test(value);
