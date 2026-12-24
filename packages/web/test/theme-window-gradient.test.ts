// v0.8.4 theme.ts: the window gradient switch (built-in skins follow the
// app-wide setting, default on for gradient skins; the custom theme follows
// its own switch), the platform fallback, and painting the custom theme as
// inline tokens that leave no trace when switching away.

import { afterEach, describe, expect, it } from 'vitest';
import { getSkinEntry } from '@gian/shared';
import {
  applyAppearance, readAppearance, setCustomThemeDraft, shownCustomTheme, skinAttributes, frameState,
  themeEngineConfig, windowGradientState, type AppearanceConfig,
} from '../src/theme.js';
import { STARTER_CUSTOM_THEME, toCustomThemeSetting } from '../src/theme-engine/custom.js';

const PLAIN = { vibrancy: false, reducedTransparency: false, increasedContrast: false };
const MAC = { vibrancy: true, reducedTransparency: false, increasedContrast: false };
const CUSTOM = toCustomThemeSetting(STARTER_CUSTOM_THEME);
const config = (value: Record<string, unknown>) => value as AppearanceConfig;

afterEach(() => {
  setCustomThemeDraft(null);
  document.body.removeAttribute('style');
});

describe('readAppearance with theme engine keys', () => {
  it('reads nothing extra when they are absent', () => {
    const read = readAppearance({ appearance_mode: 'light', skin_light: 'default-light', skin_dark: 'default-dark' });
    expect(read.custom).toBeUndefined();
    expect(read.custom_light).toBeUndefined();
    expect(read.window_gradient).toBeUndefined();
  });

  it('reads the custom theme, where it is used, and the gradient switch', () => {
    const read = readAppearance(config({ appearance_mode: 'light', skin_light: 'custom', skin_dark: 'default-dark', custom_theme: CUSTOM, window_gradient: false }));
    expect(read.custom).toEqual(STARTER_CUSTOM_THEME);
    expect(read.custom_light).toBe(true);
    expect(read.custom_dark).toBeUndefined();
    // Catalog readers fall back to the mode's default skin.
    expect(read.skin_light).toBe('default-light');
    expect(read.window_gradient).toBe(false);
  });

  it('ignores skin_light=custom without a stored theme, and a malformed theme', () => {
    expect(readAppearance(config({ appearance_mode: 'light', skin_light: 'custom', skin_dark: 'default-dark' })).custom_light).toBeUndefined();
    const malformed = readAppearance(config({ appearance_mode: 'light', skin_light: 'custom', skin_dark: 'default-dark', custom_theme: { colors: ['#fff'] } }));
    expect(malformed.custom).toBeUndefined();
    expect(malformed.custom_light).toBeUndefined();
  });

  it('themeEngineConfig picks the keys off an untyped config', () => {
    expect(themeEngineConfig({ custom_theme: CUSTOM, window_gradient: true, theme: 'dark' })).toEqual({ custom_theme: CUSTOM, window_gradient: true });
    expect(themeEngineConfig(null)).toEqual({ custom_theme: undefined, window_gradient: null });
  });
});

describe('windowGradientState', () => {
  const gradientSkin = getSkinEntry('lagoon-iris');
  const solidSkin = getSkinEntry('default-light');

  it('defaults on for gradient skins and off for solid ones', () => {
    expect(windowGradientState(gradientSkin, {}, PLAIN)).toMatchObject({ on: true, defaultOn: true, overridden: false });
    expect(windowGradientState(solidSkin, {}, PLAIN)).toMatchObject({ on: false, defaultOn: false, overridden: false });
  });

  it('follows the app-wide setting for every built-in skin', () => {
    expect(windowGradientState(solidSkin, { window_gradient: true }, PLAIN)).toMatchObject({ on: true, overridden: true });
    expect(windowGradientState(gradientSkin, { window_gradient: false }, PLAIN)).toMatchObject({ on: false, overridden: true });
  });

  it('falls back to solid under reduced transparency or increased contrast', () => {
    for (const env of [{ ...PLAIN, reducedTransparency: true }, { ...PLAIN, increasedContrast: true }]) {
      expect(windowGradientState(gradientSkin, { window_gradient: true }, env)).toMatchObject({ on: false, wanted: true, forced: true });
    }
  });

  it('the custom theme follows its own switch', () => {
    expect(windowGradientState(solidSkin, { window_gradient: false }, PLAIN, STARTER_CUSTOM_THEME).on).toBe(true);
    expect(windowGradientState(solidSkin, { window_gradient: true }, PLAIN, { ...STARTER_CUSTOM_THEME, windowGradient: false }).on).toBe(false);
  });

  it('turns glass off under the backdrop', () => {
    const skin = getSkinEntry('default-light');
    const frame = frameState(skin, { sidebar_translucency: 'on' }, MAC);
    expect(frame.glass).toBe(true);
    const on = windowGradientState(skin, { window_gradient: true }, MAC);
    expect(skinAttributes(skin, frame, on)).toMatchObject({ 'data-glass': 'off', 'data-window-gradient': 'on' });
    const off = windowGradientState(skin, { window_gradient: false }, MAC);
    expect(skinAttributes(skin, frame, off)).toMatchObject({ 'data-glass': 'on', 'data-window-gradient': 'off' });
  });
});

describe('applyAppearance with the window gradient and the custom theme', () => {
  it('marks body with the window gradient', () => {
    applyAppearance(document.body, { appearance_mode: 'light', skin_light: 'lagoon-iris', skin_dark: 'default-dark' }, false, PLAIN);
    expect(document.body.getAttribute('data-window-gradient')).toBe('on');
    applyAppearance(document.body, config({ appearance_mode: 'light', skin_light: 'lagoon-iris', skin_dark: 'default-dark', window_gradient: false }), false, PLAIN);
    expect(document.body.getAttribute('data-window-gradient')).toBe('off');
  });

  it('paints the custom theme as inline tokens and removes them when switching away', () => {
    const applied = applyAppearance(document.body, config({ appearance_mode: 'light', skin_light: 'custom', skin_dark: 'default-dark', custom_theme: CUSTOM }), false, PLAIN);
    expect(applied.custom).toEqual(STARTER_CUSTOM_THEME);
    expect(document.body.getAttribute('data-skin')).toBe('custom');
    expect(document.body.getAttribute('data-sidebar-kind')).toBe('solid');
    expect(document.body.getAttribute('data-window-gradient')).toBe('on');
    expect(document.body.style.getPropertyValue('--accent')).toMatch(/^oklch\(/);
    expect(document.body.style.getPropertyValue('--wg-image')).toMatch(/conic-gradient/);
    expect(document.body.style.colorScheme).toBe('light');

    applyAppearance(document.body, config({ appearance_mode: 'light', skin_light: 'custom', skin_dark: 'default-dark', custom_theme: { ...CUSTOM, window_gradient: false } }), false, PLAIN);
    expect(document.body.getAttribute('data-window-gradient')).toBe('off');
    expect(document.body.style.getPropertyValue('--wg-image')).toBe('');
    expect(document.body.style.getPropertyValue('--accent')).not.toBe('');

    applyAppearance(document.body, config({ appearance_mode: 'light', skin_light: 'default-light', skin_dark: 'default-dark', custom_theme: CUSTOM }), false, PLAIN);
    expect(document.body.getAttribute('data-skin')).toBe('default-light');
    expect(document.body.style.getPropertyValue('--accent')).toBe('');
    expect(document.body.style.colorScheme).toBe('');
    const left = Array.from({ length: document.body.style.length }, (_, i) => document.body.style.item(i));
    expect(left.filter(name => name !== '--frame-opacity')).toEqual([]);
  });

  it('uses the custom theme only in the mode it was picked for', () => {
    const value = config({ appearance_mode: 'dark', skin_light: 'custom', skin_dark: 'nocturne', custom_theme: CUSTOM });
    applyAppearance(document.body, value, false, PLAIN);
    expect(document.body.getAttribute('data-skin')).toBe('nocturne');
    expect(shownCustomTheme(readAppearance(value), 'light')).toEqual(STARTER_CUSTOM_THEME);
    expect(shownCustomTheme(readAppearance(value), 'dark')).toBeNull();
  });

  it('shows a draft live and restores the stored appearance after', () => {
    applyAppearance(document.body, { appearance_mode: 'light', skin_light: 'default-light', skin_dark: 'default-dark' }, false, PLAIN);
    setCustomThemeDraft({ ...STARTER_CUSTOM_THEME, colors: ['#1B2E6E', '#E07A1F', '#9DBF2A', '#C2185B'] });
    expect(document.body.getAttribute('data-skin')).toBe('custom');
    setCustomThemeDraft(null);
    expect(document.body.getAttribute('data-skin')).toBe('default-light');
    expect(document.body.style.getPropertyValue('--accent')).toBe('');
  });
});
