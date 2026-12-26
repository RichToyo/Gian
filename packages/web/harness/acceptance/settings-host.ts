// PATCH /api/settings as the Host answers it, for the harness and for tests:
// what is sent is merged into the served config, a null clears a key, and the
// theme settings follow packages/host-go/internal/storage/app_theme.go as far
// as a window sees it: `saved_themes` is a patch by id, `theme_shown` settles
// an undecided theme, and a trial theme keeps its own colours and scrims.
import type { SystemConfig } from '@gian/shared';
import { foldSavedThemes, readTheme, type SavedThemesPatch, type ThemeConfig } from '../../src/theme-engine/app-theme.js';

export function patchSettings(config: SystemConfig, patch: object): SystemConfig {
  const { saved_themes, theme_shown, ...rest } = patch as { saved_themes?: SavedThemesPatch; theme_shown?: 'light' | 'dark' } & Record<string, unknown>;
  const next = { ...config, ...rest } as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(rest)) if (value === null) delete next[key];
  if (saved_themes) next.saved_themes = foldSavedThemes(next.saved_themes, saved_themes);
  if (theme_shown && next.app_theme === undefined) next.app_theme = readTheme(next as ThemeConfig, theme_shown).theme.id;
  return next as unknown as SystemConfig;
}
