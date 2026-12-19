import { Copy, ExternalLink, FolderOpen } from 'lucide-react';
import { useState } from 'react';
import { useT } from '../i18n/index.js';

export const unsupportedPreview = /\.(app|dmg|zip|pkg|bin|exe|pdf|gz|tar|7z|rar|iso|so|dll|dylib|wasm)\/?$/i;

export function PreviewActions({ path, open, fallback = false }: {
  path: string;
  open?: (name: 'finder' | 'default') => void;
  fallback?: boolean;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const buttons = [
    { label: t('sheet.openWith.finder'), Icon: FolderOpen, click: open && (() => open('finder')) },
    { label: t('sheet.open'), Icon: ExternalLink, click: open && (() => open('default')) },
    { label: t('sheet.copyPath'), Icon: Copy, click: async () => {
      try {
        await navigator.clipboard.writeText(path);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      } catch { window.prompt(t('sheet.copyPath'), path); }
    } },
  ];
  const actions = buttons.map(({ label, Icon, click }, index) => click && (
    <button key={label} type="button" title={label} aria-label={label} onClick={click}
      className={fallback ? 'btn sm ' + (index === 0 ? 'primary' : 'secondary') : 'sheet-tabs-act'}>
      <Icon size={14} aria-hidden />
      {fallback && (Icon === Copy && copied ? t('common.copied') : label)}
    </button>
  ));
  return fallback ? (
    <div className="preview-unavailable">
      <strong>{path.replace(/\/$/, '').split('/').pop()}</strong>
      <code>{path}</code>
      <span>{t('sheet.binary.notice')}</span>
      <div>{actions}</div>
    </div>
  ) : <span className="sheet-content-actions">{actions}</span>;
}
