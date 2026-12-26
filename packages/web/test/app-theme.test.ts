// v0.8.4 one theme for light and dark (src/theme-engine/app-theme.ts): what
// is stored, in every combination an older version left behind, gives one
// theme; saved themes; what a change sends to the Host; and the names. The
// Host's side of the same rules: packages/host-go/internal/storage/sqlite/
// settings_app_theme_test.go.

import { describe, expect, it } from 'vitest';
import { PLAIN_THEMES, SKIN_CATALOG, type SystemConfig } from '@gian/shared';
import { patchSettings } from '../harness/acceptance/settings-host.js';
import {
  changeTheme, colorFamily, editableColors, foldSavedThemes, freeName, readSavedThemes, readTheme, savedEntry, savedThemeId, saveTheme, shareText,
  themeFamilies, tryTheme, type SavedTheme, type ThemeConfig,
} from '../src/theme-engine/app-theme.js';
import { STARTER_CUSTOM_THEME, toCustomThemeSetting, type CustomTheme } from '../src/theme-engine/custom.js';
import { parseImport } from '../src/theme-engine/share.js';
import { readSlackTheme, SLACK_PRESETS, slackSurprise } from '../src/theme-engine/slack-themes.js';
import { createRng } from '../src/theme-engine/surprise.js';
import { applyAppearance, appearancePatch, newerConfig, readAppearance, type AppearanceConfig } from '../src/theme.js';

const MODES = ['light', 'dark'] as const;
const SURPRISE = 'slack-surprise-rose-10-jade-lagoon-tomato';
/** Skins that are gone; a Host before 0.8.4 can still name them. */
const GONE = ['opaline', 'kingfisher', 'nocturne', 'chestnut-gold'];
const OWN: SavedTheme = { id: 'a1', name: 'Mine', theme: STARTER_CUSTOM_THEME, scrims: { dark: 'none' }, createdAt: 5 };
const stored = (...themes: SavedTheme[]) => themes.map(theme => ({ id: theme.id, ...savedEntry(theme) }));
const id = (config: ThemeConfig, mode: 'light' | 'dark') => readTheme(config, mode).theme.id;

describe('the theme in a config', () => {
  it('of two skins the one that isn\'t Default wins, in either mode; of two picks the one of the mode on screen', () => {
    /** What a skin stands for, and the skins each mode can have stored. */
    const themeOf = (skin: string) => PLAIN_THEMES.find(theme => theme.light === skin || theme.dark === skin)?.id ?? (GONE.includes(skin) ? 'default' : skin);
    const common = ['custom', 'slack-lagoon', SURPRISE, ...GONE, 'no-such-skin'];
    const skins = (mode: 'light' | 'dark') => [...SKIN_CATALOG.filter(skin => skin.mode === mode).map(skin => skin.id), ...common];
    let undecided = 0;
    for (const light of skins('light')) for (const dark of skins('dark')) for (const mode of MODES) {
      const [a, b] = [light, dark].map(skin => (skin === 'no-such-skin' ? 'default' : themeOf(skin)));
      const read = readTheme({ skin_light: light, skin_dark: dark, custom_theme: toCustomThemeSetting(STARTER_CUSTOM_THEME) }, mode);
      const label = `${light} ${dark} ${mode}`;
      expect(read.theme.id, label).toBe(b === 'default' ? a : a === 'default' ? b : mode === 'light' ? a : b);
      expect(read.undecided, label).toBe(a !== b && a !== 'default' && b !== 'default');
      if (read.undecided) undecided += 1;
    }
    expect(undecided).toBeGreaterThan(100);
  });

  it('`app_theme` alone decides, for both modes; the older rows are for older clients', () => {
    for (const { id: theme } of PLAIN_THEMES) for (const mode of MODES) {
      expect(readTheme({ app_theme: theme, skin_light: 'slack-jade', skin_dark: 'mulberry' }, mode)).toMatchObject({ theme: { id: theme, window: null }, undecided: false });
    }
    for (const preset of SLACK_PRESETS) expect(id({ app_theme: `slack-${preset.id}`, skin_light: 'default-light', skin_dark: 'default-dark' }, 'dark')).toBe(`slack-${preset.id}`);
  });

  it('is never broken: an unknown theme, one that is gone and one without its colours are Default', () => {
    for (const app_theme of [...GONE, 'saved-gone', 'saved-', 'custom', 'slack-', 'slack-surprise-rose-11-jade-lagoon-tomato', 7, {}, null, undefined]) {
      expect(id({ app_theme: app_theme as string, saved_themes: stored(OWN) }, 'dark')).toBe('default');
    }
    for (const saved_themes of [null, 'x', [null, 3, { id: 'a1' }, { id: 'a1', name: 'x', value: { colors: ['#fff'] } }]]) {
      expect(readSavedThemes(saved_themes)).toEqual([]);
    }
  });

  it('paints the same theme in light and in dark mode, whatever the mode switch says', () => {
    const body = document.createElement('div');
    const skins = (config: object) => MODES.map(mode => {
      applyAppearance(body, { ...config, appearance_mode: mode } as AppearanceConfig, false);
      return body.dataset.skin;
    });
    expect(skins({ app_theme: 'harbor' })).toEqual(['harbor', 'tidewater']);
    expect(skins({ app_theme: 'default' })).toEqual(['default-light', 'default-dark']);
    expect(skins({ app_theme: 'slack-jade' })).toEqual(['slack-jade', 'slack-jade']);
    expect(skins({ app_theme: 'saved-a1', saved_themes: stored(OWN) })).toEqual(['custom', 'custom']);
  });
});

describe('saved themes', () => {
  it('come newest first, each with its own colours and rail scrims', () => {
    const saved = readSavedThemes(stored(OWN, { ...OWN, id: 'b2', name: 'Rolled', theme: readSlackTheme(SURPRISE)!, scrims: { light: 'dark' }, createdAt: 9 }));
    expect(saved.map(theme => theme.id)).toEqual(['a1', 'b2']);
    const { theme } = readTheme({ app_theme: 'saved-b2', saved_themes: stored(OWN, saved[1]!), rail_scrims: { [SURPRISE]: { light: 'none' } } }, 'light');
    expect(theme).toMatchObject({ id: 'saved-b2', window: { skinId: SURPRISE }, scrims: { light: 'dark' }, saved: { name: 'Rolled' } });
    expect(foldSavedThemes(stored(OWN), { b2: savedEntry(saved[1]!) }).map(theme => theme.id)).toEqual(['b2', 'a1']);
  });

  it('a patch changes only what it names, and two windows that save at once lose nothing', () => {
    let list = foldSavedThemes([], { a: savedEntry(OWN) });
    list = foldSavedThemes(list, { b: savedEntry({ ...OWN, name: 'Other', createdAt: 6 }) });
    list = foldSavedThemes(list, { a: { name: 'Renamed' } });
    expect(list.map(({ id: key, name }) => [key, name])).toEqual([['b', 'Other'], ['a', 'Renamed']]);
    expect(readSavedThemes(list)[1]).toMatchObject({ theme: STARTER_CUSTOM_THEME, scrims: { dark: 'none' } });
    // A rename of one that another window deleted doesn't bring back half a theme.
    expect(foldSavedThemes(foldSavedThemes(list, { a: null }), { a: { name: 'Back' } }).map(theme => theme.id)).toEqual(['b']);
  });

  it('trying a theme out never touches a saved one; changing the one in use does', () => {
    const slack = slackSurprise(createRng(3));
    expect(tryTheme(slack)).toEqual({ app_theme: slack.skinId, rail_scrims: null });
    expect(tryTheme(STARTER_CUSTOM_THEME, { light: 'dark' })).toEqual({ app_theme: 'custom', custom_theme: toCustomThemeSetting(STARTER_CUSTOM_THEME), rail_scrims: { custom: { light: 'dark' } } });
    expect(tryTheme(readSlackTheme('slack-jade')!)).toEqual({ app_theme: 'slack-jade' });
    const solid: CustomTheme = { ...STARTER_CUSTOM_THEME, windowGradient: false };
    const using = readTheme({ app_theme: 'saved-a1', saved_themes: stored(OWN) }, 'light').theme;
    expect(changeTheme(using, solid, {})).toEqual({ saved_themes: { a1: { value: toCustomThemeSetting(solid), rail_scrims: null } } });
    expect(changeTheme({ ...using, saved: null }, solid, {})).toEqual(tryTheme(solid));
  });

  it('saving gives each a key of its own that the Host takes', () => {
    const ids = Array.from({ length: 200 }, () => saveTheme('x', STARTER_CUSTOM_THEME, {}).id);
    expect(new Set(ids).size).toBe(200);
    for (const key of ids) expect(key).toMatch(/^[a-z0-9]{1,32}$/);
  });
});

describe('what the Host answers', () => {
  const base = { appearance_mode: 'light', saved_themes: [], theme_rev: 4, skin_light: 'harbor', skin_dark: 'mulberry' } as unknown as SystemConfig;

  it('two windows in different modes: the first one that shows a theme decides, for both', () => {
    const windows = MODES.map(mode => ({ mode, read: readTheme(base as ThemeConfig, mode) }));
    expect(windows.map(({ read }) => [read.theme.id, read.undecided])).toEqual([['harbor', true], ['terracotta', true]]);
    const after = patchSettings(patchSettings(base, { theme_shown: 'dark' }), { theme_shown: 'light' });
    for (const mode of MODES) expect(readTheme(after as ThemeConfig, mode)).toMatchObject({ theme: { id: 'terracotta' }, undecided: false });
  });

  it('an answer that is older than what this window has seen keeps the newer appearance', () => {
    const seen = { ...base, app_theme: 'saved-a1', saved_themes: stored(OWN), theme_rev: 9, density: 'cozy' } as unknown as SystemConfig;
    expect(newerConfig(seen, { app_theme: 'spruce', saved_themes: [], theme_rev: 8, density: 'compact' }))
      .toMatchObject({ app_theme: 'saved-a1', saved_themes: [{ id: 'a1' }], theme_rev: 9, density: 'compact' });
    expect(newerConfig(seen, { app_theme: 'spruce', saved_themes: [], theme_rev: 10 })).toMatchObject({ app_theme: 'spruce', saved_themes: [] });
    expect(newerConfig(null, { app_theme: 'spruce' })).toEqual({ app_theme: 'spruce' });
    // An answer without a key says that it is cleared: a closed note stays closed.
    expect(newerConfig({ ...seen, theme_note: { light: 'harbor', dark: 'mulberry' }, window_gradient: true }, { app_theme: 'harbor', theme_rev: 10 })).toEqual({ app_theme: 'harbor', theme_rev: 10 });
  });

  it('a mode change leaves the theme, and a theme change the mode', () => {
    const themed = patchSettings(base, appearancePatch({ app_theme: 'wisteria' }));
    expect(readAppearance(themed as AppearanceConfig)).toMatchObject({ appearance_mode: 'light', theme: { id: 'wisteria' } });
    expect(readAppearance(patchSettings(themed, { appearance_mode: 'dark' }) as AppearanceConfig)).toMatchObject({ appearance_mode: 'dark', theme: { id: 'wisteria' } });
  });
});

describe('names and sharing', () => {
  it('a colour has the word of the nearest hue, and a pale or gray one "gray"', () => {
    expect(['#262A6B', '#3D5AFE', '#E53935', '#4A154B', '#007A5A', '#F2C744', '#DDDDDD', '#1D1C1D'].map(colorFamily))
      .toEqual(['indigo', 'indigo', 'tomato', 'aubergine', 'jade', 'sunflower', 'gray', 'gray']);
    expect(themeFamilies(readSlackTheme(SURPRISE)!)).toEqual(['rose', 'jade']);
  });

  it('a name that is taken gets a number', () => {
    const saved = [OWN, { ...OWN, id: 'b', name: 'Mine 2' }];
    expect([freeName('Mine', saved), freeName('New', saved)]).toEqual(['Mine 3', 'New']);
  });

  it('what Share copies, Import reads back', () => {
    expect(shareText(readSlackTheme(SURPRISE)!)).toBe(SURPRISE);
    expect(parseImport(shareText(STARTER_CUSTOM_THEME))).toEqual({ ok: true, colors: STARTER_CUSTOM_THEME.colors });
  });

  it('the four colours of a Surprise me theme start an editor of their own', () => {
    for (const mode of MODES) {
      const { colors } = editableColors(readSlackTheme(SURPRISE)!, mode);
      expect(colors).toHaveLength(4);
      for (const color of colors) expect(color).toMatch(/^#[0-9A-F]{6}$/);
    }
    expect(savedThemeId(OWN)).toBe('saved-a1');
  });
});
