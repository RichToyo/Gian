import { Check, ChevronDown, Copy, EllipsisVertical, ExternalLink, Eye, FileQuestion } from 'lucide-react';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import type { OpenAppPrefs } from '@gian/shared';
import { AppIcon } from '../components/AppIcon.js';
import { openWithEntries } from '../components/open-with-menu.js';
import { openCategoryFor, resolveOpenTarget } from '../components/sheet-model.js';
import type { SheetOpenWith } from '../components/Sheet.js';
import { useT } from '../i18n/index.js';
import { toast } from '../feedback.js';
import { canQuickLook } from '../presentation/quick-look.js';
import { Button, EmptyState, IconButton, tip, useMenuButton, type MenuEntry } from '../ui/index.js';

export const unsupportedPreview = /\.(app|dmg|zip|pkg|bin|exe|pdf|gz|tar|7z|rar|iso|so|dll|dylib|wasm)\/?$/i;

export interface FileOpening {
  /** Where the file is; null for a text that is no file. */
  path: string | null;
  onOpenWith?: (target: SheetOpenWith) => void;
  externalEditors?: Array<{ id: string; name: string }>;
  openApps?: OpenAppPrefs;
  installedApps?: string[];
  onConfigureEditors?: () => void;
}

/** Copies where something is; `null` is nothing to copy. */
function useCopyPath(path: string | null) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copyPath = useCallback(async () => {
    if (path === null) return false;
    try {
      await navigator.clipboard.writeText(path);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
      return true;
    } catch {
      // The path stays there to be read and marked until somebody closes it.
      toast({ kind: 'error', title: t('sheet.copyPath.failed'), message: path, duration: 0 });
      return false;
    }
  }, [path, t]);
  const button = path === null ? null : (
    <IconButton size="composer" icon={copied ? <Check /> : <Copy />} label={t(copied ? 'common.copied' : 'sheet.copyPath')} onClick={() => { void copyPath(); }} />
  );
  return { copied, copyPath, button };
}

/** A folder's: there is nothing to look at in it, only its path to take along. */
export function CopyPath({ path }: { path: string | null }) {
  return useCopyPath(path).button;
}

/** What can be done with a file, for its row and for the page of one that can't be shown. */
function useFileOpening({ path, onOpenWith, externalEditors, openApps, installedApps, onConfigureEditors }: FileOpening) {
  const t = useT();
  const { copied, copyPath, button: copyButton } = useCopyPath(path);
  const openWith = useMenuButton(() => openWithEntries(t, {
    withDefault: true,
    withApps: true,
    editors: externalEditors ?? [],
    installedApps,
    onOpen: target => onOpenWith?.(target),
    onConfigure: onConfigureEditors,
    more: [{ id: 'copy-path', label: t('sheet.copyPath'), icon: Copy, done: t('common.copied'), onSelect: copyPath }],
  }), { label: t('sheet.openWith'), align: 'end' });
  const target = useMemo<SheetOpenWith>(() => resolveOpenTarget(openCategoryFor(path ?? ''), openApps), [path, openApps]);
  return { copied, copyPath, copyButton, openWith, target };
}

/** The buttons at the end of a file's row. */
export function PreviewActions({ more = [], ...file }: FileOpening & {
  /** What else this kind of file can do, behind "More actions". */
  more?: MenuEntry[];
}) {
  const t = useT();
  const { path, onOpenWith } = file;
  const { copyButton, openWith, target } = useFileOpening(file);
  const others = useMenuButton(() => more, { label: t('sheet.more'), align: 'end' });
  const finder = target.kind === 'system' && target.name === 'finder';
  // Without its word the button has the sign: an app's icon may be white paper.
  const app = target.kind === 'app' ? target.app : finder ? 'Finder' : null;
  const label = target.kind === 'app' ? t('sheet.openIn').replace('{app}', target.app)
    : finder ? t('sheet.openWith.finder')
    : target.kind === 'system' && (target.name === 'browser' || target.name === 'gian-browser') ? t('sheet.openInNewTab')
    : t('sheet.open');
  const quickLookPath = path !== null && canQuickLook(path) ? path : null;
  return (
    <span className="tool-actions">
      {quickLookPath && (
        <IconButton size="composer" icon={<Eye />} label={t('sheet.quickLook')} data-testid="preview-quick-look"
                    onClick={() => { void window.gianDesktop?.quickLook?.(quickLookPath); }} />
      )}
      {onOpenWith && (
        <span className="ui-btn-split">
          <Button size="sm" variant="ghost" className="tool-open" aria-label={t('sheet.open')} {...tip(label)}
                  icon={app ? <><AppIcon name={app} size={16} /><ExternalLink className="tool-sign" /></> : <ExternalLink />}
                  onClick={() => onOpenWith(target)}>
            <span className="tool-label">{t('sheet.open')}</span>
          </Button>
          <IconButton size="sm" icon={<ChevronDown />} label={t('sheet.openWith')} {...openWith.button} />
          {openWith.menu}
        </span>
      )}
      {copyButton}
      {more.length > 0 && <IconButton size="composer" icon={<EllipsisVertical />} label={t('sheet.more')} {...others.button} />}
      {others.menu}
    </span>
  );
}

/** A file that can't be shown here: its name, where it is, and the ways to see it. */
export function PreviewUnavailable({ reason, action, ...file }: FileOpening & {
  path: string;
  /** What went wrong, when it could have been shown. */
  reason?: string;
  action?: ReactNode;
}) {
  const t = useT();
  const { path, onOpenWith } = file;
  const { copied, copyPath, openWith } = useFileOpening(file);
  return (
    <EmptyState
      kind="unavailable"
      className="preview-unavailable"
      icon={<FileQuestion />}
      title={path.replace(/\/$/, '').split('/').pop()}
      description={<>{t('sheet.binary.notice')}{reason && <> {reason}</>}<code>{path}</code></>}
      action={(
        <>
          {action}
          {onOpenWith && <Button size="sm" variant="primary" onClick={() => onOpenWith({ kind: 'system', name: 'finder' })}>{t('sheet.openWith.finder')}</Button>}
          {onOpenWith && <Button size="sm" onClick={() => onOpenWith({ kind: 'system', name: 'default' })}>{t('sheet.open')}</Button>}
          {onOpenWith && <Button size="sm" {...openWith.button}>{t('sheet.openWith')}</Button>}
          {openWith.menu}
          <Button size="sm" onClick={() => { void copyPath(); }}>{t(copied ? 'common.copied' : 'sheet.copyPath')}</Button>
        </>
      )}
    />
  );
}
