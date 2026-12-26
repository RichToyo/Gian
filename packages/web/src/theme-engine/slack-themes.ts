/**
 * The Slack themes (v0.8.5): Slack's 28 themes and its Surprise me, matched
 * one to one. Every colour and every gradient parameter here is measured in
 * Slack (see slack-palette.ts); nothing goes through the contrast gate that
 * corrects Gian's own themes, because the exact Slack colour wins. The one
 * exception is the rail's surface over the window gradient (`slackRail`).
 *
 * A theme names palette families, not colours: navigation (with a step),
 * accent, presence and badge. Slack draws its window with three colour
 * scopes, and the same rule gives every theme its colours in each:
 *
 *   light      light mode, on a light surface
 *   inverted   light mode, on a dark navigation colour (step 60 and up)
 *   dark       dark mode (with the dark palette)
 *
 * In light mode a dark navigation colour inverts the top bar and the
 * sidebar; a few themes invert only the top bar (`topOnly`) and keep a light
 * sidebar. Every theme works in both modes.
 *
 * A theme is stored in skin_light / skin_dark as `slack-<theme id>`; a
 * Surprise me result as `slack-surprise-<navigation>-<step>-<accent>-
 * <presence>-<badge>`. The Host checks the same two forms
 * (packages/host-go/internal/storage/slack_themes.go).
 */

import { contrast, cssExactOklch, mixOklab, srgbToOklch, type Paint, type Rgb } from './color.js';
import { CONTENT_COPIES } from './apply.js';
import { cssPaint } from './backdrop.js';
import { DARK_SHADOWS, darkCanvasEntries } from './dark-canvas.js';
import { TOKEN_CSS_VARS, TOKEN_KEYS, type TokenKey } from './gate.js';
import { fitScrim, RAIL_SCRIMS, type RailScrim, type RailText } from './rail-scrim.js';
import {
  SLACK_FAMILIES, slackColor, slackHex, type SlackColor, type SlackFamily, type SlackPaletteMode, type SlackStep,
} from './slack-palette.js';

// ── The theme list ───────────────────────────────────────────────────────

/** Navigation steps Slack's themes and its Surprise me use. */
export const SLACK_NAVIGATION_STEPS = [0, 5, 10, 60, 70, 80] as const satisfies readonly SlackStep[];
export type SlackNavigationStep = (typeof SLACK_NAVIGATION_STEPS)[number];

/** The palette families of a theme. */
export interface SlackRecipe {
  navigation: SlackFamily;
  step: SlackNavigationStep;
  accent: SlackFamily;
  presence: SlackFamily;
  badge: SlackFamily;
  /** Light mode: only the top bar is inverted, the sidebar stays light. */
  topOnly?: true;
}

type Swatch = readonly [from: SlackColor, to: SlackColor];

export interface SlackPreset {
  id: string;
  name: string;
  /** The two colours of its round swatch in the picker. */
  swatch: Swatch;
  recipe: SlackRecipe | SlackFixed;
}

/** A vision-assistive theme: fixed colours instead of palette families. */
export interface SlackFixed {
  window: readonly [center: SlackColor, sweep: SlackColor];
  /** Navigation tints at the steps the scopes read. */
  tint: Record<0 | 5 | 70, SlackColor>;
  active: SlackColor;
  activeText: SlackColor;
  presence: SlackColor;
  badge: SlackColor;
  badgeText: SlackColor;
  focusDark: SlackColor;
}

const swatch = (from: SlackFamily, fromStep: SlackStep, to: SlackFamily, toStep: SlackStep): Swatch =>
  [slackColor('light', from, fromStep), slackColor('light', to, toStep)];

const preset = (
  id: string, name: string, colors: string, pair: Swatch, topOnly?: 'top only',
): SlackPreset => {
  const [navigation, step, accent, presence, badge] = colors.split(' ');
  return {
    id, name, swatch: pair,
    recipe: {
      navigation: navigation as SlackFamily, step: Number(step) as SlackNavigationStep,
      accent: accent as SlackFamily, presence: presence as SlackFamily, badge: badge as SlackFamily,
      ...(topOnly ? { topOnly: true as const } : {}),
    },
  };
};

/** Slack's groups, in its order and with its headings. */
export const SLACK_GROUPS: readonly { id: string; title: string; themes: readonly SlackPreset[] }[] = [
  {
    id: 'single-color',
    title: 'Single color',
    themes: [
      preset('aubergine', 'Aubergine', 'aubergine 80 aubergine jade aubergine', swatch('aubergine', 80, 'aubergine', 100)),
      preset('clementine', 'Clementine', 'tangerine 60 tangerine jade tangerine', swatch('tangerine', 60, 'tangerine', 80), 'top only'),
      preset('banana', 'Banana', 'sunflower 5 sunflower jade sunflower', swatch('sunflower', 5, 'sunflower', 20)),
      preset('jade', 'Jade', 'jade 60 jade jade jade', swatch('jade', 60, 'jade', 80), 'top only'),
      preset('lagoon', 'Lagoon', 'lagoon 70 lagoon jade lagoon', swatch('lagoon', 70, 'lagoon', 90)),
      preset('barbra', 'Barbra', 'flamingo 10 flamingo jade flamingo', swatch('flamingo', 10, 'flamingo', 30)),
      preset('gray', 'Gray', 'gray 5 gray jade flamingo', swatch('gray', 5, 'gray', 20)),
      preset('mood-indigo', 'Mood Indigo', 'indigo 80 indigo jade indigo', swatch('indigo', 80, 'indigo', 100)),
    ],
  },
  {
    id: 'vision-assistive',
    title: 'Vision assistive',
    themes: [
      {
        id: 'tritanopia', name: 'Tritanopia', swatch: [slackHex('4d4d4d'), slackHex('000000')],
        recipe: {
          window: [slackHex('0e0e0e'), slackHex('0c0f0f')],
          tint: { 0: slackHex('f6f6f6'), 5: slackHex('e5e5e5'), 70: slackHex('424242') },
          active: slackHex('f8f8f8'), activeText: slackHex('0c0f0f'), presence: slackHex('20a271'),
          badge: slackHex('ef3e75'), badgeText: slackHex('fff4f4'), focusDark: slackHex('595959'),
        },
      },
      {
        id: 'protanopia-and-deuteranopia', name: 'Protanopia & Deuteranopia', swatch: [slackHex('6c4d70'), slackHex('2d0033')],
        recipe: {
          window: [slackHex('200025'), slackHex('110c18')],
          tint: { 0: slackHex('fff3fa'), 5: slackHex('ffdafb'), 70: slackHex('603063') },
          active: slackHex('f9edff'), activeText: slackHex('110c18'), presence: slackHex('20a271'),
          badge: slackHex('eabdfb'), badgeText: slackHex('1d002c'), focusDark: slackHex('7a477c'),
        },
      },
    ],
  },
  {
    id: 'fun-and-new',
    title: 'Fun and new',
    themes: [
      preset('raspberry-beret', 'Raspberry Beret', 'aubergine 10 flamingo aubergine flamingo', swatch('aubergine', 10, 'flamingo', 30)),
      preset('big-business', 'Big Business', 'gray 60 indigo indigo indigo', swatch('gray', 60, 'indigo', 80)),
      preset('pog', 'POG', 'sangria 10 honeycomb sunflower sunflower', swatch('sangria', 10, 'honeycomb', 30)),
      preset('mint-chip', 'Mint Chip', 'cilantro 10 indigo indigo horchata', swatch('cilantro', 10, 'indigo', 30)),
      preset('pbj', 'PB&J', 'horchata 10 sangria sangria flamingo', swatch('horchata', 10, 'sangria', 30)),
      preset('chill-vibes', 'Chill Vibes', 'jade 60 aquarium jade aquarium', swatch('jade', 60, 'aquarium', 80)),
      preset('forest-floor', 'Forest Floor', 'grass 60 horchata sunflower sunflower', swatch('grass', 60, 'horchata', 80), 'top only'),
      preset('slackr', 'Slackr', 'flamingo 10 lagoon mojito flamingo', swatch('flamingo', 10, 'lagoon', 30)),
      preset('sea-glass', 'Sea Glass', 'aquarium 10 aubergine aquarium aubergine', swatch('aquarium', 10, 'aubergine', 30)),
      preset('lemon-lime', 'Lemon Lime', 'sunflower 60 cilantro aubergine cilantro', swatch('sunflower', 60, 'cilantro', 80), 'top only'),
      preset('falling-leaves', 'Falling Leaves', 'horchata 60 sunflower tangerine tomato', swatch('horchata', 60, 'sunflower', 80)),
      preset('sunrise', 'Sunrise', 'tangerine 5 flamingo campfire honeycomb', swatch('tangerine', 5, 'flamingo', 20)),
    ],
  },
  {
    id: 'updated-classics',
    title: 'Updated classics',
    themes: [
      preset('choco-mint', 'Choco Mint', 'horchata 70 jade gray jade', swatch('horchata', 70, 'jade', 90)),
      preset('cmyk', 'CMYK', 'lagoon 10 flamingo sunflower lagoon', swatch('lagoon', 10, 'flamingo', 30)),
      preset('haberdashery', 'Haberdashery', 'lagoon 80 sunflower cilantro rose', swatch('lagoon', 80, 'sunflower', 100)),
      preset('hoth', 'Hoth', 'gray 0 lagoon cilantro rose', swatch('gray', 0, 'lagoon', 10)),
      preset('ochin', 'Ochin', 'ocean 70 ocean cilantro mojito', swatch('ocean', 70, 'ocean', 90), 'top only'),
      preset('sweet-treat', 'Sweet Treat', 'tomato 5 tomato horchata jade', swatch('tomato', 5, 'tomato', 20)),
    ],
  },
];

export const SLACK_PRESETS: readonly SlackPreset[] = SLACK_GROUPS.flatMap(group => group.themes);
const PRESETS_BY_ID = new Map(SLACK_PRESETS.map(theme => [theme.id, theme]));

// ── Stored ids ───────────────────────────────────────────────────────────

/** The stored form of every Slack theme starts with this. */
export const SLACK_SKIN_PREFIX = 'slack-';
export type SlackSkinId = `${typeof SLACK_SKIN_PREFIX}${string}`;

/** A Slack theme in use: one of the 28, or a Surprise me result. */
export interface SlackTheme {
  /** The stored id (skin_light / skin_dark). */
  skinId: SlackSkinId;
  /** The preset, or null for a Surprise me result. */
  preset: SlackPreset | null;
  recipe: SlackRecipe | SlackFixed;
}

const SURPRISE = /^slack-surprise-([a-z]+)-(\d+)-([a-z]+)-([a-z]+)-([a-z]+)$/;
const isFamily = (value: string): value is SlackFamily => (SLACK_FAMILIES as readonly string[]).includes(value);

export function presetSkinId(theme: SlackPreset): SlackSkinId {
  return `${SLACK_SKIN_PREFIX}${theme.id}`;
}

export function surpriseSkinId(recipe: SlackRecipe): SlackSkinId {
  const { navigation, step, accent, presence, badge } = recipe;
  const parts: string[] = ['surprise', navigation, String(step), accent, presence, badge];
  return `${SLACK_SKIN_PREFIX}${parts.join('-')}`;
}

/** The Slack theme a stored skin id names, or null. */
export function readSlackTheme(skinId: unknown): SlackTheme | null {
  if (typeof skinId !== 'string' || !skinId.startsWith(SLACK_SKIN_PREFIX)) return null;
  const known = PRESETS_BY_ID.get(skinId.slice(SLACK_SKIN_PREFIX.length));
  if (known) return { skinId: presetSkinId(known), preset: known, recipe: known.recipe };
  const parsed = SURPRISE.exec(skinId);
  if (!parsed) return null;
  const [, navigation, stepText, accent, presence, badge] = parsed as unknown as [string, string, string, string, string, string];
  const step = SLACK_NAVIGATION_STEPS.find(value => String(value) === stepText);
  if (step === undefined || ![navigation, accent, presence, badge].every(isFamily)) return null;
  const recipe = { navigation, step, accent, presence, badge } as SlackRecipe;
  return { skinId: surpriseSkinId(recipe), preset: null, recipe };
}

/** Slack turns the window gradient off when one of these is picked. */
export function isVisionAssistive(theme: SlackTheme): boolean {
  return isFixed(theme.recipe);
}

function isFixed(recipe: SlackRecipe | SlackFixed): recipe is SlackFixed {
  return 'window' in recipe;
}

// ── Surprise me ──────────────────────────────────────────────────────────

/**
 * Slack's Surprise me: a new combination each time, not a pick from a list.
 * The navigation family and step, the accent, the presence and the badge
 * family are drawn independently. The mode and the window gradient stay as
 * they are, and a dark navigation colour always inverts the whole window
 * (never the top bar alone).
 */
export function slackSurprise(rng: () => number): SlackTheme {
  const pick = <T,>(list: readonly T[]): T => list[Math.min(list.length - 1, Math.floor(rng() * list.length))]!;
  const recipe: SlackRecipe = {
    navigation: pick(SLACK_FAMILIES), step: pick(SLACK_NAVIGATION_STEPS),
    accent: pick(SLACK_FAMILIES), presence: pick(SLACK_FAMILIES), badge: pick(SLACK_FAMILIES),
  };
  return { skinId: surpriseSkinId(recipe), preset: null, recipe };
}

// ── The window's colours ─────────────────────────────────────────────────

export type SlackScopeName = 'light' | 'inverted' | 'dark';

/** The roles one scope paints. */
export interface SlackScope {
  /** The sidebar's surface over the window background, and its filter field,
   *  as measured. `slackRail` replaces it with a scrim. */
  surface: SlackColor;
  /** Team name, unread rows, search text, rail icons and labels. */
  text: SlackColor;
  /** Row text and section headings. */
  rowText: SlackColor;
  /** Muted labels next to a name. */
  mutedText: SlackColor;
  hover: SlackColor;
  line: SlackColor;
  /** The search field, the active rail item and round buttons. */
  field: SlackColor;
  /** The layer blended over the search field. */
  fieldLayer: SlackColor;
  active: SlackColor;
  activeText: SlackColor;
  presence: SlackColor;
  badge: SlackColor;
  badgeText: SlackColor;
  focus: SlackColor;
}

export interface SlackWindow {
  mode: SlackPaletteMode;
  top: SlackScope;
  topScope: SlackScopeName;
  side: SlackScope;
  sideScope: SlackScopeName;
  /** The solid window colour (window gradient off). */
  solid: SlackColor;
  /** The two colours of the window gradient. */
  gradient: readonly [center: SlackColor, sweep: SlackColor];
  /** The underline of the open content tab. */
  underline: SlackColor;
  /** The badge on the content surface. */
  badge: SlackColor;
  badgeText: SlackColor;
}

const WHITE: SlackColor = [255, 255, 255, 1];
const withAlpha = ([r, g, b]: SlackColor, alpha: number): SlackColor => [r, g, b, alpha];

function recipeScope(recipe: SlackRecipe, scope: SlackScopeName): SlackScope {
  const mode: SlackPaletteMode = scope === 'dark' ? 'dark' : 'light';
  const of = (family: SlackFamily) => (step: SlackStep, alpha = 1) => slackColor(mode, family, step, alpha);
  const [N, A, P, B] = [of(recipe.navigation), of(recipe.accent), of(recipe.presence), of(recipe.badge)];
  const gray = of('gray');
  switch (scope) {
    case 'light': return {
      surface: withAlpha(WHITE, 0.9), text: N(100), rowText: N(100, 0.8), mutedText: N(100, 0.5),
      hover: N(80, 0.13), line: N(80, 0.13), field: N(100, 0.13), fieldLayer: N(100, 0.22),
      active: A(80), activeText: A(0), presence: P(50), badge: B(70), badgeText: B(0), focus: N(80),
    };
    case 'inverted': return {
      surface: N(0, 0.11), text: WHITE, rowText: N(5, 0.9), mutedText: N(0, 0.6),
      hover: N(0, 0.08), line: N(0, 0.22), field: N(0, 0.25), fieldLayer: N(70, 0.08),
      active: A(0), activeText: A(100), presence: P(50), badge: B(20), badgeText: B(100), focus: N(0),
    };
    case 'dark': return {
      surface: gray(0, 0.6), text: gray(100), rowText: N(90, 0.8), mutedText: N(90, 0.6),
      hover: N(100, 0.08), line: N(100, 0.22), field: N(100, 0.25), fieldLayer: N(100, 0.08),
      active: A(30), activeText: A(100), presence: P(60), badge: B(70), badgeText: B(0), focus: N(30),
    };
  }
}

function fixedScope(fixed: SlackFixed, scope: 'inverted' | 'dark'): SlackScope {
  const shared = {
    active: fixed.active, activeText: fixed.activeText, presence: fixed.presence, badge: fixed.badge, badgeText: fixed.badgeText,
  };
  const { 0: tint0, 5: tint5, 70: tint70 } = fixed.tint;
  if (scope === 'inverted') return {
    ...shared,
    surface: withAlpha(tint0, 0.11), text: WHITE, rowText: withAlpha(tint5, 0.9), mutedText: withAlpha(tint0, 0.6),
    hover: withAlpha(tint0, 0.08), line: withAlpha(tint0, 0.22), field: withAlpha(tint0, 0.25), fieldLayer: withAlpha(tint70, 0.08),
    focus: tint0,
  };
  return {
    ...shared,
    surface: slackColor('dark', 'gray', 0, 0.6), text: slackColor('dark', 'gray', 100),
    rowText: withAlpha(tint5, 0.8), mutedText: withAlpha(tint5, 0.6),
    hover: withAlpha(tint0, 0.08), line: withAlpha(tint0, 0.22), field: withAlpha(tint0, 0.25), fieldLayer: withAlpha(tint0, 0.08),
    focus: fixed.focusDark,
  };
}

const SWEEP_LIGHT: Record<0 | 5 | 10, SlackStep> = { 0: 10, 5: 20, 10: 30 };
const next = (step: 60 | 70 | 80, by: 10 | 20): SlackStep => (step + by) as SlackStep;

/** Every colour of a Slack theme's window in `mode`. */
export function slackWindow(theme: SlackTheme, mode: SlackPaletteMode): SlackWindow {
  const { recipe } = theme;
  if (isFixed(recipe)) {
    const scope = mode === 'dark' ? 'dark' : 'inverted';
    const colors = fixedScope(recipe, scope);
    return {
      mode, top: colors, topScope: scope, side: colors, sideScope: scope,
      solid: recipe.window[0], gradient: recipe.window,
      underline: mode === 'dark' ? recipe.tint[5] : recipe.tint[70], badge: recipe.badge, badgeText: recipe.badgeText,
    };
  }
  const { navigation, step, accent, badge, topOnly } = recipe;
  if (mode === 'dark') {
    const colors = recipeScope(recipe, 'dark');
    const center = slackColor('dark', navigation, 10);
    return {
      mode, top: colors, topScope: 'dark', side: colors, sideScope: 'dark',
      solid: center, gradient: [center, slackColor('dark', accent, 0)],
      underline: slackColor('dark', navigation, 90), badge: slackColor('dark', badge, 70), badgeText: slackColor('dark', badge, 0),
    };
  }
  const shared = {
    mode, underline: slackColor('light', navigation, 70), badge: slackColor('light', badge, 70), badgeText: slackColor('light', badge, 0),
  };
  const light = recipeScope(recipe, 'light');
  if (step === 0 || step === 5 || step === 10) {
    const center = slackColor('light', navigation, step);
    return {
      ...shared, top: light, topScope: 'light', side: light, sideScope: 'light',
      solid: center, gradient: [center, slackColor('light', accent, SWEEP_LIGHT[step])],
    };
  }
  const inverted = recipeScope(recipe, 'inverted');
  const sweep = slackColor('light', accent, next(step, 20));
  if (topOnly) {
    const center = slackColor('light', navigation, step);
    return { ...shared, top: inverted, topScope: 'inverted', side: light, sideScope: 'light', solid: center, gradient: [center, sweep] };
  }
  return {
    ...shared, top: inverted, topScope: 'inverted', side: inverted, sideScope: 'inverted',
    solid: slackColor('light', navigation, next(step, 20)), gradient: [slackColor('light', navigation, next(step, 10)), sweep],
  };
}

// ── The rail (the one departure from Slack) ──────────────────────────────

type ModeScrims = readonly [light: RailScrim, dark: RailScrim];
/**
 * The scrim each of the 28 themes starts with, in light and in dark mode.
 * Picked by eye, one by one, from all three painted on the real window; not
 * derived from the colours.
 */
export const SLACK_RAIL_SCRIMS: Readonly<Record<string, ModeScrims>> = {
  aubergine: ['none', 'dark'],
  clementine: ['light', 'dark'],
  banana: ['light', 'dark'],
  jade: ['light', 'dark'],
  lagoon: ['dark', 'dark'],
  barbra: ['light', 'dark'],
  gray: ['light', 'light'],
  'mood-indigo': ['none', 'dark'],
  tritanopia: ['light', 'none'],
  'protanopia-and-deuteranopia': ['light', 'none'],
  'raspberry-beret': ['light', 'dark'],
  'big-business': ['none', 'none'],
  pog: ['light', 'dark'],
  'mint-chip': ['light', 'dark'],
  pbj: ['light', 'dark'],
  'chill-vibes': ['dark', 'dark'],
  'forest-floor': ['light', 'dark'],
  slackr: ['light', 'dark'],
  'sea-glass': ['light', 'dark'],
  'lemon-lime': ['light', 'dark'],
  'falling-leaves': ['dark', 'dark'],
  sunrise: ['light', 'dark'],
  'choco-mint': ['dark', 'dark'],
  cmyk: ['light', 'dark'],
  haberdashery: ['none', 'dark'],
  hoth: ['none', 'none'],
  ochin: ['light', 'dark'],
  'sweet-treat': ['light', 'dark'],
};

/** The painted surface of the rail (the sidebar) and the text on it. */
export interface SlackRail {
  /** `measured`: Slack's own surface. */
  scrim: RailScrim | 'measured';
  /** What fills the rail; null for no fill. */
  color: SlackColor | null;
  /** The measured scope whose colours are read on it. */
  scope: SlackScopeName;
  side: SlackScope;
}

/** What decides the rail besides the theme and the mode. */
export interface SlackRailOptions {
  gradientOn: boolean;
  /** The user's scrim (Surprise me results only); null for the default. */
  scrim?: RailScrim | null;
  /** The system forces a solid window: Slack's measured surface, no scrim. */
  forcedSolid?: boolean;
}

type RailPair = (side: SlackScope, rail: SlackColor) => [ratio: number, min: number];
const TEXT_PAIR: RailPair = (side, rail) => [colorContrast(side.text, rail), 4.5];
const ROW_PAIR: RailPair = (side, rail) => [colorContrast(side.rowText, rail), 4.5];
/** Always readable on a scrim: the main text and the row text. */
const NEEDED_PAIRS: readonly RailPair[] = [TEXT_PAIR, ROW_PAIR];
/** What is read on the rail, each with its AA minimum. */
const RAIL_PAIRS: readonly RailPair[] = [
  ...NEEDED_PAIRS,
  (side, rail) => [colorContrast(side.text, slackOver(side.field, rail)), 4.5],
  (side, rail) => [colorContrast(side.rowText, slackOver(side.hover, rail)), 4.5],
  (side, rail) => [colorContrast(side.mutedText, rail), 4.5],
  (side, rail) => [colorContrast(side.focus, rail), 3],
];

/** WCAG contrast of `top` (translucent or not) over the opaque `under`. */
function colorContrast(top: SlackColor, under: SlackColor): number {
  return contrast(rgb01(slackOver(top, under)), rgb01(under));
}

const paintColor = ({ rgb: [r, g, b], alpha }: Paint): SlackColor => [r * 255, g * 255, b * 255, alpha];
const toneOf = (scope: SlackScopeName): RailText => (scope === 'light' ? 'dark' : 'light');

/** The scope Slack measures with the other text tone on the same palette. In
 *  dark mode, and for the vision-assistive themes, there is only one. */
function otherScope({ recipe }: SlackTheme, { sideScope }: SlackWindow): SlackScopeName | null {
  if (isFixed(recipe) || sideScope === 'dark') return null;
  return sideScope === 'light' ? 'inverted' : 'light';
}

/**
 * One scrim (rail-scrim.ts) on a theme's window, or null when its text would
 * not be readable with it. The text colours stay as measured, so only the
 * scrim's strength can give way, over every colour of the window:
 *
 *   `full`   the main text and the row text have 4.5, and every pair that
 *            passes AA on Slack's own surface passes here too;
 *   if no strength reaches that, the main text and the row text have 4.5.
 *
 * The 28 defaults are all `full`; the rest is for the user's own picks. A
 * scrim that cannot get there with the theme's text gets Slack's other
 * measured text for the same palette: a light scrim on a mid-tone window
 * dark text, a dark one on a pale window light text.
 */
export function slackScrim(theme: SlackTheme, mode: SlackPaletteMode, gradientOn: boolean, scrim: RailScrim): (SlackRail & { full: boolean }) | null {
  const window = slackWindow(theme, mode);
  const { side, sideScope } = window;
  const under = gradientOn ? window.gradient : [window.solid];
  const needed = under.flatMap(base => NEEDED_PAIRS.map(pair => ({ pair, base })));
  const every = under.flatMap(base => RAIL_PAIRS.map(pair => ({ pair, base })))
    .filter(({ pair, base }) => { const [ratio, min] = pair(side, slackOver(side.surface, base)); return ratio >= min; })
    .concat(needed);
  const { recipe } = theme;
  const navigation = srgbToOklch(rgb01(isFixed(recipe) ? recipe.window[0] : slackColor('light', recipe.navigation, recipe.step)));
  const other = otherScope(theme, window);
  const scopes: [SlackScopeName, SlackScope][] = [[sideScope, side]];
  if (other) scopes.push([other, recipeScope(recipe as SlackRecipe, other)]);
  for (const [scope, colors] of scopes) {
    for (const full of [true, false]) {
      const reads = (color: SlackColor | null) => (full ? every : needed).every(({ pair, base }) => {
        const [ratio, min] = pair(colors, color ? slackOver(color, base) : base);
        return ratio >= min;
      });
      if (scrim === 'none') {
        if (reads(null)) return { scrim, color: null, scope, side: colors, full };
        continue;
      }
      const fill = fitScrim(scrim, toneOf(scope), navigation, paint => reads(paintColor(paint)));
      if (fill) return { scrim, color: paintColor(fill), scope, side: colors, full };
    }
  }
  return null;
}

/**
 * The scrim a theme starts with. For the 28 it is the table's; for a Surprise
 * me result it follows the same taste: light glass on a pale navigation
 * colour, nothing on a deep window where every text already has AA, and dark
 * glass on the others.
 */
export function slackDefaultScrim(theme: SlackTheme, mode: SlackPaletteMode, gradientOn = true): RailScrim {
  if (theme.preset) return SLACK_RAIL_SCRIMS[theme.preset.id]![mode === 'dark' ? 1 : 0];
  const { side, sideScope, gradient, solid } = slackWindow(theme, mode);
  if (sideScope === 'light') return 'light';
  const crisp = (gradientOn ? gradient : [solid]).every(base => RAIL_PAIRS.every(pair => { const [ratio, min] = pair(side, base); return ratio >= min; }));
  return crisp ? 'none' : 'dark';
}

/** The scrims that keep a theme's text readable, for the user to pick from. */
export function slackScrimChoices(theme: SlackTheme, mode: SlackPaletteMode, gradientOn: boolean): RailScrim[] {
  return RAIL_SCRIMS.filter(scrim => slackScrim(theme, mode, gradientOn, scrim));
}

/**
 * The rail. Over the window gradient it has a scrim, an owner-approved
 * departure from Slack and the only one: the theme's default, or the user's
 * pick for a Surprise me result. Without the gradient the 28 themes have
 * Slack's measured surface over the solid window; so has a Surprise me
 * result when the system forces the solid window, while one whose gradient
 * the user turned off keeps its scrim.
 */
export function slackRail(theme: SlackTheme, mode: SlackPaletteMode, { gradientOn, scrim = null, forcedSolid = false }: SlackRailOptions): SlackRail {
  const { side, sideScope } = slackWindow(theme, mode);
  const painted = !forcedSolid && (gradientOn || !theme.preset);
  const rail = painted
    ? (scrim && slackScrim(theme, mode, gradientOn, scrim)) || slackScrim(theme, mode, gradientOn, slackDefaultScrim(theme, mode, gradientOn))
    : null;
  return rail ?? { scrim: 'measured', color: side.surface, scope: sideScope, side };
}

/**
 * One opaque colour for the rail, for the ring that cuts a presence dot out
 * of its avatar. Under dark text it is Slack's near-white, so the dot keeps
 * the contrast it was measured with. Under light text it follows the rail,
 * which on the window's left side is about halfway between the gradient's two
 * colours. A few Surprise me results have a dot about as bright as that;
 * there it is the gradient colour the dot stands out from more.
 */
export function railSolid({ solid, gradient, side: own }: SlackWindow, { scope, color, side, scrim }: SlackRail, gradientOn: boolean): SlackColor {
  if (scope === 'light') return slackOver(scrim === 'measured' ? own.surface : side.surface, solid);
  const over = (under: SlackColor) => (color ? slackOver(color, under) : under);
  if (!gradientOn) return over(solid);
  const [center, sweep] = gradient;
  const dot = (under: SlackColor) => colorContrast(side.presence, over(under));
  const halfway = slackOver(withAlpha(center, 0.5), sweep);
  if (dot(halfway) >= Math.min(dot(solid), dot(center), dot(sweep))) return over(halfway);
  return over(dot(center) >= dot(sweep) ? center : sweep);
}

/** The rail's surface as CSS: the measured colour as it is, a scrim the way
 *  the custom theme writes it. */
function railCss({ scrim, color }: SlackRail): string {
  if (!color) return 'transparent';
  return scrim === 'measured' ? slackCss(color) : cssPaint({ rgb: rgb01(color), alpha: color[3] });
}

// ── CSS ──────────────────────────────────────────────────────────────────

/** A colour as CSS, unrounded: `rgb(74 21 75)`, `rgb(249 237 255 / 0.11)`. */
export function slackCss([r, g, b, alpha]: SlackColor): string {
  return alpha >= 1 ? `rgb(${r} ${g} ${b})` : `rgb(${r} ${g} ${b} / ${alpha})`;
}

/** Slack's window gradient: a glow from the centre over a four-part sweep. */
export function slackGradientCss([center, sweep]: SlackWindow['gradient']): string {
  const [c, s] = [slackCss(center), slackCss(sweep)];
  return `radial-gradient(circle, ${c} 20%, rgba(0, 0, 0, 0) 80%), conic-gradient(from 45deg, ${s} 0%, ${c} 25%, ${s} 50%, ${c} 75%, ${s} 100%)`;
}

/** A theme's round swatch in the picker. */
export function slackSwatchCss([from, to]: Swatch): string {
  return `linear-gradient(135deg, ${slackCss(from)} 20%, ${slackCss(to)} 80%)`;
}

/** The colour a translucent `top` shows over an opaque `under`. */
export function slackOver(top: SlackColor, under: SlackColor): SlackColor {
  const mix = (i: 0 | 1 | 2) => Math.round(top[i] * top[3] + under[i] * (1 - top[3]));
  return [mix(0), mix(1), mix(2), 1];
}

/** Slack's dark text on a light fill, as its vision-assistive themes have it. */
const DARK_TEXT = slackHex('0c0f0f');

/**
 * Small text on one of Slack's fills. The fill stays Slack's and so does the
 * text, unless that pair has less than 4.5:1 (a cream name on the dark gold
 * of Banana's selection is 3.7): then it is the first of white, Slack's dark
 * text and black that has it.
 */
export function readableOn(text: SlackColor, fill: SlackColor): SlackColor {
  return [text, WHITE, DARK_TEXT].find(tone => colorContrast(tone, fill) >= 4.5) ?? slackHex('000000');
}

/** The four colours a Surprise me result shows next to its name. */
export function slackThemeColors(theme: SlackTheme, mode: SlackPaletteMode): SlackColor[] {
  const window = slackWindow(theme, mode);
  return [window.solid, window.side.active, window.side.presence, window.side.badge];
}

/**
 * The content surface. It is the same for every Slack theme, so these are
 * constants per mode, by Gian token. Where Gian has a token Slack has no
 * match for, the closest measured Slack colour stands in.
 */
const CONTENT: Record<SlackPaletteMode, Partial<Record<TokenKey, SlackColor>>> = {
  light: {
    'bg.app': slackHex('f8f8f8'), 'surface.base': WHITE, 'surface.raised': WHITE, 'surface.sunken': slackHex('f8f8f8'), 'surface.overlay': WHITE,
    'fill.subtle': slackHex('f8f8f8'), 'fill.strong': slackHex('eaeaea'),
    'line.hairline': slackHex('5e5d60', 0.13), 'line.inset': slackHex('5e5d60', 0.13), 'line.border': slackHex('5e5d60', 0.45), 'line.control': slackHex('7c7a7f'),
    'text.primary': slackHex('1d1c1d'), 'text.secondary': slackHex('454447'), 'text.tertiary': slackHex('5e5d60'), 'text.disabled': slackHex('7c7a7f'), 'text.inverse': WHITE,
    'accent.base': slackHex('1264a3'), 'accent.hover': slackHex('0b4c8c'), 'accent.fg': WHITE, 'accent.soft': slackHex('36c5f0', 0.13), 'accent.text': slackHex('1264a3'),
    'focus.ring': slackHex('1264a3'), 'focus.halo': slackHex('0e9dd3', 0.2), 'link.fg': slackHex('1264a3'), 'selection.bg': slackHex('0e9dd3', 0.2),
    'mention.rowBg': slackHex('ffc600', 0.18), 'mention.bar': slackHex('f1b900'), 'mention.pillBg': slackHex('36c5f0', 0.13), 'mention.pillFg': slackHex('1264a3'),
    'badge.bg': slackHex('e01e5a'), 'badge.fg': WHITE,
    'success.fg': slackHex('007a5a'), 'success.soft': slackHex('4cc894', 0.25),
    'warning.fg': slackHex('6b5000'), 'warning.fill': slackHex('f1b900'), 'warning.soft': slackHex('ffc600', 0.18), 'warning.onFill': slackHex('1d1c1d'),
    'danger.fg': slackHex('c01343'), 'danger.soft': slackHex('ff81aa', 0.13), 'danger.onFill': WHITE,
    'info.fg': slackHex('1264a3'), 'info.soft': slackHex('36c5f0', 0.13),
    'code.bg': slackHex('f8f8f8'), 'code.fg': slackHex('1d1c1d'),
    'message.hover': slackHex('f8f8f8'), 'list.hover': slackHex('1d1c1d', 0.06), 'list.active': slackHex('36c5f0', 0.13),
    'scrollbar.thumb': slackHex('1d1c1d', 0.25), 'scrollbar.thumbHover': slackHex('7c7a7f'), scrim: slackHex('1d1c1d', 0.7),
  },
  dark: {
    ...Object.fromEntries(darkCanvasEntries().map(([key, [hex, alpha]]) => [key, slackHex(hex, alpha)])),
    'accent.base': slackHex('0a77a7'), 'accent.hover': slackHex('036696'), 'accent.fg': WHITE, 'accent.soft': slackHex('036696', 0.25), 'accent.text': slackHex('2ba5ce'),
    'focus.ring': slackHex('2ba5ce'), 'focus.halo': slackHex('307ec0', 0.2), 'link.fg': slackHex('2ba5ce'), 'selection.bg': slackHex('307ec0', 0.2),
    'mention.rowBg': slackHex('a07300', 0.18), 'mention.bar': slackHex('7e5800'), 'mention.pillBg': slackHex('036696', 0.25), 'mention.pillFg': slackHex('2ba5ce'),
    'badge.bg': slackHex('d3305d'), 'badge.fg': WHITE,
    'success.fg': slackHex('3daa7c'), 'success.soft': slackHex('106f4d', 0.33),
    'warning.fg': slackHex('dea700'), 'warning.fill': slackHex('7e5800'), 'warning.soft': slackHex('a07300', 0.18), 'warning.onFill': WHITE,
    'danger.fg': slackHex('de678a'), 'danger.soft': slackHex('b41541', 0.25), 'danger.onFill': slackHex('000000'),
    'info.fg': slackHex('2ba5ce'), 'info.soft': slackHex('036696', 0.25),
    'list.active': slackHex('036696', 0.25),
  },
};

/** Gian's own soft shadows in light mode. */
const SHADOWS: Record<SlackPaletteMode, Record<'shadow.sm' | 'shadow.md' | 'shadow.lg', string>> = {
  light: {
    'shadow.sm': '0 1px 2px rgb(0 0 0 / 0.06), 0 0 0 1px rgb(0 0 0 / 0.04)',
    'shadow.md': '0 4px 14px -4px rgb(0 0 0 / 0.14), 0 0 0 1px rgb(0 0 0 / 0.05)',
    'shadow.lg': '0 0 0 1px rgb(0 0 0 / 0.06), 0 24px 56px -12px rgb(0 0 0 / 0.28)',
  },
  dark: DARK_SHADOWS,
};

/** Content values Gian has no token for; styles/skins/slack.css reads them. */
const CONTENT_EXTRAS: Record<SlackPaletteMode, readonly (readonly [string, SlackColor])[]> = {
  light: [
    ['--slk-button', slackHex('007a5a')], ['--slk-button-hover', slackHex('0e674d')], ['--slk-button-text', WHITE],
    ['--composer', WHITE], ['--composer-line', slackHex('5e5d60', 0.13)],
  ],
  dark: [
    ['--slk-button', slackHex('177e56')], ['--slk-button-hover', slackHex('106f4d')], ['--slk-button-text', WHITE],
  ],
};

/** A status word on that status's own tint, where Slack's two colours leave
 *  less than 4.5:1 (its green on its green is 4.2). The tint stays Slack's;
 *  the word goes towards the text colour until it reads on every surface, at
 *  rest, under the pointer and selected. */
const STATUS_WORDS = [
  ['--ok-word', 'success.fg', 'success.soft'], ['--danger-word', 'danger.fg', 'danger.soft'],
  ['--info-word', 'info.fg', 'info.soft'], ['--accent-word', 'accent.text', 'accent.soft'],
] as const satisfies readonly (readonly [string, TokenKey, TokenKey])[];

export function slackStatusWord(mode: SlackPaletteMode, word: TokenKey, tint: TokenKey): SlackColor {
  const at = (key: TokenKey) => CONTENT[mode][key]!;
  const [canvas, card] = [at('surface.base'), at('surface.raised')];
  const grounds = [canvas, card, slackOver(at('list.hover'), canvas), slackOver(at('list.hover'), card), slackOver(at('list.active'), canvas)]
    .map(ground => slackOver(at(tint), ground));
  for (let part = 0; part <= 1; part += 0.02) {
    const [r, g, b] = mixOklab(rgb01(at(word)), rgb01(at('text.primary')), part);
    const color: SlackColor = [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255), 1];
    if (grounds.every(ground => colorContrast(color, ground) >= 4.5)) return color;
  }
  return at('text.primary');
}

/** The content tokens as plain colours (the contrast report reads them). */
export function slackContentTokens(mode: SlackPaletteMode): Partial<Record<TokenKey, SlackColor>> {
  return CONTENT[mode];
}

const rgb01 = ([r, g, b]: SlackColor): Rgb => [r / 255, g / 255, b / 255];
/** Content colours are written as the same colour in oklch(): near-neutral
 *  colours keep their hue in color-mix() that way (see build-skins.mjs). */
const contentCss = (color: SlackColor) => cssExactOklch(rgb01(color), color[3]);

/** Every custom property a Slack theme sets on body, in a stable order. */
export function slackThemeVars(theme: SlackTheme, mode: SlackPaletteMode, gradientOn: boolean, rail = slackRail(theme, mode, { gradientOn })): [string, string][] {
  const window = slackWindow(theme, mode);
  const { top } = window;
  const { side } = rail;
  const content = CONTENT[mode];
  const chrome: Partial<Record<TokenKey, string>> = {
    'sidebar.bg': slackCss(window.solid), 'sidebar.fallback': slackCss(window.solid),
    'sidebar.fg': slackCss(side.text), 'sidebar.muted': slackCss(side.rowText), 'sidebar.hover': slackCss(side.hover),
    'sidebar.active': slackCss(side.active), 'sidebar.activeFg': slackCss(readableOn(side.activeText, side.active)), 'sidebar.focus': slackCss(side.focus),
    'sidebar.badgeBg': slackCss(side.badge), 'sidebar.badgeFg': slackCss(side.badgeText),
    ...SHADOWS[mode],
  };
  const value = (key: TokenKey): string => chrome[key] ?? contentCss(content[key]!);
  const vars: [string, string][] = TOKEN_KEYS.map(key => [TOKEN_CSS_VARS[key], value(key)]);
  const accent = srgbToOklch(rgb01(content['accent.base']!));
  vars.push(['--accent-h', String(Number(accent.h.toFixed(1)))], ['--accent-c', String(Number(accent.c.toFixed(3)))]);
  for (const [cssVar, key] of CONTENT_COPIES) vars.push([cssVar, value(key)]);
  vars.push(
    ['--wg-base', slackCss(window.solid)],
    ['--wg-image', gradientOn ? slackGradientCss(window.gradient) : 'none'],
    ['--wg-side', railCss(rail)],
    ['--wg-top-fg', slackCss(top.text)],
    ['--wg-top-muted', slackCss(top.rowText)],
    ['--slk-top-hover', slackCss(top.hover)],
    ['--slk-top-field', slackCss(top.field)],
    ['--slk-top-field-layer', slackCss(top.fieldLayer)],
    ['--slk-top-focus', slackCss(top.focus)],
    ['--slk-top-badge', slackCss(top.badge)],
    ['--slk-top-badge-text', slackCss(top.badgeText)],
    ['--slk-side-muted', slackCss(side.mutedText)],
    ['--slk-side-line', slackCss(side.line)],
    ['--slk-side-field', slackCss(side.field)],
    ['--slk-side-solid', slackCss(railSolid(window, rail, gradientOn))],
    ['--slk-presence', slackCss(side.presence)],
    ['--slk-underline', slackCss(window.underline)],
    ['--slk-badge', slackCss(window.badge)],
    ['--slk-badge-text', slackCss(readableOn(window.badgeText, window.badge))],
  );
  // Light text on the rail in light mode: Gian's dark amber count would vanish
  // there (styles/bots-v08.css).
  if (rail.scope === 'inverted') vars.push(['--sb-needs', slackCss(side.text)]);
  for (const [cssVar, color] of CONTENT_EXTRAS[mode]) vars.push([cssVar, contentCss(color)]);
  for (const [cssVar, word, tint] of STATUS_WORDS) vars.push([cssVar, contentCss(slackStatusWord(mode, word, tint))]);
  return vars;
}
