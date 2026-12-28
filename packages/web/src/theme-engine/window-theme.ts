/**
 * A Slack theme or the custom theme on a window: from its stored settings to
 * the custom properties on body. The app window (theme.ts) and the menubar
 * panel (menubar/panel-theme.ts) both paint from here, so the panel is always
 * the same theme as the app.
 */

import { customThemeVars } from './apply.js';
import { deriveCustomTheme, type CustomTheme, type ThemeMode } from './custom.js';
import type { RailScrim } from './rail-scrim.js';
import { sidebarInk, type SidebarInk } from './sidebar-ink.js';
import { railGround, statusVars } from './status-ink.js';
import { composite, paint, toHex } from './color.js';
import { isVisionAssistive, railSolid, readableOn, slackContentTokens, slackOver, slackRail, slackThemeVars, slackWindow, type SlackTheme } from './slack-themes.js';
import type { SlackColor } from './slack-palette.js';

export type WindowTheme = SlackTheme | CustomTheme;

export const isSlackTheme = (theme: WindowTheme): theme is SlackTheme => 'skinId' in theme;

/** The media queries that force the solid window (no gradient, no scrim):
 *  Reduce Transparency and Increase Contrast. */
export const SOLID_WINDOW_QUERIES = ['(prefers-reduced-transparency: reduce)', '(prefers-contrast: more)'] as const;

/** Whether the settings ask for the window gradient. The custom theme has its
 *  own switch; a Slack theme follows the app-wide one, which is on without a
 *  setting (off for the vision-assistive themes, as in Slack). */
export function wantsWindowGradient(theme: WindowTheme, stored: boolean | null | undefined): boolean {
  return isSlackTheme(theme) ? stored ?? !isVisionAssistive(theme) : theme.windowGradient;
}

export interface WindowThemeState {
  gradientOn: boolean;
  /** The system forces the solid window. */
  forcedSolid: boolean;
  /** The rail scrim the user picked; null follows the theme's default. The 28
   *  Slack themes have no pick of their own. */
  pick: RailScrim | null;
}

export interface WindowThemePaint {
  vars: [string, string][];
  /** The scrim on screen; null where none is painted. */
  scrim: RailScrim | null;
  /** Where the sidebar needs colours apart (sidebar-ink.ts). */
  ink: SidebarInk[];
}

const hex = ([r, g, b, alpha]: SlackColor) => toHex([r / 255, g / 255, b / 255], alpha);

export function windowThemePaint(theme: WindowTheme, mode: ThemeMode, { gradientOn, forcedSolid, pick }: WindowThemeState): WindowThemePaint {
  if (!isSlackTheme(theme)) {
    const derived = deriveCustomTheme(theme, mode, gradientOn, forcedSolid ? null : pick);
    const tokens = { ...derived.tokens, ...derived.gradient?.chrome.tokens };
    const frame = paint(tokens['sidebar.fallback']).rgb;
    const under = derived.gradient?.chrome.sidebarSamples ?? [derived.solidScrim ? composite(derived.solidScrim.fill, frame) : frame];
    const { gradient } = derived;
    // Over a gradient, and beside a sidebar with a scrim, the rail has the top bar's text (styles/side-rail.css).
    const top = gradient?.chrome.tokens['top.fg'] ?? derived.solidScrim?.top.fg;
    const rail = { ...railGround(gradient?.backdrop.samples ?? [frame], tokens, top), chosen: tokens['success.fg'] };
    const ink = sidebarInk({ fg: tokens['sidebar.fg'], muted: tokens['sidebar.muted'], hover: tokens['sidebar.hover'], under }, mode);
    return { vars: [...customThemeVars(derived), ...statusVars(tokens, mode, under, rail)], scrim: derived.scrim, ink };
  }
  const window = slackWindow(theme, mode);
  const rail = slackRail(theme, mode, { gradientOn, scrim: theme.preset ? null : pick, forcedSolid });
  const { side } = rail;
  const content = slackContentTokens(mode);
  const solid = railSolid(window, rail, gradientOn);
  const chrome = { 'sidebar.fg': hex(side.text), 'sidebar.muted': hex(side.rowText), 'sidebar.hover': hex(side.hover), 'sidebar.active': hex(side.active), 'sidebar.activeFg': hex(readableOn(side.activeText, side.active)), 'sidebar.badgeBg': hex(side.badge) };
  const ink = sidebarInk({ fg: chrome['sidebar.fg'], muted: chrome['sidebar.muted'], under: [paint(hex(solid)).rgb] }, mode);
  const tokens = { ...Object.fromEntries(Object.entries(content).map(([key, color]) => [key, hex(color)])), ...chrome };
  const under = [solid, ...(gradientOn ? window.gradient : [window.solid]).map(base => (rail.color ? slackOver(rail.color, base) : base))].map(color => paint(hex(color)).rgb);
  return {
    vars: [...slackThemeVars(theme, mode, gradientOn, rail), ...statusVars(tokens, mode, under, { fill: hex(side.field), ok: hex(side.presence) })],
    scrim: rail.scrim === 'measured' ? null : rail.scrim, ink,
  };
}

/** The inline custom properties set on each element, so switching away
 *  removes exactly those. */
const inlineVars = new WeakMap<HTMLElement, Set<string>>();

/** Sets `vars` on `element` and removes the ones it set before; writes only
 *  what changed (observers of body never loop). */
export function paintVars(element: HTMLElement, vars: readonly [string, string][]): void {
  const previous = inlineVars.get(element) ?? new Set<string>();
  const next = new Set<string>();
  for (const [name, value] of vars) {
    next.add(name);
    if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
  }
  for (const name of previous) if (!next.has(name)) element.style.removeProperty(name);
  inlineVars.set(element, next);
}
