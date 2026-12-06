import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { useChatUiT } from './i18n.js';
import { ICON_SIZE_SMALL } from './icons.js';

export function CopyButton({ text, title, className }: { text: string; title?: string; className?: string }) {
  const t = useChatUiT();
  const defaultTitle = title ?? t('transcript.copyMessage');
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => { if (timerRef.current) window.clearTimeout(timerRef.current); };
  }, []);
  const onClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1200);
    }).catch(() => {});
  };
  return (
    <button
      type="button"
      className={`msg-copy${className ? ` ${className}` : ''}${copied ? ' copied' : ''}`}
      title={copied ? t('common.copied') : defaultTitle}
      aria-label={defaultTitle}
      onClick={onClick}
    >
      {copied
        ? <Check size={ICON_SIZE_SMALL} aria-hidden />
        : <Copy size={ICON_SIZE_SMALL} aria-hidden />}
    </button>
  );
}
