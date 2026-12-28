// Readable text in both sidebars on every theme (v0.8.4): theme-engine/
// sidebar-ink.ts finds where a theme's sidebar colours do not go together with
// what is drawn on them, styles/skins/sidebar-ink.css paints those cases
// apart. Contrast is computed here from the tokens of every theme
// (painted-themes.ts), so a new skin or theme cannot bring white on white back.
// The colours of a status have their own suite (status-ink.test.ts, v0.8.5).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { composite, contrast, paint, toHex } from '../src/theme-engine/color.js';
import { sidebarInk, SKIN_SIDEBAR_INK } from '../src/theme-engine/sidebar-ink.js';
import { SLACK_PRESETS } from '../src/theme-engine/slack-themes.js';
import { applyAppearance } from '../src/theme.js';
import { activeOf, data, EXPECTED, has, lowest, painted, surface, type Painted } from './painted-themes.js';

const css = readFileSync('src/styles/skins/sidebar-ink.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
describe('the themes', () => {
  it('covers every skin, every Slack theme, Surprise me and the custom theme', () => {
    expect(painted.length).toBe(EXPECTED);
    expect(SLACK_PRESETS).toHaveLength(28);
  });

  it('knows the cases of every built-in skin: SKIN_SIDEBAR_INK is what skins.json gives', () => {
    const list = Object.fromEntries(painted.slice(0, data.skins.length * 2).map(({ name, mode, t, under }) => [name, sidebarInk({
      fg: t['sidebar.fg']!, muted: t['sidebar.muted']!, hover: t['sidebar.hover']!, under,
    }, mode)]));
    expect(Object.fromEntries(painted.slice(0, data.skins.length * 2).map(({ name, ink }) => [name, [...ink]]))).toEqual(list);
    expect(data.skins.filter(skin => SKIN_SIDEBAR_INK[skin.id as 'harbor']?.solid.includes('rows')).map(skin => skin.id).sort()).toEqual(['harbor', 'spruce', 'terracotta']);
  });

  it('writes them to body, and takes them away again', () => {
    const show = (config: Parameters<typeof applyAppearance>[1]) => { applyAppearance(document.body, config, false); return document.body.getAttribute('data-sidebar-ink'); };
    expect(show({ appearance_mode: 'light', skin_light: 'harbor', window_gradient: false })).toBe('rows');
    expect(show({ appearance_mode: 'light', skin_light: 'default-light' })).toBeNull();
    expect(show({ appearance_mode: 'light', skin_light: 'slack-aubergine' })).toBe('rows');
    const custom = { colors: ['#262A6B', '#3D5AFE', '#455C00', '#E53935'], window_gradient: true, darker_sidebar: true };
    expect(show({ appearance_mode: 'light', skin_light: 'custom', custom_theme: custom })).toBe('rows hover');
    expect(show({ appearance_mode: 'light', skin_light: 'custom', custom_theme: { ...custom, darker_sidebar: false } })).toBeNull();
  });
});

describe('1. Deny, next to Allow', () => {
  it('has a label that reads on its own fill, on every theme, on the open row too', () => {
    for (const theme of painted) {
      const { t, name } = theme;
      // The row gives the button no colour, so the open one has the same label.
      const label = has(theme, 'rows') ? t['text.primary']! : t['sidebar.fg']!;
      expect(lowest(label, surface(theme)), name).toBeGreaterThanOrEqual(4.5);
      expect(lowest(t['accent.fg']!, [paint(t['accent.base']!).rgb]), `${name} Allow`).toBeGreaterThanOrEqual(4.5);
      // Two fills that are far apart, and a focus ring in the sidebar's own text.
      expect(contrast(paint(t['accent.base']!).rgb, surface(theme)[0]!), `${name} apart`).toBeGreaterThan(1.7);
    }
  });

  it('is the rule in the stylesheet', () => {
    expect(css).toMatch(/~="rows"\] \.ide-sidebar \.side-decide \.ui-btn-secondary \{ color: var\(--content-text\); \}/);
    expect(css).toMatch(/\.ui-btn:focus-visible \{ outline-color: var\(--text\); outline-offset: 2px; \}/);
  });
});

describe('2. The open row', () => {
  it('has the theme\'s own selection and its text, which read together on every theme', () => {
    for (const theme of painted) expect(lowest(theme.t['sidebar.activeFg']!, activeOf(theme)), theme.name).toBeGreaterThanOrEqual(4.5);
  });

  it('gives all it says that text: no quiet or faded one that would need a case of its own', () => {
    const list = readFileSync('src/styles/side-list.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(list).toMatch(/\.side-row:is\(\[aria-current\], \[aria-selected="true"\]\):hover \{ background: var\(--sb-active\); color: var\(--sb-active-fg\); \}/);
    expect(list).toContain('.side-row[data-unread]:not([aria-current]) .side-end { color: var(--sb-muted); }');
    expect(list).toContain('.side-row:not([aria-current]) .side-after { color: var(--sb-after, var(--sb-muted)); }');
    expect(list).toMatch(/\.side-row:is\(\[aria-current\], \[aria-selected="true"\]\) \.side-sub \{ color: inherit; \}/);
    // An agent's letter too, and a pressed button of the sidebar, whose fill is the same.
    expect(list).toMatch(/\.side-ic \.agent-logo-fallback \{[^}]*background: none; color: inherit; \}/);
    expect(readFileSync('src/styles/controls.css', 'utf8')).toContain('.ide-sidebar :is(.ui-ibtn, .ui-btn-ghost):is([aria-pressed="true"], [aria-expanded="true"]) { color: var(--sb-active-fg); }');
  });
});

describe('3. The row under the pointer', () => {
  it('reads on every theme: with the quiet text, or with the full one where that is too pale', () => {
    let full = 0;
    for (const theme of painted) {
      const hovered = theme.under.map(rgb => composite(paint(theme.t['sidebar.hover']!), rgb));
      if (has(theme, 'hover')) { full += 1; expect(lowest(theme.t['sidebar.fg']!, hovered), theme.name).toBeGreaterThan(lowest(theme.t['sidebar.muted']!, hovered)); }
      // Slack's colours stay Slack's: a name is as quiet there under the pointer.
      else if (!theme.name.startsWith('slack ')) expect(lowest(theme.t['sidebar.muted']!, hovered), theme.name).toBeGreaterThanOrEqual(4.5);
      if (theme.name.startsWith('slack ')) expect(has(theme, 'hover'), theme.name).toBe(false);
    }
    expect(full).toBeLessThan(painted.length / 4);
    expect(css).toMatch(/~="hover"\] \.ide-sidebar \.side-row:hover:not\(\[aria-current\], \[aria-selected="true"\]\) :is\(\.side-after, \.side-sub, \.side-end\) \{ color: var\(--sb-fg\); \}/);
    // The filters' own tint takes as much from their quiet text as the pointer's, so it goes too.
    expect(css).toMatch(/~="hover"\] \.ide-sidebar \.ui-seg \{ background: none; box-shadow: inset 0 0 0 1px [^;]+; \}/);
  });
});

describe('the stylesheet', () => {
  it('matches nothing without data-sidebar-ink, and sets no colour of a theme', () => {
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim(), body: body! }));
    expect(rules).toHaveLength(4);
    for (const { selector, body } of rules) {
      for (const part of selector.split(/,\s*(?=body)/)) expect(part).toMatch(/^body(?:\[data-skin\^="slack-"\])?\[data-sidebar-ink(?:~="[\w-]+")?\].*? \.ide-sidebar /);
      expect(body).not.toMatch(/--(?:sb|slk|wg)-[\w-]+\s*:|#[0-9a-f]{3}|rgb\(|oklch\(/);
    }
    expect(readFileSync('src/styles/index.css', 'utf8')).toMatch(/slack\.css'\);\n@import url\('\.\/skins\/rail-scrim\.css'\);\n@import url\('\.\/skins\/sidebar-ink\.css'\);/);
  });
});
