// v0.8.2 WS-6a: the skin token maps (styles/skins/skins.css) are
// generated from skins.json, the skin catalog: the 0.8.2 design spec's 20
// skins (frozen) plus the 12 gradient skins of 0.8.3, which
// catalog/build-catalog.mjs generates from catalog/skins-0.8.3.mjs.
// These checks keep the CSS, the JSON, the shared catalog the Host and the
// web resolve skins with, and the English names in step.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GRADIENT_TRANSLUCENCY_REASON, SKIN_CATALOG, SKIN_IDS } from '@gian/shared';
import { EN } from '../src/i18n/en.js';
// @ts-expect-error: plain ESM build script without types (tests are not typechecked).
import { CONTENT_COPIES, renderSkinsCss, srgbFromOklch } from '../src/styles/skins/build-skins.mjs';
// @ts-expect-error: plain ESM build script without types (tests are not typechecked).
import { FROZEN_082_IDS, buildCatalog, frameDistance, measure } from '../src/styles/skins/catalog/build-catalog.mjs';
// @ts-expect-error: plain ESM module without types (tests are not typechecked).
import { SKINS_083 } from '../src/styles/skins/catalog/skins-0.8.3.mjs';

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

  it('has the 32 shared skin ids, in the same order as the JSON (append-only: the 0.8.2 skins first)', () => {
    expect(data.skins).toHaveLength(32);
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

  it('skins.json is the catalog generator output (run catalog/build-catalog.mjs after editing skins-0.8.3.mjs)', () => {
    expect(`${JSON.stringify(buildCatalog(data), null, 2)}\n`).toBe(read('skins.json'));
  });

  it('keeps the 20 skins of 0.8.2 and the catalog schema byte for byte (saved settings and the 0.8.2 look stay as shipped)', () => {
    const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const old = data.skins.filter(skin => (FROZEN_082_IDS as string[]).includes(skin.id));
    expect(old.map(skin => skin.id)).toEqual(FROZEN_082_IDS);
    expect(sha(old)).toBe('dc3721b4e43aa537aa8d29ebddb689a3325d62b0dc8f3a9cafcdfa1b4d799c33');
    const full = data as unknown as Record<string, unknown>;
    expect(sha({
      checks: full.checks, tokens: full.tokens, gradientSampling: full.gradientSampling,
      translucency: full.translucency, vibrancyBackdrops: full.vibrancyBackdrops, defaults: full.defaults,
    })).toBe('955af5d92ec0ed12655cf877d069a76520954d20b57dcfba7e94106c1dd16ccc');
  });

  describe('the 12 gradient skins of 0.8.3', () => {
    const added = data.skins.filter(skin => !(FROZEN_082_IDS as string[]).includes(skin.id));

    it('are 7 light and 5 dark gradient skins, locked opaque with the 0.8.2 reason', () => {
      expect(added.map(skin => skin.id)).toEqual((SKINS_083 as { id: string }[]).map(def => def.id));
      expect(added.filter(skin => skin.mode === 'light')).toHaveLength(7);
      expect(added.filter(skin => skin.mode === 'dark')).toHaveLength(5);
      for (const skin of added) {
        expect(skin.sidebar).toMatchObject({ kind: 'gradient', material: 'gradient', vibrancy: null });
        expect(skin.sidebar.translucency).toEqual({ adjustable: false, locked: true, default: false, reason: GRADIENT_TRANSLUCENCY_REASON });
        expect(skin.tokens['sidebar.image']).toMatch(/linear-gradient\(/);
      }
    });

    it.each(added.map(skin => skin.id))('%s passes all 50 WCAG checks on every frame sample (text 4.5:1, UI 3:1)', id => {
      const skin = data.skins.find(entry => entry.id === id)!;
      const results = measure(skin, data) as { id: string; min: number; ratio: number; pass: boolean; samples: number }[];
      expect(results).toHaveLength(50);
      expect(results[0]!.samples).toBe(539);
      expect(results.filter(result => !result.pass).map(result => `${result.id} ${result.ratio.toFixed(2)}`)).toEqual([]);
      for (const check of ['sb/fg', 'sb/muted', 'sb/hover', 'sb/active', 'sb/badge-text', 'accent/fg', 'accent/fg-hover', 'badge']) {
        expect(results.find(result => result.id === check)!.ratio, check).toBeGreaterThanOrEqual(4.5);
      }
      for (const check of ['sb/focus', 'sb/badge', 'focus/base', 'accent/ui', 'control/base']) {
        expect(results.find(result => result.id === check)!.ratio, check).toBeGreaterThanOrEqual(3);
      }
      expect((skin as unknown as { contrast: { failures: string[] } }).contrast.failures).toEqual([]);
    });

    it('each frame stays clearly apart from every other gradient skin of its mode (mean OKLab distance >= 5)', () => {
      const gradients = data.skins.filter(skin => skin.sidebar.kind === 'gradient');
      for (const skin of added) {
        for (const other of gradients.filter(entry => entry.mode === skin.mode && entry.id !== skin.id)) {
          expect(frameDistance(skin, other), `${skin.id} vs ${other.id}`).toBeGreaterThanOrEqual(5);
        }
      }
    });
  });

  it('names and describes every skin in English exactly as skins.json does', () => {
    const strings = EN as Record<string, string>;
    for (const skin of data.skins) {
      expect(strings[`skins.${skin.id}.name`]).toBe(skin.name);
      expect(strings[`skins.${skin.id}.character`]).toBe(skin.character);
    }
  });
});
