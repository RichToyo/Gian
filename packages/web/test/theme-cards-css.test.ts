// The theme cards (Settings > Appearance) are painted by the theme in use:
// its surface, control line, text and accent, no colours of their own.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { composite, contrast, paint, toHex, type Rgb } from '../src/theme-engine/color.js';
import { deriveCustomTheme, STARTER_CUSTOM_THEME, type SlotColors } from '../src/theme-engine/custom.js';
import type { SlackColor } from '../src/theme-engine/slack-palette.js';
import { slackContentTokens } from '../src/theme-engine/slack-themes.js';

const read = (file: string) => readFileSync(`src/styles/skins/${file}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const css = read('appearance.css');
const rules = (selector: RegExp) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, name]) => selector.test(name!)).map(([, name, body]) => [name!.trim(), body!.trim()] as const);
const MODES = ['light', 'dark'] as const;
const SLACK = 'body[data-skin^="slack-"] .thm-card';

const hex = ([r, g, b, alpha]: SlackColor) => toHex([r / 255, g / 255, b / 255], alpha);
const CUSTOM: SlotColors[] = [
  STARTER_CUSTOM_THEME.colors, ['#F4D9C6', '#C2410C', '#C2410C', '#B91C1C'], ['#101218', '#3D5AFE', '#0A7A4B', '#E53935'],
  ['#FFFFFF', '#FFFFFF', '#FFFFFF', '#FFFFFF'], ['#000000', '#000000', '#000000', '#000000'], ['#FFFF00', '#FFFF00', '#00FFFF', '#FFFF00'],
];
const LOOKS: [string, Record<string, string>][] = [
  ...(JSON.parse(read('skins.json')) as { skins: { id: string; tokens: Record<string, string> }[] }).skins.map(({ id, tokens }) => [id, tokens] as [string, Record<string, string>]),
  ...MODES.map(mode => [`slack ${mode}`, Object.fromEntries(Object.entries(slackContentTokens(mode)).map(([key, color]) => [key, hex(color as SlackColor)]))] as [string, Record<string, string>]),
  ...CUSTOM.flatMap(colors => MODES.map(mode => [`${colors} ${mode}`, deriveCustomTheme({ colors, windowGradient: true, darkerSidebar: false }, mode).tokens] as [string, Record<string, string>])),
];

describe('the theme cards', () => {
  it('have no colour of their own', () => {
    const cards = rules(/\.thm-(card|swatch|list|now|menu|name)\b/);
    expect(cards.length).toBeGreaterThan(8);
    for (const [name, body] of cards) expect(body, name).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|oklch\(|hsl/i);
    const card = Object.fromEntries(cards);
    expect(card['.thm-card']).toMatch(/border: 1px solid var\(--line-control\).*background: var\(--surface\);\s*color: var\(--text\);/s);
    expect(card['.thm-card[aria-checked="true"]']).toBe('border-color: var(--accent-text); box-shadow: 0 0 0 1px var(--accent-text);');
  });

  it.each(LOOKS)('%s: the ring of the card in use and the line of the others show on every surface', (_name, tokens) => {
    const on = (key: string, under: Rgb) => contrast(composite(paint(tokens[key]!), under), under);
    for (const surface of ['surface.base', 'surface.raised', 'fill.subtle']) {
      const under = paint(tokens[surface]!).rgb;
      expect(on('accent.text', under), `ring on ${surface}`).toBeGreaterThanOrEqual(3);
      expect(on('line.control', under), `line on ${surface}`).toBeGreaterThanOrEqual(3);
      expect(on('text.primary', under), `name on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('are Slack\'s picker in a Slack theme: its tokens are the colours measured there', () => {
    const measured = {
      light: ['#ffffff', '#5e5d6073', '#1d1c1d', '#f8f8f8', '#7c7a7f', '#1264a3'],
      dark: ['#1a1d21', '#797c8180', '#f8f8f8', '#212428', '#797c81', '#2ba5ce'],
    };
    for (const mode of MODES) {
      const tokens = slackContentTokens(mode);
      expect((['surface.base', 'line.border', 'text.primary', mode === 'light' ? 'fill.subtle' : 'surface.raised', 'line.control', 'accent.text'] as const).map(key => hex(tokens[key]!).toLowerCase())).toEqual(measured[mode]);
    }
    expect(read('slack.css')).toContain(`${SLACK} { border-color: var(--border); }`);
    expect(read('slack.css')).toContain(`${SLACK}[aria-checked="true"] { border-color: var(--line-control); }`);
    expect(read('slack.css')).toContain('body[data-skin^="slack-"][data-theme="dark"] .thm-card:is(:hover, .ctx-on, [aria-checked="true"]) { background: var(--surface-raised); }');
  });
});
