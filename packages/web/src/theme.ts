/**
 * Appearance: mode, theme skins and the frame (0.8.2 WS-6a).
 *
 * Settings (docs/releases/0.8.2/design/skins/implementation.md §3, final):
 * `appearance_mode` ('light' | 'dark' | 'system'), `skin_light`,
 * `skin_dark`, and the app-wide `sidebar_translucency` ('on' | 'off',
 * absent = each skin's default) and `frame_opacity` (percent, absent = the
 * skin's default opacity, clamped to the skin's range only when painting).
 * The skin catalog and the frame rule come from @gian/shared (skins.ts);
 * the colours are the generated token maps in styles/skins/skins.css.
 *
 * `applyAppearance()` mirrors the skin on screen onto `body`:
 *   data-theme                  the resolved mode (`light` | `dark`), kept
 *                               for the readers of body[data-theme]
 *   data-skin                   the skin id (selects its token map)
 *   data-sidebar-kind           `solid` | `gradient`
 *   data-sidebar-translucency   `adjustable` | `locked`
 *   data-glass                  `on` only for a solid skin whose effective
 *                               translucency is on, in the macOS desktop app,
 *                               without Reduce Transparency
 *   --frame-opacity             the effective (clamped) opacity in percent
 *   data-window-gradient        `on` | `off` (v0.8.4): the layered backdrop
 *                               behind the chrome, or the solid frame
 *
 * The theme engine (v0.8.4, src/theme-engine/) adds two settings the Host
 * stores next to the skins: `custom_theme` (four slot colours plus its own
 * window gradient and darker sidebar switches; `skin_light` / `skin_dark`
 * may then be `custom`) and `window_gradient` (true | false, absent = each
 * skin's default: on for gradient skins). The custom theme has no
 * stylesheet rule: its derived tokens are set on body inline.
 */

import { useSyncExternalStore } from 'react';
import {
  DEFAULT_APPEARANCE_MODE,
  DEFAULT_DARK_SKIN,
  DEFAULT_LIGHT_SKIN,
  getSkinEntry,
  isAppearanceMode,
  isDarkSkinId,
  isLightSkinId,
  isSidebarTranslucency,
  resolveSkinFrameState,
  type AppearanceMode,
  type DarkSkinId,
  type LightSkinId,
  type SidebarTranslucency,
  type SkinCatalogEntry,
  type SkinId,
  type SkinKind,
  type SystemConfig,
} from '@gian/shared';
import { desktopBridge } from './desktop-bridge.js';
import { customThemeVars } from './theme-engine/apply.js';
import { CUSTOM_SKIN_ID, deriveCustomTheme, readCustomTheme, type CustomTheme, type CustomThemeSetting } from './theme-engine/custom.js';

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

/** The appearance keys of SystemConfig this module reads, including the
 *  deprecated 0.8.1 keys a Host without the 0.8.2 settings still sends.
 *  Optimistic overlays may carry `null` for a cleared key. */
export type AppearanceConfig = {
  [K in 'appearance_mode' | 'skin_light' | 'skin_dark' | 'sidebar_translucency' | 'frame_opacity'
    | 'theme' | 'accent' | 'system_light_theme']?: SystemConfig[K] | null;
} & ThemeEngineConfig;

/** The v0.8.4 theme engine settings. They are not part of the shared
 *  SystemConfig type (the web reads them off the config the Host sends);
 *  `skin_light` / `skin_dark` may also hold `custom`. */
export interface ThemeEngineConfig {
  custom_theme?: CustomThemeSetting | null;
  window_gradient?: boolean | null;
}

/** The theme engine keys of a rendered config (SystemConfig does not
 *  type them). */
export function themeEngineConfig(config: unknown): ThemeEngineConfig {
  const record = (config ?? {}) as Record<string, unknown>;
  return {
    custom_theme: record.custom_theme as CustomThemeSetting | null | undefined,
    window_gradient: typeof record.window_gradient === 'boolean' ? record.window_gradient : null,
  };
}

/** A settings patch with theme engine keys (null clears a key on the
 *  Host), typed as the Partial<SystemConfig> `settings.save` takes. */
export function themeEnginePatch(
  patch: Omit<Partial<SystemConfig>, 'skin_light' | 'skin_dark'> & ThemeEngineConfig & { skin_light?: string; skin_dark?: string },
): Partial<SystemConfig> {
  return patch as unknown as Partial<SystemConfig>;
}

/** The canonical 0.8.2 appearance settings. */
export interface AppearanceSettings {
  appearance_mode: AppearanceMode;
  skin_light: LightSkinId;
  skin_dark: DarkSkinId;
  sidebar_translucency?: SidebarTranslucency;
  frame_opacity?: number;
}

export interface ReadAppearance extends AppearanceSettings {
  /** `stored`: the Host sent the 0.8.2 keys. `migrated`: it sent only the
   *  0.8.1 keys, translated here (settings-ux.md §6) without writing. */
  source: 'stored' | 'migrated';
  /** The stored custom theme (absent when none is set or it is malformed). */
  custom?: CustomTheme;
  /** The custom theme is the light / dark skin (present only when true).
   *  `skin_light` / `skin_dark` then hold the mode's default skin, the
   *  fallback for catalog readers. */
  custom_light?: true;
  custom_dark?: true;
  /** The app-wide window gradient switch; absent follows the skin. */
  window_gradient?: boolean;
}

/**
 * The appearance settings in a config. A Host with the 0.8.2 settings
 * (BE-3) migrates 0.8.1 configs itself at load and always sends
 * `appearance_mode`, `skin_light` and `skin_dark`; unknown or wrong-mode
 * skin ids fall back to the defaults, so a skin removed later never breaks
 * loading. A Host without them sends only the 0.8.1 keys; those are
 * translated on read with the same table (`migrateLegacyAppearance`).
 */
export function readAppearance(config: AppearanceConfig | null | undefined): ReadAppearance {
  const value = config ?? {};
  const hasNewKeys = value.appearance_mode != null || value.skin_light != null || value.skin_dark != null;
  const hasLegacyKeys = value.theme != null || value.accent != null || value.frame_opacity != null;
  const custom = readCustomTheme(value.custom_theme);
  // Present only when set, so configs without them read as before.
  const engine: Pick<ReadAppearance, 'custom' | 'custom_light' | 'custom_dark' | 'window_gradient'> = {
    ...(custom ? { custom } : {}),
    ...(custom && (value.skin_light as string | null | undefined) === CUSTOM_SKIN_ID ? { custom_light: true as const } : {}),
    ...(custom && (value.skin_dark as string | null | undefined) === CUSTOM_SKIN_ID ? { custom_dark: true as const } : {}),
    ...(typeof value.window_gradient === 'boolean' ? { window_gradient: value.window_gradient } : {}),
  };
  if (!hasNewKeys && hasLegacyKeys) return { ...migrateLegacyAppearance(value), source: 'migrated', ...engine };
  // Partly migrated (only some 0.8.2 keys stored next to 0.8.1 ones, as the
  // Host's migration also allows): the missing keys come from the 0.8.1
  // keys, never from the new-install defaults, so storing one skin never
  // changes the mode.
  const partial = hasLegacyKeys && (value.appearance_mode == null || value.skin_light == null || value.skin_dark == null);
  const base: AppearanceSettings = partial ? migrateLegacyAppearance(value)
    : { appearance_mode: DEFAULT_APPEARANCE_MODE, skin_light: DEFAULT_LIGHT_SKIN, skin_dark: DEFAULT_DARK_SKIN };
  const settings: ReadAppearance = {
    appearance_mode: isAppearanceMode(value.appearance_mode) ? value.appearance_mode : base.appearance_mode,
    skin_light: isLightSkinId(value.skin_light) ? value.skin_light : base.skin_light,
    skin_dark: isDarkSkinId(value.skin_dark) ? value.skin_dark : base.skin_dark,
    source: 'stored',
    ...engine,
  };
  if (isSidebarTranslucency(value.sidebar_translucency)) {
    settings.sidebar_translucency = value.sidebar_translucency;
    const opacity = storedOpacity(value.frame_opacity);
    if (opacity !== undefined) settings.frame_opacity = opacity;
  } else if (partial) {
    // frame_opacity still has its 0.8.1 meaning (100 = glass off).
    if (base.sidebar_translucency) settings.sidebar_translucency = base.sidebar_translucency;
    if (base.frame_opacity !== undefined) settings.frame_opacity = base.frame_opacity;
  } else {
    const opacity = storedOpacity(value.frame_opacity);
    if (opacity !== undefined) settings.frame_opacity = opacity;
  }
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
 * MigrateLegacyAppearance does the same at load). Never picks a gradient
 * skin. Plum, the old default, moves to Default Light (or Porcelain on the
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

/** The skin on screen for these settings. */
export function resolveSkin(settings: AppearanceSettings, systemDark: boolean): SkinCatalogEntry {
  return getSkinEntry(resolveMode(settings.appearance_mode, systemDark) === 'dark' ? settings.skin_dark : settings.skin_light);
}

/** What the platform offers: vibrancy exists only in the macOS desktop app. */
export interface FrameEnvironment {
  vibrancy: boolean;
  reducedTransparency: boolean;
  /** prefers-contrast: more (the window gradient falls back to solid). */
  increasedContrast?: boolean;
}

export interface FrameState {
  /** Gradient skins: translucency locked off. */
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
 * values are never rewritten: switching from a gradient or a narrow-range
 * skin back to another solid skin paints the user's own opacity again.
 */
export function frameState(
  skin: SkinCatalogEntry,
  settings: Pick<AppearanceSettings, 'sidebar_translucency' | 'frame_opacity'>,
  environment: FrameEnvironment,
): FrameState {
  const overridden = settings.sidebar_translucency !== undefined || settings.frame_opacity !== undefined;
  const translucency = skin.translucency;
  if (translucency.locked) {
    return { locked: true, on: false, opacity: 100, glass: false, min: 100, max: 100, step: 5, defaultOn: false, defaultOpacity: 100, clamped: false, overridden };
  }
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
  /** The skin's default: on for gradient skins and the custom theme's own
   *  switch decides for it. */
  defaultOn: boolean;
  /** The user's app-wide setting is stored. */
  overridden: boolean;
}

/**
 * The window gradient for the skin on screen. A built-in skin follows the
 * app-wide `window_gradient` (absent: on for gradient skins, off for solid
 * ones); the custom theme follows its own switch.
 */
export function windowGradientState(
  skin: SkinCatalogEntry,
  settings: Pick<ReadAppearance, 'window_gradient'>,
  environment: FrameEnvironment,
  custom: CustomTheme | null = null,
): WindowGradientState {
  const defaultOn = custom ? true : skin.kind === 'gradient';
  const wanted = custom ? custom.windowGradient : settings.window_gradient ?? defaultOn;
  const forced = environment.reducedTransparency || !!environment.increasedContrast;
  return { on: wanted && !forced, wanted, forced, defaultOn, overridden: custom ? false : settings.window_gradient !== undefined };
}

/** The custom theme shown in `mode` for these settings, if any. */
export function shownCustomTheme(settings: ReadAppearance, mode: SkinMode): CustomTheme | null {
  if (customDraft) return customDraft;
  if (!settings.custom) return null;
  return (mode === 'dark' ? settings.custom_dark : settings.custom_light) ? settings.custom : null;
}

export interface SkinAttributes {
  'data-theme': SkinMode;
  'data-skin': SkinId | typeof CUSTOM_SKIN_ID;
  'data-sidebar-kind': SkinKind;
  'data-sidebar-translucency': 'adjustable' | 'locked';
  'data-glass': 'on' | 'off';
  'data-window-gradient': 'on' | 'off';
}

export const SKIN_ATTRIBUTE_NAMES = [
  'data-theme',
  'data-skin',
  'data-sidebar-kind',
  'data-sidebar-translucency',
  'data-glass',
  'data-window-gradient',
] as const satisfies readonly (keyof SkinAttributes)[];

export function skinAttributes(skin: SkinCatalogEntry, frame: FrameState, gradient?: WindowGradientState, custom = false): SkinAttributes {
  const gradientOn = gradient?.on ?? false;
  return {
    'data-theme': skin.mode,
    'data-skin': custom ? CUSTOM_SKIN_ID : skin.id,
    'data-sidebar-kind': custom ? 'solid' : skin.kind,
    'data-sidebar-translucency': frame.locked ? 'locked' : 'adjustable',
    // The backdrop is opaque: no vibrancy under it.
    'data-glass': frame.glass && !gradientOn ? 'on' : 'off',
    'data-window-gradient': gradientOn ? 'on' : 'off',
  };
}

/** The frame of the custom theme: opaque, translucency locked. */
const CUSTOM_FRAME: FrameState = {
  locked: true, on: false, opacity: 100, glass: false, min: 100, max: 100, step: 5,
  defaultOn: false, defaultOpacity: 100, clamped: false, overridden: false,
};

/** Inline custom properties theme.ts set on each element (the custom
 *  theme's tokens), so switching away removes exactly those. */
const inlineVars = new WeakMap<HTMLElement, Set<string>>();

function paintVars(element: HTMLElement, vars: readonly [string, string][]): void {
  const previous = inlineVars.get(element) ?? new Set<string>();
  const next = new Set<string>();
  for (const [name, value] of vars) {
    next.add(name);
    if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
  }
  for (const name of previous) if (!next.has(name)) element.style.removeProperty(name);
  inlineVars.set(element, next);
}

/** Writes only what changed (observers of body never loop). */
function paint(element: HTMLElement, attributes: SkinAttributes, frame: FrameState, vars: readonly [string, string][] = []): void {
  for (const name of SKIN_ATTRIBUTE_NAMES) {
    if (element.getAttribute(name) !== attributes[name]) element.setAttribute(name, attributes[name]);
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
  const media = (query: string) => typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia(query).matches;
  return {
    vibrancy,
    reducedTransparency: media('(prefers-reduced-transparency: reduce)'),
    increasedContrast: media('(prefers-contrast: more)'),
  };
}

/** Plays a platform (the acceptance harness shows the macOS controls in a
 *  browser; tests). `null` restores detection. */
export function configureFrameEnvironment(environment: FrameEnvironment | null): void {
  environmentOverride = environment;
}

export interface AppliedAppearance {
  settings: ReadAppearance;
  mode: SkinMode;
  /** The catalog skin on screen; for the custom theme, the mode's default
   *  skin (what catalog readers fall back to). */
  skin: SkinCatalogEntry;
  frame: FrameState;
  /** The custom theme on screen, if it is. */
  custom: CustomTheme | null;
  windowGradient: WindowGradientState;
}

let lastApplied: { element: HTMLElement; config: AppearanceConfig | null | undefined; systemDark: boolean } | null = null;
let endPreview: (() => void) | null = null;
/** An unsaved custom theme the editor shows live (setCustomThemeDraft). */
let customDraft: CustomTheme | null = null;

/** Paints a skin (or the custom theme) with its frame and window gradient. */
function render(
  element: HTMLElement,
  settings: ReadAppearance,
  skin: SkinCatalogEntry,
  custom: CustomTheme | null,
  environment: FrameEnvironment,
): { frame: FrameState; gradient: WindowGradientState } {
  const frame = custom ? CUSTOM_FRAME : frameState(skin, settings, environment);
  const gradient = windowGradientState(skin, settings, environment, custom);
  const vars = custom ? customThemeVars(deriveCustomTheme(custom, skin.mode, gradient.on)) : [];
  paint(element, skinAttributes(skin, frame, gradient, !!custom), frame, vars);
  return { frame, gradient };
}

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
  endPreview?.();
  lastApplied = { element, config, systemDark };
  const settings = readAppearance(config);
  const skin = resolveSkin(settings, systemDark);
  const custom = shownCustomTheme(settings, skin.mode);
  const { frame, gradient } = render(element, settings, skin, custom, environment);
  return { settings, mode: skin.mode, skin, frame, custom, windowGradient: gradient };
}

/**
 * Shows an unsaved custom theme live (the Appearance editor while a colour
 * is being picked), whatever is stored; `null` ends it and paints the
 * stored appearance again.
 */
export function setCustomThemeDraft(theme: CustomTheme | null): void {
  customDraft = theme;
  if (lastApplied) applyAppearance(lastApplied.element, lastApplied.config, lastApplied.systemDark);
}

/**
 * Shows `skinId` on `element` for `ms` (or until any key or click), then
 * returns to the applied appearance; nothing is stored (settings-ux.md §2,
 * the stored-for-later note's Preview). Returns a function that ends it.
 */
export function previewSkin(element: HTMLElement, skinId: SkinId | typeof CUSTOM_SKIN_ID, ms = 5000, mode: SkinMode = 'light'): () => void {
  endPreview?.();
  const settings = readAppearance(lastApplied?.config);
  const custom = skinId === CUSTOM_SKIN_ID ? settings.custom ?? null : null;
  if (skinId === CUSTOM_SKIN_ID && !custom) return () => {};
  const skin = getSkinEntry(skinId === CUSTOM_SKIN_ID ? (mode === 'dark' ? DEFAULT_DARK_SKIN : DEFAULT_LIGHT_SKIN) : skinId);
  render(element, settings, skin, custom, currentFrameEnvironment());
  let ended = false;
  const stop = () => {
    if (ended) return;
    ended = true;
    window.clearTimeout(timer);
    window.removeEventListener('keydown', stop, true);
    window.removeEventListener('pointerdown', stop, true);
    if (endPreview === stop) endPreview = null;
    if (lastApplied) applyAppearance(lastApplied.element, lastApplied.config, lastApplied.systemDark);
  };
  const timer = window.setTimeout(stop, ms);
  // Registered after the click that started the preview has finished.
  window.setTimeout(() => {
    if (ended) return;
    window.addEventListener('keydown', stop, true);
    window.addEventListener('pointerdown', stop, true);
  }, 0);
  endPreview = stop;
  return stop;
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
  for (const query of ['(prefers-reduced-transparency: reduce)', '(prefers-contrast: more)']) {
    window.matchMedia(query).addEventListener?.('change', () => {
      if (lastApplied) applyAppearance(lastApplied.element, lastApplied.config, lastApplied.systemDark);
    });
  }
}
