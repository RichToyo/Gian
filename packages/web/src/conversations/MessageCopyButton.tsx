import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { Check, Copy } from 'lucide-react';
import { useT } from '../i18n/index.js';

const COPIED_RESET_MS = 1200;

export async function writeClipboardText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to execCommand when navigator.clipboard is blocked or unavailable.
    }
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-9999px';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

/**
 * Copy action for IM message hover toolbars (Bot DM, Group Channel, Thread,
 * and legacy BotChannel). Matches @gian/chat-ui's CopyButton feedback:
 * Lucide Copy -> Check ("Copied") for 1.2s with graceful clipboard fallback.
 */
export function MessageCopyButton({ entryId, text, onCopy, onCopiedChange }: {
  entryId: string;
  text: string;
  /** Optional host/env copy handler (e.g. legacy BotChannel env.copy). */
  onCopy?: (text: string) => void | Promise<unknown>;
  onCopiedChange?: (copied: boolean) => void;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const onCopiedChangeRef = useRef(onCopiedChange);
  onCopiedChangeRef.current = onCopiedChange;

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const run = onCopy
      ? Promise.resolve(onCopy(text)).then(result => result !== false, () => false)
      : writeClipboardText(text);
    void run.then(ok => {
      if (!ok) return;
      setCopied(true);
      onCopiedChangeRef.current?.(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
        onCopiedChangeRef.current?.(false);
      }, COPIED_RESET_MS);
    });
  };

  const label = copied ? t('common.copied') : t('channel.copy');
  return (
    <button
      type="button"
      className={copied ? 'copied' : undefined}
      data-testid={`copy-${entryId}`}
      data-copied={copied ? 'true' : undefined}
      title={label}
      aria-label={label}
      onClick={handleClick}
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
    </button>
  );
}
