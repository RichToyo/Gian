/**
 * The content in dark mode (v0.8.4): one soft charcoal with its text tones
 * and lines, the same in every theme, without a tint. A theme colours the
 * window, the rail, the sidebar and the accents. The values are Slack's,
 * read from its dark mode.
 *
 * The one source for the Slack themes (slack-themes.ts) and the custom theme
 * (custom.ts). The dark skins in styles/skins/skins.json and the dark block
 * of styles/tokens.css carry the same values; test/dark-canvas.test.ts keeps
 * all of them equal.
 */

import type { TokenKey } from './gate.js';

type Tone = readonly [hex: string, alpha?: number];

const CHARCOAL = '1a1d21';
/** Cards, menus, the composer: one step up. */
const RAISED = '212428';
/** Chips, neutral buttons, counts: Slack's 6 % of the text colour, opaque, so
 *  they show on a card too (one level darker, for red text on its tint there);
 *  and the next step, dark enough for quiet text. */
const FILL = '26292d';
const FILL_STRONG = '303336';
/** A track, a well: one step below the canvas, as in every dark skin. */
const SUNKEN = '15171a';
const LINE = '797c81';
const WHITE = 'f8f8f8';

export const DARK_CANVAS = {
  'bg.app': [CHARCOAL], 'surface.base': [CHARCOAL], 'surface.raised': [RAISED], 'surface.sunken': [SUNKEN], 'surface.overlay': [RAISED],
  'fill.subtle': [FILL], 'fill.strong': [FILL_STRONG],
  'line.hairline': [LINE, 0.3], 'line.inset': [LINE, 0.3], 'line.border': [LINE, 0.5], 'line.control': [LINE],
  'text.primary': [WHITE], 'text.secondary': ['b9babd'], 'text.tertiary': ['9a9b9e'], 'text.disabled': [LINE], 'text.inverse': [CHARCOAL],
  'code.bg': [CHARCOAL], 'code.fg': [WHITE],
  'message.hover': [WHITE, 0.06], 'list.hover': [WHITE, 0.06],
  'scrollbar.thumb': [WHITE, 0.25], 'scrollbar.thumbHover': [LINE],
  scrim: ['101214', 0.6],
} as const satisfies Partial<Record<TokenKey, Tone>>;

export const DARK_SHADOWS = {
  'shadow.sm': '0 1px 2px rgb(0 0 0 / 0.4), 0 0 0 1px rgb(255 255 255 / 0.05)',
  'shadow.md': '0 0 0 1px rgb(232 232 232 / 0.13), 0 6px 18px -6px rgb(0 0 0 / 0.55)',
  'shadow.lg': '0 0 0 1px rgb(232 232 232 / 0.13), 0 18px 48px rgb(0 0 0 / 0.35)',
} as const satisfies Partial<Record<TokenKey, string>>;

export const darkCanvasEntries = () => Object.entries(DARK_CANVAS) as [keyof typeof DARK_CANVAS, Tone][];

/** The canvas as skin tokens: `#rrggbb`, or `#rrggbbaa` when see-through. */
export const DARK_CANVAS_TOKENS = {
  ...Object.fromEntries(darkCanvasEntries().map(([key, [hex, alpha = 1]]) =>
    [key, `#${hex}${alpha < 1 ? Math.round(alpha * 255).toString(16).padStart(2, '0') : ''}`])),
  ...DARK_SHADOWS,
} as Record<keyof typeof DARK_CANVAS | keyof typeof DARK_SHADOWS, string>;
