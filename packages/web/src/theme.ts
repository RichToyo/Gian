/**
 * Appearance: the mode, the theme and the frame.
 *
 * `appearance_mode` ('light' | 'dark' | 'system') and `app_theme`, one theme
 * for both modes (theme-engine/app-theme.ts), are two choices that never
 * change each other. `sidebar_translucency` ('on' | 'off', absent = the
 * skin's default) and `frame_opacity` (percent, absent = the skin's default
 * opacity, clamped to the skin's range only when painting) are app-wide.
 *
 * `applyAppearance()` mirrors the theme on screen onto `body`:
 *   data-theme                  the resolved mode (`light` | `dark`), kept
 *                               for the readers of body[data-theme]
 *   data-skin                   the skin of a plain theme for that mode
 *                               (selects its token map in skins.css), a Slack
 *                               theme's id, or `custom`
 *   data-sidebar-translucency   `adjustable` | `locked`
 *   data-glass                  `on` only for a plain theme whose effective
 *                               translucency is on, in the macOS desktop app,
 *                               without Reduce Transparency
 *   --frame-opacity             the effective (clamped) opacity in percent
 *   data-window-gradient        `on` | `off`: the layered backdrop behind the
 *                               chrome, or the solid frame. `window_gradient`
 *                               is app-wide (absent: on for Slack themes, off
 *                               for plain ones); four colours have their own
 *   data-rail-scrim             `none` | `light` | `dark`: the scrim on the
 *                               sidebar pane of a Slack theme or four
 *                               colours; absent where no scrim is painted
 *   data-sidebar-ink            where the sidebar's text and the content
 *                               panes' colours do not go together
 *                               (theme-engine/sidebar-ink.ts); absent where
 *                               they do
 *
 * A Slack theme and four colours have no stylesheet rule: their tokens are
 * set on body inline (theme-engine/window-theme.ts), and styles/skins/slack.css
 * adds the layering that a plain theme does not have.
 */

import { useSyncExternalStore } from 'react';
import {
  DEFAULT_APPEARANCE_MODE,
  DEFAULT_DARK_SKIN,
  DEFAULT_LIGHT_SKIN,
  getSkinEntry,
  isAppearanceMode,
  isSidebarTranslucency,
  resolveSkinFrameState,
  type AppearanceMode,
  type DarkSkinId,
  type LightSkinId,
  type SidebarTranslucency,
  type SkinCatalogEntry,
  type SkinId,
  type SystemConfig,
} from '@gian/shared';
import { desktopBridge } from './desktop-bridge.js';
import { readTheme, windowSkinId, type AppTheme, type SavedTheme, type SavedThemesPatch, type ThemeConfig, type ThemeNote, type ThemePatch } from './theme-engine/app-theme.js';
import { CUSTOM_SKIN_ID, type CustomTheme } from './theme-engine/custom.js';
import type { ModeScrims, RailScrim } from './theme-engine/rail-scrim.js';
import { SKIN_SIDEBAR_INK, type SidebarInk } from './theme-engine/sidebar-ink.js';
import { isVisionAssistive, type SlackSkinId } from './theme-engine/slack-themes.js';
import { isSlackTheme, paintVars, SOLID_WINDOW_QUERIES, wantsWindowGradient, windowThemePaint, type WindowTheme, type WindowThemePaint } from './theme-engine/window-theme.js';

/** Concrete themes of 0.8.1 (`light` cool, `warm`, `dark`). The brand icon
 *  still takes one; the skin engine only ever resolves `light` or `dark`. */
export type ResolvedTheme = 'light' | 'warm' | 'dark';

/** 0.8.1 theme resolution: `system` follows the OS, its light side is the
 *  chosen light theme (default warm). */
export function resolveTheme(
  theme: SystemConfig['theme'],
  systemDark: boolean,
  systemLight: 'light' | 'warm' = 'warm',
): ResolvedTheme {
  if (theme !== 'system') return theme;
  return systemDark ? 'dark' : systemLight;
}

export function useSystemDark(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia('(prefers-color-scheme: dark)');
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    },
    () => window.matchMedia('(prefers-color-scheme: dark)').matches,
    () => false,
  );
}

// ── Settings ─────────────────────────────────────────────────────────────

export type SkinMode = 'light' | 'dark';

/** The appearance keys of a config, including the deprecated 0.8.1 keys a
 *  Host without the 0.8.2 settings still sends. Optimistic overlays may
 *  carry `null` for a cleared key. */
export type AppearanceConfig = {
  [K in 'appearance_mode' | 'sidebar_translucency' | 'frame_opacity' | 'theme' | 'accent' | 'system_light_theme']?: SystemConfig[K] | null;
} & ThemeConfig & { window_gradient?: boolean | null; theme_rev?: number | null };

/** Every key of the appearance (the Host's `settings:appearance` event). */
const APPEARANCE_KEYS = [
  'appearance_mode', 'app_theme', 'saved_themes', 'theme_note', 'theme_rev', 'skin_light', 'skin_dark', 'custom_theme', 'rail_scrims',
  'window_gradient', 'sidebar_translucency', 'frame_opacity', 'theme', 'accent', 'system_light_theme',
] as const satisfies readonly (keyof AppearanceConfig)[];

/** The appearance keys of a rendered config. SystemConfig does not type the
 *  theme's. */
export function appearanceConfig(config: unknown): AppearanceConfig {
  const record = (config ?? {}) as Record<string, unknown>;
  return Object.fromEntries(APPEARANCE_KEYS.map(key => [key, record[key]])) as AppearanceConfig;
}

/** What this window has after the Host answered `next`: all of it, except an
 *  appearance that is older than what the window has already seen. */
export function newerConfig(current: SystemConfig | null, next: SystemConfig): SystemConfig {
  const [seen, sent] = [current, next].map(config => (config as AppearanceConfig | null)?.theme_rev ?? 0) as [number, number];
  return sent < seen ? { ...next, ...appearanceConfig(current) } as SystemConfig : next;
}

/** A settings patch about the appearance (null clears a key on the Host),
 *  typed as the Partial<SystemConfig> `settings.save` takes. */
export function appearancePatch(
  patch: Omit<Partial<SystemConfig>, 'skin_light' | 'skin_dark'> & ThemePatch
    & { window_gradient?: boolean | null; theme_shown?: SkinMode; theme_note?: null },
): Partial<SystemConfig> {
  return patch as unknown as Partial<SystemConfig>;
}
export type { SavedThemesPatch };

/** The 0.8.2 appearance settings, as migrated from 0.8.1. */
export interface AppearanceSettings {
  appearance_mode: AppearanceMode;
  skin_light: LightSkinId;
  skin_dark: DarkSkinId;
  sidebar_translucency?: SidebarTranslucency;
  frame_opacity?: number;
}

export interface ReadAppearance extends Omit<AppearanceSettings, 'skin_light' | 'skin_dark'> {
  /** The theme in use, for light and dark. */
  theme: AppTheme;
  /** The user's own, newest first. */
  saved: SavedTheme[];
  /** Only this window's mode decided between two themes (readTheme). */
  undecided: boolean;
  /** What to say about a theme that changed by itself. */
  note?: ThemeNote;
  /** The app-wide window gradient switch; absent follows the theme. */
  window_gradient?: boolean;
}

/**
 * The appearance settings in a config. Whatever is stored, there is a theme:
 * an unknown one, a skin that is gone and a malformed custom theme are
 * Default. A Host with the 0.8.2 settings migrates 0.8.1 configs itself; one
 * without them sends only the 0.8.1 keys, translated here with the same table
 * (`migrateLegacyAppearance`).
 */
export function readAppearance(config: AppearanceConfig | null | undefined, systemDark = false): ReadAppearance {
  const value = config ?? {};
  const complete = value.appearance_mode != null && (value.app_theme != null || (value.skin_light != null && value.skin_dark != null));
  // Only 0.8.1 keys, or some of the newer ones next to them: what is missing
  // comes from the 0.8.1 keys, never from the new-install defaults.
  const old = !complete && (value.theme != null || value.accent != null || (value.frame_opacity != null && value.appearance_mode == null))
    ? migrateLegacyAppearance(value) : null;
  const appearance_mode = isAppearanceMode(value.appearance_mode) ? value.appearance_mode : old?.appearance_mode ?? DEFAULT_APPEARANCE_MODE;
  const { theme, saved, undecided } = readTheme({
    ...value, skin_light: value.skin_light ?? old?.skin_light, skin_dark: value.skin_dark ?? old?.skin_dark,
  }, resolveMode(appearance_mode, systemDark));
  const settings: ReadAppearance = {
    appearance_mode, theme, saved, undecided,
    ...(value.theme_note ? { note: value.theme_note } : {}),
    ...(typeof value.window_gradient === 'boolean' ? { window_gradient: value.window_gradient } : {}),
  };
  if (old && !isSidebarTranslucency(value.sidebar_translucency)) {
    // frame_opacity still has its 0.8.1 meaning (100 = glass off).
    if (old.sidebar_translucency) settings.sidebar_translucency = old.sidebar_translucency;
    if (old.frame_opacity !== undefined) settings.frame_opacity = old.frame_opacity;
    return settings;
  }
  if (isSidebarTranslucency(value.sidebar_translucency)) settings.sidebar_translucency = value.sidebar_translucency;
  const opacity = storedOpacity(value.frame_opacity);
  if (opacity !== undefined) settings.frame_opacity = opacity;
  return settings;
}

/** Old accent → light and dark skins (settings-ux.md §6.2). `base` is the
 *  user's light base: the plain rule for accents no light skin is led by. */
const ACCENT_SKINS: Record<string, [LightSkinId | 'base', DarkSkinId]> = {
  plum: ['base', 'default-dark'],
  ember: ['default-light', 'default-dark'],
  rose: ['base', 'mulberry'],
  citron: ['base', 'default-dark'],
  moss: ['spruce', 'fernlight'],
  teal: ['harbor', 'tidewater'],
  azure: ['porcelain', 'basalt'],
  ink: ['porcelain', 'basalt'],
};

/**
 * Translates 0.8.1 appearance keys (settings-ux.md §6; the Host's
 * MigrateLegacyAppearance does the same at load). Plum, the old default, moves to Default Light (or Porcelain on the
 * cool light base) and Default Dark, so its accent becomes ember (Q19).
 * Frame: 100 (glass off) → translucency 'off' without an opacity, so
 * existing users keep their opaque frame (Q17); 20..99 → 'on' with the
 * value kept; absent → both absent (each skin's default).
 */
export function migrateLegacyAppearance(config: AppearanceConfig): AppearanceSettings {
  const theme = config.theme ?? 'warm';
  const known = theme === 'light' || theme === 'warm' || theme === 'dark' || theme === 'system';
  const appearance_mode: AppearanceMode = !known ? 'light'
    : theme === 'dark' ? 'dark'
      : theme === 'system' ? 'system'
        : 'light';
  const lightBase = theme === 'light' || theme === 'warm' ? theme
    : !known ? 'warm'
      : (config.system_light_theme ?? 'warm');
  const baseSkin: LightSkinId = lightBase === 'light' ? 'porcelain' : DEFAULT_LIGHT_SKIN;
  const [light, dark] = ACCENT_SKINS[config.accent ?? 'plum'] ?? ACCENT_SKINS.plum!;
  const settings: AppearanceSettings = {
    appearance_mode,
    skin_light: light === 'base' ? baseSkin : light,
    skin_dark: dark,
  };
  const frame = config.frame_opacity;
  if (typeof frame === 'number' && Number.isFinite(frame)) {
    if (frame >= 100) settings.sidebar_translucency = 'off';
    else if (frame >= 20) {
      settings.sidebar_translucency = 'on';
      settings.frame_opacity = frame;
    }
  }
  return settings;
}

function storedOpacity(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

// ── Skins and the frame ──────────────────────────────────────────────────

/** The mode on screen: System follows the OS. */
export function resolveMode(mode: AppearanceMode, systemDark: boolean): SkinMode {
  return mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
}

/** The skin a theme has in `mode`; Default's where the theme engine paints it. */
export function skinOf(theme: AppTheme, mode: SkinMode): SkinCatalogEntry {
  return getSkinEntry(theme.plain[mode]);
}

/** What the platform offers: vibrancy exists only in the macOS desktop app. */
export interface FrameEnvironment {
  vibrancy: boolean;
  reducedTransparency: boolean;
  /** prefers-contrast: more (the window gradient falls back to solid). */
  increasedContrast?: boolean;
}

export interface FrameState {
  /** A Slack theme or four colours: translucency locked off. */
  locked: boolean;
  /** Effective translucency for this skin and these settings. */
  on: boolean;
  /** Effective opacity in percent, clamped to the skin's range (100 when
   *  locked). Painted only while `glass`; while off it is what turning the
   *  switch on would paint. */
  opacity: number;
  /** Paint the translucent frame: on, and the platform can show it. */
  glass: boolean;
  /** The skin's range and defaults in percent (100 / false when locked). */
  min: number;
  max: number;
  step: number;
  defaultOn: boolean;
  defaultOpacity: number;
  /** A stored opacity outside the range, painted clamped. */
  clamped: boolean;
  /** The user's own setting is stored (either key). */
  overridden: boolean;
}

/**
 * The frame for the skin on screen (implementation.md §4 step 4,
 * settings-ux.md §4.2), from the shared `resolveSkinFrameState`. Stored
 * values are never rewritten: switching from a skin with a narrow range back to
 * another one paints the user's own opacity again.
 */
export function frameState(
  skin: SkinCatalogEntry,
  settings: Pick<AppearanceSettings, 'sidebar_translucency' | 'frame_opacity'>,
  environment: FrameEnvironment,
): FrameState {
  const overridden = settings.sidebar_translucency !== undefined || settings.frame_opacity !== undefined;
  const translucency = skin.translucency;
  const shown = resolveSkinFrameState(skin.id, settings.sidebar_translucency, settings.frame_opacity);
  // The opacity the frame would have if on: what the slider shows while off.
  const ifOn = resolveSkinFrameState(skin.id, 'on', settings.frame_opacity).opacity;
  const min = Math.round(translucency.minOpacity * 100);
  const max = Math.round(translucency.maxOpacity * 100);
  const stored = settings.frame_opacity;
  return {
    locked: false,
    on: shown.glass,
    opacity: ifOn,
    glass: shown.glass && environment.vibrancy && !environment.reducedTransparency,
    min,
    max,
    step: Math.round(translucency.step * 100),
    defaultOn: translucency.default,
    defaultOpacity: Math.round(translucency.defaultOpacity * 100),
    clamped: stored !== undefined && Math.round(stored) !== ifOn,
    overridden,
  };
}

// ── Window gradient (v0.8.4) ─────────────────────────────────────────────

export interface WindowGradientState {
  /** The backdrop shows. */
  on: boolean;
  /** What the setting (or the skin's default) asks for. */
  wanted: boolean;
  /** The platform forces the solid frame (Reduce Transparency, Increase
   *  Contrast). */
  forced: boolean;
  /** The theme's default: on for Slack themes (off for the vision-assistive
   *  ones, as in Slack), off for plain ones; four colours have their own. */
  defaultOn: boolean;
  /** The user's app-wide setting is stored. */
  overridden: boolean;
}

/** The window gradient for the theme on screen: the app-wide
 *  `window_gradient`, or the own switch of four colours. */
export function windowGradientState(
  theme: WindowTheme | null,
  settings: Pick<ReadAppearance, 'window_gradient'>,
  environment: FrameEnvironment,
): WindowGradientState {
  const own = !!theme && !isSlackTheme(theme);
  const defaultOn = own || (!!theme && !isVisionAssistive(theme));
  const wanted = theme ? wantsWindowGradient(theme, settings.window_gradient) : settings.window_gradient ?? false;
  const forced = environment.reducedTransparency || !!environment.increasedContrast;
  return { on: wanted && !forced, wanted, forced, defaultOn, overridden: !own && settings.window_gradient !== undefined };
}

export interface SkinAttributes {
  'data-theme': SkinMode;
  'data-skin': SkinId | typeof CUSTOM_SKIN_ID | SlackSkinId;
  'data-sidebar-translucency': 'adjustable' | 'locked';
  'data-glass': 'on' | 'off';
  'data-window-gradient': 'on' | 'off';
  'data-rail-scrim'?: RailScrim;
  'data-sidebar-ink'?: string;
}

export const SKIN_ATTRIBUTE_NAMES = [
  'data-theme',
  'data-skin',
  'data-sidebar-translucency',
  'data-glass',
  'data-window-gradient',
  'data-rail-scrim',
  'data-sidebar-ink',
] as const satisfies readonly (keyof SkinAttributes)[];

export function skinAttributes(
  skin: SkinCatalogEntry,
  frame: FrameState,
  gradientOn: boolean,
  theme: WindowTheme | null = null,
  scrim: RailScrim | null = null,
  ink: readonly SidebarInk[] = theme ? [] : SKIN_SIDEBAR_INK[skin.id]?.[gradientOn ? 'gradient' : 'solid'] ?? [],
): SkinAttributes {
  return {
    'data-theme': skin.mode,
    'data-skin': theme ? windowSkinId(theme) : skin.id,
    'data-sidebar-translucency': frame.locked ? 'locked' : 'adjustable',
    // The backdrop is opaque: no vibrancy under it.
    'data-glass': frame.glass && !gradientOn ? 'on' : 'off',
    'data-window-gradient': gradientOn ? 'on' : 'off',
    ...(scrim ? { 'data-rail-scrim': scrim } : {}),
    ...(ink.length > 0 ? { 'data-sidebar-ink': ink.join(' ') } : {}),
  };
}

/** The frame of the Slack themes and of four colours: opaque, with
 *  translucency locked. */
const WINDOW_FRAME: FrameState = {
  locked: true, on: false, opacity: 100, glass: false, min: 100, max: 100, step: 5,
  defaultOn: false, defaultOpacity: 100, clamped: false, overridden: false,
};

/** Writes only what changed (observers of body never loop). */
function paint(element: HTMLElement, attributes: SkinAttributes, frame: FrameState, vars: readonly [string, string][] = []): void {
  for (const name of SKIN_ATTRIBUTE_NAMES) {
    const value = attributes[name];
    if (value === undefined) element.removeAttribute(name);
    else if (element.getAttribute(name) !== value) element.setAttribute(name, value);
  }
  const opacity = String(frame.opacity);
  if (element.style.getPropertyValue('--frame-opacity') !== opacity) element.style.setProperty('--frame-opacity', opacity);
  paintVars(element, vars);
  const scheme = vars.length > 0 ? attributes['data-theme'] : '';
  if (element.style.colorScheme !== scheme) element.style.colorScheme = scheme;
}

let environmentOverride: FrameEnvironment | null = null;

/** The current platform's frame capabilities. */
export function currentFrameEnvironment(): FrameEnvironment {
  if (environmentOverride) return environmentOverride;
  const vibrancy = typeof window !== 'undefined' && desktopBridge()?.platform === 'darwin';
  const [reducedTransparency, increasedContrast] = SOLID_WINDOW_QUERIES.map(query => typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia(query).matches) as [boolean, boolean];
  return { vibrancy, reducedTransparency, increasedContrast };
}

/** Plays a platform (the acceptance harness shows the macOS controls in a
 *  browser; tests). `null` restores detection. */
export function configureFrameEnvironment(environment: FrameEnvironment | null): void {
  environmentOverride = environment;
}

export interface AppliedAppearance {
  settings: ReadAppearance;
  mode: SkinMode;
  /** The skin on screen; for a Slack theme or four colours the mode's default
   *  skin (what catalog readers fall back to). */
  skin: SkinCatalogEntry;
  frame: FrameState;
  /** The Slack theme or the four colours on screen, if one is. */
  window: WindowTheme | null;
  windowGradient: WindowGradientState;
}

/** Four colours the editor shows live before they are saved. */
export interface ThemeDraft { theme: CustomTheme; scrims: ModeScrims }

let lastApplied: { element: HTMLElement; config: AppearanceConfig | null | undefined; systemDark: boolean } | null = null;
let themeDraft: ThemeDraft | null = null;

/**
 * Applies the appearance in `config` to `element` (body): the App's
 * appearance effect calls it with the rendered config (canonical +
 * optimistic overlays), so a pick applies in the same task it dispatches.
 */
export function applyAppearance(
  element: HTMLElement,
  config: AppearanceConfig | null | undefined,
  systemDark: boolean,
  environment: FrameEnvironment = currentFrameEnvironment(),
): AppliedAppearance {
  lastApplied = { element, config, systemDark };
  const settings = readAppearance(config, systemDark);
  const mode = resolveMode(settings.appearance_mode, systemDark);
  const window = themeDraft?.theme ?? settings.theme.window;
  const skin = window ? getSkinEntry(mode === 'dark' ? DEFAULT_DARK_SKIN : DEFAULT_LIGHT_SKIN) : skinOf(settings.theme, mode);
  const frame = window ? WINDOW_FRAME : frameState(skin, settings, environment);
  const windowGradient = windowGradientState(window, settings, environment);
  const { vars, scrim, ink }: Omit<WindowThemePaint, 'ink'> & { ink?: SidebarInk[] } = window
    ? windowThemePaint(window, mode, { gradientOn: windowGradient.on, forcedSolid: windowGradient.forced, pick: (themeDraft ?? settings.theme).scrims[mode] ?? null })
    : { vars: [], scrim: null };
  paint(element, skinAttributes(skin, frame, windowGradient.on, window, scrim, ink), frame, vars);
  return { settings, mode, skin, frame, window, windowGradient };
}

/** Shows the editor's colours live, whatever is stored; `null` ends it and
 *  paints the stored appearance again. */
export function setThemeDraft(draft: ThemeDraft | null): void {
  themeDraft = draft;
  if (lastApplied) applyAppearance(lastApplied.element, lastApplied.config, lastApplied.systemDark);
}

// First paint, before the App has loaded settings: the new-install default
// (System mode, Default Light / Default Dark). The App's appearance effect
// replaces it with the stored settings as soon as they arrive.
if (typeof document !== 'undefined' && document.body && !document.body.hasAttribute('data-skin')) {
  const systemDark = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyAppearance(document.body, { appearance_mode: DEFAULT_APPEARANCE_MODE }, systemDark);
  lastApplied = null;
}

// Reduce Transparency and Increase Contrast can change while the app runs:
// repaint, so the window gradient falls back to (or returns from) solid.
if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  for (const query of SOLID_WINDOW_QUERIES) {
    window.matchMedia(query).addEventListener?.('change', () => {
      if (lastApplied) applyAppearance(lastApplied.element, lastApplied.config, lastApplied.systemDark);
    });
  }
}
