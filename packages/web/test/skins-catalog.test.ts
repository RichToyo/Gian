// v0.8.2 WS-6a: the skin token maps (styles/skins/skins.css) are
// generated from skins.json, the skin catalog: Default Light and Dark and
// the ten plain skins of the 0.8.2 design spec. The eight gradient skins of
// 0.8.2 and the twelve of 0.8.3 went in 0.8.4, and their generator, their
// contrast proof and their distance checks with them.
// These checks keep the CSS, the JSON, the shared catalog the Host and the
// web resolve skins with, and the English names in step.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PLAIN_THEMES, SKIN_CATALOG, SKIN_IDS } from '@gian/shared';
import { EN } from '../src/i18n/en.js';
import { presetSkinId, SLACK_PRESETS } from '../src/theme-engine/slack-themes.js';
// @ts-expect-error: plain ESM build script without types (tests are not typechecked).
import { CONTENT_COPIES, renderSkinsCss, srgbFromOklch } from '../src/styles/skins/build-skins.mjs';

// Vitest runs from packages/web.
const read = (file: string) => readFileSync(`src/styles/skins/${file}`, 'utf8');
const data = JSON.parse(read('skins.json')) as {
  tokens: { key: string; cssVar: string }[] | Record<string, { cssVar: string }>;
  skins: {
    id: string; name: string; mode: 'light' | 'dark'; character: string; partner: string;
    accentHue: number; accentChroma: number;
    sidebar: { material: string; vibrancy: string | null; translucency: Record<string, unknown> };
    tokens: Record<string, string>;
  }[];
};
const css = read('skins.css');
const tokenVars: string[] = Array.isArray(data.tokens)
  ? data.tokens.map(token => token.cssVar)
  : Object.values(data.tokens).map(token => token.cssVar);

/** The declarations of one skin's rule in skins.css. */
function ruleFor(id: string): Map<string, string> {
  const start = css.indexOf(`body[data-skin="${id}"]`);
  expect(start, `no rule for ${id}`).toBeGreaterThanOrEqual(0);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
  const declarations = new Map<string, string>();
  for (const line of body.split(';')) {
    const colon = line.indexOf(':');
    if (colon > 0) declarations.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return declarations;
}

describe('skin token maps', () => {
  it('skins.css is the generator output for skins.json (run build-skins.mjs after editing the JSON)', () => {
    expect(css).toBe(renderSkinsCss(data));
  });

  it('has the 12 shared skin ids, in the same order as the JSON, and no gradient skin', () => {
    expect(data.skins).toHaveLength(12);
    expect(data.skins.map(skin => skin.id)).toEqual([...SKIN_IDS]);
    expect(new Set(SKIN_IDS).size).toBe(12);
    expect(tokenVars).toHaveLength(63);
    expect(read('skins.json') + css + read('backdrop-skins.css')).not.toMatch(/linear-gradient|sidebar\.image|--sidebar-bg-image/);
  });

  it.each([...SKIN_IDS])('%s resolves to every token, scoped to body and to a preview', id => {
    const skin = data.skins.find(entry => entry.id === id)!;
    const rule = ruleFor(id);
    expect(css).toContain(`body[data-skin="${id}"],\n[data-skin-scope="${id}"] {`);
    for (const cssVar of tokenVars) {
      expect(rule.has(cssVar), `${id} lacks ${cssVar}`).toBe(true);
      expect(rule.get(cssVar)).not.toBe('');
    }
    expect(Object.keys(skin.tokens)).toHaveLength(tokenVars.length);
    expect(rule.get('--accent-h')).toBe(String(skin.accentHue));
    expect(rule.get('--accent-c')).toBe(String(skin.accentChroma));
    expect(rule.get('color-scheme')).toBe(skin.mode);
    for (const [copy] of CONTENT_COPIES as [string, string][]) expect(rule.has(copy), `${id} lacks ${copy}`).toBe(true);
  });

  it('writes every plain colour as the same colour in oklch() (8-bit exact), the rest verbatim', () => {
    const tokens = Array.isArray(data.tokens) ? data.tokens : Object.entries(data.tokens).map(([key, token]) => ({ key, cssVar: token.cssVar }));
    let colours = 0;
    for (const skin of data.skins) {
      const rule = ruleFor(skin.id);
      for (const { key, cssVar } of tokens) {
        const value = skin.tokens[key]!;
        const written = rule.get(cssVar)!;
        const hex = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(value);
        if (!hex) { expect(written, `${skin.id} ${key}`).toBe(value); continue; }
        colours += 1;
        const parsed = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+|none)(?: \/ ([\d.]+))?\)$/.exec(written);
        expect(parsed, `${skin.id} ${key}: ${written}`).not.toBeNull();
        const [, l, c, h, alpha] = parsed!;
        const rgb = (srgbFromOklch(Number(l), Number(c), h === 'none' ? 0 : Number(h)) as number[])
          .map(channel => Math.round(Math.min(1, Math.max(0, channel)) * 255).toString(16).padStart(2, '0')).join('');
        expect(`#${rgb}`, `${skin.id} ${key}`).toBe(`#${hex[1]!.toLowerCase()}`);
        if (hex[2]) expect(Math.round(Number(alpha) * 255), `${skin.id} ${key} alpha`).toBe(parseInt(hex[2], 16));
        else expect(alpha).toBeUndefined();
        // A neutral colour has no hue, so oklch() mixes take the other one.
        if (Number(c) < 0.00005) expect(h).toBe('none');
      }
    }
    expect(colours).toBeGreaterThan(12 * 40);
  });

  it('matches the shared catalog: mode, material, vibrancy, partner, accent and translucency range', () => {
    for (const entry of SKIN_CATALOG) {
      const skin = data.skins.find(candidate => candidate.id === entry.id)!;
      expect({
        name: entry.name, mode: entry.mode, partner: entry.partner, material: entry.material,
        vibrancy: entry.vibrancy, accentHue: entry.accentHue, accentChroma: entry.accentChroma,
      }).toEqual({
        name: skin.name, mode: skin.mode, partner: skin.partner, material: skin.sidebar.material,
        vibrancy: skin.sidebar.vibrancy, accentHue: skin.accentHue, accentChroma: skin.accentChroma,
      });
      expect(entry.translucency).toEqual(skin.sidebar.translucency);
    }
  });

  it('clamps the slider ranges as skins.json says (Harbor/Spruce 80–95, Terracotta 90–95, the others 40–95)', () => {
    const ranges = Object.fromEntries(data.skins
      .map(skin => [skin.id, [skin.sidebar.translucency.minOpacity, skin.sidebar.translucency.maxOpacity]]));
    expect(ranges.harbor).toEqual([0.8, 0.95]);
    expect(ranges.spruce).toEqual([0.8, 0.95]);
    expect(ranges.terracotta).toEqual([0.9, 0.95]);
    for (const [id, range] of Object.entries(ranges)) {
      if (!['harbor', 'spruce', 'terracotta'].includes(id)) expect(range, id).toEqual([0.4, 0.95]);
    }
  });

  it('pairs a light and a dark skin to one theme, each skin once', () => {
    expect(PLAIN_THEMES).toHaveLength(6);
    expect(PLAIN_THEMES.flatMap(pair => [pair.light, pair.dark]).sort()).toEqual([...SKIN_IDS].sort());
    for (const { light, dark } of PLAIN_THEMES) {
      const [day, night] = [light, dark].map(id => SKIN_CATALOG.find(skin => skin.id === id)!);
      expect([day!.mode, day!.partner, night!.mode, night!.partner]).toEqual(['light', dark, 'dark', light]);
    }
  });

  it('keeps the light skins as they were shipped with 0.8.2 (without the gradient token)', () => {
    const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    expect(sha(data.skins.filter(skin => skin.mode === 'light'))).toBe('2764a2481290e1eddcb816e54318be983554e437b1657d43cba8d7c249082383');
  });

  it('the 28 Slack themes are a set of their own, outside the catalog and its stylesheets', () => {
    expect(SLACK_PRESETS).toHaveLength(28);
    const catalogIds = new Set<string>(data.skins.map(skin => skin.id));
    for (const theme of SLACK_PRESETS) {
      expect(catalogIds.has(theme.id) || catalogIds.has(presetSkinId(theme)), theme.id).toBe(false);
    }
    for (const file of ['skins.json', 'skins.css', 'backdrop-skins.css']) expect(read(file), file).not.toMatch(/slack/i);
    // slack.css never reaches another skin: each selector asks for a slack- skin.
    const rules = read('slack.css').replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors = [...rules.matchAll(/([^{}]+)\{/g)].map(match => match[1]!.trim()).filter(selector => !selector.startsWith('@'));
    expect(selectors.length).toBeGreaterThan(40);
    for (const selector of selectors) {
      // Commas inside :is(...) do not separate selectors.
      let depth = 0;
      const parts = [...selector.replace(/\s*\n\s*/g, ' ')].map(char => {
        depth += char === '(' ? 1 : char === ')' ? -1 : 0;
        return char === ',' && depth === 0 ? '\n' : char;
      }).join('').split(/\n+/).map(part => part.trim()).filter(Boolean);
      for (const part of parts) {
        expect(part, selector).toMatch(/^body\[data-skin\^="slack-"\]/);
      }
    }
  });

  it('names and describes every skin in English exactly as skins.json does', () => {
    const strings = EN as Record<string, string>;
    for (const skin of data.skins) {
      expect(strings[`skins.${skin.id}.name`]).toBe(skin.name);
      expect(strings[`skins.${skin.id}.character`]).toBe(skin.character);
    }
  });
});
