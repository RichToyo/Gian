// v0.8.4 theme engine: colour math, the contrast gate and the window
// gradient of the built-in skins. The gate's token set and checks must stay
// the catalog's (skins.json); the generated backdrop-skins.css must match a
// fresh render; every built-in skin passes every check with the window
// gradient on and off.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SKIN_IDS } from '@gian/shared';
// @ts-expect-error: plain ESM build script without types (tests are not typechecked).
import { CONTENT_COPIES as BUILD_CONTENT_COPIES } from '../src/styles/skins/build-skins.mjs';
import {
  composite, contrast, gamutMap, hexToOklch, hueDelta, inGamut, oklchToHex, oklchToSrgbRaw, paint, parseHex,
  srgbToOklch, toHex, toSlotHex,
} from '../src/theme-engine/color.js';
import {
  backgrounds, CONTENT_CHECKS, correctLightness, correctTokens, evaluate, TOKEN_CSS_VARS, TOKEN_KEYS,
} from '../src/theme-engine/gate.js';
import { buildBackdrop, sidebarOverlay, toBand } from '../src/theme-engine/backdrop.js';
import { bandFor, renderBackdropCss, SKIN_TUNING, skinBackdrop, type CatalogData } from '../src/theme-engine/skin-backdrops.js';
import { CONTENT_COPIES } from '../src/theme-engine/apply.js';
import { presetSkinId, SLACK_PRESETS } from '../src/theme-engine/slack-themes.js';

const read = (file: string) => readFileSync(`src/styles/skins/${file}`, 'utf8');
const data = JSON.parse(read('skins.json')) as CatalogData & {
  tokens: { key: string; cssVar: string }[];
  checks: { id: string; fg: string; on: string[]; min: number }[];
};

describe('colour math', () => {
  it('parses 3-, 6- and 8-digit hex, with or without #, any case', () => {
    expect(parseHex('#fff')).toEqual({ rgb: [1, 1, 1], alpha: 1 });
    expect(parseHex('000000')!.rgb).toEqual([0, 0, 0]);
    expect(toHex(parseHex('#AbCdEf')!.rgb)).toBe('#abcdef');
    expect(parseHex('#11223380')!.alpha).toBeCloseTo(128 / 255, 5);
    for (const bad of ['', '#', '#12', '#1234', '#12345', '#1234567', 'red', '#ggg', 'rgb(0,0,0)']) expect(parseHex(bad)).toBeNull();
  });

  it('formats slot colours as upper-case #RRGGBB', () => {
    expect(toSlotHex(paint('#3d5afe').rgb)).toBe('#3D5AFE');
  });

  it('round-trips sRGB through OKLCH', () => {
    for (const hex of ['#000000', '#ffffff', '#3d5afe', '#e53935', '#455c00', '#7f7f7f', '#a7e0b5', '#262a6b']) {
      expect(oklchToHex(hexToOklch(hex))).toBe(hex);
    }
  });

  it('computes WCAG contrast', () => {
    expect(contrast([0, 0, 0], [1, 1, 1])).toBeCloseTo(21, 5);
    expect(contrast(paint('#777777').rgb, [1, 1, 1])).toBeCloseTo(4.48, 2);
    expect(contrast(paint('#767676').rgb, [1, 1, 1])).toBeGreaterThanOrEqual(4.5);
  });

  it('composites in gamma-encoded sRGB', () => {
    expect(composite({ rgb: [0, 0, 0], alpha: 0.5 }, [1, 1, 1])).toEqual([0.5, 0.5, 0.5]);
  });

  it('gamut-maps by chroma only, keeping lightness and hue', () => {
    const wild = { l: 0.7, c: 0.4, h: 145 };
    const mapped = gamutMap(wild);
    expect(mapped.l).toBe(0.7);
    expect(mapped.h).toBe(145);
    expect(mapped.c).toBeLessThan(0.4);
    expect(inGamut(oklchToSrgbRaw(mapped))).toBe(true);
  });

  it('measures hue distance the short way round', () => {
    expect(hueDelta(350, 10)).toBe(20);
    expect(hueDelta(10, 350)).toBe(-20);
  });
});

describe('the gate mirrors the skin catalog', () => {
  it('has the catalog token set in its order, with the same CSS properties', () => {
    expect([...TOKEN_KEYS]).toEqual(data.tokens.map(token => token.key));
    for (const token of data.tokens) expect(TOKEN_CSS_VARS[token.key as keyof typeof TOKEN_CSS_VARS]).toBe(token.cssVar);
  });

  it('has the catalog checks (ids, pairs, minimums)', () => {
    expect(CONTENT_CHECKS.map(check => ({ id: check.id, fg: check.fg, on: [...check.on], min: check.min })))
      .toEqual(data.checks.map(check => ({ id: check.id, fg: check.fg, on: check.on, min: check.min })));
  });

  it('keeps the frame zone copies equal to build-skins.mjs', () => {
    expect(CONTENT_COPIES.map(([name, key]) => [name, key])).toEqual(BUILD_CONTENT_COPIES);
  });

  it('composites layers right to left', () => {
    const bgs = backgrounds(['top', 'base'], { top: '#00000080', base: '#ffffff' }, {});
    expect(bgs).toHaveLength(1);
    expect(bgs[0]![0]).toBeCloseTo(1 - 128 / 255, 5);
  });

  it('corrects by lightness only: the hue stays', () => {
    const start = paint('#7fb800');
    const result = correctLightness(start, [{ bgs: [[1, 1, 1]], min: 4.5 }]);
    expect(result.ok).toBe(true);
    const before = srgbToOklch(start.rgb);
    const after = srgbToOklch(result.paint.rgb);
    expect(after.l).toBeLessThan(before.l);
    expect(Math.abs(hueDelta(before.h, after.h))).toBeLessThan(2);
    expect(contrast(result.paint.rgb, [1, 1, 1])).toBeGreaterThanOrEqual(4.5);
  });

  it('corrects only the tokens it may move', () => {
    const tokens: Record<string, string> = { 'text.primary': '#f06a3b', 'surface.base': '#ffffff' };
    const checks = [{ id: 'x', fg: 'text.primary', on: ['surface.base'], min: 4.5 }];
    expect(correctTokens({ ...tokens }, checks, {}, new Set())).toEqual([]);
    const fixed = { ...tokens };
    const corrections = correctTokens(fixed, checks, {}, new Set(['text.primary']));
    expect(corrections).toHaveLength(1);
    expect(fixed['surface.base']).toBe('#ffffff');
    expect(evaluate(checks, fixed).every(result => result.pass)).toBe(true);
  });
});

describe('window gradient backdrop', () => {
  it('maps palette colours into the band, keeping their hue', () => {
    const source = hexToOklch('#e53935');
    const light = toBand(source, 'light', 0);
    const dark = toBand(source, 'dark', 0);
    expect(light.l).toBeGreaterThan(0.8);
    expect(dark.l).toBeLessThan(0.35);
    expect(Math.abs(hueDelta(light.h, source.h))).toBeLessThan(1);
  });

  it('layers a radial wash and bloom over a conic sweep', () => {
    const backdrop = buildBackdrop(['#262a6b', '#3d5afe', '#455c00', '#e53935'].map(hexToOklch), 'light');
    expect(backdrop.image).toMatch(/^radial-gradient\(.+\), radial-gradient\(.+\), conic-gradient\(in oklab from \d+deg at /);
    expect(backdrop.samples.length).toBeGreaterThan(100);
  });

  it('frosts the sidebar per style', () => {
    const navigation = hexToOklch('#7c4dff');
    expect(sidebarOverlay('frost-light', navigation).alpha).toBeLessThan(0.6);
    expect(srgbToOklch(sidebarOverlay('frost-dark', navigation).rgb).l).toBeLessThan(0.2);
    const deep = srgbToOklch(sidebarOverlay('deep', navigation).rgb);
    expect(deep.l).toBeLessThan(0.35);
    expect(Math.abs(hueDelta(deep.h, navigation.h))).toBeLessThan(3);
  });
});

describe('built-in skins on the window gradient', () => {
  it('tunes every catalog skin (and nothing else)', () => {
    expect(Object.keys(SKIN_TUNING).sort()).toEqual([...SKIN_IDS].sort());
    expect(data.skins).toHaveLength(12);
  });

  it('leaves the 28 Slack themes out: their measured colours are never tuned or corrected', () => {
    expect(SLACK_PRESETS).toHaveLength(28);
    for (const theme of SLACK_PRESETS) {
      expect(SKIN_TUNING).not.toHaveProperty([theme.id]);
      expect(SKIN_TUNING).not.toHaveProperty([presetSkinId(theme)]);
    }
  });

  it('backdrop-skins.css is the generated file (run build-backdrop.mjs)', () => {
    expect(read('backdrop-skins.css')).toBe(renderBackdropCss(data));
  });

  it('picks the band and sidebar style from the frame', () => {
    const byId = (id: string) => data.skins.find(skin => skin.id === id)!;
    expect(bandFor(byId('default-light'))).toEqual({ band: 'light', style: 'frost-light' });
    expect(bandFor(byId('harbor'))).toEqual({ band: 'dark', style: 'deep' });
    expect(bandFor(byId('basalt'))).toEqual({ band: 'dark', style: 'frost-dark' });
  });

  for (const skin of data.skins) {
    it(`${skin.id}: chrome, solid fallback and content pass AA`, () => {
      const result = skinBackdrop(skin, data);
      const failures = [...result.chrome.results, ...result.off.results, ...result.content]
        .filter(check => !check.pass).map(check => `${check.id} ${check.ratio.toFixed(2)} < ${check.min}`);
      expect(failures).toEqual([]);
      // Corrections move lightness only.
      for (const correction of [...result.chrome.corrections, ...result.off.corrections]) {
        const from = srgbToOklch(paint(correction.from).rgb);
        const to = srgbToOklch(paint(correction.to).rgb);
        if (from.c > 0.03 && to.c > 0.03) expect(Math.abs(hueDelta(from.h, to.h))).toBeLessThan(4);
      }
    });
  }
});
