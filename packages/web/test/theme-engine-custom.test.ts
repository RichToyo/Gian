// v0.8.4 custom theme: four slot colours derive the full token set per
// mode (own OKLCH ramps), with lightness-only contrast correction, the
// window gradient backdrop and the darker sidebar.

import { describe, expect, it } from 'vitest';
import { hexToOklch, hueDelta } from '../src/theme-engine/color.js';
import { TOKEN_KEYS } from '../src/theme-engine/gate.js';
import {
  correctSlots, darkerSidebarAvailable, deriveCustomTheme, passesGate, readCustomTheme, STARTER_CUSTOM_THEME,
  toCustomThemeSetting, type CustomTheme, type SlotColors, type ThemeMode,
} from '../src/theme-engine/custom.js';
import { customThemeVars } from '../src/theme-engine/apply.js';

const MODES: ThemeMode[] = ['light', 'dark'];
const theme = (colors: SlotColors, windowGradient = true, darkerSidebar = false): CustomTheme => ({ colors, windowGradient, darkerSidebar });

/** Every variant a theme can be shown in, for a mode. */
function variants(colors: SlotColors, mode: ThemeMode): CustomTheme[] {
  const list = [theme(colors, true), theme(colors, false)];
  if (darkerSidebarAvailable(mode, colors[0])) list.push(theme(colors, true, true));
  return list;
}

const SAMPLES: SlotColors[] = [
  STARTER_CUSTOM_THEME.colors,
  ['#1B2E6E', '#E07A1F', '#9DBF2A', '#C2185B'],
  ['#C6EBA0', '#A0522D', '#5FAF2E', '#D81B60'],
  ['#262A6B', '#7C4DFF', '#7FB800', '#F06A3B'],
  ['#A7E0B5', '#6A5ACD', '#9DBF2A', '#E53935'],
  ['#1E2A66', '#D81B60', '#00FFFF', '#FFFF00'],
  ['#664F00', '#E07A1F', '#7FB800', '#B23A48'],
];

const EXTREMES: SlotColors[] = [
  ['#FFFFFF', '#FFFFFF', '#FFFFFF', '#FFFFFF'],
  ['#000000', '#000000', '#000000', '#000000'],
  ['#FFFF00', '#FFFF00', '#00FFFF', '#FFFF00'],
  ['#808080', '#808080', '#808080', '#808080'],
  ['#0000FF', '#FF0000', '#00FF00', '#FF00FF'],
];

describe('readCustomTheme (strict, as the Host stores it)', () => {
  const valid = { colors: ['#262a6b', '#3D5AFE', '#455C00', '#E53935'], window_gradient: true, darker_sidebar: false };

  it('reads a valid setting and upper-cases the colours', () => {
    expect(readCustomTheme(valid)).toEqual({ colors: ['#262A6B', '#3D5AFE', '#455C00', '#E53935'], windowGradient: true, darkerSidebar: false });
  });

  it('round-trips through toCustomThemeSetting', () => {
    expect(readCustomTheme(toCustomThemeSetting(STARTER_CUSTOM_THEME))).toEqual(STARTER_CUSTOM_THEME);
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', '#123456'],
    ['three colours', { ...valid, colors: valid.colors.slice(0, 3) }],
    ['five colours', { ...valid, colors: [...valid.colors, '#000000'] }],
    ['a 3-digit colour', { ...valid, colors: ['#123', ...valid.colors.slice(1)] }],
    ['a colour without #', { ...valid, colors: ['123456', ...valid.colors.slice(1)] }],
    ['an alpha colour', { ...valid, colors: ['#12345678', ...valid.colors.slice(1)] }],
    ['a non-string colour', { ...valid, colors: [123456, ...valid.colors.slice(1)] }],
    ['a missing flag', { colors: valid.colors, window_gradient: true }],
    ['a non-boolean flag', { ...valid, darker_sidebar: 'yes' }],
  ])('rejects %s', (_label, value) => {
    expect(readCustomTheme(value)).toBeNull();
  });
});

describe('darker sidebar availability', () => {
  it('needs light mode and a dark navigation colour', () => {
    expect(darkerSidebarAvailable('light', '#262A6B')).toBe(true);
    expect(darkerSidebarAvailable('light', '#A7E0B5')).toBe(false);
    expect(darkerSidebarAvailable('dark', '#262A6B')).toBe(false);
    expect(darkerSidebarAvailable('light', 'nope')).toBe(false);
  });
});

describe('deriveCustomTheme', () => {
  it('derives every catalog token, deterministically', () => {
    for (const mode of MODES) {
      const a = deriveCustomTheme(STARTER_CUSTOM_THEME, mode);
      expect(Object.keys(a.tokens).sort()).toEqual([...TOKEN_KEYS].sort());
      expect(deriveCustomTheme(STARTER_CUSTOM_THEME, mode).tokens).toEqual(a.tokens);
    }
  });

  it('the starter theme passes in both modes; only dark mode lifts the presence green', () => {
    for (const mode of MODES) {
      for (const variant of variants(STARTER_CUSTOM_THEME.colors, mode)) {
        const derived = deriveCustomTheme(variant, mode);
        expect(passesGate(derived)).toBe(true);
        expect(derived.adjusted).toEqual(mode === 'light' ? [] : ['presence']);
      }
    }
  });

  it('picks the sidebar style from mode, gradient and darker sidebar', () => {
    const colors = STARTER_CUSTOM_THEME.colors;
    expect(deriveCustomTheme(theme(colors, true), 'light').style).toBe('frost-light');
    expect(deriveCustomTheme(theme(colors, true, true), 'light').style).toBe('deep');
    expect(deriveCustomTheme(theme(colors, true, true), 'dark').style).toBe('frost-dark');
    expect(deriveCustomTheme(theme(colors, false, true), 'light').style).toBe('solid');
    // A pale navigation colour cannot get the darker sidebar.
    expect(deriveCustomTheme(theme(SAMPLES[4]!, true, true), 'light').style).toBe('frost-light');
  });

  it('drops the gradient when the environment forces the solid frame', () => {
    const derived = deriveCustomTheme(theme(STARTER_CUSTOM_THEME.colors, true), 'light', false);
    expect(derived.gradient).toBeNull();
    expect(derived.style).toBe('solid');
    expect(passesGate(derived)).toBe(true);
  });

  it('emits backdrop variables only with the gradient on', () => {
    const on = new Map(customThemeVars(deriveCustomTheme(theme(STARTER_CUSTOM_THEME.colors, true), 'light')));
    const off = new Map(customThemeVars(deriveCustomTheme(theme(STARTER_CUSTOM_THEME.colors, false), 'light')));
    expect(on.get('--wg-image')).toMatch(/conic-gradient/);
    expect(off.has('--wg-image')).toBe(false);
    expect(off.get('--accent')).toBeDefined();
  });

  it.each(SAMPLES.map((colors, i) => [i, colors] as const))('sample %i passes every variant in both modes once corrected', (_i, colors) => {
    for (const mode of MODES) {
      const corrected = correctSlots(colors, mode).colors;
      for (const variant of variants(corrected, mode)) {
        const failures = deriveCustomTheme(variant, mode).results.filter(result => !result.pass).map(result => result.id);
        expect(failures).toEqual([]);
      }
    }
  });

  it.each(EXTREMES.map((colors, i) => [i, colors] as const))('extreme %i still passes once corrected', (_i, colors) => {
    for (const mode of MODES) {
      const corrected = correctSlots(colors, mode).colors;
      for (const variant of variants(corrected, mode)) expect(passesGate(deriveCustomTheme(variant, mode))).toBe(true);
    }
  });
});

describe('correctSlots', () => {
  it('moves lightness only: chromatic slots keep their hue', () => {
    for (const colors of [...SAMPLES, ...EXTREMES]) {
      for (const mode of MODES) {
        const corrected = correctSlots(colors, mode).colors;
        corrected.forEach((color, i) => {
          const before = hexToOklch(colors[i]!);
          const after = hexToOklch(color);
          if (before.c > 0.04 && after.c > 0.04) expect(Math.abs(hueDelta(before.h, after.h))).toBeLessThan(6);
        });
      }
    }
  });

  it('keeps navigation as entered and names the slots it moved', () => {
    const result = correctSlots(['#FFFFFF', '#FFFF00', '#FFFF00', '#FFFF00'], 'light');
    expect(result.colors[0]).toBe('#FFFFFF');
    expect(result.adjusted).toEqual(expect.arrayContaining(['selection']));
    expect(result.adjusted).not.toContain('navigation');
  });

  it('is stable: correcting corrected colours changes nothing', () => {
    for (const colors of SAMPLES) {
      for (const mode of MODES) {
        const once = correctSlots(colors, mode);
        const twice = correctSlots(once.colors, mode);
        expect(twice.colors).toEqual(once.colors);
        expect(twice.adjusted).toEqual([]);
      }
    }
  });
});
