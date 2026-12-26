import { PLAIN_THEMES, type PlainTheme } from '@gian/shared';
import { useT } from '../i18n/index.js';
import type { SkinMode } from '../theme.js';
import { freeName, themeFamilies, type AppTheme, type SavedTheme } from '../theme-engine/app-theme.js';
import { slackSwatchCss, slackWindow } from '../theme-engine/slack-themes.js';
import { isSlackTheme, type WindowTheme } from '../theme-engine/window-theme.js';

export type T = ReturnType<typeof useT>;

/** "Harbor / Tidewater": what a plain theme is in light and in dark mode. */
const pairName = (t: T, theme: PlainTheme) => `${t(`skins.${theme.light}.name`)} / ${t(`skins.${theme.dark}.name`)}`;

/** Default is "Default" wherever a theme is named. */
const plainName = (t: T, theme: PlainTheme) => (theme.id === PLAIN_THEMES[0].id ? t('settings.themes.default') : pairName(t, theme));

/** A plain theme's card: its name, and what it looks like in this mode. */
export function plainCard(t: T, theme: PlainTheme, mode: SkinMode): { name: string; about: string } {
  const [name, look] = [plainName(t, theme), t(`skins.${theme[mode]}.character`)];
  return { name, about: name === pairName(t, theme) ? look : `${pairName(t, theme)}. ${look}` };
}

export function themeName(t: T, theme: AppTheme): string {
  if (theme.saved) return theme.saved.name;
  if (!theme.window) return plainName(t, theme.plain);
  return isSlackTheme(theme.window) ? theme.window.preset?.name ?? t('settings.themes.surprise.name') : t('settings.themes.custom.name');
}

/** A name for a theme from its two main colours: "Teal and Rose". */
export function suggestName(t: T, theme: WindowTheme, saved: readonly SavedTheme[]): string {
  const [first, second] = themeFamilies(theme).map(family => t(`settings.themes.color.${family}`)) as [string, string];
  return freeName(first === second ? first : t('settings.themes.colors').replace('{first}', first).replace('{second}', second), saved);
}

/** The round picture of a theme: its window colour into its accent. */
export function ThemeSwatch({ theme: { plain, window }, mode, small }: { theme: Pick<AppTheme, 'plain' | 'window'>; mode: SkinMode; small?: boolean }) {
  const image = !window ? undefined
    : isSlackTheme(window) ? slackSwatchCss(window.preset?.swatch ?? slackWindow(window, mode).gradient)
      : `linear-gradient(135deg, ${window.colors[0]} 20%, ${window.colors[1]} 80%)`;
  return (
    <span
      className={`thm-swatch${small ? ' thm-swatch-sm' : ''}`}
      data-skin-scope={window ? undefined : plain[mode]}
      style={image ? { backgroundImage: image } : undefined}
      aria-hidden
    />
  );
}
