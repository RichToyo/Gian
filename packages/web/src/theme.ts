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
};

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
  if (!hasNewKeys && hasLegacyKeys) return { ...migrateLegacyAppearance(value), source: 'migrated' };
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

export interface SkinAttributes {
  'data-theme': SkinMode;
  'data-skin': SkinId;
  'data-sidebar-kind': SkinKind;
  'data-sidebar-translucency': 'adjustable' | 'locked';
  'data-glass': 'on' | 'off';
}

export const SKIN_ATTRIBUTE_NAMES = [
  'data-theme',
  'data-skin',
  'data-sidebar-kind',
  'data-sidebar-translucency',
  'data-glass',
] as const satisfies readonly (keyof SkinAttributes)[];

export function skinAttributes(skin: SkinCatalogEntry, frame: FrameState): SkinAttributes {
  return {
    'data-theme': skin.mode,
    'data-skin': skin.id,
    'data-sidebar-kind': skin.kind,
    'data-sidebar-translucency': frame.locked ? 'locked' : 'adjustable',
    'data-glass': frame.glass ? 'on' : 'off',
  };
}

/** Writes only what changed (observers of body never loop). */
function paint(element: HTMLElement, attributes: SkinAttributes, frame: FrameState): void {
  for (const name of SKIN_ATTRIBUTE_NAMES) {
    if (element.getAttribute(name) !== attributes[name]) element.setAttribute(name, attributes[name]);
  }
  const opacity = String(frame.opacity);
  if (element.style.getPropertyValue('--frame-opacity') !== opacity) element.style.setProperty('--frame-opacity', opacity);
}

let environmentOverride: FrameEnvironment | null = null;

/** The current platform's frame capabilities. */
export function currentFrameEnvironment(): FrameEnvironment {
  if (environmentOverride) return environmentOverride;
  const vibrancy = typeof window !== 'undefined' && desktopBridge()?.platform === 'darwin';
  const reducedTransparency = typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-transparency: reduce)').matches;
  return { vibrancy, reducedTransparency };
}

/** Plays a platform (the acceptance harness shows the macOS controls in a
 *  browser; tests). `null` restores detection. */
export function configureFrameEnvironment(environment: FrameEnvironment | null): void {
  environmentOverride = environment;
}

export interface AppliedAppearance {
  settings: ReadAppearance;
  mode: SkinMode;
  skin: SkinCatalogEntry;
  frame: FrameState;
}

let lastApplied: { element: HTMLElement; config: AppearanceConfig | null | undefined; systemDark: boolean } | null = null;
let endPreview: (() => void) | null = null;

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
  const frame = frameState(skin, settings, environment);
  paint(element, skinAttributes(skin, frame), frame);
  return { settings, mode: skin.mode, skin, frame };
}

/**
 * Shows `skinId` on `element` for `ms` (or until any key or click), then
 * returns to the applied appearance; nothing is stored (settings-ux.md §2,
 * the stored-for-later note's Preview). Returns a function that ends it.
 */
export function previewSkin(element: HTMLElement, skinId: SkinId, ms = 5000): () => void {
  endPreview?.();
  const settings = readAppearance(lastApplied?.config);
  const skin = getSkinEntry(skinId);
  const frame = frameState(skin, settings, currentFrameEnvironment());
  paint(element, skinAttributes(skin, frame), frame);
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
