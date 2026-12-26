/**
 * The window gradient backdrop (v0.8.4).
 *
 * The backdrop is painted on body behind the app chrome: a conic sweep
 * through three or four palette colours, with a soft radial wash and a
 * coloured bloom over it. Its colours come from the skin's own tokens (or
 * the custom theme's four colours), mapped into a lightness band:
 *
 *   light band   pale tints (L about 0.88..0.96), soft chroma
 *   dark band    deep tones (L about 0.20..0.30), the hue still readable
 *
 * The top bar is transparent over the backdrop; the sidebar sits on a
 * frosted overlay (`frost-light`, `frost-dark`) or, for a light skin with a
 * dark navigation colour, a deep tint of that colour (`deep`). The chrome's
 * text tokens are then corrected against every colour the backdrop can show
 * under them (`samples`), so contrast holds anywhere on the window.
 */

import {
  composite, cssOklch, gamutMap, mixOklab, oklchToSrgb, paint, srgbToOklch, toHex,
  type Oklch, type Paint, type Rgb,
} from './color.js';
import { chipSamples, correctTokens, evaluate, SCRIM_CHECKS, SIDEBAR_CHECKS, TOP_CHECKS, type CheckResult, type Correction } from './gate.js';

export type Band = 'light' | 'dark';
export type SidebarStyle = 'frost-light' | 'frost-dark' | 'deep';

/** How one backdrop is laid out. Positions are percentages of the window. */
export interface BackdropTune {
  /** Conic sweep: start angle (degrees) and centre. */
  from: number;
  at: readonly [number, number];
  /** A pale (light band) or dim (dark band) radial wash. */
  wash: { at: readonly [number, number]; size: readonly [number, number]; alpha: number };
  /** A radial bloom in the most colourful palette colour. */
  bloom: { at: readonly [number, number]; size: readonly [number, number]; alpha: number };
  /** Chroma multiplier for the band mapping (1 = the default). */
  vivid: number;
}

export const DEFAULT_TUNE: BackdropTune = {
  from: 210,
  at: [62, 38],
  wash: { at: [18, 0], size: [70, 55], alpha: 0.55 },
  bloom: { at: [96, 100], size: [60, 55], alpha: 0.4 },
  vivid: 1,
};

/** Lightness targets per stop, cycled: neighbours differ a little, so the
 *  sweep reads as light moving across the window, not flat bands. */
const BAND_L: Record<Band, readonly number[]> = {
  light: [0.9, 0.845, 0.875, 0.92],
  dark: [0.27, 0.225, 0.31, 0.25],
};
const BAND_C: Record<Band, { scale: number; min: number; max: number }> = {
  light: { scale: 0.85, min: 0.02, max: 0.12 },
  dark: { scale: 0.75, min: 0.02, max: 0.105 },
};

/** A palette colour moved into the band (hue kept). Near-neutral sources
 *  stay near-neutral, so the quiet skins keep a quiet backdrop. */
export function toBand(source: Oklch, band: Band, index: number, vivid = 1): Oklch {
  const spec = BAND_C[band];
  const l = BAND_L[band][index % BAND_L[band].length]!;
  const neutral = source.c < 0.025;
  const c = neutral ? Math.min(source.c * 1.2, 0.024) : Math.min(spec.max * vivid, Math.max(spec.min, source.c * spec.scale * vivid));
  return gamutMap({ l, c, h: source.h });
}

export interface Backdrop {
  band: Band;
  stops: Oklch[];
  /** The solid colour under the layers (also what an engine without
   *  oklab gradients shows). */
  base: Rgb;
  /** The `background-image` value. */
  image: string;
  /** Every colour the backdrop can show (the gate's `@top`). */
  samples: Rgb[];
}

/** The most colourful source, for the bloom. */
function vividest(stops: readonly Oklch[]): Oklch {
  return stops.reduce((best, stop) => (stop.c > best.c ? stop : best), stops[0]!);
}

export function buildBackdrop(sources: readonly Oklch[], band: Band, tune: BackdropTune = DEFAULT_TUNE): Backdrop {
  if (sources.length < 2) throw new Error('a backdrop needs at least two source colours');
  const stops = sources.slice(0, 4).map((source, i) => toBand(source, band, i, tune.vivid));
  const rgbStops = stops.map(oklchToSrgb);
  const accent = vividest(stops);
  const wash: Oklch = band === 'light'
    ? { l: 0.99, c: Math.min(0.012, accent.c * 0.2), h: accent.h }
    : { l: 0.42, c: Math.min(0.06, accent.c * 0.9), h: accent.h };
  const bloom: Oklch = gamutMap(band === 'light'
    ? { l: 0.82, c: Math.min(0.14, accent.c * 1.4), h: accent.h }
    : { l: 0.36, c: Math.min(0.12, accent.c * 1.4), h: accent.h });
  const loop = [...stops, stops[0]!];
  const pct = (v: number) => `${v}%`;
  const image = [
    `radial-gradient(ellipse ${pct(tune.wash.size[0])} ${pct(tune.wash.size[1])} at ${pct(tune.wash.at[0])} ${pct(tune.wash.at[1])}, ${cssOklch(wash, tune.wash.alpha)}, ${cssOklch(wash, 0)})`,
    `radial-gradient(ellipse ${pct(tune.bloom.size[0])} ${pct(tune.bloom.size[1])} at ${pct(tune.bloom.at[0])} ${pct(tune.bloom.at[1])}, ${cssOklch(bloom, tune.bloom.alpha)}, ${cssOklch(bloom, 0)})`,
    `conic-gradient(in oklab from ${tune.from}deg at ${pct(tune.at[0])} ${pct(tune.at[1])}, ${loop.map(stop => cssOklch(stop)).join(', ')})`,
  ].join(', ');

  // Samples: each sweep segment at 6 points (OKLab, as the gradient
  // interpolates), then the bloom and the wash at none, half and full
  // strength over each, in paint order (bloom under wash). Chrome text
  // sits well clear of the backdrop's lightness, so its worst contrast is
  // at the darkest or lightest of these, which the grid includes.
  const sweep: Rgb[] = [];
  for (let i = 0; i < rgbStops.length; i++) {
    const a = rgbStops[i]!;
    const b = rgbStops[(i + 1) % rgbStops.length]!;
    for (let k = 0; k < 6; k++) sweep.push(mixOklab(a, b, k / 6));
  }
  const levels = [0, 0.5, 1];
  const bloomRgb = oklchToSrgb(bloom);
  const washRgb = oklchToSrgb(wash);
  const samples: Rgb[] = [];
  for (const under of sweep) {
    for (const b of levels) {
      const bloomed = composite({ rgb: bloomRgb, alpha: tune.bloom.alpha * b }, under);
      for (const w of levels) samples.push(composite({ rgb: washRgb, alpha: tune.wash.alpha * w }, bloomed));
    }
  }
  const base = mixOklab(mixOklab(rgbStops[0]!, rgbStops[1]!, 0.5), rgbStops[2] ?? rgbStops[0]!, 0.33);
  return { band, stops, base, image, samples };
}

/** The sidebar's overlay for a style, tinted by the navigation colour. */
export function sidebarOverlay(style: SidebarStyle, navigation: Oklch): Paint {
  const tint = (l: number, c: number, alpha: number): Paint => ({ rgb: oklchToSrgb(gamutMap({ l, c, h: navigation.h })), alpha });
  switch (style) {
    case 'frost-light': return tint(0.99, Math.min(navigation.c * 0.1, 0.008), 0.44);
    case 'frost-dark': return tint(0.16, Math.min(navigation.c * 0.2, 0.018), 0.44);
    case 'deep': return tint(0.3, Math.min(0.1, Math.max(0.02, navigation.c)), 0.88);
  }
}

/** The chrome tokens the window gradient sets (sidebar + top bar). */
export const CHROME_KEYS = [
  'sidebar.fg', 'sidebar.muted', 'sidebar.hover', 'sidebar.active', 'sidebar.activeFg',
  'sidebar.focus', 'sidebar.badgeBg', 'sidebar.badgeFg',
  'top.fg', 'top.muted', 'top.hover', 'top.field',
] as const;
export type ChromeKey = (typeof CHROME_KEYS)[number];

const ADJUSTABLE: ReadonlySet<string> = new Set([
  'sidebar.fg', 'sidebar.muted', 'sidebar.activeFg', 'sidebar.focus', 'sidebar.badgeBg', 'sidebar.badgeFg',
  'top.fg', 'top.muted',
]);

export interface ChromeStart {
  sidebar: Pick<Record<ChromeKey, string>, 'sidebar.fg' | 'sidebar.muted' | 'sidebar.hover' | 'sidebar.active'
    | 'sidebar.activeFg' | 'sidebar.focus' | 'sidebar.badgeBg' | 'sidebar.badgeFg'>;
  top: { fg: string; muted: string };
}

export interface Chrome {
  style: SidebarStyle;
  overlay: Paint;
  tokens: Record<ChromeKey, string>;
  sidebarSamples: Rgb[];
  results: CheckResult[];
  corrections: Correction[];
}

/** `#rrggbbaa` of a colour at an alpha. */
function withAlpha(hex: string, alpha: number): string {
  return toHex(paint(hex).rgb, alpha);
}

/**
 * The chrome over a backdrop: the sidebar overlay (the style's own, or the
 * `scrim` picked for a custom theme), then the sidebar and top bar tokens
 * corrected against every colour under them. Hover and field fills are tints
 * of the corrected text colour.
 */
export function deriveChrome(backdrop: Backdrop, style: SidebarStyle, navigation: Oklch, start: ChromeStart, scrim?: Paint): Chrome {
  const overlay = scrim ?? sidebarOverlay(style, navigation);
  const sidebarSamples = backdrop.samples.map(sample => composite(overlay, sample));
  const tokens: Record<string, string> = { ...start.sidebar, 'top.fg': start.top.fg, 'top.muted': start.top.muted };
  const samples = { '@sidebar': sidebarSamples, '@top': backdrop.samples, ...(scrim && { '@chip': chipSamples(start.sidebar['sidebar.fg'], sidebarSamples) }) };
  const checks = [...SIDEBAR_CHECKS, ...TOP_CHECKS, ...(scrim ? SCRIM_CHECKS : [])];
  const fills = () => {
    tokens['top.hover'] = withAlpha(tokens['top.fg']!, 0.08);
    tokens['top.field'] = withAlpha(tokens['top.fg']!, 0.08);
  };
  fills();
  const corrections = correctTokens(tokens, checks, samples, ADJUSTABLE);
  fills();
  // The hover row is a tint of the (corrected) sidebar text when the skin
  // drew it as one; an opaque skin hover stays as it is.
  if (paint(tokens['sidebar.hover']!).alpha < 1) tokens['sidebar.hover'] = withAlpha(tokens['sidebar.fg']!, 0.09);
  corrections.push(...correctTokens(tokens, checks, samples, ADJUSTABLE));
  const results = evaluate(checks, tokens, samples);
  return { style, overlay, tokens: tokens as Record<ChromeKey, string>, sidebarSamples, results, corrections };
}

/** Lightness of a hex colour in OKLCH. */
export function lightnessOf(hex: string): number {
  return srgbToOklch(paint(hex).rgb).l;
}

/** CSS for a paint (`oklch()`, with its alpha). */
export function cssPaint(value: Paint): string {
  return cssOklch(srgbToOklch(value.rgb), value.alpha);
}
