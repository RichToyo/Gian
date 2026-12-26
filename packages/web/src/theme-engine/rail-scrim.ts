/**
 * The rail scrims (v0.8.4): the frosted overlay between the window and the
 * text on the rail (the sidebar). There are three, defined once, here, for
 * the Slack themes and for the custom theme:
 *
 *   none    no fill, the window shows as it is
 *   light   light frosted glass (near-white, a trace of the navigation hue)
 *   dark    soft dark frosted glass; the window's hue and gradient stay visible
 *
 * A scrim's tint has the hue of the navigation colour, and its strength
 * depends on the text on it: it starts where it looks right and moves
 * towards its limit only as far as the text needs (`fitScrim`). No text
 * colour is made up for a scrim: a Slack theme uses its measured ones, and
 * the custom theme's go through its contrast gate.
 *
 * What the user picks is stored per mode, with a saved theme or, for one that
 * isn't saved, in the settings key `rail_scrims` (app-theme.ts); a theme
 * without a pick shows its default.
 */

import { gamutMap, oklchToSrgb, type Oklch, type Paint } from './color.js';

export const RAIL_SCRIMS = ['none', 'light', 'dark'] as const;
export type RailScrim = (typeof RAIL_SCRIMS)[number];
/** The tone of the text on the rail. */
export type RailText = 'dark' | 'light';

/** OKLCH lightness, and the share of the navigation colour's chroma it
 *  keeps, up to a maximum. */
interface Tint { l: number; chroma: number; max: number }
/** Strength in percent: where it starts, and how far it may go. */
interface Strength { start: number; limit: number }
interface Glass { tint: Tint; under: Partial<Record<RailText, Strength>> }

/** The three scrims. A text tone that is missing is one the scrim cannot
 *  carry: dark glass always has light text. */
export const RAIL_SCRIM_GLASS: Readonly<Record<RailScrim, Glass | null>> = {
  none: null,
  light: {
    // The same frost as the custom theme's sidebar (backdrop.ts).
    tint: { l: 0.99, chroma: 0.1, max: 0.008 },
    under: {
      dark: { start: 44, limit: 90 },
      // Under light text it is a sheen: more white takes contrast away.
      light: { start: 16, limit: 5 },
    },
  },
  dark: {
    // Enough chroma that a red window stays red and a green one green.
    tint: { l: 0.16, chroma: 0.5, max: 0.05 },
    under: { light: { start: 30, limit: 75 } },
  },
};

/**
 * The fill of `scrim` under text of tone `text`, tinted by the navigation
 * colour: the first strength from its start towards its limit at which
 * `reads` holds. Null when none does, or when the scrim does not go with
 * that text.
 */
export function fitScrim(scrim: 'light' | 'dark', text: RailText, navigation: Oklch, reads: (fill: Paint) => boolean): Paint | null {
  const { tint, under: { [text]: strength } } = RAIL_SCRIM_GLASS[scrim]!;
  if (!strength) return null;
  const rgb = oklchToSrgb(gamutMap({ l: tint.l, c: Math.min(navigation.c * tint.chroma, tint.max), h: navigation.h }));
  const step = strength.limit > strength.start ? 1 : -1;
  for (let percent = strength.start; percent !== strength.limit + step; percent += step) {
    const fill: Paint = { rgb, alpha: percent / 100 };
    if (reads(fill)) return fill;
  }
  return null;
}

// ── The user's picks ─────────────────────────────────────────────────────

/** A theme's picks, per mode; a mode that is missing has the default. */
export type ModeScrims = Partial<Record<'light' | 'dark', RailScrim>>;
/** `rail_scrims`: `custom` or a Slack surprise id → its picks. */
export type RailScrimPicks = Record<string, ModeScrims>;

const isScrim = (value: unknown): value is RailScrim => (RAIL_SCRIMS as readonly unknown[]).includes(value);

/** One theme's stored picks; anything malformed is left out, so it paints the
 *  default. */
export function readScrims(value: unknown): ModeScrims {
  if (!value || typeof value !== 'object') return {};
  const { light, dark } = value as Record<string, unknown>;
  return { ...(isScrim(light) ? { light } : {}), ...(isScrim(dark) ? { dark } : {}) };
}
