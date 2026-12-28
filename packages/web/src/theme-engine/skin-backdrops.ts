/**
 * The window gradient for the built-in skins (v0.8.4).
 *
 * The skins are tuned for the backdrop in a layer on top of skins.json: per skin, `SKIN_TUNING` picks the palette sources and the
 * layout, and `skinBackdrop()` derives the backdrop and the corrected chrome
 * tokens. styles/skins/build-backdrop.mjs writes them to
 * styles/skins/backdrop-skins.css:
 *
 *   body[data-skin=id][data-window-gradient=on]    backdrop + chrome tokens
 *   body[data-skin=id][data-window-gradient=off]   only where the solid
 *                                                  fallback needs a fix
 *
 * Band and sidebar style follow the skin's frame colour (sidebar.fallback):
 * a dark skin gets the dark band and a dark frosted sidebar; a light skin
 * with a pale frame gets the light band and a light frosted sidebar; a
 * light skin with a dark frame (an inverted frame) keeps a deep backdrop
 * with the deep-tint sidebar, so its light chrome text stays as designed.
 */

import { paint, srgbToOklch, type Oklch, type Rgb, composite } from './color.js';
import { buildBackdrop, cssPaint, DEFAULT_TUNE, deriveChrome, lightnessOf, type Backdrop, type BackdropTune, type Band, type Chrome, type SidebarStyle } from './backdrop.js';
import { railGround, statusVars, type RailGround } from './status-ink.js';
import { CONTENT_CHECKS, correctTokens, evaluate, SIDEBAR_CHECKS, type CheckResult, type Correction } from './gate.js';

/** The slice of a skins.json skin this module reads. */
export interface CatalogSkin {
  id: string;
  name: string;
  mode: 'light' | 'dark';
  sidebar: { translucency: { minOpacity: number } };
  tokens: Record<string, string>;
}

export interface CatalogData {
  version: string;
  vibrancyBackdrops: Record<'light' | 'dark', string[]>;
  skins: CatalogSkin[];
}

/** Layouts the tuning table picks from (positions in % of the window). */
const LAYOUTS = {
  /** Sweep pivots right of centre; pale wash top-left, bloom bottom-right. */
  dawn: { from: 210, at: [62, 38], wash: { at: [16, 0], size: [72, 58], alpha: 0.45 }, bloom: { at: [98, 100], size: [62, 58], alpha: 0.42 } },
  /** Pivot low-left; wash top-right, bloom bottom-left. */
  tide: { from: 135, at: [28, 72], wash: { at: [84, 0], size: [70, 55], alpha: 0.5 }, bloom: { at: [0, 100], size: [58, 60], alpha: 0.4 } },
  /** Pivot top-centre; wash on the left edge, bloom right. */
  arc: { from: 300, at: [50, 18], wash: { at: [0, 36], size: [55, 70], alpha: 0.5 }, bloom: { at: [100, 78], size: [55, 62], alpha: 0.38 } },
  /** Pivot lower-right; wash top-centre, bloom bottom-left corner. */
  ember: { from: 28, at: [76, 62], wash: { at: [42, 0], size: [80, 50], alpha: 0.5 }, bloom: { at: [6, 96], size: [56, 52], alpha: 0.42 } },
} as const satisfies Record<string, Omit<BackdropTune, 'vivid'>>;

type Layout = keyof typeof LAYOUTS;

export interface SkinTune {
  layout: Layout;
  /** Chroma multiplier (1 = default). */
  vivid: number;
  /** Palette source tokens or hex colours, in sweep order (3 or 4). */
  palette: readonly string[];
}

const t = (layout: Layout, vivid: number, ...palette: string[]): SkinTune => ({ layout, vivid, palette });

/**
 * Per-skin tuning: layout, chroma and palette sources (token keys of the
 * skin or literal hex): its frame, accent and link.
 */
export const SKIN_TUNING: Readonly<Record<string, SkinTune>> = {
  'default-light': t('dawn', 0.9, 'sidebar.fallback', 'accent.base', 'mention.bar', 'warning.fill'),
  porcelain: t('tide', 0.9, 'sidebar.fallback', 'accent.base', 'info.fg', 'link.fg'),
  wisteria: t('arc', 1, 'sidebar.fallback', 'accent.base', 'link.fg', 'mention.bar'),
  harbor: t('tide', 1, 'sidebar.fallback', 'accent.base', 'info.fg', 'success.fg'),
  spruce: t('dawn', 1, 'sidebar.fallback', 'accent.base', 'success.fg', 'info.fg'),
  terracotta: t('ember', 1, 'sidebar.fallback', 'accent.base', 'warning.fill', 'mention.bar'),
  'default-dark': t('dawn', 0.85, 'sidebar.fallback', 'accent.base', 'mention.bar', 'warning.fill'),
  basalt: t('tide', 0.85, 'sidebar.fallback', 'accent.base', 'info.fg', 'link.fg'),
  lantern: t('ember', 1, 'sidebar.fallback', 'accent.base', 'warning.fill', 'link.fg'),
  tidewater: t('tide', 1, 'sidebar.fallback', 'accent.base', 'info.fg', 'success.fg'),
  fernlight: t('dawn', 1, 'sidebar.fallback', 'accent.base', 'success.fg', 'info.fg'),
  mulberry: t('arc', 1, 'sidebar.fallback', 'accent.base', 'mention.bar', 'link.fg'),
};

export function tuneFor(layout: Layout, vivid: number): BackdropTune {
  const base = LAYOUTS[layout] ?? DEFAULT_TUNE;
  return { ...base, vivid } as BackdropTune;
}

function source(skin: CatalogSkin, ref: string): Oklch {
  if (ref.startsWith('#')) return srgbToOklch(paint(ref).rgb);
  const value = skin.tokens[ref];
  if (!value) throw new Error(`${skin.id}: no token ${ref}`);
  return srgbToOklch(paint(value).rgb);
}

/** Frames darker than this are "dark" (light chrome text on them). */
export const DARK_FRAME_L = 0.6;

export function bandFor(skin: Pick<CatalogSkin, 'mode' | 'tokens'>): { band: Band; style: SidebarStyle } {
  if (skin.mode === 'dark') return { band: 'dark', style: 'frost-dark' };
  return lightnessOf(skin.tokens['sidebar.fallback']!) < DARK_FRAME_L ? { band: 'dark', style: 'deep' } : { band: 'light', style: 'frost-light' };
}

export interface SkinBackdrop {
  id: string;
  name: string;
  mode: 'light' | 'dark';
  band: Band;
  style: SidebarStyle;
  backdrop: Backdrop;
  chrome: Chrome;
  /** Window gradient off: the sidebar checks over the solid frame, and
   *  any corrected sidebar tokens. */
  off: { results: CheckResult[]; corrections: Correction[]; tokens: Record<string, string> };
  /** The 50 content checks (content panes are the same ON and OFF). */
  content: CheckResult[];
}

const SIDEBAR_KEYS = ['sidebar.fg', 'sidebar.muted', 'sidebar.hover', 'sidebar.active', 'sidebar.activeFg', 'sidebar.focus', 'sidebar.badgeBg', 'sidebar.badgeFg'] as const;
const OFF_ADJUSTABLE: ReadonlySet<string> = new Set(['sidebar.fg', 'sidebar.muted', 'sidebar.activeFg', 'sidebar.focus', 'sidebar.badgeBg', 'sidebar.badgeFg']);

/** What the sidebar shows with the window gradient off: the solid frame, and
 *  the frame at the lowest opacity over the catalog's two vibrancy backdrops. */
export function offSidebarSamples(skin: CatalogSkin, data: Pick<CatalogData, 'vibrancyBackdrops'>): Rgb[] {
  const fallback = paint(skin.tokens['sidebar.fallback']!).rgb;
  return [fallback, ...data.vibrancyBackdrops[skin.mode].map(backdrop =>
    composite({ rgb: fallback, alpha: skin.sidebar.translucency.minOpacity }, paint(backdrop).rgb))];
}

export function skinBackdrop(skin: CatalogSkin, data: Pick<CatalogData, 'vibrancyBackdrops'>): SkinBackdrop {
  const tune = SKIN_TUNING[skin.id];
  if (!tune) throw new Error(`no window gradient tuning for skin ${skin.id}`);
  const { band, style } = bandFor(skin);
  const backdrop = buildBackdrop(tune.palette.map(ref => source(skin, ref)), band, tuneFor(tune.layout, tune.vivid));
  const navigation = srgbToOklch(paint(skin.tokens['sidebar.fallback']!).rgb);
  const sidebar = Object.fromEntries(SIDEBAR_KEYS.map(key => [key, skin.tokens[key]!])) as Record<(typeof SIDEBAR_KEYS)[number], string>;
  const chrome = deriveChrome(backdrop, style, navigation, {
    sidebar,
    top: { fg: skin.tokens['sidebar.fg']!, muted: skin.tokens['sidebar.muted']! },
  });
  const offTokens: Record<string, string> = { ...sidebar };
  const offSamples = { '@sidebar': offSidebarSamples(skin, data) };
  const corrections = correctTokens(offTokens, SIDEBAR_CHECKS, offSamples, OFF_ADJUSTABLE);
  const off = { results: evaluate(SIDEBAR_CHECKS, offTokens, offSamples), corrections, tokens: offTokens };
  const content = evaluate(CONTENT_CHECKS.filter(check => !check.id.startsWith('sb/')), skin.tokens, {});
  return { id: skin.id, name: skin.name, mode: skin.mode, band, style, backdrop, chrome, off, content };
}

/** Chrome tokens -> CSS custom properties. */
export const CHROME_CSS_VARS: Readonly<Record<string, string>> = {
  'sidebar.fg': '--sb-fg',
  'sidebar.muted': '--sb-muted',
  'sidebar.hover': '--sb-hover',
  'sidebar.active': '--sb-active',
  'sidebar.activeFg': '--sb-active-fg',
  'sidebar.focus': '--sb-focus',
  'sidebar.badgeBg': '--sb-badge-bg',
  'sidebar.badgeFg': '--sb-badge-fg',
  'top.fg': '--wg-top-fg',
  'top.muted': '--wg-top-muted',
};

/** The custom properties of a backdrop + chrome (ON state), in order. */
export function backdropVars(backdrop: Backdrop, chrome: Chrome): [string, string][] {
  const vars: [string, string][] = [
    ['--wg-base', cssPaint({ rgb: backdrop.base, alpha: 1 })],
    ['--wg-image', backdrop.image],
    ['--wg-side', cssPaint(chrome.overlay)],
  ];
  for (const [key, cssVar] of Object.entries(CHROME_CSS_VARS)) {
    vars.push([cssVar, cssPaint(paint(chrome.tokens[key as keyof Chrome['tokens']]))]);
  }
  return vars;
}

const worst = (results: readonly CheckResult[]) => results.reduce((min, result) => Math.min(min, result.ratio), Infinity);

/** The generated stylesheet (pure: the same catalog gives the same text). */
export function renderBackdropCss(data: CatalogData): string {
  const status = (skin: CatalogSkin, tokens: Record<string, string>, under: readonly Rgb[], rail: RailGround) => {
    const vars = statusVars({ ...skin.tokens, ...tokens }, skin.mode, under, rail).map(([name, value]) => `${name}: ${value};`);
    return vars.length > 0 ? [`  ${vars.join(' ')}`] : [];
  };
  const lines = [
    '/* ============================================================',
    `   Window gradient per skin, generated from skins.json (${data.version})`,
    '   by theme-engine/skin-backdrops.ts. Do not edit by hand: change',
    '   SKIN_TUNING, then run node packages/web/src/styles/skins/build-backdrop.mjs',
    '   ============================================================ */',
  ];
  for (const skin of data.skins) {
    const result = skinBackdrop(skin, data);
    const onWorst = worst(result.chrome.results).toFixed(2);
    lines.push('', `/* ${skin.name} (${skin.mode}, ${result.band} backdrop, ${result.style} sidebar; worst chrome ratio ${onWorst}) */`);
    lines.push(`body[data-skin="${skin.id}"][data-window-gradient="on"] {`);
    for (const [name, value] of backdropVars(result.backdrop, result.chrome)) lines.push(`  ${name}: ${value};`);
    lines.push(...status(skin, result.chrome.tokens, result.chrome.sidebarSamples, railGround(result.backdrop.samples, result.chrome.tokens, result.chrome.tokens['top.fg'])), '}');
    const solid = offSidebarSamples(skin, data);
    const off = status(skin, result.off.tokens, solid, railGround(solid, { ...skin.tokens, ...result.off.tokens }));
    if (result.off.corrections.length > 0 || off.length > 0) {
      lines.push(`body[data-skin="${skin.id}"][data-window-gradient="off"] {`);
      const changed = [...new Set(result.off.corrections.map(entry => entry.token))];
      for (const key of changed) lines.push(`  ${CHROME_CSS_VARS[key]}: ${cssPaint(paint(result.off.tokens[key]!))};`);
      lines.push(...off, '}');
    }
  }
  return `${lines.join('\n')}\n`;
}
