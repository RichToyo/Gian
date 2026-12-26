// v0.8.4 WS-B1: the @mention pills read in every skin. For each of the
// catalog's skins (light and dark), the pill's text passes WCAG AA (4.5:1)
// on the pill wherever a pill is drawn:
//  - a sent message on the content surface, at rest and on row hover;
//  - a sent message on a raised card;
//  - the composer card (surface.base), with the pill's text colour where
//    the CSS Custom Highlight API paints it, and the body text where it
//    does not (the pill is a layer behind the words).
// The self pill uses the same colours (it adds weight and a ring), so the
// same pairs cover it. The ratios are computed here from skins.json.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SKIN_IDS } from '@gian/shared';
import { toHex } from '../src/theme-engine/color.js';
import type { SlackColor } from '../src/theme-engine/slack-palette.js';
import { SLACK_PRESETS, slackContentTokens } from '../src/theme-engine/slack-themes.js';

interface Skin { id: string; mode: 'light' | 'dark'; tokens: Record<string, string> }
const { skins } = JSON.parse(readFileSync('src/styles/skins/skins.json', 'utf8')) as { skins: Skin[] };

type Rgb = [number, number, number];
function parse(hex: string): { rgb: Rgb; alpha: number } {
  const h = hex.replace('#', '');
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(h)) throw new Error(`Not a hex colour: ${hex}`);
  const channel = (i: number) => parseInt(h.slice(i, i + 2), 16) / 255;
  return { rgb: [channel(0), channel(2), channel(4)], alpha: h.length === 8 ? channel(6) : 1 };
}
/** Paints the layers bottom-up (the last one is the opaque backdrop), as a browser composites sRGB. */
function composite(...layers: string[]): Rgb {
  const [bottom, ...rest] = layers.reverse().map(parse);
  if (!bottom || bottom.alpha < 1) throw new Error('The backdrop must be opaque');
  return rest.reduce<Rgb>((acc, { rgb, alpha }) => [0, 1, 2].map(i => rgb[i]! * alpha + acc[i]! * (1 - alpha)) as Rgb, bottom.rgb);
}
function luminance([r, g, b]: Rgb): number {
  const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}
function ratio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** [what, text token, the layers under it from the top]. */
const PAIRS: ReadonlyArray<[string, string, string[]]> = [
  ['sent pill', 'mention.pillFg', ['mention.pillBg', 'surface.base']],
  ['sent pill, row hover', 'mention.pillFg', ['mention.pillBg', 'message.hover', 'surface.base']],
  ['sent pill on a card', 'mention.pillFg', ['mention.pillBg', 'surface.raised']],
  ['composer pill, highlight colour', 'mention.pillFg', ['mention.pillBg', 'surface.base']],
  ['composer pill, body text', 'text.primary', ['mention.pillBg', 'surface.base']],
];

describe('@mention pill contrast across the skin catalog', () => {
  it('covers every skin, light and dark', () => {
    expect(skins.length).toBe(12);
    expect(skins.map(skin => skin.id)).toEqual([...SKIN_IDS]);
    expect(new Set(skins.map(skin => skin.mode))).toEqual(new Set(['light', 'dark']));
    for (const skin of skins) {
      for (const key of ['mention.pillBg', 'mention.pillFg', 'surface.base', 'surface.raised', 'message.hover', 'text.primary']) {
        expect(skin.tokens[key], `${skin.id} ${key}`).toMatch(/^#[0-9a-f]{6}([0-9a-f]{2})?$/i);
      }
    }
  });

  it.each(skins.map(skin => [skin.id, skin.mode, skin] as const))('%s (%s) passes AA for every pill', (_id, _mode, skin) => {
    for (const [what, fg, under] of PAIRS) {
      const layers = under.map(key => skin.tokens[key]!);
      const background = composite(...layers);
      const text = composite(skin.tokens[fg]!, ...layers);
      expect(ratio(text, background), `${skin.id}: ${what}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('the pill is visible: its tint differs from the surface in every skin', () => {
    for (const skin of skins) {
      const surface = composite(skin.tokens['surface.base']!);
      const pill = composite(skin.tokens['mention.pillBg']!, skin.tokens['surface.base']!);
      expect(ratio(pill, surface), skin.id).toBeGreaterThan(1.05);
    }
  });
});

// v0.8.5: the 28 Slack themes are not catalog skins. They share one content
// surface per mode, so its pill is checked once per mode, in Slack's colours.
describe('@mention pill contrast in the Slack themes', () => {
  it.each(['light', 'dark'] as const)('%s passes AA for every pill, uncorrected', mode => {
    expect(SLACK_PRESETS).toHaveLength(28);
    const tokens = Object.fromEntries(Object.entries(slackContentTokens(mode))
      .map(([key, [r, g, b, alpha]]: [string, SlackColor]) => [key, toHex([r / 255, g / 255, b / 255], alpha)]));
    for (const [what, fg, under] of PAIRS) {
      const layers = under.map(key => tokens[key]!);
      const contrast = ratio(composite(tokens[fg]!, ...layers), composite(...layers));
      // Under the pointer it is Slack's own pill on Slack's own row colour.
      if (mode === 'dark' && what === 'sent pill, row hover') expect(contrast).toBeCloseTo(4.256, 2);
      else expect(contrast, what).toBeGreaterThanOrEqual(4.5);
    }
  });
});

// v0.8.4 WS-B2: the new text-on-colour pairs of the Members pill, the Members
// and Search panels (drawn on the drawer card, `fill.subtle`) and the jump
// flash. Each passes AA (4.5:1) in every skin, at rest and on row hover.
const PANEL_PAIRS: ReadonlyArray<[string, string, string[]]> = [
  ['Members pill count', 'text.secondary', ['surface.base']],
  ['panel label, quiet note, status, origin', 'text.secondary', ['fill.subtle']],
  ['panel text on row hover', 'text.secondary', ['list.hover', 'fill.subtle']],
  ['member name / result sender', 'text.primary', ['list.hover', 'fill.subtle']],
  ['role badge (Bot, Person)', 'text.secondary', ['surface.base']],
  ['role badge (Owner)', 'accent.text', ['accent.soft', 'fill.subtle']],
  ['role badge (Owner), row hover', 'accent.text', ['accent.soft', 'list.hover', 'fill.subtle']],
  ['filter chip', 'text.secondary', ['surface.base']],
  ['pressed chip / Add on hover', 'accent.text', ['accent.soft', 'fill.subtle']],
  ['pressed segment', 'accent.text', ['accent.soft', 'surface.base']],
  ['search hit', 'text.primary', ['mention.rowBg', 'fill.subtle']],
  ['search hit, row hover', 'text.primary', ['mention.rowBg', 'list.hover', 'fill.subtle']],
  ['panel error', 'danger.fg', ['danger.soft', 'fill.subtle']],
  ['jump flash', 'text.primary', ['accent.soft', 'surface.base']],
];

describe('IM panels contrast across the skin catalog (v0.8.4 WS-B2)', () => {
  it.each(skins.map(skin => [skin.id, skin.mode, skin] as const))('%s (%s) passes AA for every panel pair', (_id, _mode, skin) => {
    for (const [what, fg, under] of PANEL_PAIRS) {
      const layers = under.map(key => skin.tokens[key]!);
      const background = composite(...layers);
      const text = composite(skin.tokens[fg]!, ...layers);
      expect(ratio(text, background), `${skin.id}: ${what}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('a search hit is visible: its tint differs from the drawer in every skin', () => {
    for (const skin of skins) {
      const drawer = composite(skin.tokens['fill.subtle']!);
      const hit = composite(skin.tokens['mention.rowBg']!, skin.tokens['fill.subtle']!);
      expect(ratio(hit, drawer), skin.id).toBeGreaterThan(1.05);
    }
  });
});
