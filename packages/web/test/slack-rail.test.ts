// THE RAIL SCRIMS OF THE SLACK THEMES (v0.8.4). Over the window gradient a
// Slack theme's rail (the sidebar) has one of three scrims, none, light or
// dark frosted glass (theme-engine/rail-scrim.ts), not Slack's flat surface.
// The owner asked for it; it is the only departure from the measured themes.
// test/slack-themes.test.ts still compares every measured value, the rail's
// own surface included (it is what paints with the gradient off). This file
// pins the exception itself: the 56 defaults, what else may differ from Slack
// (nothing), every contrast ratio that is lower than on Slack's surface, and
// that every scrim a Surprise me result offers is readable.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cssPaint } from '../src/theme-engine/backdrop.js';
import { contrast, srgbToOklch, type Rgb } from '../src/theme-engine/color.js';
import { RAIL_SCRIMS, type RailScrim } from '../src/theme-engine/rail-scrim.js';
import { slackColor, SLACK_FAMILIES, SLACK_STEPS, type SlackColor, type SlackPaletteMode } from '../src/theme-engine/slack-palette.js';
import {
  readSlackTheme, slackCss, slackDefaultScrim, SLACK_NAVIGATION_STEPS, slackOver, SLACK_PRESETS, slackRail, SLACK_RAIL_SCRIMS, slackScrim,
  slackScrimChoices, slackThemeVars, slackWindow, surpriseSkinId, type SlackRail, type SlackScope, type SlackTheme,
} from '../src/theme-engine/slack-themes.js';

const MODES = ['light', 'dark'] as const;
const theme = (id: string) => readSlackTheme(`slack-${id}`)!;
const unit = ([r, g, b]: SlackColor): Rgb => [r / 255, g / 255, b / 255];
const ratio = (fg: SlackColor, bg: SlackColor) => contrast(unit(slackOver(fg, bg)), unit(bg));
const all = SLACK_PRESETS.flatMap(entry => MODES.map(mode => [entry.id, mode] as const));
const railOn = (slack: SlackTheme, mode: SlackPaletteMode, scrim?: RailScrim) => slackRail(slack, mode, { gradientOn: true, scrim });
const varsOn = (slack: SlackTheme, mode: SlackPaletteMode) => new Map(slackThemeVars(slack, mode, true));
/** The colour of the presence dot's ring, as painted. */
function ringOf(slack: SlackTheme, mode: SlackPaletteMode, gradientOn: boolean, rail: SlackRail): SlackColor {
  const [r, g, b] = new Map(slackThemeVars(slack, mode, gradientOn, rail)).get('--slk-side-solid')!.match(/\d+/g)!.map(Number) as [number, number, number];
  return [r, g, b, 1];
}

/** Every pair on the rail with its AA minimum: the lowest ratio over the
 *  window colours in `under`. */
function railPairs(side: SlackScope, under: readonly SlackColor[], fill: SlackColor | null, ring: SlackColor): Record<string, [number, number]> {
  const surfaces = under.map(base => (fill ? slackOver(fill, base) : base));
  const lowest = (pair: (surface: SlackColor) => number) => Math.min(...surfaces.map(pair));
  return {
    text: [lowest(s => ratio(side.text, s)), 4.5],
    'chip and count': [lowest(s => ratio(side.text, slackOver(side.field, s))), 4.5],
    row: [lowest(s => ratio(side.rowText, s)), 4.5],
    'row, hover': [lowest(s => ratio(side.rowText, slackOver(side.hover, s))), 4.5],
    'muted text': [lowest(s => ratio(side.mutedText, s)), 4.5],
    'focus ring': [lowest(s => ratio(side.focus, s)), 3],
    'presence dot': [Math.min(...under.map(base => ratio(side.presence, slackOver(ring, base)))), 3],
  };
}
/** [on Slack's surface, on the painted rail, AA minimum] for each pair. */
function compared(slack: SlackTheme, mode: SlackPaletteMode): [string, number, number, number][] {
  const { side, gradient } = slackWindow(slack, mode);
  const rail = railOn(slack, mode);
  const before = railPairs(side, gradient, side.surface, side.surface);
  const after = railPairs(rail.side, gradient, rail.color, ringOf(slack, mode, true, rail));
  return Object.entries(before).map(([name, [was, min]]) => [name, was, after[name]![0], min]);
}
const surprise = (navigation: (typeof SLACK_FAMILIES)[number], step: (typeof SLACK_NAVIGATION_STEPS)[number], accent: (typeof SLACK_FAMILIES)[number]) =>
  readSlackTheme(surpriseSkinId({ navigation, step, accent, presence: 'jade', badge: 'rose' }))!;

describe('the 56 defaults', () => {
  it('are these, picked by eye for each theme and mode', () => {
    expect(SLACK_RAIL_SCRIMS).toEqual({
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
    });
    expect(Object.keys(SLACK_RAIL_SCRIMS)).toEqual(SLACK_PRESETS.map(entry => entry.id));
  });

  it('are what the rail paints, with the theme\'s own text', () => {
    for (const [id, mode] of all) {
      const slack = theme(id);
      const wanted = SLACK_RAIL_SCRIMS[id]![mode === 'light' ? 0 : 1];
      const rail = railOn(slack, mode);
      expect(rail.scrim, `${id} ${mode}`).toBe(wanted);
      expect(rail.color === null, `${id} ${mode}`).toBe(wanted === 'none');
      const { side, sideScope } = slackWindow(slack, mode);
      expect([rail.scope, rail.side], `${id} ${mode}`).toEqual([sideScope, side]);
      expect(varsOn(slack, mode).get('--wg-side')).toBe(rail.color ? cssPaint({ rgb: unit(rail.color), alpha: rail.color[3] }) : 'transparent');
    }
  });

  it('have these fills', () => {
    const list = Object.fromEntries(SLACK_PRESETS.map(entry => [entry.id, MODES.map(mode => varsOn(theme(entry.id), mode).get('--wg-side')).join('  |  ')]));
    expect(list).toMatchInlineSnapshot(`
      {
        "aubergine": "transparent  |  oklch(0.16 0.05 323.22 / 0.3)",
        "banana": "oklch(0.99 0.0077 98.92 / 0.44)  |  oklch(0.16 0.0332 98.92 / 0.42)",
        "barbra": "oklch(0.99 0.0054 355.46 / 0.44)  |  oklch(0.16 0.0361 355.47 / 0.55)",
        "big-business": "transparent  |  transparent",
        "chill-vibes": "oklch(0.16 0.0346 163.02 / 0.3)  |  oklch(0.16 0.0346 163.02 / 0.3)",
        "choco-mint": "oklch(0.16 0.0364 63.27 / 0.3)  |  oklch(0.16 0.0364 63.27 / 0.42)",
        "clementine": "oklch(0.99 0.0051 41.61 / 0.79)  |  oklch(0.16 0.0487 41.59 / 0.47)",
        "cmyk": "oklch(0.99 0.0072 217.73 / 0.44)  |  oklch(0.16 0.0287 217.76 / 0.36)",
        "falling-leaves": "oklch(0.16 0.0361 64.45 / 0.3)  |  oklch(0.16 0.0361 64.45 / 0.42)",
        "forest-floor": "oklch(0.99 0.008 128 / 0.75)  |  oklch(0.16 0.0418 128 / 0.3)",
        "gray": "oklch(0.99 0 none / 0.44)  |  oklch(0.99 0 none / 0.07)",
        "haberdashery": "transparent  |  oklch(0.16 0.0376 241.48 / 0.37)",
        "hoth": "transparent  |  transparent",
        "jade": "oklch(0.99 0.008 163.03 / 0.79)  |  oklch(0.16 0.0346 163.02 / 0.3)",
        "lagoon": "oklch(0.16 0.0357 238.37 / 0.3)  |  oklch(0.16 0.0357 238.37 / 0.37)",
        "lemon-lime": "oklch(0.99 0.008 85.13 / 0.84)  |  oklch(0.16 0.0328 85.12 / 0.43)",
        "mint-chip": "oklch(0.99 0.008 135.44 / 0.55)  |  oklch(0.16 0.0471 135.44 / 0.3)",
        "mood-indigo": "transparent  |  oklch(0.16 0.05 268.09 / 0.3)",
        "ochin": "oklch(0.99 0.0049 248.11 / 0.72)  |  oklch(0.16 0.0432 248.14 / 0.45)",
        "pbj": "oklch(0.99 0.0041 72.07 / 0.44)  |  oklch(0.16 0.0205 72.07 / 0.39)",
        "pog": "oklch(0.99 0.0045 349.45 / 0.44)  |  oklch(0.16 0.0226 349.45 / 0.31)",
        "protanopia-and-deuteranopia": "oklch(0.99 0.008 322.46 / 0.16)  |  transparent",
        "raspberry-beret": "oklch(0.99 0.0057 315.9 / 0.44)  |  oklch(0.16 0.0283 315.9 / 0.3)",
        "sea-glass": "oklch(0.99 0.0068 198.32 / 0.44)  |  oklch(0.16 0.0272 198.32 / 0.3)",
        "slackr": "oklch(0.99 0.0054 355.46 / 0.44)  |  oklch(0.16 0.0361 355.47 / 0.55)",
        "sunrise": "oklch(0.99 0.0036 46.51 / 0.44)  |  oklch(0.16 0.0178 46.51 / 0.45)",
        "sweet-treat": "oklch(0.99 0.0046 19.68 / 0.44)  |  oklch(0.16 0.023 19.68 / 0.56)",
        "tritanopia": "oklch(0.99 0 none / 0.16)  |  transparent",
      }
    `);
  });

  it('dark is soft glass: over a dark window it stays below 60% and keeps most of the window\'s colour', () => {
    for (const [id, mode] of all) {
      const rail = railOn(theme(id), mode);
      if (rail.scrim !== 'dark') continue;
      const { gradient } = slackWindow(theme(id), mode);
      const chroma = (colors: readonly SlackColor[]) => colors.reduce((sum, color) => sum + srgbToOklch(unit(color)).c, 0);
      expect(rail.color![3], `${id} ${mode}`).toBeLessThan(0.6);
      expect(chroma(gradient.map(base => slackOver(rail.color!, base))) / chroma(gradient), `${id} ${mode}`).toBeGreaterThan(0.6);
      // The gradient still runs through it: its two ends stay apart as they are on the window.
      const [from, to] = gradient.map(base => slackOver(rail.color!, base)) as [SlackColor, SlackColor];
      expect(from, `${id} ${mode}`).not.toEqual(to);
    }
  });

  it('change nothing else: the fill and the ring that matches it are all that differ from the gradient-off window', () => {
    for (const [id, mode] of all) {
      const { side, sideScope } = slackWindow(theme(id), mode);
      const on = slackThemeVars(theme(id), mode, true);
      const off = new Map(slackThemeVars(theme(id), mode, false));
      const changed = on.filter(([name, value]) => off.get(name) !== value).map(([name]) => name);
      expect(changed.filter(name => !['--slk-side-solid', '--sb-needs'].includes(name)), `${id} ${mode}`).toEqual(['--wg-image', '--wg-side']);
      // The "Needs you" count: light on the light text's rails in light mode, and only over a scrim.
      expect(on.find(([name]) => name === '--sb-needs')?.[1], `${id} ${mode}`).toBe(sideScope === 'inverted' ? 'rgb(255 255 255)' : undefined);
      // Slack's own surface has the same light text on it.
      expect(off.get('--sb-needs'), `${id} ${mode} off`).toBe(sideScope === 'inverted' ? 'rgb(255 255 255)' : undefined);
      // Off, and when the system forces a solid window: Slack's own surface.
      const measured = { scrim: 'measured', color: side.surface, scope: sideScope, side };
      expect(slackRail(theme(id), mode, { gradientOn: false })).toEqual(measured);
      expect(slackRail(theme(id), mode, { gradientOn: false, forcedSolid: true })).toEqual(measured);
      expect(off.get('--wg-side')).toBe(slackCss(side.surface));
    }
  });
});

describe('text on the default rails', () => {
  it('no pair that passes AA on Slack\'s surface fails on the rail', () => {
    for (const [id, mode] of all) {
      for (const [name, was, now, min] of compared(theme(id), mode)) if (was >= min) expect(now, `${id} ${mode} ${name}`).toBeGreaterThanOrEqual(min);
    }
  });

  it('lists every ratio that is lower than on Slack\'s surface', () => {
    const list = Object.fromEntries(all.map(([id, mode]) => [`${id} ${mode}`, compared(theme(id), mode)
      .filter(([, was, now]) => now < was - 0.005).map(([name, was, now]) => `${name} ${was.toFixed(2)} > ${now.toFixed(2)}`).join(', ')])
      .filter(([, pairs]) => pairs));
    expect(list).toMatchInlineSnapshot(`
      {
        "aubergine dark": "text 16.57 > 15.35, chip and count 8.12 > 7.67, row 8.01 > 7.51, row, hover 6.90 > 6.42, muted text 5.07 > 4.80, focus ring 2.35 > 2.17",
        "banana dark": "text 13.64 > 12.02, chip and count 6.43 > 5.85, row 7.61 > 6.80, row, hover 6.25 > 5.64, muted text 4.96 > 4.57, focus ring 3.41 > 3.01",
        "banana light": "text 10.65 > 8.96, chip and count 8.51 > 7.21, row 5.93 > 5.26, row, hover 5.31 > 4.76, muted text 2.70 > 2.54, focus ring 4.97 > 4.17",
        "barbra dark": "text 16.27 > 15.95, row 7.31 > 7.15, row, hover 6.30 > 6.28, muted text 4.65 > 4.50, focus ring 2.57 > 2.52",
        "barbra light": "text 13.48 > 8.96, chip and count 10.33 > 7.00, row 8.33 > 6.02, row, hover 6.97 > 5.13, muted text 3.32 > 2.86, focus ring 7.59 > 5.05",
        "big-business dark": "text 16.59 > 14.67, chip and count 7.51 > 6.62, row 8.89 > 8.04, row, hover 7.46 > 6.62, muted text 5.53 > 5.19, focus ring 1.82 > 1.61, presence dot 4.39 > 4.33",
        "chill-vibes dark": "text 15.35 > 13.44, chip and count 7.24 > 6.45, row 7.86 > 6.99, row, hover 6.55 > 5.78, muted text 5.01 > 4.59, focus ring 2.64 > 2.31, presence dot 5.62 > 5.56",
        "choco-mint dark": "text 15.73 > 15.02, chip and count 7.67 > 7.39, row 7.21 > 6.94, row, hover 6.09 > 5.85, muted text 4.66 > 4.51, focus ring 1.97 > 1.88",
        "clementine dark": "text 14.83 > 13.74, chip and count 7.30 > 7.04, row 7.47 > 6.93, row, hover 6.31 > 5.91, muted text 4.79 > 4.51, focus ring 2.73 > 2.53",
        "clementine light": "text 9.89 > 8.07, chip and count 7.84 > 6.46, row 5.90 > 5.11, row, hover 5.17 > 4.53, muted text 2.72 > 2.56, focus ring 5.29 > 4.31",
        "cmyk dark": "text 15.20 > 13.51, chip and count 7.27 > 6.67, row 7.54 > 6.82, row, hover 6.35 > 5.75, muted text 4.87 > 4.51, focus ring 2.57 > 2.29",
        "cmyk light": "text 12.92 > 8.61, chip and count 10.16 > 6.85, row 7.14 > 5.47, row, hover 6.19 > 4.80, muted text 2.97 > 2.68, focus ring 7.70 > 5.13",
        "falling-leaves dark": "text 15.73 > 15.02, chip and count 7.67 > 7.39, row 7.21 > 6.94, row, hover 6.09 > 5.85, muted text 4.66 > 4.51, focus ring 1.97 > 1.88",
        "forest-floor dark": "text 15.04 > 12.87, chip and count 7.00 > 6.09, row 7.84 > 6.90, row, hover 6.52 > 5.65, muted text 5.03 > 4.57, focus ring 2.47 > 2.12, presence dot 7.33 > 7.32",
        "forest-floor light": "text 10.87 > 8.10, chip and count 8.65 > 6.55, row 6.17 > 5.05, row, hover 5.48 > 4.50, muted text 2.77 > 2.51, focus ring 6.17 > 4.60",
        "gray dark": "text 16.59 > 11.95, chip and count 7.51 > 5.59, row 8.89 > 6.76, row, hover 7.46 > 5.52, muted text 5.53 > 4.56, focus ring 1.82 > 1.31, presence dot 6.07 > 4.89",
        "gray light": "text 16.28 > 12.98, chip and count 12.51 > 10.07, row 8.72 > 7.52, row, hover 7.46 > 6.41, muted text 3.25 > 3.06, focus ring 12.36 > 9.86",
        "haberdashery dark": "text 15.20 > 13.63, chip and count 7.27 > 6.66, row 7.54 > 6.88, row, hover 6.35 > 5.74, muted text 4.87 > 4.50, focus ring 2.57 > 2.30",
        "hoth dark": "text 16.59 > 14.67, chip and count 7.51 > 6.62, row 8.89 > 8.04, row, hover 7.46 > 6.62, muted text 5.53 > 5.19, focus ring 1.82 > 1.61, presence dot 5.75 > 5.46",
        "hoth light": "text 16.48 > 12.49, chip and count 12.71 > 9.67, row 8.75 > 7.31, row, hover 7.46 > 6.28, muted text 3.25 > 3.05, focus ring 12.52 > 9.48",
        "jade dark": "text 15.35 > 13.44, chip and count 7.24 > 6.45, row 7.86 > 6.99, row, hover 6.55 > 5.78, muted text 5.01 > 4.59, focus ring 2.64 > 2.31, presence dot 5.62 > 5.45",
        "jade light": "text 10.09 > 8.27, chip and count 8.03 > 6.65, row 5.87 > 5.07, row, hover 5.11 > 4.50, muted text 2.70 > 2.53, focus ring 5.90 > 4.83",
        "lagoon dark": "text 15.20 > 13.63, chip and count 7.27 > 6.66, row 7.54 > 6.88, row, hover 6.35 > 5.74, muted text 4.87 > 4.50, focus ring 2.57 > 2.30",
        "lemon-lime dark": "text 13.64 > 12.14, chip and count 6.43 > 5.85, row 7.61 > 6.86, row, hover 6.25 > 5.64, muted text 4.96 > 4.57, focus ring 3.41 > 3.04",
        "lemon-lime light": "text 9.47 > 8.30, chip and count 7.59 > 6.71, row 5.49 > 5.04, row, hover 4.94 > 4.52, muted text 2.60 > 2.51, focus ring 4.42 > 3.87",
        "mint-chip dark": "text 15.36 > 13.31, chip and count 7.18 > 6.33, row 7.80 > 6.91, row, hover 6.52 > 5.70, muted text 4.98 > 4.57, focus ring 2.33 > 2.02",
        "mint-chip light": "text 11.47 > 8.02, chip and count 9.02 > 6.43, row 6.55 > 5.16, row, hover 5.70 > 4.53, muted text 2.87 > 2.58, focus ring 6.74 > 4.72",
        "mood-indigo dark": "text 16.35 > 15.20, chip and count 7.95 > 7.50, row 7.55 > 7.05, row, hover 6.41 > 6.04, muted text 4.77 > 4.54, focus ring 1.81 > 1.68",
        "ochin dark": "text 15.63 > 14.92, chip and count 7.56 > 7.34, row 7.22 > 6.97, row, hover 6.13 > 5.90, muted text 4.66 > 4.50, focus ring 2.23 > 2.13",
        "ochin light": "text 11.67 > 8.03, chip and count 9.18 > 6.47, row 6.65 > 5.16, row, hover 5.81 > 4.53, muted text 2.87 > 2.57, focus ring 7.22 > 4.97",
        "pbj dark": "text 15.73 > 14.85, chip and count 7.67 > 7.33, row 7.21 > 6.84, row, hover 6.09 > 5.80, muted text 4.66 > 4.50, focus ring 1.97 > 1.86",
        "pbj light": "text 12.69 > 8.70, chip and count 9.95 > 6.99, row 6.94 > 5.37, row, hover 6.05 > 4.68, muted text 2.91 > 2.59, focus ring 8.54 > 5.85",
        "pog dark": "text 16.01 > 14.41, chip and count 7.78 > 7.19, row 7.64 > 6.93, row, hover 6.49 > 5.93, muted text 4.85 > 4.52, focus ring 2.26 > 2.03, presence dot 7.80 > 7.48",
        "pog light": "text 14.65 > 10.75, chip and count 11.17 > 8.32, row 8.81 > 7.03, row, hover 7.50 > 6.03, muted text 3.37 > 3.09, focus ring 8.62 > 6.32",
        "protanopia-and-deuteranopia dark": "muted text 5.92 > 5.89",
        "protanopia-and-deuteranopia light": "text 14.88 > 12.45, chip and count 6.76 > 5.89, row 9.86 > 8.33, row, hover 7.98 > 6.73, muted text 5.93 > 5.27, focus ring 13.78 > 11.54, presence dot 4.58 > 3.89",
        "raspberry-beret dark": "text 16.57 > 15.43, chip and count 8.12 > 7.72, row 8.01 > 7.55, row, hover 6.90 > 6.45, muted text 5.07 > 4.81, focus ring 2.35 > 2.19",
        "raspberry-beret light": "text 15.30 > 10.22, chip and count 11.66 > 7.97, row 8.83 > 6.59, row, hover 7.55 > 5.68, muted text 3.35 > 2.94, focus ring 10.11 > 6.75",
        "sea-glass dark": "text 15.35 > 13.46, chip and count 7.16 > 6.42, row 7.95 > 7.08, row, hover 6.61 > 5.87, muted text 5.06 > 4.65, focus ring 2.24 > 1.96",
        "sea-glass light": "text 12.23 > 8.77, chip and count 9.60 > 6.99, row 6.83 > 5.51, row, hover 5.95 > 4.80, muted text 2.90 > 2.66, focus ring 7.54 > 5.41",
        "slackr dark": "text 16.27 > 15.95, row 7.31 > 7.15, row, hover 6.30 > 6.28, muted text 4.65 > 4.50, focus ring 2.57 > 2.52",
        "slackr light": "text 13.63 > 9.57, chip and count 10.41 > 7.31, row 8.49 > 6.96, row, hover 7.10 > 5.74, muted text 3.35 > 3.16, focus ring 7.68 > 5.39",
        "sunrise dark": "text 14.83 > 13.66, chip and count 7.30 > 6.87, row 7.47 > 6.87, row, hover 6.31 > 5.88, muted text 4.79 > 4.51, focus ring 2.73 > 2.51",
        "sunrise light": "text 10.82 > 8.05, chip and count 8.56 > 6.50, row 6.26 > 5.06, row, hover 5.50 > 4.52, muted text 2.80 > 2.53, focus ring 5.79 > 4.30",
        "sweet-treat dark": "text 15.73 > 15.63, row 7.13 > 7.04, row, hover 6.12 > 6.08, muted text 4.58 > 4.52, focus ring 2.30 > 2.29",
        "sweet-treat light": "text 12.23 > 8.76, chip and count 9.52 > 6.98, row 7.21 > 5.62, row, hover 6.16 > 4.84, muted text 3.04 > 2.69, focus ring 7.99 > 5.72",
        "tritanopia light": "text 14.74 > 12.38, chip and count 6.69 > 5.83, row 9.75 > 8.27, row, hover 7.91 > 6.64, muted text 5.91 > 5.24, focus ring 13.64 > 11.46, presence dot 4.54 > 3.83",
      }
    `);
  });
});

describe('Surprise me results', () => {
  /** The palette's own colours: a scrim never brings a text colour of its own. */
  const palette = new Set(MODES.flatMap(mode => SLACK_FAMILIES.flatMap(family => SLACK_STEPS.map(step => slackColor(mode, family, step).slice(0, 3).join())))
    .concat('255,255,255'));

  it('every scrim they offer keeps the main text and the row text at 4.5 or more, on every window, in both modes', () => {
    const missing: Record<string, number> = {};
    let combinations = 0;
    for (const navigation of SLACK_FAMILIES) for (const step of SLACK_NAVIGATION_STEPS) for (const accent of SLACK_FAMILIES) for (const mode of MODES) {
      const slack = surprise(navigation, step, accent);
      const window = slackWindow(slack, mode);
      for (const gradientOn of [true, false]) {
        const under = gradientOn ? window.gradient : [window.solid];
        const choices = slackScrimChoices(slack, mode, gradientOn);
        for (const scrim of RAIL_SCRIMS) {
          combinations += 1;
          const label = `${slack.skinId} ${mode} ${gradientOn ? 'gradient' : 'solid'} ${scrim}`;
          const rail = slackRail(slack, mode, { gradientOn, scrim });
          if (!choices.includes(scrim)) {
            // Not on offer; stored anyway (the theme's colours never change, the gradient can), the default paints.
            missing[`${mode} ${gradientOn ? 'gradient' : 'solid'} ${scrim}`] = (missing[`${mode} ${gradientOn ? 'gradient' : 'solid'} ${scrim}`] ?? 0) + 1;
            if (rail.scrim !== slackDefaultScrim(slack, mode, gradientOn)) throw new Error(`${label}: fell back to ${rail.scrim}`);
            continue;
          }
          const surfaces = under.map(base => (rail.color ? slackOver(rail.color, base) : base));
          const lowest = Math.min(...surfaces.flatMap(surface => [ratio(rail.side.text, surface), ratio(rail.side.rowText, surface)]));
          if (rail.scrim !== scrim || lowest < 4.5) throw new Error(`${label}: painted ${rail.scrim}, ${lowest.toFixed(2)}`);
          for (const color of [rail.side.text, rail.side.rowText, rail.side.mutedText]) if (!palette.has(color.slice(0, 3).join())) throw new Error(`${label}: ${color.join()} is not Slack's`);
        }
      }
    }
    expect(combinations).toBe(20 * 6 * 20 * 2 * 2 * 3);
    // What is left out of 2,400 windows each: no strength of the scrim, and neither measured text, reaches 4.5 there.
    expect(missing).toMatchInlineSnapshot(`
      {
        "dark gradient light": 240,
        "dark solid light": 240,
        "light gradient none": 707,
        "light solid none": 60,
      }
    `);
  }, 60_000);

  it('start with a scrim they offer, by the taste of the 56: light on pale navigation, none on a crisp deep window, else dark', () => {
    const counts: Record<string, number> = {};
    for (const navigation of SLACK_FAMILIES) for (const step of SLACK_NAVIGATION_STEPS) for (const accent of SLACK_FAMILIES) for (const mode of MODES) {
      const slack = surprise(navigation, step, accent);
      const start = slackDefaultScrim(slack, mode);
      const key = `${mode} ${step < 20 ? 'pale' : 'deep'} ${start}`;
      counts[key] = (counts[key] ?? 0) + 1;
      if (railOn(slack, mode).scrim !== start || slackScrim(slack, mode, true, start)?.scope !== slackWindow(slack, mode).sideScope) throw new Error(`${slack.skinId} ${mode} ${start}`);
      if (mode === 'light' && step < 20 && start !== 'light') throw new Error(`${slack.skinId}: ${start} on a pale window`);
      if (start === 'none') {
        const { side, gradient } = slackWindow(slack, mode);
        const { 'presence dot': _dot, ...pairs } = railPairs(side, gradient, null, side.surface);
        for (const [name, [now, min]] of Object.entries(pairs)) if (now < min) throw new Error(`${slack.skinId} ${mode} ${name} ${now}`);
      }
    }
    expect(counts).toMatchInlineSnapshot(`
      {
        "dark deep dark": 1200,
        "dark pale dark": 1200,
        "light deep dark": 1019,
        "light deep none": 181,
        "light pale light": 1200,
      }
    `);
  }, 30_000);

  it('a scrim against the window\'s own tone takes Slack\'s other measured text, and the top bar keeps its own', () => {
    const pale = theme('surprise-rose-10-jade-lagoon-tomato');
    const deep = theme('surprise-jade-60-lagoon-jade-rose');
    expect(railOn(pale, 'light', 'light').scope).toBe('light');
    expect(railOn(pale, 'light', 'dark').scope).toBe('inverted');
    expect(railOn(deep, 'light', 'dark').scope).toBe('inverted');
    expect(railOn(deep, 'light', 'light').scope).toBe('light');
    for (const scrim of RAIL_SCRIMS) expect(railOn(pale, 'dark', scrim).scope).toBe('dark');
    const own = varsOn(pale, 'light');
    const picked = new Map(slackThemeVars(pale, 'light', true, railOn(pale, 'light', 'dark')));
    expect(picked.get('--sb-fg')).toBe('rgb(255 255 255)');
    expect(own.get('--sb-fg')).toBe(slackCss(slackColor('light', 'rose', 100)));
    for (const name of [...own.keys()].filter(key => /^--(wg-(top|base|image)|slk-top)/.test(key))) expect(picked.get(name), name).toBe(own.get(name));
  });

  it('keep the scrim with the window gradient off, but not on a window the system keeps solid', () => {
    const slack = theme('surprise-rose-10-jade-lagoon-tomato');
    expect(slackRail(slack, 'light', { gradientOn: false }).scrim).toBe('light');
    expect(slackRail(slack, 'light', { gradientOn: false, scrim: 'dark' }).scrim).toBe('dark');
    expect(slackRail(slack, 'light', { gradientOn: false, scrim: 'dark', forcedSolid: true })).toMatchObject({ scrim: 'measured', color: slackWindow(slack, 'light').side.surface });
  });
});

describe('a scrim is a fill and nothing else', () => {
  it('the same one over a solid window as over the gradient, with no size, ring or hairline', () => {
    const css = (file: string) => readFileSync(`src/styles/${file}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const scrims = css('skins/rail-scrim.css');
    expect(scrims).toMatch(/\[data-window-gradient="off"\] \.ide-sidebar \{ --side-fill: var\(--wg-side\); \}/);
    expect(css('skins/backdrop.css')).toMatch(/\[data-window-gradient="on"\] \.ide-sidebar \{ --side-fill: var\(--wg-side\); \}/);
    expect(css('ide-shell.css')).toMatch(/background: var\(--side-fill, none\);/);
    expect(scrims).not.toMatch(/radius|padding|margin|[;\s]inset:|box-shadow|border/);
    expect(scrims).toMatch(/body\[data-skin\]\[data-rail-scrim\] \.ide-sidebar \.b8-seg-item:not\(\.is-selected\) \.b8-seg-n\.is-needs \{ color: var\(--sb-needs, var\(--warn-text\)\); \}/);
  });
});
