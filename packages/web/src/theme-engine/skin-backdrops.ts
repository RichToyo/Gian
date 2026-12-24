/**
 * The window gradient for the built-in skins (v0.8.4).
 *
 * skins.json stays frozen (append-only catalog, its 0.8.2 prefix pinned by
 * test/skins-catalog.test.ts). The skins are re-tuned for the backdrop in a
 * layer on top: per skin, `SKIN_TUNING` picks the palette sources and the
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
import { CONTENT_CHECKS, correctTokens, evaluate, SIDEBAR_CHECKS, type CheckResult, type Correction } from './gate.js';

/** The slice of a skins.json skin this module reads. */
export interface CatalogSkin {
  id: string;
  name: string;
  mode: 'light' | 'dark';
  sidebar: {
    kind: 'solid' | 'gradient';
    gradient: null | { stops: { color: string; at: number }[] };
    translucency: { locked: boolean; minOpacity?: number };
  };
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
 * skin, gradient stops `stop:0..2`, or literal hex). The solid skins draw
 * from their frame, accent and link; the gradient skins from their own
 * stops plus the accent.
 */
export const SKIN_TUNING: Readonly<Record<string, SkinTune>> = {
  // Solid light
  'default-light': t('dawn', 0.9, 'sidebar.fallback', 'accent.base', 'mention.bar', 'warning.fill'),
  porcelain: t('tide', 0.9, 'sidebar.fallback', 'accent.base', 'info.fg', 'link.fg'),
  wisteria: t('arc', 1, 'sidebar.fallback', 'accent.base', 'link.fg', 'mention.bar'),
  harbor: t('tide', 1, 'sidebar.fallback', 'accent.base', 'info.fg', 'success.fg'),
  spruce: t('dawn', 1, 'sidebar.fallback', 'accent.base', 'success.fg', 'info.fg'),
  terracotta: t('ember', 1, 'sidebar.fallback', 'accent.base', 'warning.fill', 'mention.bar'),
  // Gradient light (0.8.2)
  opaline: t('dawn', 1.1, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  celadon: t('tide', 1.1, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  marmalade: t('ember', 1.05, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  kingfisher: t('arc', 1, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  // Solid dark
  'default-dark': t('dawn', 0.85, 'sidebar.fallback', 'accent.base', 'mention.bar', 'warning.fill'),
  basalt: t('tide', 0.85, 'sidebar.fallback', 'accent.base', 'info.fg', 'link.fg'),
  lantern: t('ember', 1, 'sidebar.fallback', 'accent.base', 'warning.fill', 'link.fg'),
  tidewater: t('tide', 1, 'sidebar.fallback', 'accent.base', 'info.fg', 'success.fg'),
  fernlight: t('dawn', 1, 'sidebar.fallback', 'accent.base', 'success.fg', 'info.fg'),
  mulberry: t('arc', 1, 'sidebar.fallback', 'accent.base', 'mention.bar', 'link.fg'),
  // Gradient dark (0.8.2)
  nocturne: t('arc', 1.1, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  abyssal: t('tide', 1.1, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  cinder: t('ember', 1.05, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  moonstone: t('dawn', 1, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  // Gradient light (0.8.3)
  'peony-mist': t('dawn', 1.1, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  'apricot-glow': t('ember', 1.1, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  'meadow-sky': t('tide', 1.1, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  'almond-rose': t('arc', 1.05, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  'sky-blush': t('dawn', 1.1, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  'lagoon-iris': t('tide', 1.15, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  'coral-silk': t('ember', 1.1, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  // Gradient dark (0.8.3)
  'indigo-slate': t('arc', 1.1, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  'emerald-tide': t('tide', 1.1, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  'olive-grove': t('dawn', 1.05, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  'amber-canopy': t('ember', 1.05, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
  'chestnut-gold': t('arc', 1.05, 'stop:0', 'stop:1', 'stop:2', 'accent.base'),
};

export function tuneFor(layout: Layout, vivid: number): BackdropTune {
  const base = LAYOUTS[layout] ?? DEFAULT_TUNE;
  return { ...base, vivid } as BackdropTune;
}

function source(skin: CatalogSkin, ref: string): Oklch {
  if (ref.startsWith('#')) return srgbToOklch(paint(ref).rgb);
  if (ref.startsWith('stop:')) {
    const stop = skin.sidebar.gradient?.stops[Number(ref.slice(5))];
    if (!stop) throw new Error(`${skin.id}: no gradient ${ref}`);
    return srgbToOklch(paint(stop.color).rgb);
  }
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
  kind: 'solid' | 'gradient';
  band: Band;
  style: SidebarStyle;
  backdrop: Backdrop;
  chrome: Chrome;
  /** Window gradient off: the sidebar checks over the solid frame, and
   *  any corrected sidebar tokens (gradient skins lose their image). */
  off: { results: CheckResult[]; corrections: Correction[]; tokens: Record<string, string> };
  /** The 50 content checks (content panes are the same ON and OFF). */
  content: CheckResult[];
}

const SIDEBAR_KEYS = ['sidebar.fg', 'sidebar.muted', 'sidebar.hover', 'sidebar.active', 'sidebar.activeFg', 'sidebar.focus', 'sidebar.badgeBg', 'sidebar.badgeFg'] as const;
const OFF_ADJUSTABLE: ReadonlySet<string> = new Set(['sidebar.fg', 'sidebar.muted', 'sidebar.activeFg', 'sidebar.focus', 'sidebar.badgeBg', 'sidebar.badgeFg']);

/** What the sidebar shows with the window gradient off: the solid frame;
 *  for a translucent solid skin also its frame at the lowest opacity over
 *  the catalog's two vibrancy backdrops. */
export function offSidebarSamples(skin: CatalogSkin, data: Pick<CatalogData, 'vibrancyBackdrops'>): Rgb[] {
  const fallback = paint(skin.tokens['sidebar.fallback']!).rgb;
  const samples: Rgb[] = [fallback];
  if (skin.sidebar.kind === 'solid' && !skin.sidebar.translucency.locked && skin.sidebar.translucency.minOpacity !== undefined) {
    for (const backdrop of data.vibrancyBackdrops[skin.mode]) {
      samples.push(composite({ rgb: fallback, alpha: skin.sidebar.translucency.minOpacity }, paint(backdrop).rgb));
    }
  }
  return samples;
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
  return { id: skin.id, name: skin.name, mode: skin.mode, kind: skin.sidebar.kind, band, style, backdrop, chrome, off, content };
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
    lines.push(`body[data-skin="${skin.id}"][data-window-gradient="on"],`, `[data-skin-scope="${skin.id}"][data-window-gradient="on"] {`);
    for (const [name, value] of backdropVars(result.backdrop, result.chrome)) lines.push(`  ${name}: ${value};`);
    lines.push('}');
    if (result.off.corrections.length > 0) {
      lines.push(`body[data-skin="${skin.id}"][data-window-gradient="off"],`, `[data-skin-scope="${skin.id}"][data-window-gradient="off"] {`);
      const changed = [...new Set(result.off.corrections.map(entry => entry.token))];
      for (const key of changed) lines.push(`  ${CHROME_CSS_VARS[key]}: ${cssPaint(paint(result.off.tokens[key]!))};`);
      lines.push('}');
    }
  }
  return `${lines.join('\n')}\n`;
}
