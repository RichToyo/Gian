import { Check, Copy, ExternalLink, Eye, FolderOpen } from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import type { OpenAppPrefs } from '@gian/shared';
import { AppIcon } from '../components/AppIcon.js';
import { PortalMenu } from '../components/PortalMenu.js';
import { openCategoryFor, resolveOpenTarget } from '../components/sheet-model.js';
import type { SheetOpenWith } from '../components/Sheet.js';
import { useT } from '../i18n/index.js';
import { canQuickLook } from '../presentation/quick-look.js';

export const unsupportedPreview = /\.(app|dmg|zip|pkg|bin|exe|pdf|gz|tar|7z|rar|iso|so|dll|dylib|wasm)\/?$/i;

/** Well-known local macOS apps prioritized in the Quick Open menu when installed. */
const QUICK_OPEN_APPS = [
  'Visual Studio Code',
  'Visual Studio Code - Insiders',
  'Cursor',
  'Windsurf',
  'Antigravity',
  'Xcode',
  'Zed',
  'Sublime Text',
  'WebStorm',
  'IntelliJ IDEA',
  'PyCharm',
  'GoLand',
  'Nova',
  'BBEdit',
  'Typora',
  'Obsidian',
  'Preview',
  'TextEdit',
];

export function selectQuickOpenApps(
  installedApps: readonly string[] | undefined,
  configuredEditors: ReadonlyArray<{ id: string; name: string }> | undefined,
): string[] {
  if (!installedApps || installedApps.length === 0) return [];
  const configuredNames = new Set(
    (configuredEditors ?? []).map(ed => ed.name.trim().toLowerCase()).filter(Boolean),
  );
  const installedByLower = new Map<string, string>();
  for (const app of installedApps) {
    const trimmed = app.trim();
    if (trimmed) installedByLower.set(trimmed.toLowerCase(), trimmed);
  }
  const picked: string[] = [];
  for (const candidate of QUICK_OPEN_APPS) {
    const lower = candidate.toLowerCase();
    if (configuredNames.has(lower)) continue;
    const actual = installedByLower.get(lower);
    if (actual) picked.push(actual);
  }
  return picked;
}

export function PreviewActions({
  path,
  open,
  onOpenWith,
  externalEditors,
  openApps,
  installedApps,
  onConfigureEditors,
  fallback = false,
}: {
  path: string;
  open?: (name: 'finder' | 'default') => void;
  onOpenWith?: (target: SheetOpenWith) => void;
  externalEditors?: Array<{ id: string; name: string }>;
  openApps?: OpenAppPrefs;
  installedApps?: string[];
  onConfigureEditors?: () => void;
  fallback?: boolean;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const splitRef = useRef<HTMLSpanElement>(null);
  const caretRef = useRef<HTMLButtonElement>(null);

  const closeMenu = useCallback(() => setMenuOpen(false), []);

  const triggerOpen = useCallback((target: SheetOpenWith) => {
    setMenuOpen(false);
    if (onOpenWith) {
      onOpenWith(target);
      return;
    }
    if (open) {
      if (target.kind === 'system' && target.name === 'finder') open('finder');
      else open('default');
    }
  }, [onOpenWith, open]);

  const copyPath = useCallback(async () => {
    setMenuOpen(false);
    try {
      await navigator.clipboard.writeText(path);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      window.prompt(t('sheet.copyPath'), path);
    }
  }, [path, t]);

  const canOpen = Boolean(onOpenWith || open);
  const editors = externalEditors ?? [];
  const quickApps = useMemo(
    () => selectQuickOpenApps(installedApps, editors),
    [installedApps, editors],
  );
  const openTarget = useMemo<SheetOpenWith>(() => {
    if (!onOpenWith) return { kind: 'system', name: 'default' };
    return resolveOpenTarget(openCategoryFor(path), openApps);
  }, [onOpenWith, path, openApps]);

  const primaryTitle =
    openTarget.kind === 'app' ? t('sheet.openIn').replace('{app}', openTarget.app)
    : openTarget.kind === 'system' && openTarget.name === 'finder' ? t('sheet.openWith.finder')
    : openTarget.kind === 'system' && (openTarget.name === 'browser' || openTarget.name === 'gian-browser') ? t('sheet.openInNewTab')
    : t('sheet.open');

  const quickLookPath = canQuickLook(path) ? path : null;

  const menuContent = (
    <>
      <button
        type="button"
        className="sheet-act-item app-item"
        role="menuitem"
        onClick={() => triggerOpen({ kind: 'system', name: 'default' })}
      >
        <ExternalLink size={14} aria-hidden />
        <span>{t('sheet.openWith.default')}</span>
      </button>
      <button
        type="button"
        className="sheet-act-item app-item"
        role="menuitem"
        onClick={() => triggerOpen({ kind: 'system', name: 'finder' })}
      >
        <AppIcon name="Finder" />
        <span>{t('sheet.openWith.finder')}</span>
      </button>
      {onOpenWith && (
        <button
          type="button"
          className="sheet-act-item app-item"
          role="menuitem"
          onClick={() => triggerOpen({ kind: 'system', name: 'terminal' })}
        >
          <AppIcon name="Terminal" />
          <span>{t('sheet.openWith.terminal')}</span>
        </button>
      )}
      {onOpenWith && editors.length > 0 && (
        <>
          <div className="sheet-act-sep" />
          {editors.map(ed => (
            <button
              key={ed.id}
              type="button"
              className="sheet-act-item app-item"
              role="menuitem"
              onClick={() => triggerOpen({ kind: 'editor', id: ed.id })}
            >
              <AppIcon name={ed.name} />
              <span>{ed.name || ed.id}</span>
            </button>
          ))}
        </>
      )}
      {onOpenWith && quickApps.length > 0 && (
        <>
          <div className="sheet-act-sep" />
          <div className="sheet-act-section" role="presentation">{t('sheet.openWith.installed')}</div>
          {quickApps.map(app => (
            <button
              key={app}
              type="button"
              className="sheet-act-item app-item"
              role="menuitem"
              onClick={() => triggerOpen({ kind: 'app', app })}
            >
              <AppIcon name={app} />
              <span>{app}</span>
            </button>
          ))}
        </>
      )}
      <div className="sheet-act-sep" />
      <button
        type="button"
        className="sheet-act-item app-item"
        role="menuitem"
        onClick={() => { void copyPath(); }}
      >
        {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
        <span>{copied ? t('common.copied') : t('sheet.copyPath')}</span>
      </button>
      {onConfigureEditors && (
        <>
          <div className="sheet-act-sep" />
          <button
            type="button"
            className="sheet-act-item dim"
            role="menuitem"
            onClick={() => { setMenuOpen(false); onConfigureEditors(); }}
          >
            {t('sheet.openWith.configure')}
          </button>
        </>
      )}
    </>
  );

  if (fallback) {
    return (
      <div className="preview-unavailable">
        <strong>{path.replace(/\/$/, '').split('/').pop()}</strong>
        <code>{path}</code>
        <span>{t('sheet.binary.notice')}</span>
        <div>
          {canOpen && (
            <button
              type="button"
              title={t('sheet.openWith.finder')}
              aria-label={t('sheet.openWith.finder')}
              className="btn sm primary"
              onClick={() => triggerOpen({ kind: 'system', name: 'finder' })}
            >
              <FolderOpen size={14} aria-hidden />
              {t('sheet.openWith.finder')}
            </button>
          )}
          {canOpen && (
            <button
              type="button"
              title={t('sheet.open')}
              aria-label={t('sheet.open')}
              className="btn sm secondary"
              onClick={() => triggerOpen({ kind: 'system', name: 'default' })}
            >
              <ExternalLink size={14} aria-hidden />
              {t('sheet.open')}
            </button>
          )}
          {onOpenWith && (
            <span className="sheet-act-wrap" ref={splitRef}>
              <button
                ref={caretRef}
                type="button"
                title={t('sheet.openWith')}
                aria-label={t('sheet.openWith')}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                className="btn sm secondary"
                onClick={() => setMenuOpen(prev => !prev)}
              >
                {t('sheet.openWith')}
              </button>
              <PortalMenu
                open={menuOpen}
                anchorRef={splitRef}
                returnFocusRef={caretRef}
                onClose={closeMenu}
                ariaLabel={t('sheet.openWith')}
              >
                {menuContent}
              </PortalMenu>
            </span>
          )}
          <button
            type="button"
            title={t('sheet.copyPath')}
            aria-label={t('sheet.copyPath')}
            className="btn sm secondary"
            onClick={() => { void copyPath(); }}
          >
            {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
            {copied ? t('common.copied') : t('sheet.copyPath')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <span className="sheet-content-actions">
      {quickLookPath && (
        <button
          type="button"
          className="sheet-tabs-act sheet-quick-look"
          data-testid="preview-quick-look"
          title={t('sheet.quickLook')}
          aria-label={t('sheet.quickLook')}
          onClick={() => { void window.gianDesktop?.quickLook?.(quickLookPath); }}
        >
          <Eye size={14} aria-hidden />
        </button>
      )}
      {canOpen && (
        <span className="sheet-act-wrap sheet-open-split" ref={splitRef}>
          <button
            type="button"
            className="sheet-tabs-act sheet-open-main"
            title={primaryTitle}
            aria-label={t('sheet.open')}
            onClick={() => triggerOpen(openTarget)}
          >
            {openTarget.kind === 'app'
              ? <AppIcon name={openTarget.app} size={14} />
              : openTarget.kind === 'system' && openTarget.name === 'finder'
                ? <AppIcon name="Finder" size={14} />
                : <ExternalLink size={14} aria-hidden />}
            <span className="sheet-open-label">{t('sheet.open')}</span>
          </button>
          <button
            ref={caretRef}
            type="button"
            className={`sheet-tabs-act sheet-open-caret${menuOpen ? ' active' : ''}`}
            title={t('sheet.openWith')}
            aria-label={t('sheet.openWith')}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(prev => !prev)}
          >
            <span className="sheet-act-caret">▾</span>
          </button>
          <PortalMenu
            open={menuOpen}
            anchorRef={splitRef}
            returnFocusRef={caretRef}
            onClose={closeMenu}
            ariaLabel={t('sheet.openWith')}
          >
            {menuContent}
          </PortalMenu>
        </span>
      )}
      <button
        type="button"
        className="sheet-tabs-act"
        title={copied ? t('common.copied') : t('sheet.copyPath')}
        aria-label={copied ? t('common.copied') : t('sheet.copyPath')}
        onClick={() => { void copyPath(); }}
      >
        {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
      </button>
    </span>
  );
}
