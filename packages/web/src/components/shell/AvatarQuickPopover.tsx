import { Monitor, Moon, Sun } from 'lucide-react';
import type { AppearanceMode, SystemConfig } from '@gian/shared';
import { useT } from '../../i18n/index.js';
import { readAppearance, resolveMode, useSystemDark, type AppearanceConfig } from '../../theme.js';
import { AvatarFace } from '../../settings/AvatarPicker.js';
import { useOwnerName } from '../../settings/pages/ProfilePage.js';
import { useV08Prefs } from '../../settings/prefs-adapter.js';
import { themeName, ThemeSwatch } from '../../settings/theme-names.js';
import { Presence, tip, useMenuButton } from '../../ui/index.js';

/** The menu's Appearance block (v0.8.2 WS-6a, skins/settings-ux.md §1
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
 * The Avatar at the foot of the rail and its menu, which opens beside the rail
 * and upwards: who you are with **Edit** (opens Settings › Profile), where this Gian runs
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
  const prefs = useV08Prefs();
  const name = useOwnerName();
  const systemDark = useSystemDark();

  const settings = appearance ? readAppearance(appearance.config, systemDark) : null;
  const { button, menu } = useMenuButton(() => [
    {
      id: 'profile', label: name, detail: `${t('shell.owner.short')} · ${t(connected ? 'shell.owner.local' : 'ide.offline')}`,
      picture: <AvatarFace name={name} avatar={prefs.owner.avatar} size={28} />, hint: t('shell.avatar.edit'),
      testId: 'avatar-edit', onSelect: onOpenProfile,
    },
    ...(appearance && settings ? [
      { kind: 'separator' as const, id: 'sep' },
      { kind: 'header' as const, id: 'appearance', label: t('shell.avatar.appearance') },
      ...POPOVER_MODES.map(([mode, icon, label]) => ({
        id: mode, label: t(label), icon, radio: true, checked: settings.appearance_mode === mode, keepOpen: true,
        testId: `avatar-mode-${mode}`, onSelect: () => appearance.onPatch({ appearance_mode: mode as AppearanceMode }),
      })),
      { kind: 'separator' as const, id: 'sep-theme' },
      {
        id: 'theme', label: themeName(t, settings.theme), hint: t('shell.avatar.changeSkin'),
        picture: <ThemeSwatch theme={settings.theme} mode={resolveMode(settings.appearance_mode, systemDark)} small />,
        testId: 'avatar-skin', onSelect: onOpenAppearance,
      },
    ] : []),
  ], { label: t('shell.avatar.title'), beside: true, testId: 'avatar-popover' });

  return (
    <div className="rail-you">
      <button
        type="button"
        className="rail-avatar"
        data-testid="topbar-avatar"
        {...tip(name)}
        aria-label={`${t('shell.avatar.open')}${connected ? '' : ` · ${t('ide.offline')}`}`}
        {...button}
      >
        <Presence state={connected ? 'idle' : 'offline'}><AvatarFace name={name} avatar={prefs.owner.avatar} size={36} /></Presence>
      </button>
      {menu}
    </div>
  );
}
