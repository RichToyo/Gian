import { useEffect, useRef, useState } from 'react';
import { Moon, Pencil, Settings, Sun, SunMoon } from 'lucide-react';
import type { Accent, SystemConfig } from '@gian/shared';
import { useT } from '../../i18n/index.js';
import { CompanyImIdentityLine } from '../../company-im/settings/CompanyImLines.js';
import { AvatarFace } from '../../settings/AvatarPicker.js';
import { useOwnerName } from '../../settings/pages/ProfilePage.js';
import { AVATAR_COLORS, useV08Prefs } from '../../settings/prefs-adapter.js';

/** Theme and Accent in the popover (Q5: Auto · Light · Dark; Ember plus 5). */
export interface AvatarAppearance {
  theme: SystemConfig['theme'];
  accent: Accent;
  /** The light theme "Light" picks (warm by default). */
  lightTheme: 'light' | 'warm';
  onPatch: (patch: Partial<SystemConfig>) => void;
}

const POPOVER_ACCENTS: readonly Accent[] = ['ember', 'rose', 'plum', 'azure', 'teal', 'moss'];

/**
 * The top bar's Avatar and its Quick Popover (Rev 2 B5, mock 1 `--avatar`):
 * who you are with **Edit** (opens Settings › Profile), where this Gian runs
 * (Q6: "Local · this Mac"), the Company IM identity line while enrolled
 * (Rev 6 R6-D5, opens Settings › Company IM), **Appearance** (Theme, Accent)
 * and **Settings… ⌘,**.
 */
export function AvatarQuickPopover({ onOpenSettings, onOpenProfile, onOpenCompanyIm, appearance }: {
  onOpenSettings: () => void;
  /** Opens Settings › Profile (the Edit button). */
  onOpenProfile?: () => void;
  /** Opens Settings › Company IM (the identity line, R6-D5). */
  onOpenCompanyIm?: () => void;
  appearance?: AvatarAppearance;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const prefs = useV08Prefs();
  const name = useOwnerName();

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

  const themeKey = appearance ? (appearance.theme === 'system' ? 'auto' : appearance.theme === 'dark' ? 'dark' : 'light') : null;

  return (
    <div className="tb-avatar-wrap">
      <button
        ref={buttonRef}
        type="button"
        className={`tb-avatar${open ? ' on' : ''}`}
        data-testid="topbar-avatar"
        aria-label={t('shell.avatar.open')}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={name}
        onClick={() => setOpen(value => !value)}
      >
        <AvatarFace name={name} avatar={prefs.owner.avatar} size={26} className="tb-av8" />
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
                {t('shell.owner.local')}
              </span>
            </div>
            <button
              type="button"
              className="ap-edit"
              data-testid="avatar-edit"
              onClick={() => { setOpen(false); (onOpenProfile ?? onOpenSettings)(); }}
            >
              <Pencil aria-hidden />
              <span>{t('shell.avatar.edit')}</span>
            </button>
          </div>
          <CompanyImIdentityLine onOpen={onOpenCompanyIm && (() => { setOpen(false); onOpenCompanyIm(); })} />
          {appearance && (
            <div className="ap-sec" data-testid="avatar-appearance">
              <h3 className="ap-cap">{t('shell.avatar.appearance')}</h3>
              <div className="ap-line">
                <span className="ap-lbl">{t('shell.avatar.theme')}</span>
                <div className="seg8 sm" role="radiogroup" aria-label={t('shell.avatar.theme')}>
                  {([
                    ['auto', SunMoon, 'shell.avatar.theme.auto', 'system'],
                    ['light', Sun, 'shell.avatar.theme.light', appearance.lightTheme],
                    ['dark', Moon, 'shell.avatar.theme.dark', 'dark'],
                  ] as const).map(([key, Icon, label, value]) => (
                    <button
                      key={key}
                      type="button"
                      role="radio"
                      aria-checked={themeKey === key}
                      className={themeKey === key ? 'on' : ''}
                      data-testid={`avatar-theme-${key}`}
                      onClick={() => appearance.onPatch({ theme: value })}
                    >
                      <Icon aria-hidden />{t(label)}
                    </button>
                  ))}
                </div>
              </div>
              <div className="ap-line">
                <span className="ap-lbl">{t('shell.avatar.accent')}</span>
                <div className="ap-accents" role="radiogroup" aria-label={t('shell.avatar.accent')}>
                  {POPOVER_ACCENTS.map(accent => {
                    const color = AVATAR_COLORS.find(item => item.key === accent)!;
                    return (
                      <button
                        key={accent}
                        type="button"
                        role="radio"
                        aria-checked={appearance.accent === accent}
                        aria-label={color.name}
                        title={color.name}
                        className={`sw8${appearance.accent === accent ? ' on' : ''}`}
                        style={{ background: color.css }}
                        data-testid={`avatar-accent-${accent}`}
                        onClick={() => appearance.onPatch({ accent })}
                      />
                    );
                  })}
                </div>
              </div>
            </div>
          )}
          <div className="ap-sec ap-foot">
            <button
              type="button"
              className="avatar-pop-item"
              data-testid="avatar-settings"
              data-autofocus
              onClick={() => { setOpen(false); onOpenSettings(); }}
            >
              <Settings aria-hidden />
              <span>{t('shell.avatar.settings')}</span>
              <kbd>⌘,</kbd>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
