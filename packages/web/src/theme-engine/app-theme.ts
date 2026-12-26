/**
 * One theme for light and dark (v0.8.4).
 *
 * The setting `app_theme` names it: a plain theme (a pair of skins,
 * PLAIN_THEMES in @gian/shared), `slack-<id>`, `slack-surprise-…` or `custom`
 * for one that isn't saved, or `saved-<id>`. `saved_themes` holds the user's
 * own. The Host (packages/host-go/internal/storage/app_theme.go) writes
 * `skin_light`, `skin_dark`, `custom_theme` and `rail_scrims` from it for
 * older clients; this file reads those only when there is no `app_theme`:
 * from an older Host, and while two different themes wait for a window to say
 * which mode it shows.
 */

import { PLAIN_THEMES, type PlainTheme } from '@gian/shared';
import { hexToOklch, hueDelta, toSlotHex } from './color.js';
import { CUSTOM_SKIN_ID, readCustomTheme, toCustomThemeSetting, type CustomTheme, type CustomThemeSetting, type SlotColors, type ThemeMode } from './custom.js';
import { readScrims, type ModeScrims, type RailScrimPicks } from './rail-scrim.js';
import { SLACK_FAMILIES, SLACK_PALETTE, type SlackFamily } from './slack-palette.js';
import { readSlackTheme, slackThemeColors, type SlackRecipe, type SlackTheme } from './slack-themes.js';
import { isSlackTheme, type WindowTheme } from './window-theme.js';
import { formatShare } from './share.js';

/** The limits the Host enforces. */
export const SAVED_THEMES_MAX = 50;
export const THEME_NAME_MAX = 60;

const SAVED_PREFIX = 'saved-';
/** The theme somebody without a pick has. */
export const DEFAULT_THEME: PlainTheme = PLAIN_THEMES[0];

/** One entry of `saved_themes`. */
export interface SavedThemeSetting {
  id: string;
  name: string;
  kind: 'custom' | 'slack';
  /** A custom theme, or a Surprise me id. */
  value: CustomThemeSetting | string;
  rail_scrims?: ModeScrims | null;
  /** Milliseconds; the newest is first. */
  created_at: number;
}

/** A patch of `saved_themes`: what changes, by id; null deletes a theme. */
export type SavedThemesPatch = Record<string, Partial<Omit<SavedThemeSetting, 'id'>> | null>;

/** The theme settings of a config; `null` as in an optimistic overlay. */
export interface ThemeConfig {
  app_theme?: string | null;
  saved_themes?: SavedThemeSetting[] | null;
  theme_note?: ThemeNote | null;
  skin_light?: string | null;
  skin_dark?: string | null;
  custom_theme?: CustomThemeSetting | null;
  rail_scrims?: RailScrimPicks | null;
}

/** The skins somebody had when their theme changed by itself. */
export interface ThemeNote { light: string; dark: string }

export interface SavedTheme {
  id: string;
  name: string;
  theme: WindowTheme;
  scrims: ModeScrims;
  createdAt: number;
}

export interface AppTheme {
  /** The value of `app_theme`. */
  id: string;
  /** Its skin for each mode; Default's when `window` paints it. */
  plain: PlainTheme;
  /** A Slack theme or four colours, painted by the theme engine. */
  window: WindowTheme | null;
  saved: SavedTheme | null;
  /** The rail scrims picked for it. */
  scrims: ModeScrims;
}

export const savedThemeId = (saved: Pick<SavedTheme, 'id'>): string => `${SAVED_PREFIX}${saved.id}`;

/** The settings key of a window theme's rail scrims, and its `data-skin`. */
export const windowSkinId = (theme: WindowTheme) => (isSlackTheme(theme) ? theme.skinId : CUSTOM_SKIN_ID);

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** `saved_themes`, newest first; an entry that isn't a theme is left out. */
export function readSavedThemes(value: unknown): SavedTheme[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown): SavedTheme[] => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string') return [];
    const theme = typeof entry.value === 'string' ? readSlackTheme(entry.value) : readCustomTheme(entry.value);
    return theme ? [{ id: entry.id, name: entry.name, theme, scrims: readScrims(entry.rail_scrims), createdAt: Number(entry.created_at) || 0 }] : [];
  });
}

/** The list after a patch, as the Host makes it: what an optimistic change
 *  shows until the Host has answered. */
export function foldSavedThemes(value: unknown, patch: SavedThemesPatch): SavedThemeSetting[] {
  const list = new Map((Array.isArray(value) ? value as SavedThemeSetting[] : []).map(entry => [entry.id, entry]));
  for (const [id, change] of Object.entries(patch)) {
    const before = list.get(id);
    if (!change) list.delete(id);
    else if (before || change.value) list.set(id, { ...before, ...change, id } as SavedThemeSetting);
  }
  return [...list.values()].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
}

function find(id: unknown, config: ThemeConfig, saved: readonly SavedTheme[]): AppTheme | null {
  if (typeof id !== 'string') return null;
  const plain = PLAIN_THEMES.find(theme => theme.id === id);
  if (plain) return { id, plain, window: null, saved: null, scrims: {} };
  const own = saved.find(theme => savedThemeId(theme) === id);
  if (own) return { id, plain: DEFAULT_THEME, window: own.theme, saved: own, scrims: own.scrims };
  const window = id === CUSTOM_SKIN_ID ? readCustomTheme(config.custom_theme) : readSlackTheme(id);
  return window && { id, plain: DEFAULT_THEME, window, saved: null, scrims: readScrims(config.rail_scrims?.[id]) };
}

/** The theme a skin belongs to; a skin that is gone is Default. */
const ofSkin = (skin: unknown): unknown => PLAIN_THEMES.find(theme => theme.light === skin || theme.dark === skin)?.id ?? skin;

export interface ReadTheme {
  theme: AppTheme;
  saved: SavedTheme[];
  /** Two different themes are stored and only `mode` could decide: the window
   *  reports it once (settings/theme-note.ts), then the Host has one. */
  undecided: boolean;
}

/** The theme in a config. `mode` is the one on screen: of two different themes
 *  the one that isn't Default wins, or the one of that mode. */
export function readTheme(config: ThemeConfig, mode: ThemeMode): ReadTheme {
  const saved = readSavedThemes(config.saved_themes);
  const named = find(config.app_theme, config, saved);
  if (named) return { theme: named, saved, undecided: false };
  const fallback = find(DEFAULT_THEME.id, config, saved)!;
  const [light, dark] = [config.skin_light, config.skin_dark].map(skin => find(ofSkin(skin), config, saved) ?? fallback) as [AppTheme, AppTheme];
  if (light.id === dark.id || dark.id === DEFAULT_THEME.id) return { theme: light, saved, undecided: false };
  if (light.id === DEFAULT_THEME.id) return { theme: dark, saved, undecided: false };
  return { theme: mode === 'dark' ? dark : light, saved, undecided: true };
}

// ── Patches ──────────────────────────────────────────────────────────────

export interface ThemePatch {
  app_theme?: string;
  custom_theme?: CustomThemeSetting;
  rail_scrims?: RailScrimPicks | null;
  saved_themes?: SavedThemesPatch;
}

const themeValue = (theme: WindowTheme) => (isSlackTheme(theme) ? theme.skinId : toCustomThemeSetting(theme));
const picks = (theme: WindowTheme, scrims: ModeScrims): RailScrimPicks | null =>
  (Object.keys(scrims).length > 0 ? { [windowSkinId(theme)]: scrims } : null);

/** Tries `theme` out: it is in use, and not saved. */
export function tryTheme(theme: WindowTheme, scrims: ModeScrims = {}): ThemePatch {
  if (isSlackTheme(theme) && theme.preset) return { app_theme: theme.skinId };
  return { app_theme: windowSkinId(theme), ...(isSlackTheme(theme) ? {} : { custom_theme: toCustomThemeSetting(theme) }), rail_scrims: picks(theme, scrims) };
}

/** Changes the theme in use: a saved one where it is saved. */
export function changeTheme(current: AppTheme, theme: WindowTheme, scrims: ModeScrims): ThemePatch {
  if (!current.saved) return tryTheme(theme, scrims);
  return { saved_themes: { [current.saved.id]: { value: themeValue(theme), rail_scrims: Object.keys(scrims).length > 0 ? scrims : null } } };
}

/** Saves a theme under a new id; returns the entry's id too. */
export function saveTheme(name: string, theme: WindowTheme, scrims: ModeScrims, now = Date.now()): { id: string; patch: ThemePatch } {
  const id = newThemeId();
  return { id, patch: { saved_themes: { [id]: savedEntry({ name, theme, scrims, createdAt: now }) } } };
}

/** A whole entry, as Save, Duplicate and Undo write it. */
export function savedEntry({ name, theme, scrims, createdAt }: Omit<SavedTheme, 'id'>): Omit<SavedThemeSetting, 'id'> {
  return {
    name,
    kind: isSlackTheme(theme) ? 'slack' : 'custom',
    value: themeValue(theme),
    ...(Object.keys(scrims).length > 0 ? { rail_scrims: scrims } : {}),
    created_at: createdAt,
  };
}

function newThemeId(): string {
  return [...crypto.getRandomValues(new Uint8Array(12))].map(byte => (byte % 36).toString(36)).join('');
}

// ── Words ────────────────────────────────────────────────────────────────

/** A family's colour in the middle of its steps. */
const familyHue = (family: SlackFamily) => hexToOklch(`#${SLACK_PALETTE.light[family].split(' ')[6]!}`);
/** Families with a hue of their own to go by. */
const HUED = SLACK_FAMILIES.filter(family => familyHue(family).c > 0.08);

/** The colour word nearest to a colour. */
export function colorFamily(hex: string): SlackFamily {
  const color = hexToOklch(hex);
  if (color.c < 0.035) return 'gray';
  const away = (family: SlackFamily) => Math.abs(hueDelta(familyHue(family).h, color.h));
  return HUED.reduce((best, family) => (away(family) < away(best) ? family : best));
}

/** The two colours a name is made of: the window's and the selection's. */
export function themeFamilies(theme: WindowTheme): [SlackFamily, SlackFamily] {
  if (!isSlackTheme(theme)) return [colorFamily(theme.colors[0]), colorFamily(theme.colors[1])];
  const { navigation, accent } = theme.recipe as SlackRecipe;
  return [navigation, accent];
}

/** `name`, or with a number when a saved theme has it already. */
export function freeName(name: string, saved: readonly SavedTheme[]): string {
  const taken = new Set(saved.map(theme => theme.name));
  let free = name;
  for (let count = 2; taken.has(free); count++) free = `${name} ${count}`;
  return free;
}

/** What Share copies: four colours, or a Surprise me result's id. Import
 *  reads both. */
export const shareText = (theme: WindowTheme): string => (isSlackTheme(theme) ? theme.skinId : formatShare(theme.colors));

/** The four colours of a Slack theme, for the editor. */
export function editableColors(theme: SlackTheme, mode: ThemeMode): CustomTheme {
  const colors = slackThemeColors(theme, mode).map(([r, g, b]) => toSlotHex([r / 255, g / 255, b / 255]));
  return { colors: colors as unknown as SlotColors, windowGradient: true, darkerSidebar: false };
}
