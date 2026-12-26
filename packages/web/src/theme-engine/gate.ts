/**
 * The contrast gate of the theme engine (v0.8.4).
 *
 * `TOKEN_KEYS` is the Gian token set (the same 64 keys, in the same order,
 * as styles/skins/skins.json `tokens`; test/theme-engine-gate.test.ts pins
 * that). `CONTENT_CHECKS` are the catalog's 50 checks (same ids, pairs and
 * minimums as skins.json `checks`); `CHROME_CHECKS` add the window-gradient
 * chrome: text in the transparent top bar over the backdrop and the
 * sidebar over its frosted overlay.
 *
 * A check reads `fg` over the backgrounds in `on`, right to left: the last
 * entry is the base (a token, or a sample set: `@sidebar` is every colour
 * the sidebar can show behind its text, `@top` the same for the top bar),
 * and each earlier entry is a layer composited over it. A failing token is
 * corrected by moving its OKLCH lightness only: the hue is never changed
 * and chroma only shrinks where the new lightness leaves sRGB.
 */

import { composite, contrast, gamutMap, luminance, oklchToSrgbRaw, paint, srgbToOklch, toHex, type Paint, type Rgb } from './color.js';

export const TOKEN_KEYS = [
  'bg.app', 'surface.base', 'surface.raised', 'surface.sunken', 'surface.overlay', 'fill.subtle', 'fill.strong',
  'sidebar.bg', 'sidebar.fallback', 'sidebar.fg', 'sidebar.muted', 'sidebar.hover', 'sidebar.active',
  'sidebar.activeFg', 'sidebar.focus', 'sidebar.badgeBg', 'sidebar.badgeFg',
  'line.hairline', 'line.inset', 'line.border', 'line.control',
  'text.primary', 'text.secondary', 'text.tertiary', 'text.disabled', 'text.inverse',
  'accent.base', 'accent.hover', 'accent.fg', 'accent.soft', 'accent.text', 'focus.ring', 'focus.halo', 'link.fg',
  'selection.bg', 'mention.rowBg', 'mention.bar', 'mention.pillBg', 'mention.pillFg', 'badge.bg', 'badge.fg',
  'success.fg', 'success.soft', 'warning.fg', 'warning.fill', 'warning.soft', 'warning.onFill',
  'danger.fg', 'danger.soft', 'danger.onFill', 'info.fg', 'info.soft', 'code.bg', 'code.fg',
  'message.hover', 'list.hover', 'list.active', 'scrollbar.thumb', 'scrollbar.thumbHover', 'scrim',
  'shadow.sm', 'shadow.md', 'shadow.lg',
] as const;

export type TokenKey = (typeof TOKEN_KEYS)[number];
export type TokenMap = Record<TokenKey, string>;

/** Token key -> CSS custom property (skins.json `tokens[].cssVar`). */
export const TOKEN_CSS_VARS: Record<TokenKey, string> = {
  'bg.app': '--bg', 'surface.base': '--surface', 'surface.raised': '--surface-raised', 'surface.sunken': '--surface-inset',
  'surface.overlay': '--surface-overlay', 'fill.subtle': '--surface-2', 'fill.strong': '--surface-3',
  'sidebar.bg': '--sb-bg', 'sidebar.fallback': '--sb-bg-solid',
  'sidebar.fg': '--sb-fg', 'sidebar.muted': '--sb-muted', 'sidebar.hover': '--sb-hover', 'sidebar.active': '--sb-active',
  'sidebar.activeFg': '--sb-active-fg', 'sidebar.focus': '--sb-focus', 'sidebar.badgeBg': '--sb-badge-bg',
  'sidebar.badgeFg': '--sb-badge-fg', 'line.hairline': '--hairline', 'line.inset': '--hairline-2', 'line.border': '--border',
  'line.control': '--line-control', 'text.primary': '--text', 'text.secondary': '--text-2', 'text.tertiary': '--text-3',
  'text.disabled': '--text-disabled', 'text.inverse': '--text-inv', 'accent.base': '--accent', 'accent.hover': '--accent-hover',
  'accent.fg': '--on-accent', 'accent.soft': '--accent-soft', 'accent.text': '--accent-text', 'focus.ring': '--focus-ring',
  'focus.halo': '--accent-ring', 'link.fg': '--link', 'selection.bg': '--selection-bg', 'mention.rowBg': '--mention-bg',
  'mention.bar': '--mention-bar', 'mention.pillBg': '--mention-pill-bg', 'mention.pillFg': '--mention-pill-fg',
  'badge.bg': '--badge-bg', 'badge.fg': '--badge-fg', 'success.fg': '--ok', 'success.soft': '--ok-soft',
  'warning.fg': '--warn-text', 'warning.fill': '--warn', 'warning.soft': '--warn-soft', 'warning.onFill': '--on-warn',
  'danger.fg': '--danger', 'danger.soft': '--danger-soft', 'danger.onFill': '--on-danger', 'info.fg': '--info',
  'info.soft': '--info-soft', 'code.bg': '--code-bg', 'code.fg': '--code-fg', 'message.hover': '--msg-hover',
  'list.hover': '--row-hover', 'list.active': '--row-active', 'scrollbar.thumb': '--scrollbar-thumb',
  'scrollbar.thumbHover': '--scrollbar-thumb-hover', scrim: '--scrim', 'shadow.sm': '--shadow-1',
  'shadow.md': '--shadow-2', 'shadow.lg': '--shadow-3',
};

/** Tokens that are not plain colours (never checked or corrected). */
export const NON_COLOR_TOKENS: ReadonlySet<string> = new Set(['shadow.sm', 'shadow.md', 'shadow.lg']);

export interface Check {
  id: string;
  fg: string;
  on: readonly string[];
  min: number;
}

const c = (id: string, fg: string, on: string[], min: number): Check => ({ id, fg, on, min });

/** The catalog's checks (skins.json `checks`, same ids and pairs). */
export const CONTENT_CHECKS: readonly Check[] = [
  c('text/app', 'text.primary', ['bg.app'], 4.5),
  c('text/base', 'text.primary', ['surface.base'], 4.5),
  c('text/raised', 'text.primary', ['surface.raised'], 4.5),
  c('text/overlay', 'text.primary', ['surface.overlay'], 4.5),
  c('text/msg-hover', 'text.primary', ['message.hover', 'surface.base'], 4.5),
  c('text/mention-row', 'text.primary', ['mention.rowBg', 'surface.base'], 4.5),
  c('text/selection', 'text.primary', ['selection.bg', 'surface.base'], 4.5),
  c('text/list-active', 'text.primary', ['list.active', 'surface.base'], 4.5),
  c('text2/base', 'text.secondary', ['surface.base'], 4.5),
  c('text2/raised', 'text.secondary', ['surface.raised'], 4.5),
  c('text2/sunken', 'text.secondary', ['surface.sunken'], 4.5),
  c('text2/fill', 'text.secondary', ['fill.subtle', 'surface.base'], 4.5),
  c('text3/base', 'text.tertiary', ['surface.base'], 4.5),
  c('text3/raised', 'text.tertiary', ['surface.raised'], 4.5),
  c('text3/sunken', 'text.tertiary', ['surface.sunken'], 4.5),
  c('text3/overlay', 'text.tertiary', ['surface.overlay'], 4.5),
  c('sb/fg', 'sidebar.fg', ['@sidebar'], 4.5),
  c('sb/muted', 'sidebar.muted', ['@sidebar'], 4.5),
  c('sb/hover', 'sidebar.fg', ['sidebar.hover', '@sidebar'], 4.5),
  c('sb/active', 'sidebar.activeFg', ['sidebar.active', '@sidebar'], 4.5),
  c('sb/focus', 'sidebar.focus', ['@sidebar'], 3),
  c('sb/badge', 'sidebar.badgeBg', ['@sidebar'], 3),
  c('sb/badge-text', 'sidebar.badgeFg', ['sidebar.badgeBg'], 4.5),
  c('accent/fg', 'accent.fg', ['accent.base'], 4.5),
  c('accent/fg-hover', 'accent.fg', ['accent.hover'], 4.5),
  c('accent/text', 'accent.text', ['surface.base'], 4.5),
  c('accent/text-soft', 'accent.text', ['accent.soft', 'surface.base'], 4.5),
  c('link', 'link.fg', ['surface.base'], 4.5),
  c('link/raised', 'link.fg', ['surface.raised'], 4.5),
  c('mention/pill', 'mention.pillFg', ['mention.pillBg', 'surface.base'], 4.5),
  c('badge', 'badge.fg', ['badge.bg'], 4.5),
  c('badge/ui', 'badge.bg', ['surface.base'], 3),
  c('focus/base', 'focus.ring', ['surface.base'], 3),
  c('focus/app', 'focus.ring', ['bg.app'], 3),
  c('focus/sunken', 'focus.ring', ['surface.sunken'], 3),
  c('control/base', 'line.control', ['surface.base'], 3),
  c('control/raised', 'line.control', ['surface.raised'], 3),
  c('accent/ui', 'accent.base', ['surface.base'], 3),
  c('ok/base', 'success.fg', ['surface.base'], 4.5),
  c('ok/soft', 'success.fg', ['success.soft', 'surface.base'], 4.5),
  c('warn/base', 'warning.fg', ['surface.base'], 4.5),
  c('warn/soft', 'warning.fg', ['warning.soft', 'surface.base'], 4.5),
  c('warn/fill', 'warning.onFill', ['warning.fill'], 4.5),
  c('danger/base', 'danger.fg', ['surface.base'], 4.5),
  c('danger/soft', 'danger.fg', ['danger.soft', 'surface.base'], 4.5),
  c('danger/fill', 'danger.onFill', ['danger.fg'], 4.5),
  c('info/base', 'info.fg', ['surface.base'], 4.5),
  c('info/soft', 'info.fg', ['info.soft', 'surface.base'], 4.5),
  c('code', 'code.fg', ['code.bg'], 4.5),
  c('inverse', 'text.inverse', ['text.primary'], 4.5),
];

/** The sidebar checks: the ones that read `@sidebar`, or a sidebar token. */
export const SIDEBAR_CHECKS: readonly Check[] = CONTENT_CHECKS.filter(check => check.id.startsWith('sb/'));

/** With a picked rail scrim (rail-scrim.ts) also: the row text on a count or
 *  a chip, which is a tint of the sidebar text (`chipSamples`). */
export const SCRIM_CHECKS: readonly Check[] = [c('sb/chip', 'sidebar.muted', ['@chip'], 4.5)];
export const chipSamples = (fg: string, sidebar: readonly Rgb[]): Rgb[] => sidebar.map(under => composite({ rgb: paint(fg).rgb, alpha: 0.13 }, under));

/** Window gradient on: the transparent top bar's text over the backdrop
 *  (`@top`), next to the sidebar checks over the frosted overlay. */
export const TOP_CHECKS: readonly Check[] = [
  c('top/fg', 'top.fg', ['@top'], 4.5),
  c('top/muted', 'top.muted', ['@top'], 4.5),
  c('top/hover', 'top.fg', ['top.hover', '@top'], 4.5),
  c('top/field', 'top.muted', ['top.field', '@top'], 4.5),
];

export type Samples = Readonly<Record<string, readonly Rgb[]>>;
export type Lookup = Readonly<Record<string, string>>;

export interface CheckResult {
  id: string;
  fg: string;
  min: number;
  /** The worst ratio over every sample. */
  ratio: number;
  pass: boolean;
}

/** Every colour `on` can show (the last entry is the base). */
export function backgrounds(on: readonly string[], tokens: Lookup, samples: Samples): Rgb[] {
  const base = on[on.length - 1]!;
  let layers: Rgb[] = base.startsWith('@') ? [...(samples[base] ?? [])] : [opaque(tokens, base)];
  if (layers.length === 0) throw new Error(`no samples for ${base}`);
  for (let i = on.length - 2; i >= 0; i--) {
    const layer = paint(token(tokens, on[i]!));
    layers = layers.map(under => composite(layer, under));
  }
  return layers;
}

function token(tokens: Lookup, key: string): string {
  const value = tokens[key];
  if (value === undefined) throw new Error(`token ${key} is missing`);
  return value;
}

function opaque(tokens: Lookup, key: string): Rgb {
  const p = paint(token(tokens, key));
  return p.alpha >= 1 ? p.rgb : composite(p, [1, 1, 1]);
}

/** Relative luminance per sample, cached (sample sets are reused across
 *  many checks and correction steps). */
const lumCache = new WeakMap<Rgb, number>();
function lum(rgb: Rgb): number {
  let value = lumCache.get(rgb);
  if (value === undefined) {
    value = luminance(rgb);
    lumCache.set(rgb, value);
  }
  return value;
}

/** The worst ratio of `fg` (it may carry alpha) over `bgs`. */
export function worstRatio(fg: Paint, bgs: readonly Rgb[]): number {
  let worst = Infinity;
  if (fg.alpha >= 1) {
    const lf = luminance(fg.rgb);
    for (const bg of bgs) {
      const lb = lum(bg);
      worst = Math.min(worst, (Math.max(lf, lb) + 0.05) / (Math.min(lf, lb) + 0.05));
    }
    return worst;
  }
  for (const bg of bgs) worst = Math.min(worst, contrast(composite(fg, bg), bg));
  return worst;
}

export function evaluate(checks: readonly Check[], tokens: Lookup, samples: Samples = {}): CheckResult[] {
  return checks.map(check => {
    const ratio = worstRatio(paint(token(tokens, check.fg)), backgrounds(check.on, tokens, samples));
    // Strict: an unrounded 4.497 fails a 4.5 minimum.
    return { id: check.id, fg: check.fg, min: check.min, ratio, pass: ratio >= check.min };
  });
}

export interface Constraint {
  bgs: readonly Rgb[];
  min: number;
}

/** Margin added to every minimum while correcting, so rounding to hex
 *  bytes never lands a corrected value just under the line. */
const MARGIN = 0.04;

function meets(fg: Paint, constraints: readonly Constraint[]): boolean {
  return constraints.every(entry => worstRatio(fg, entry.bgs) >= entry.min + MARGIN);
}

/**
 * `fg` with its OKLCH lightness moved the least distance that meets every
 * constraint (hue kept; chroma reduced only to stay in sRGB). Tries darker
 * and lighter and keeps the nearer one that works; when neither works, the
 * original value comes back (the gate then reports the failure).
 */
export function correctLightness(fg: Paint, constraints: readonly Constraint[]): { paint: Paint; moved: number; ok: boolean } {
  if (meets(fg, constraints)) return { paint: fg, moved: 0, ok: true };
  const start = srgbToOklch(fg.rgb);
  let best: { paint: Paint; moved: number } | null = null;
  for (const direction of [-1, 1]) {
    for (let step = 1; step <= 200; step++) {
      const l = start.l + direction * step * 0.005;
      if (l < 0 || l > 1) break;
      const mapped = gamutMap({ l, c: start.c, h: start.h });
      const raw = oklchToSrgbRaw(mapped);
      const candidate: Paint = { rgb: [clamp(raw[0]), clamp(raw[1]), clamp(raw[2])], alpha: fg.alpha };
      if (meets(candidate, constraints)) {
        const moved = Math.abs(l - start.l);
        if (!best || moved < best.moved) best = { paint: candidate, moved };
        break;
      }
    }
  }
  return best ? { ...best, ok: true } : { paint: fg, moved: 0, ok: false };
}

const clamp = (v: number) => Math.min(1, Math.max(0, v));

export interface Correction {
  token: string;
  from: string;
  to: string;
}

/**
 * Corrects the foreground tokens of failing checks in place (only keys in
 * `adjustable`). Each token is moved once per round against all of its
 * checks together; a few rounds settle tokens that are both a foreground
 * and a background (badge.bg, accent.base).
 */
export function correctTokens(
  tokens: Record<string, string>,
  checks: readonly Check[],
  samples: Samples,
  adjustable: ReadonlySet<string>,
): Correction[] {
  const corrections: Correction[] = [];
  for (let round = 0; round < 4; round++) {
    const failing = evaluate(checks, tokens, samples).filter(result => !result.pass);
    if (failing.length === 0) break;
    const keys = [...new Set(failing.map(result => result.fg))].filter(key => adjustable.has(key));
    if (keys.length === 0) break;
    for (const key of keys) {
      const constraints = checks.filter(check => check.fg === key)
        .map(check => ({ bgs: backgrounds(check.on, tokens, samples), min: check.min }));
      const before = tokens[key]!;
      const result = correctLightness(paint(before), constraints);
      const after = toHex(result.paint.rgb, result.paint.alpha);
      if (after !== before) {
        tokens[key] = after;
        corrections.push({ token: key, from: before, to: after });
      }
    }
  }
  return corrections;
}
