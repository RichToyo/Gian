// v0.8.2 WS-6a: the 20-skin token maps (styles/skins/skins.css) are
// generated from skins.json, the design spec's catalog copied verbatim.
// These checks keep the CSS, the JSON, the shared catalog the Host and the
// web resolve skins with, and the English names in step.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SKIN_CATALOG, SKIN_IDS } from '@gian/shared';
import { EN } from '../src/i18n/en.js';
// @ts-expect-error: plain ESM build script without types (tests are not typechecked).
import { CONTENT_COPIES, renderSkinsCss, srgbFromOklch } from '../src/styles/skins/build-skins.mjs';

// Vitest runs from packages/web.
const read = (file: string) => readFileSync(`src/styles/skins/${file}`, 'utf8');
const data = JSON.parse(read('skins.json')) as {
  tokens: { key: string; cssVar: string }[] | Record<string, { cssVar: string }>;
  skins: {
    id: string; name: string; mode: 'light' | 'dark'; character: string; partner: string;
    accentHue: number; accentChroma: number;
    sidebar: { kind: string; material: string; vibrancy: string | null; translucency: Record<string, unknown> };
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

  it('has the 20 shared skin ids, in the same order as the JSON', () => {
    expect(data.skins.map(skin => skin.id)).toEqual([...SKIN_IDS]);
    expect(tokenVars.length).toBeGreaterThanOrEqual(64);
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
    expect(colours).toBeGreaterThan(20 * 40);
  });

  it('matches the shared catalog: mode, kind, material, vibrancy, partner, accent and translucency range', () => {
    for (const entry of SKIN_CATALOG) {
      const skin = data.skins.find(candidate => candidate.id === entry.id)!;
      expect({
        name: entry.name, mode: entry.mode, partner: entry.partner, kind: entry.kind, material: entry.material,
        vibrancy: entry.vibrancy, accentHue: entry.accentHue, accentChroma: entry.accentChroma,
      }).toEqual({
        name: skin.name, mode: skin.mode, partner: skin.partner, kind: skin.sidebar.kind, material: skin.sidebar.material,
        vibrancy: skin.sidebar.vibrancy, accentHue: skin.accentHue, accentChroma: skin.accentChroma,
      });
      const { reason: _sharedReason, ...shared } = entry.translucency as Record<string, unknown>;
      const { reason: _jsonReason, ...json } = skin.sidebar.translucency;
      expect(shared).toEqual(json);
    }
  });

  it('clamps the slider ranges as skins.json says (Harbor/Spruce 80–95, Terracotta 90–95, other solid skins 40–95)', () => {
    const ranges = Object.fromEntries(data.skins
      .filter(skin => skin.sidebar.kind === 'solid')
      .map(skin => [skin.id, [skin.sidebar.translucency.minOpacity, skin.sidebar.translucency.maxOpacity]]));
    expect(ranges.harbor).toEqual([0.8, 0.95]);
    expect(ranges.spruce).toEqual([0.8, 0.95]);
    expect(ranges.terracotta).toEqual([0.9, 0.95]);
    for (const [id, range] of Object.entries(ranges)) {
      if (!['harbor', 'spruce', 'terracotta'].includes(id)) expect(range, id).toEqual([0.4, 0.95]);
    }
    for (const skin of data.skins.filter(entry => entry.sidebar.kind === 'gradient')) {
      expect(skin.sidebar.translucency).toMatchObject({ adjustable: false, locked: true, default: false });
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
