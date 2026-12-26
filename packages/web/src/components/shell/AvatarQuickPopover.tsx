import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Monitor, Moon, Pencil, Sun } from 'lucide-react';
import type { AppearanceMode, SystemConfig } from '@gian/shared';
import { useT } from '../../i18n/index.js';
import { readAppearance, resolveMode, useSystemDark, type AppearanceConfig } from '../../theme.js';
import { AvatarFace } from '../../settings/AvatarPicker.js';
import { useOwnerName } from '../../settings/pages/ProfilePage.js';
import { useV08Prefs } from '../../settings/prefs-adapter.js';
import { themeName, ThemeSwatch } from '../../settings/theme-names.js';

/** The popover's Appearance block (v0.8.2 WS-6a, skins/settings-ux.md §1
 *  "Avatar popover"): the rendered config and the settings writer. */
export interface AvatarAppearance {
  config: AppearanceConfig;
  onPatch: (patch: Partial<SystemConfig>) => void;
}

const POPOVER_MODES = [
  ['light', Sun, 'settings.theme.light'],
  ['dark', Moon, 'settings.theme.dark'],
  ['system', Monitor, 'settings.theme.system'],
] as const;

/**
 * The Avatar at the foot of the rail and its Quick Popover (Rev 2 B5, mock 1
 * `--avatar`), which opens beside the rail and upwards:
 * who you are with **Edit** (opens Settings › Profile), where this Gian runs
 * (Q6: "Local · this Mac") and **Appearance**. The dot is green while the Host
 * is there, and hollow while it is away. Appearance uses the page's
 * vocabulary (v0.8.2 WS-6a): the mode (Light, Dark, System) and one row with
 * the theme in use, which opens Settings › Appearance; themes are picked
 * there, not here. Settings itself is on the rail (v0.8.4).
 */
export function AvatarQuickPopover({ connected = true, onOpenProfile, onOpenAppearance, appearance }: {
  /** The Host is there. */
  connected?: boolean;
  /** Opens Settings › Profile (the Edit button). */
  onOpenProfile: () => void;
  /** Opens Settings › Appearance (the theme row). */
  onOpenAppearance: () => void;
  appearance?: AvatarAppearance;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const prefs = useV08Prefs();
  const name = useOwnerName();
  const systemDark = useSystemDark();

  useEffect(() => {
    if (!open) return;
    popRef.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    const close = (returnFocus: boolean) => {
      setOpen(false);
      if (returnFocus) buttonRef.current?.focus();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); close(true); }
    };
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!popRef.current?.contains(target) && !buttonRef.current?.contains(target)) close(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  const settings = appearance ? readAppearance(appearance.config, systemDark) : null;

  return (
    <div className="rail-you" data-connected={connected}>
      <button
        ref={buttonRef}
        type="button"
        className="rail-avatar"
        data-testid="topbar-avatar"
        aria-label={`${t('shell.avatar.open')}${connected ? '' : ` · ${t('ide.offline')}`}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={name}
        onClick={() => setOpen(value => !value)}
      >
        <AvatarFace name={name} avatar={prefs.owner.avatar} size={36} />
        <span className="rail-presence" aria-hidden />
      </button>
      {open && (
        <div ref={popRef} className="avatar-pop" role="dialog" aria-label={t('shell.avatar.title')} data-testid="avatar-popover">
          <div className="avatar-pop-profile">
            <AvatarFace name={name} avatar={prefs.owner.avatar} size={44} />
            <div className="avatar-pop-who">
              <strong>{name}</strong>
              <span className="dim">{t('shell.owner.role')}</span>
              <span className="avatar-pop-status" data-testid="avatar-status">
                <span className="dot" aria-hidden />
                {t(connected ? 'shell.owner.local' : 'ide.offline')}
              </span>
            </div>
            <button
              type="button"
              className="ap-edit"
              data-testid="avatar-edit"
              data-autofocus
              onClick={() => { setOpen(false); onOpenProfile(); }}
            >
              <Pencil aria-hidden />
              <span>{t('shell.avatar.edit')}</span>
            </button>
          </div>
          {appearance && (
            <div className="ap-sec" data-testid="avatar-appearance">
              <h3 className="ap-cap">{t('shell.avatar.appearance')}</h3>
              <div className="ap-line ap-mode">
                <div className="seg8 sm" role="radiogroup" aria-label={t('settings.appearance.mode')}>
                  {POPOVER_MODES.map(([mode, Icon, label]) => (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={settings?.appearance_mode === mode}
                      className={settings?.appearance_mode === mode ? 'on' : ''}
                      data-testid={`avatar-mode-${mode}`}
                      onClick={() => appearance.onPatch({ appearance_mode: mode as AppearanceMode })}
                    >
                      <Icon aria-hidden />{t(label)}
                    </button>
                  ))}
                </div>
              </div>
              {settings && (
                <button
                  type="button"
                  className="ap-skin"
                  data-testid="avatar-skin"
                  onClick={() => { setOpen(false); onOpenAppearance(); }}
                >
                  <ThemeSwatch theme={settings.theme} mode={resolveMode(settings.appearance_mode, systemDark)} small />
                  <span className="ap-skin-name">{themeName(t, settings.theme)}</span>
                  <span className="ap-skin-open">{t('shell.avatar.changeSkin')}<ChevronRight aria-hidden /></span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
