/**
 * The custom theme as CSS custom properties (v0.8.4). Built-in skins get
 * their token maps from styles/skins/skins.css and their window gradient
 * from styles/skins/backdrop-skins.css; the custom theme has no stylesheet
 * rule, so theme.ts sets these on body (and the Appearance page on its
 * preview tiles) as inline properties.
 */

import { cssOklch, paint, srgbToOklch } from './color.js';
import { cssPaint, lightnessOf } from './backdrop.js';
import { backdropVars } from './skin-backdrops.js';
import { NON_COLOR_TOKENS, TOKEN_CSS_VARS, TOKEN_KEYS, type TokenKey } from './gate.js';
import type { DerivedTheme } from './custom.js';

/** The frame zone's literal copies of content tokens (the same list as
 *  styles/skins/build-skins.mjs CONTENT_COPIES; a test keeps them equal). */
export const CONTENT_COPIES: readonly (readonly [string, TokenKey])[] = [
  ['--content-text', 'text.primary'],
  ['--content-text-2', 'text.secondary'],
  ['--content-text-3', 'text.tertiary'],
  ['--content-row-hover', 'list.hover'],
  ['--content-row-active', 'list.active'],
  ['--content-focus-ring', 'focus.ring'],
  ['--content-badge-bg', 'badge.bg'],
  ['--content-badge-fg', 'badge.fg'],
  ['--content-surface-2', 'fill.subtle'],
  ['--content-surface-3', 'fill.strong'],
  ['--content-surface-inset', 'surface.sunken'],
  ['--content-hairline', 'line.hairline'],
  ['--content-hairline-2', 'line.inset'],
];

/** A token value for CSS: colours as oklch(), the rest verbatim. */
export function cssToken(key: string, value: string): string {
  if (NON_COLOR_TOKENS.has(key)) return value;
  const parsed = paint(value);
  return cssOklch(srgbToOklch(parsed.rgb), parsed.alpha);
}

/** Every custom property a derived custom theme sets, in a stable order. */
export function customThemeVars(derived: DerivedTheme): [string, string][] {
  const vars: [string, string][] = TOKEN_KEYS.map(key => [TOKEN_CSS_VARS[key], cssToken(key, derived.tokens[key])]);
  const accent = srgbToOklch(paint(derived.tokens['accent.base']).rgb);
  vars.push(['--accent-h', String(Number(accent.h.toFixed(1)))], ['--accent-c', String(Number(accent.c.toFixed(3)))]);
  for (const [cssVar, key] of CONTENT_COPIES) vars.push([cssVar, cssToken(key, derived.tokens[key])]);
  if (derived.gradient) {
    const chrome = backdropVars(derived.gradient.backdrop, derived.gradient.chrome);
    // The chrome's sidebar tokens replace the solid frame's.
    const index = new Map(vars.map(([name], i) => [name, i]));
    for (const [name, value] of chrome) {
      const at = index.get(name);
      if (at === undefined) vars.push([name, value]);
      else vars[at] = [name, value];
    }
  } else if (derived.solidScrim) {
    // A scrim over the solid frame: the pane, and the frame's own text for
    // the top bar (styles/skins/rail-scrim.css reads all three).
    const { fill, top } = derived.solidScrim;
    vars.push(['--wg-side', cssPaint(fill)], ['--wg-top-fg', cssToken('sidebar.fg', top.fg)], ['--wg-top-muted', cssToken('sidebar.muted', top.muted)]);
  }
  // Light text on the sidebar in light mode (the darker sidebar, a scrim, a
  // dark frame): the dark amber "Needs you" count would vanish there and takes
  // that text (styles/bots-v08.css). The bare frame can be a mid tone, where
  // only white still has 4.5 on the filter's tint.
  const sidebarText = (derived.gradient?.chrome.tokens ?? derived.tokens)['sidebar.fg'];
  if (derived.mode === 'light' && lightnessOf(sidebarText) > 0.6) vars.push(['--sb-needs', derived.gradient || derived.solidScrim ? 'var(--sb-fg)' : 'rgb(255 255 255)']);
  return vars;
}
