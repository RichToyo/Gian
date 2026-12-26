// v0.8.4 theme.ts: the window gradient switch (plain and Slack themes follow
// the app-wide setting, off by default for plain ones; four colours follow
// their own switch), the platform fallback, and painting four colours as
// inline tokens that leave no trace when switching away.

import { afterEach, describe, expect, it } from 'vitest';
import { getSkinEntry } from '@gian/shared';
import {
  appearanceConfig, applyAppearance, frameState, readAppearance, setThemeDraft, skinAttributes, windowGradientState, type AppearanceConfig,
} from '../src/theme.js';
import { readSlackTheme } from '../src/theme-engine/slack-themes.js';
import { STARTER_CUSTOM_THEME, toCustomThemeSetting } from '../src/theme-engine/custom.js';

const PLAIN = { vibrancy: false, reducedTransparency: false, increasedContrast: false };
const MAC = { vibrancy: true, reducedTransparency: false, increasedContrast: false };
const CUSTOM = toCustomThemeSetting(STARTER_CUSTOM_THEME);
const config = (value: Record<string, unknown>) => value as AppearanceConfig;

afterEach(() => {
  setThemeDraft(null);
  document.body.removeAttribute('style');
});

describe('readAppearance with theme engine keys', () => {
  it('reads four colours, and Default for malformed ones', () => {
    expect(readAppearance(config({ appearance_mode: 'light', app_theme: 'custom', custom_theme: CUSTOM, window_gradient: false })))
      .toMatchObject({ theme: { id: 'custom', window: STARTER_CUSTOM_THEME }, window_gradient: false });
    for (const custom_theme of [undefined, { colors: ['#fff'] }]) {
      expect(readAppearance(config({ appearance_mode: 'light', app_theme: 'custom', custom_theme }))).toMatchObject({ theme: { id: 'default', window: null } });
    }
  });

  it('appearanceConfig picks the keys off an untyped config', () => {
    const picked = appearanceConfig({ custom_theme: CUSTOM, window_gradient: true, theme: 'dark', density: 'cozy' });
    expect(picked).toMatchObject({ custom_theme: CUSTOM, window_gradient: true, theme: 'dark' });
    expect(picked).not.toHaveProperty('density');
    expect(readAppearance(appearanceConfig(null)).theme.id).toBe('default');
  });
});

describe('windowGradientState', () => {
  const slack = readSlackTheme('slack-jade')!;
  const assistive = readSlackTheme('slack-tritanopia')!;

  it('defaults on for Slack themes, off for plain and for the vision-assistive ones, as in Slack', () => {
    expect(windowGradientState(slack, {}, PLAIN)).toMatchObject({ on: true, defaultOn: true, overridden: false });
    for (const theme of [null, assistive]) expect(windowGradientState(theme, {}, PLAIN)).toMatchObject({ on: false, defaultOn: false, overridden: false });
  });

  it('follows the app-wide setting for every plain and Slack theme', () => {
    for (const theme of [null, slack, assistive]) for (const window_gradient of [true, false]) {
      expect(windowGradientState(theme, { window_gradient }, PLAIN)).toMatchObject({ on: window_gradient, overridden: true });
    }
  });

  it('falls back to solid under reduced transparency or increased contrast', () => {
    for (const env of [{ ...PLAIN, reducedTransparency: true }, { ...PLAIN, increasedContrast: true }]) for (const theme of [null, slack, STARTER_CUSTOM_THEME]) {
      expect(windowGradientState(theme, { window_gradient: true }, env)).toMatchObject({ on: false, wanted: true, forced: true });
    }
  });

  it('four colours follow their own switch', () => {
    expect(windowGradientState(STARTER_CUSTOM_THEME, { window_gradient: false }, PLAIN)).toMatchObject({ on: true, overridden: false });
    expect(windowGradientState({ ...STARTER_CUSTOM_THEME, windowGradient: false }, { window_gradient: true }, PLAIN).on).toBe(false);
  });

  it('turns glass off under the backdrop', () => {
    const skin = getSkinEntry('default-light');
    const frame = frameState(skin, { sidebar_translucency: 'on' }, MAC);
    expect(frame.glass).toBe(true);
    expect(skinAttributes(skin, frame, true)).toMatchObject({ 'data-glass': 'off', 'data-window-gradient': 'on' });
    expect(skinAttributes(skin, frame, false)).toMatchObject({ 'data-glass': 'on', 'data-window-gradient': 'off' });
  });
});

describe('applyAppearance with the window gradient and the custom theme', () => {
  it('marks body with the window gradient', () => {
    for (const window_gradient of [true, false]) {
      applyAppearance(document.body, config({ appearance_mode: 'light', app_theme: 'harbor', window_gradient }), false, PLAIN);
      expect(document.body.getAttribute('data-window-gradient')).toBe(window_gradient ? 'on' : 'off');
    }
  });

  it('paints four colours as inline tokens and removes them when switching away', () => {
    const applied = applyAppearance(document.body, config({ appearance_mode: 'light', app_theme: 'custom', custom_theme: CUSTOM }), false, PLAIN);
    expect(applied.window).toEqual(STARTER_CUSTOM_THEME);
    expect(document.body.getAttribute('data-skin')).toBe('custom');
    expect(document.body.getAttribute('data-window-gradient')).toBe('on');
    expect(document.body.style.getPropertyValue('--accent')).toMatch(/^oklch\(/);
    expect(document.body.style.getPropertyValue('--wg-image')).toMatch(/conic-gradient/);
    expect(document.body.style.colorScheme).toBe('light');

    applyAppearance(document.body, config({ appearance_mode: 'light', app_theme: 'custom', custom_theme: { ...CUSTOM, window_gradient: false } }), false, PLAIN);
    expect(document.body.getAttribute('data-window-gradient')).toBe('off');
    expect(document.body.style.getPropertyValue('--wg-image')).toBe('');
    expect(document.body.style.getPropertyValue('--accent')).not.toBe('');

    applyAppearance(document.body, config({ appearance_mode: 'light', app_theme: 'default', custom_theme: CUSTOM }), false, PLAIN);
    expect(document.body.getAttribute('data-skin')).toBe('default-light');
    expect(document.body.style.getPropertyValue('--accent')).toBe('');
    expect(document.body.style.colorScheme).toBe('');
    const left = Array.from({ length: document.body.style.length }, (_, i) => document.body.style.item(i));
    expect(left.filter(name => name !== '--frame-opacity')).toEqual([]);
  });

  it('shows a draft live, whatever is stored, and the stored theme after it', () => {
    applyAppearance(document.body, { appearance_mode: 'light', app_theme: 'default' }, false, PLAIN);
    setThemeDraft({ theme: { ...STARTER_CUSTOM_THEME, colors: ['#1B2E6E', '#E07A1F', '#9DBF2A', '#C2185B'] }, scrims: { light: 'dark' } });
    expect([document.body.dataset.skin, document.body.dataset.railScrim]).toEqual(['custom', 'dark']);
    // A change from elsewhere doesn't end the draft.
    applyAppearance(document.body, { appearance_mode: 'light', app_theme: 'harbor' }, false, PLAIN);
    expect(document.body.dataset.skin).toBe('custom');
    setThemeDraft(null);
    expect(document.body.dataset.skin).toBe('harbor');
    expect(document.body.style.getPropertyValue('--accent')).toBe('');
  });
});
