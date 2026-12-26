// "Needs you" in the Bots sidebar on the built-in skins whose frame is dark in
// light mode: the count, the chip and a chat's state (styles/bots-v08.css).
// The Slack themes and the custom theme: slack-rail.test.ts, rail-scrim.test.ts.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { lightnessOf } from '../src/theme-engine/backdrop.js';
import { composite, contrast, paint } from '../src/theme-engine/color.js';
import type { CatalogData } from '../src/theme-engine/skin-backdrops.js';

const { skins } = JSON.parse(readFileSync('src/styles/skins/skins.json', 'utf8')) as CatalogData;
const css = readFileSync('src/styles/bots-v08.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim(), body: body! }));
const forSkins = rules.filter(({ selector }) => selector.includes('data-skin'));
/** The light skins with light text on their sidebar: dark amber vanishes there. */
const darkFrames = skins.filter(skin => skin.mode === 'light' && lightnessOf(skin.tokens['sidebar.fg']!) > 0.6);

describe('"Needs you" on a dark frame in light mode', () => {
  it('covers every such skin, and no other', () => {
    expect(darkFrames.map(skin => skin.id).sort()).toEqual(['harbor', 'spruce', 'terracotta']);
    expect(forSkins).toHaveLength(3);
    for (const { selector } of forSkins) {
      expect([...selector.matchAll(/data-skin="([^"]+)"/g)].map(match => match[1]).sort()).toEqual(darkFrames.map(skin => skin.id).sort());
      expect(selector).toContain('.ide-sidebar ');
    }
  });

  it('gives the count, the chip and the state one fill, in every state of their row', () => {
    const [fill] = forSkins;
    expect(fill!.selector).toMatch(/ \.ide-sidebar :is\(\.b8-seg-n\.is-needs, \.b8-pill\.ui-tone-warning, \.session-row \.ri-state\.need\)$/);
    expect(fill!.body).toContain('background: linear-gradient(var(--warn-soft) 0 0), var(--surface);');
    expect(fill!.body).toContain('color: var(--warn-text);');
  });

  it('is opaque and has 4.5 or more, whatever the frame looks like behind it', () => {
    for (const { id, tokens } of darkFrames) {
      const surface = paint(tokens['surface.base']!);
      expect(surface.alpha, id).toBe(1);
      const under = composite(paint(tokens['warning.soft']!), surface.rgb);
      expect(contrast(paint(tokens['warning.fg']!).rgb, under), id).toBeGreaterThanOrEqual(4.5);
      // The amber itself does not work on the frame. If it ever does, drop the rule.
      expect(contrast(paint(tokens['warning.fg']!).rgb, paint(tokens['sidebar.fallback']!).rgb), id).toBeLessThan(4.5);
    }
  });
});
