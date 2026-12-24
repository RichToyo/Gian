/**
 * The custom theme (v0.8.4): four colours -> the full Gian token set.
 *
 * Slots, in their stored and shared order:
 *   navigation      the frame (top bar, sidebar) and the neutral tint
 *   selection       accent, selected rows, focus, links
 *   presence        the presence dot and success
 *   notifications   unread badges and mentions
 *
 * Derivation, per mode: neutrals are OKLCH ramps at fixed lightness steps,
 * tinted faintly with the navigation hue. Each slot colour keeps its hue
 * and seeds its role's tokens; soft fills are pale (light) or deep (dark)
 * tints of the same hue. Warning, danger and info keep fixed hues. Then
 * the 50 content checks and the sidebar checks run, and any failing
 * foreground is corrected by lightness only (gate.ts).
 *
 * With the window gradient on, the backdrop sweeps through the four
 * colours (light band in light mode, dark band in dark mode) and the chrome
 * is derived over it (backdrop.ts). "Darker sidebar" (light mode only,
 * and only for a dark navigation colour) swaps the light frosted sidebar
 * for a deep tint of the navigation colour with light text.
 */

import { contrast, gamutMap, hueDelta, oklchToHex, oklchToSrgb, paint, parseHex, srgbToOklch, toHex, toSlotHex, type Oklch } from './color.js';
import { buildBackdrop, deriveChrome, type Backdrop, type Chrome, type SidebarStyle } from './backdrop.js';
import {
  CONTENT_CHECKS, correctLightness, correctTokens, evaluate, NON_COLOR_TOKENS, SIDEBAR_CHECKS, TOKEN_KEYS,
  type CheckResult, type Correction, type TokenKey, type TokenMap,
} from './gate.js';
import { tuneFor } from './skin-backdrops.js';

export const SLOTS = ['navigation', 'selection', 'presence', 'notifications'] as const;
export type Slot = (typeof SLOTS)[number];
export type SlotColors = readonly [string, string, string, string];
export type ThemeMode = 'light' | 'dark';

export interface CustomTheme {
  /** `#RRGGBB` per slot, in slot order. */
  colors: SlotColors;
  windowGradient: boolean;
  darkerSidebar: boolean;
}

/** The stored form (settings key `custom_theme`; the Host validates it). */
export interface CustomThemeSetting {
  colors: string[];
  window_gradient: boolean;
  darker_sidebar: boolean;
}

/** The skin id the custom theme is stored under in skin_light / skin_dark. */
export const CUSTOM_SKIN_ID = 'custom' as const;

const SLOT_HEX = /^#[0-9A-Fa-f]{6}$/;

/** A stored custom theme, or null when absent or malformed (strict: exactly
 *  four `#RRGGBB` colours and two booleans, as the Host enforces). */
export function readCustomTheme(value: unknown): CustomTheme | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const colors = record.colors;
  if (!Array.isArray(colors) || colors.length !== 4 || !colors.every(color => typeof color === 'string' && SLOT_HEX.test(color))) return null;
  if (typeof record.window_gradient !== 'boolean' || typeof record.darker_sidebar !== 'boolean') return null;
  return {
    colors: colors.map(color => color.toUpperCase()) as unknown as SlotColors,
    windowGradient: record.window_gradient,
    darkerSidebar: record.darker_sidebar,
  };
}

export function toCustomThemeSetting(theme: CustomTheme): CustomThemeSetting {
  return { colors: [...theme.colors], window_gradient: theme.windowGradient, darker_sidebar: theme.darkerSidebar };
}

/** A starting point for a new custom theme: a deep indigo frame, a bright
 *  blue selection, a moss green presence and a red for notifications. */
export const STARTER_CUSTOM_THEME: CustomTheme = {
  colors: ['#262A6B', '#3D5AFE', '#455C00', '#E53935'],
  windowGradient: true,
  darkerSidebar: false,
};

/** Navigation colours darker than this get light chrome text. */
export const DARK_NAVIGATION_L = 0.6;

/** Darker sidebar applies in light mode to a dark navigation colour. */
export function darkerSidebarAvailable(mode: ThemeMode, navigation: string): boolean {
  const parsed = parseHex(navigation);
  return mode === 'light' && !!parsed && srgbToOklch(parsed.rgb).l < DARK_NAVIGATION_L;
}

// ── Ramps ────────────────────────────────────────────────────────────────

interface NeutralStep { l: number; k: number; alpha?: number }

/** Lightness steps of the neutral tokens; `k` scales the navigation tint. */
const NEUTRALS: Record<ThemeMode, Partial<Record<TokenKey, NeutralStep>>> = {
  light: {
    'bg.app': { l: 0.965, k: 1 },
    'surface.base': { l: 0.995, k: 0.3 },
    'surface.raised': { l: 1, k: 0 },
    'surface.sunken': { l: 0.972, k: 1 },
    'surface.overlay': { l: 1, k: 0 },
    'fill.subtle': { l: 0.952, k: 1.2 },
    'fill.strong': { l: 0.918, k: 1.4 },
    'line.hairline': { l: 0.25, k: 2, alpha: 0.11 },
    'line.inset': { l: 0.25, k: 2, alpha: 0.07 },
    'line.border': { l: 0.86, k: 1.5 },
    'line.control': { l: 0.6, k: 2 },
    'text.primary': { l: 0.22, k: 2.5 },
    'text.secondary': { l: 0.43, k: 2.5 },
    'text.tertiary': { l: 0.52, k: 2 },
    'text.disabled': { l: 0.7, k: 1.5 },
    'text.inverse': { l: 0.985, k: 0.5 },
    'code.bg': { l: 0.955, k: 1.2 },
    'code.fg': { l: 0.33, k: 3 },
    'message.hover': { l: 0.25, k: 2, alpha: 0.04 },
    'list.hover': { l: 0.25, k: 2, alpha: 0.055 },
    'scrollbar.thumb': { l: 0.25, k: 2, alpha: 0.22 },
    'scrollbar.thumbHover': { l: 0.25, k: 2, alpha: 0.36 },
    scrim: { l: 0.12, k: 1, alpha: 0.38 },
  },
  dark: {
    'bg.app': { l: 0.155, k: 1 },
    'surface.base': { l: 0.195, k: 1 },
    'surface.raised': { l: 0.225, k: 1 },
    'surface.sunken': { l: 0.17, k: 1 },
    'surface.overlay': { l: 0.245, k: 1 },
    'fill.subtle': { l: 0.25, k: 1.2 },
    'fill.strong': { l: 0.29, k: 1.4 },
    'line.hairline': { l: 0.95, k: 1, alpha: 0.09 },
    'line.inset': { l: 0.95, k: 1, alpha: 0.06 },
    'line.border': { l: 0.32, k: 1.5 },
    'line.control': { l: 0.52, k: 2 },
    'text.primary': { l: 0.94, k: 1 },
    'text.secondary': { l: 0.8, k: 1.5 },
    'text.tertiary': { l: 0.72, k: 1.5 },
    'text.disabled': { l: 0.52, k: 1 },
    'text.inverse': { l: 0.2, k: 1 },
    'code.bg': { l: 0.17, k: 1.2 },
    'code.fg': { l: 0.85, k: 2 },
    'message.hover': { l: 0.95, k: 1, alpha: 0.035 },
    'list.hover': { l: 0.95, k: 1, alpha: 0.05 },
    'scrollbar.thumb': { l: 0.95, k: 1, alpha: 0.2 },
    'scrollbar.thumbHover': { l: 0.95, k: 1, alpha: 0.34 },
    scrim: { l: 0.05, k: 0, alpha: 0.6 },
  },
};

const SHADOWS: Record<ThemeMode, Record<'shadow.sm' | 'shadow.md' | 'shadow.lg', string>> = {
  light: {
    'shadow.sm': '0 1px 2px rgb(0 0 0 / 0.06), 0 0 0 1px rgb(0 0 0 / 0.04)',
    'shadow.md': '0 4px 14px -4px rgb(0 0 0 / 0.14), 0 0 0 1px rgb(0 0 0 / 0.05)',
    'shadow.lg': '0 0 0 1px rgb(0 0 0 / 0.06), 0 24px 56px -12px rgb(0 0 0 / 0.28)',
  },
  dark: {
    'shadow.sm': '0 1px 2px rgb(0 0 0 / 0.4), 0 0 0 1px rgb(255 255 255 / 0.05)',
    'shadow.md': '0 6px 18px -6px rgb(0 0 0 / 0.55), 0 0 0 1px rgb(255 255 255 / 0.06)',
    'shadow.lg': '0 0 0 1px rgb(255 255 255 / 0.08), 0 24px 64px -12px rgb(0 0 0 / 0.7)',
  },
};

/** Fixed status hues (OKLCH degrees). */
const STATUS = { warning: 75, danger: 27, info: 250 } as const;

const hex = (l: number, c: number, h: number, alpha = 1) => oklchToHex({ l, c, h }, alpha);
const rgbOf = (value: string) => paint(value).rgb;

/** The text pole (near-white or near-black, faintly tinted) that reads
 *  best on `bg`. */
function pole(bg: string, hue: number): string {
  const light = hex(0.985, 0.006, hue);
  const dark = hex(0.2, 0.02, hue);
  return contrast(rgbOf(light), rgbOf(bg)) >= contrast(rgbOf(dark), rgbOf(bg)) ? light : dark;
}

/** `value` moved (lightness only) until it meets `min` against `others`. */
function fit(value: string, others: readonly string[], min: number): string {
  const result = correctLightness(paint(value), [{ bgs: others.map(rgbOf), min }]);
  return toHex(result.paint.rgb, result.paint.alpha);
}

/** A fill colour and its text pole, the fill corrected so the pair meets
 *  4.5:1 and the fill meets `uiMin` on `surface` (a button, a badge). */
function filled(seed: Oklch, surface: string, uiMin: number): { bg: string; fg: string } {
  let bg = oklchToHex(seed);
  const fg = pole(bg, seed.h);
  bg = fit(bg, [fg], 4.5);
  bg = fit(bg, [surface], uiMin);
  bg = fit(bg, [fg], 4.5);
  return { bg, fg };
}

/** The frame colour for a mode: the navigation colour itself in light
 *  mode; in dark mode a deep tone of its hue (or itself when already deep). */
export function frameColor(navigation: Oklch, mode: ThemeMode): string {
  if (mode === 'light' || navigation.l <= 0.34) return oklchToHex({ ...navigation, l: Math.max(navigation.l, 0.16) });
  return oklchToHex(gamutMap({ l: 0.27, c: Math.min(navigation.c, 0.09), h: navigation.h }));
}

export interface DerivedTheme {
  mode: ThemeMode;
  tokens: TokenMap;
  /** Window gradient on: the backdrop and its chrome (sidebar + top bar). */
  gradient: { backdrop: Backdrop; chrome: Chrome } | null;
  style: SidebarStyle | 'solid';
  /** Every check that ran, worst ratio each. */
  results: CheckResult[];
  corrections: Correction[];
  /** Slots whose role colour had to move for contrast (shown in the UI). */
  adjusted: Slot[];
  /** The role colour each slot ended up as (what Import stores). */
  roles: SlotColors;
}

/**
 * The full token set for a custom theme in a mode. Pure and deterministic.
 * `environmentGradient` false forces the solid frame (reduced transparency,
 * increased contrast) whatever the theme's own toggle says.
 */
export function deriveCustomTheme(theme: CustomTheme, mode: ThemeMode, environmentGradient = true): DerivedTheme {
  const [N, S, P, B] = theme.colors.map(color => srgbToOklch(paint(color).rgb)) as [Oklch, Oklch, Oklch, Oklch];
  const tintC = N.c < 0.02 ? 0.0015 : Math.min(0.006, N.c * 0.05);
  const tokens: Record<string, string> = {};
  for (const [key, step] of Object.entries(NEUTRALS[mode]) as [TokenKey, NeutralStep][]) {
    tokens[key] = hex(step.l, tintC * step.k, N.h, step.alpha ?? 1);
  }
  Object.assign(tokens, SHADOWS[mode]);
  tokens['sidebar.image'] = 'none';
  const light = mode === 'light';
  const surface = tokens['surface.base']!;

  // Selection -> accent family.
  const accent = filled(S, surface, 3);
  tokens['accent.base'] = accent.bg;
  tokens['accent.fg'] = accent.fg;
  const accentL = srgbToOklch(rgbOf(accent.bg));
  const fgIsLight = srgbToOklch(rgbOf(accent.fg)).l > 0.5;
  tokens['accent.hover'] = fit(oklchToHex({ ...accentL, l: accentL.l + (fgIsLight ? -0.05 : 0.05) }), [accent.fg], 4.5);
  tokens['accent.soft'] = light ? hex(0.94, Math.min(S.c * 0.4, 0.06), S.h) : hex(0.3, Math.min(S.c * 0.5, 0.07), S.h);
  tokens['accent.text'] = hex(light ? 0.45 : 0.8, Math.min(S.c, 0.16), S.h);
  tokens['focus.ring'] = fit(oklchToHex(S), [surface, tokens['bg.app']!, tokens['surface.sunken']!], 3);
  tokens['focus.halo'] = oklchToHex(S, 0.3);
  tokens['selection.bg'] = light ? hex(0.88, Math.min(S.c * 0.6, 0.09), S.h, 0.55) : hex(0.4, Math.min(S.c * 0.6, 0.09), S.h, 0.5);
  tokens['list.active'] = oklchToHex(S, light ? 0.14 : 0.2);

  // Presence -> success.
  tokens['success.soft'] = light ? hex(0.955, Math.min(P.c * 0.35, 0.05), P.h) : hex(0.27, Math.min(P.c * 0.4, 0.05), P.h);
  tokens['success.fg'] = oklchToHex(P);

  // Notifications -> badges and mentions.
  const badge = filled(B, surface, 3);
  tokens['badge.bg'] = badge.bg;
  tokens['badge.fg'] = badge.fg;
  tokens['mention.bar'] = fit(oklchToHex(B), [surface], 3);
  tokens['mention.rowBg'] = light ? hex(0.965, Math.min(B.c * 0.3, 0.04), B.h) : hex(0.24, Math.min(B.c * 0.3, 0.04), B.h);
  tokens['mention.pillBg'] = light ? hex(0.92, Math.min(B.c * 0.45, 0.07), B.h) : hex(0.32, Math.min(B.c * 0.5, 0.07), B.h);
  tokens['mention.pillFg'] = hex(light ? 0.4 : 0.85, Math.min(B.c, 0.16), B.h);

  // Fixed status hues.
  if (light) {
    Object.assign(tokens, {
      'warning.fg': hex(0.5, 0.12, STATUS.warning), 'warning.fill': hex(0.8, 0.15, 80), 'warning.soft': hex(0.96, 0.04, 85),
      'warning.onFill': hex(0.25, 0.05, STATUS.warning),
      'danger.fg': hex(0.52, 0.19, STATUS.danger), 'danger.soft': hex(0.96, 0.03, STATUS.danger), 'danger.onFill': hex(0.99, 0.005, STATUS.danger),
      'info.fg': hex(0.5, 0.14, STATUS.info), 'info.soft': hex(0.96, 0.03, STATUS.info),
    });
  } else {
    Object.assign(tokens, {
      'warning.fg': hex(0.8, 0.13, 80), 'warning.fill': hex(0.78, 0.15, 80), 'warning.soft': hex(0.27, 0.04, 80),
      'warning.onFill': hex(0.22, 0.05, STATUS.warning),
      'danger.fg': hex(0.72, 0.16, 25), 'danger.soft': hex(0.28, 0.05, 25), 'danger.onFill': hex(0.18, 0.03, 25),
      'info.fg': hex(0.76, 0.11, STATUS.info), 'info.soft': hex(0.28, 0.04, STATUS.info),
    });
  }

  // The solid frame and its sidebar tokens.
  const frame = frameColor(N, mode);
  tokens['sidebar.bg'] = frame;
  tokens['sidebar.fallback'] = frame;
  const frameDark = srgbToOklch(rgbOf(frame)).l < DARK_NAVIGATION_L;
  tokens['sidebar.fg'] = frameDark ? hex(0.97, 0.01, N.h) : hex(0.22, 0.03, N.h);
  tokens['sidebar.muted'] = frameDark ? hex(0.8, 0.02, N.h) : hex(0.42, 0.03, N.h);
  tokens['sidebar.hover'] = toHex(rgbOf(tokens['sidebar.fg']!), 0.09);
  tokens['sidebar.active'] = accent.bg;
  tokens['sidebar.activeFg'] = accent.fg;
  tokens['sidebar.focus'] = fit(oklchToHex(S), [frame], 3);
  const sideBadge = filled(B, frame, 3);
  tokens['sidebar.badgeBg'] = sideBadge.bg;
  tokens['sidebar.badgeFg'] = sideBadge.fg;
  tokens['link.fg'] = tokens['accent.text']!;

  const content = CONTENT_CHECKS.filter(check => !check.id.startsWith('sb/'));
  const adjustable = new Set<string>(TOKEN_KEYS.filter(key => !NON_COLOR_TOKENS.has(key) && !/^(surface|bg|fill|sidebar\.(bg|fallback))/.test(key)));
  const corrections = correctTokens(tokens, content, {}, adjustable);
  tokens['link.fg'] = tokens['accent.text']!;
  const offSamples = { '@sidebar': [rgbOf(frame)] };
  corrections.push(...correctTokens(tokens, SIDEBAR_CHECKS, offSamples, adjustable));

  let gradient: DerivedTheme['gradient'] = null;
  let style: DerivedTheme['style'] = 'solid';
  let sidebarResults: CheckResult[] = evaluate(SIDEBAR_CHECKS, tokens, offSamples);
  if (theme.windowGradient && environmentGradient) {
    style = !light ? 'frost-dark' : theme.darkerSidebar && darkerSidebarAvailable(mode, theme.colors[0]) ? 'deep' : 'frost-light';
    const backdrop = buildBackdrop([N, S, P, B], light ? 'light' : 'dark', tuneFor('dawn', 1.1));
    const sideLight = style !== 'frost-light';
    const sideFg = sideLight ? hex(0.97, 0.01, N.h) : hex(0.22, 0.03, N.h);
    const sideMuted = sideLight ? hex(0.82, 0.02, N.h) : hex(0.42, 0.03, N.h);
    const topFg = light ? hex(0.22, 0.03, N.h) : hex(0.97, 0.01, N.h);
    const topMuted = light ? hex(0.42, 0.03, N.h) : hex(0.82, 0.02, N.h);
    const chrome = deriveChrome(backdrop, style, N, {
      sidebar: {
        'sidebar.fg': sideFg,
        'sidebar.muted': sideMuted,
        'sidebar.hover': toHex(rgbOf(sideFg), 0.09),
        'sidebar.active': accent.bg,
        'sidebar.activeFg': accent.fg,
        'sidebar.focus': oklchToHex(S),
        'sidebar.badgeBg': badge.bg,
        'sidebar.badgeFg': badge.fg,
      },
      top: { fg: topFg, muted: topMuted },
    });
    gradient = { backdrop, chrome };
    sidebarResults = chrome.results;
    corrections.push(...chrome.corrections);
  }
  const results = [...evaluate(content, tokens), ...sidebarResults];
  const roles: SlotColors = [
    toSlotHex(rgbOf(theme.colors[0])),
    toSlotHex(rgbOf(tokens['accent.base']!)),
    toSlotHex(rgbOf(tokens['success.fg']!)),
    toSlotHex(rgbOf(tokens['badge.bg']!)),
  ];
  const adjusted = SLOTS.filter((_slot, i) => i > 0 && moved(theme.colors[i]!, roles[i]!));
  return { mode, tokens: tokens as TokenMap, gradient, style, results, corrections, adjusted, roles };
}

/** Whether a slot colour visibly moved (lightness by more than 0.02). */
function moved(from: string, to: string): boolean {
  const a = srgbToOklch(rgbOf(from));
  const b = srgbToOklch(rgbOf(to));
  return Math.abs(a.l - b.l) > 0.02 || (a.c > 0.04 && Math.abs(hueDelta(a.h, b.h)) > 6);
}

/** Every check passes. */
export function passesGate(derived: DerivedTheme): boolean {
  return derived.results.every(result => result.pass);
}

/**
 * The slot colours with each one's lightness corrected for its role in
 * `mode` (Import and Surprise me store these; the hue never changes).
 */
export function correctSlots(colors: SlotColors, mode: ThemeMode): { colors: SlotColors; adjusted: Slot[] } {
  const derived = deriveCustomTheme({ colors, windowGradient: false, darkerSidebar: false }, mode);
  return { colors: derived.roles, adjusted: derived.adjusted };
}

/** The colour of a slot as an RGB triple (for previews). */
export function slotRgb(color: string): readonly [number, number, number] {
  return oklchToSrgb(srgbToOklch(rgbOf(color)));
}
