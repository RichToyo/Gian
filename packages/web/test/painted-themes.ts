// Every theme as the app paints it: the 12 skins, the 28 Slack themes, Surprise
// me and the custom theme, light and dark, with the window gradient on and off.
// For the suites that check contrast from the tokens (sidebar-ink.test.ts,
// status-ink.test.ts), so a new skin or theme is in both.
import { readFileSync } from 'node:fs';
import { composite, contrast, paint, toHex, type Rgb } from '../src/theme-engine/color.js';
import { deriveCustomTheme, STARTER_CUSTOM_THEME, type CustomTheme } from '../src/theme-engine/custom.js';
import { skinBackdrop, type CatalogData } from '../src/theme-engine/skin-backdrops.js';
import { SKIN_SIDEBAR_INK, type SidebarInk } from '../src/theme-engine/sidebar-ink.js';
import type { SlackColor } from '../src/theme-engine/slack-palette.js';
import { readableOn, readSlackTheme, SLACK_PRESETS, slackContentTokens, slackOver, railSolid, slackRail, slackSurprise, slackWindow, type SlackTheme } from '../src/theme-engine/slack-themes.js';
import { railGround, statusVars, type RailGround } from '../src/theme-engine/status-ink.js';
import { createRng, surpriseRoll } from '../src/theme-engine/surprise.js';
import { windowThemePaint } from '../src/theme-engine/window-theme.js';

export const MODES = ['light', 'dark'] as const;
export const data = JSON.parse(readFileSync('src/styles/skins/skins.json', 'utf8')) as CatalogData;
const hex = ([r, g, b, alpha]: SlackColor) => toHex([r / 255, g / 255, b / 255], alpha);

/** What a theme paints, and what its body says about it. */
export interface Painted {
  name: string; mode: 'light' | 'dark'; slack: boolean;
  t: Record<string, string>;
  /** Under the sidebar's rows: one colour, or the samples of a gradient. */
  under: readonly Rgb[];
  /** Under the rail, and its text; not for the Slack themes, whose badge stays as measured. */
  rail?: RailGround;
  /** data-sidebar-ink. */
  ink: readonly SidebarInk[];
  /** The `--st-` properties (status-ink.ts). */
  vars: ReadonlyMap<string, string>;
  /** A Slack theme's tint for a chip and a count, and its presence green. */
  own?: { fill: string; ok: string };
}

const status = (vars: readonly [string, string][]) => new Map(vars.filter(([name]) => name.startsWith('--st-')));

export const painted: Painted[] = [];
for (const skin of data.skins) {
  const { chrome, backdrop } = skinBackdrop(skin, data);
  const frame = [paint(skin.tokens['sidebar.fallback']!).rgb];
  for (const [state, tokens, under, rail] of [
    ['solid', {}, frame, railGround(frame, skin.tokens)],
    ['gradient', chrome.tokens, chrome.sidebarSamples, railGround(backdrop.samples, chrome.tokens, chrome.tokens['top.fg'])],
  ] as const) {
    const t = { ...skin.tokens, ...tokens } as Record<string, string>;
    painted.push({
      name: `${skin.id} ${state}`, mode: skin.mode, slack: false, t, under, rail,
      ink: SKIN_SIDEBAR_INK[skin.id as keyof typeof SKIN_SIDEBAR_INK]?.[state] ?? [], vars: status(statusVars(t, skin.mode, under, rail)),
    });
  }
}
const slackThemes: [string, SlackTheme][] = [
  ...SLACK_PRESETS.map(({ id }) => [id, readSlackTheme(`slack-${id}`)!] as [string, SlackTheme]),
  ...Array.from({ length: 20 }, (_, i) => [`surprise ${i + 1}`, slackSurprise(createRng(i + 1))] as [string, SlackTheme]),
];
for (const [id, theme] of slackThemes) for (const mode of MODES) for (const gradientOn of [true, false]) {
  const rail = slackRail(theme, mode, { gradientOn });
  const { side } = rail, window = slackWindow(theme, mode);
  const solid = railSolid(window, rail, gradientOn);
  const { ink, vars } = windowThemePaint(theme, mode, { gradientOn, forcedSolid: false, pick: null });
  painted.push({
    name: `slack ${id} ${mode} ${gradientOn ? 'gradient' : 'solid'}`, mode, slack: true, ink, vars: status(vars),
    t: {
      ...Object.fromEntries(Object.entries(slackContentTokens(mode)).map(([key, color]) => [key, hex(color!)])),
      'sidebar.fg': hex(side.text), 'sidebar.muted': hex(side.rowText), 'sidebar.hover': hex(side.hover), 'sidebar.active': hex(side.active),
      'sidebar.activeFg': hex(readableOn(side.activeText, side.active)), 'sidebar.badgeBg': hex(side.badge),
    },
    under: [solid, ...(gradientOn ? window.gradient : [window.solid]).map(at => (rail.color ? slackOver(rail.color, at) : at))].map(at => paint(hex(at)).rgb), own: { fill: hex(side.field), ok: hex(side.presence) },
  });
}
const customThemes: [string, CustomTheme][] = [
  ['starter', STARTER_CUSTOM_THEME],
  ...(['#262A6B', '#007A7A', '#8A2F2F', '#101218', '#F4D9C6'] as const).map(navigation => [navigation, { ...STARTER_CUSTOM_THEME, colors: [navigation, '#C2410C', '#C2410C', '#B91C1C'] }] as [string, CustomTheme]),
  ...Array.from({ length: 20 }, (_, i) => [`roll ${i + 1}`, { ...STARTER_CUSTOM_THEME, colors: surpriseRoll(i % 2 ? 'dark' : 'light', i + 1).colors }] as [string, CustomTheme]),
];
for (const [id, base] of customThemes) for (const mode of MODES) for (const darkerSidebar of [true, false]) for (const windowGradient of [true, false]) for (const pick of [null, 'none', 'light', 'dark'] as const) {
  const theme = { ...base, darkerSidebar, windowGradient };
  const derived = deriveCustomTheme(theme, mode, windowGradient, pick);
  const { ink, vars } = windowThemePaint(theme, mode, { gradientOn: windowGradient, forcedSolid: false, pick });
  const { gradient, solidScrim } = derived;
  const t = { ...derived.tokens, ...gradient?.chrome.tokens } as Record<string, string>;
  const frame = paint(t['sidebar.fallback']!).rgb;
  painted.push({
    name: `custom ${id} ${mode}${darkerSidebar ? ' darker' : ''} ${windowGradient ? 'gradient' : 'solid'}${pick ? ` ${pick} scrim` : ''}`, mode, slack: false, t, ink, vars: status(vars),
    under: gradient?.chrome.sidebarSamples ?? [solidScrim ? composite(solidScrim.fill, frame) : frame],
    rail: { ...railGround(gradient?.backdrop.samples ?? [frame], t, gradient ? t['top.fg'] : solidScrim?.top.fg), chosen: t['success.fg']! },
  });
}
/** How many there have to be. */
export const EXPECTED = data.skins.length * 2 + (SLACK_PRESETS.length + 20) * 4 + customThemes.length * 32;

export const over = (color: string, under: readonly Rgb[]) => under.map(rgb => composite(paint(color), rgb));
export const lowest = (text: string, under: readonly Rgb[]) => Math.min(...under.map(rgb => contrast(composite(paint(text), rgb), rgb)));
export const activeOf = ({ t, under }: Painted) => over(t['sidebar.active']!, under);
export const surface = ({ t }: Painted) => [paint(t['surface.base']!).rgb];
export const has = ({ ink }: Painted, word: SidebarInk) => ink.includes(word);
