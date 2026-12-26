/**
 * A Slack theme or the custom theme on a window: from its stored settings to
 * the custom properties on body. The app window (theme.ts) and the menubar
 * panel (menubar/panel-theme.ts) both paint from here, so the panel is always
 * the same theme as the app.
 */

import { customThemeVars } from './apply.js';
import { deriveCustomTheme, type CustomTheme, type ThemeMode } from './custom.js';
import type { RailScrim } from './rail-scrim.js';
import { COUNT_FILL, DOTS, MARK, sidebarInk, STATUS, type SidebarInk } from './sidebar-ink.js';
import { paint, toHex } from './color.js';
import { isVisionAssistive, railSolid, readableOn, slackContentTokens, slackRail, slackThemeVars, slackWindow, type SlackTheme } from './slack-themes.js';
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
    const ink = sidebarInk({
      fg: tokens['sidebar.fg'], muted: tokens['sidebar.muted'], active: tokens['sidebar.active'], activeFg: tokens['sidebar.activeFg'],
      under: derived.gradient?.chrome.sidebarSamples ?? [paint(tokens['sidebar.fallback']).rgb], status: STATUS.map(key => tokens[key]), accent: tokens['accent.text'], dots: DOTS.map(key => tokens[key]), marks: MARK.map(key => tokens[key]),
      count: { text: tokens['sidebar.muted'], fill: toHex(paint(tokens['sidebar.fg']).rgb, COUNT_FILL) },
    }, mode, false);
    return { vars: customThemeVars(derived), scrim: derived.scrim, ink };
  }
  const rail = slackRail(theme, mode, { gradientOn, scrim: theme.preset ? null : pick, forcedSolid });
  const { side } = rail;
  const content = slackContentTokens(mode);
  const ink = sidebarInk({
    fg: hex(side.text), muted: hex(side.rowText), active: hex(side.active), activeFg: hex(readableOn(side.activeText, side.active)),
    under: [paint(hex(railSolid(slackWindow(theme, mode), rail, gradientOn))).rgb], status: STATUS.map(key => hex(content[key]!)), accent: hex(content['accent.text']!), dots: DOTS.map(key => hex(content[key]!)),
    marks: MARK.map(key => hex(key === 'success.fg' ? side.presence : content[key]!)),
    count: { text: hex(side.text), fill: hex(side.field) }, chip: hex(side.field),
  }, mode, true);
  return { vars: slackThemeVars(theme, mode, gradientOn, rail), scrim: rail.scrim === 'measured' ? null : rail.scrim, ink };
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
