// The appearance settings (theme.ts): how they are read, also from a Host
// before 0.8.2 (its keys are migrated, settings-ux.md §6), and how the frame
// follows resolveSkinFrameState (§4.2). Which theme they give is
// app-theme.test.ts; the catalog itself is skins-catalog.test.ts.

import { afterEach, describe, expect, it } from 'vitest';
import { SKIN_CATALOG, getSkinEntry } from '@gian/shared';
import {
  applyAppearance,
  frameState,
  migrateLegacyAppearance,
  readAppearance,
  skinAttributes,
  type FrameEnvironment,
} from '../src/theme.js';

const MAC: FrameEnvironment = { vibrancy: true, reducedTransparency: false };
const BROWSER: FrameEnvironment = { vibrancy: false, reducedTransparency: false };

afterEach(() => {
  document.body.removeAttribute('style');
});

describe('readAppearance', () => {
  const read = (config: Parameters<typeof readAppearance>[0]) => {
    const { theme, saved, undecided, ...rest } = readAppearance(config);
    expect([saved, undecided]).toEqual([[], false]);
    return { theme: theme.id, ...rest };
  };

  it('defaults a new install to System with Default and no translucency key (Q17)', () => {
    for (const config of [null, undefined, {}]) expect(read(config)).toEqual({ appearance_mode: 'system', theme: 'default' });
  });

  it('reads the stored keys, and Default for skins that are unknown or of the other mode', () => {
    expect(read({ appearance_mode: 'dark', app_theme: 'harbor', sidebar_translucency: 'on', frame_opacity: 70, window_gradient: false }))
      .toEqual({ appearance_mode: 'dark', theme: 'harbor', sidebar_translucency: 'on', frame_opacity: 70, window_gradient: false });
    expect(read({ appearance_mode: 'light', skin_light: 'default-light', skin_dark: 'retired' })).toEqual({ appearance_mode: 'light', theme: 'default' });
  });

  it('migrates a config that has only the 0.8.1 keys', () => {
    expect(read({ theme: 'dark', accent: 'teal', frame_opacity: 100 })).toEqual({ appearance_mode: 'dark', theme: 'harbor', sidebar_translucency: 'off' });
  });

  it('fills a partly migrated config from the 0.8.1 keys, not the new-install defaults', () => {
    expect(read({ theme: 'warm', accent: 'moss', frame_opacity: 100, skin_dark: 'fernlight' })).toEqual({ appearance_mode: 'light', theme: 'spruce', sidebar_translucency: 'off' });
  });
});

describe('Q17 / Q19 migration (settings-ux.md §6, client side for a Host without the 0.8.2 keys)', () => {
  const cases: [string, string, string, string, string][] = [
    // theme, accent → mode, light skin, dark skin
    ['light', 'plum', 'light', 'porcelain', 'default-dark'],
    ['warm', 'plum', 'light', 'default-light', 'default-dark'],
    ['dark', 'plum', 'dark', 'default-light', 'default-dark'],
    ['warm', 'ember', 'light', 'default-light', 'default-dark'],
    ['light', 'ember', 'light', 'default-light', 'default-dark'],
    ['warm', 'rose', 'light', 'default-light', 'mulberry'],
    ['light', 'citron', 'light', 'porcelain', 'default-dark'],
    ['warm', 'moss', 'light', 'spruce', 'fernlight'],
    ['dark', 'teal', 'dark', 'harbor', 'tidewater'],
    ['light', 'azure', 'light', 'porcelain', 'basalt'],
    ['dark', 'ink', 'dark', 'porcelain', 'basalt'],
  ];
  it.each(cases)('%s + %s → %s, %s / %s', (theme, accent, mode, light, dark) => {
    expect(migrateLegacyAppearance({ theme: theme as never, accent: accent as never }))
      .toMatchObject({ appearance_mode: mode, skin_light: light, skin_dark: dark });
  });

  it('plum (violet) becomes the ember default pair; no violet skin is picked for the user', () => {
    const migrated = migrateLegacyAppearance({ theme: 'warm', accent: 'plum' });
    expect([migrated.skin_light, migrated.skin_dark]).not.toContain('wisteria');
    expect([migrated.skin_light, migrated.skin_dark]).not.toContain('lantern');
  });

  it('keeps System mode, and an existing opaque user opaque (Q17)', () => {
    expect(migrateLegacyAppearance({ theme: 'system', accent: 'ember' }).appearance_mode).toBe('system');
    expect(migrateLegacyAppearance({ theme: 'warm', frame_opacity: 100 })).toMatchObject({ sidebar_translucency: 'off' });
    expect(migrateLegacyAppearance({ theme: 'warm', frame_opacity: 100 })).not.toHaveProperty('frame_opacity');
    expect(migrateLegacyAppearance({ theme: 'warm', frame_opacity: 45 })).toMatchObject({ sidebar_translucency: 'on', frame_opacity: 45 });
    // No 0.8.1 frame setting: the skin's own default (translucent for the default skins).
    expect(migrateLegacyAppearance({ theme: 'warm' })).not.toHaveProperty('sidebar_translucency');
  });
});

describe('frameState', () => {
  const light = getSkinEntry('default-light');
  const harbor = getSkinEntry('harbor');

  it('follows the skin default when nothing is stored (new installs: translucent at the default opacity)', () => {
    expect(frameState(light, {}, MAC)).toMatchObject({ locked: false, on: true, opacity: 62, glass: true, overridden: false });
    expect(frameState(harbor, {}, MAC)).toMatchObject({ on: false, opacity: 85, glass: false });
  });

  it('respects a stored off, and a stored on with its opacity', () => {
    expect(frameState(light, { sidebar_translucency: 'off' }, MAC)).toMatchObject({ on: false, glass: false, overridden: true });
    expect(frameState(harbor, { sidebar_translucency: 'on', frame_opacity: 90 }, MAC)).toMatchObject({ on: true, opacity: 90, glass: true });
  });

  it('clamps the stored opacity to every solid skin\'s range when painting (stored value kept)', () => {
    for (const skin of SKIN_CATALOG) {
      const min = Math.round(skin.translucency.minOpacity * 100);
      const max = Math.round(skin.translucency.maxOpacity * 100);
      expect(frameState(skin, { sidebar_translucency: 'on', frame_opacity: 10 }, MAC)).toMatchObject({ opacity: min, min, clamped: true });
      expect(frameState(skin, { sidebar_translucency: 'on', frame_opacity: 100 }, MAC)).toMatchObject({ opacity: max, max, clamped: true });
    }
    expect(frameState(harbor, { sidebar_translucency: 'on', frame_opacity: 55 }, MAC)).toMatchObject({ min: 80, max: 95, opacity: 80 });
    expect(frameState(getSkinEntry('terracotta'), { sidebar_translucency: 'on', frame_opacity: 55 }, MAC)).toMatchObject({ min: 90, max: 95, opacity: 90 });
    expect(frameState(getSkinEntry('wisteria'), { sidebar_translucency: 'on', frame_opacity: 55 }, MAC)).toMatchObject({ min: 40, max: 95, opacity: 55, clamped: false });
  });

  it('shows glass only where vibrancy exists and Reduce Transparency is off', () => {
    expect(frameState(light, {}, BROWSER)).toMatchObject({ on: true, glass: false });
    expect(frameState(light, {}, { vibrancy: true, reducedTransparency: true })).toMatchObject({ on: true, glass: false });
  });
});

describe('applyAppearance', () => {
  it('follows macOS with System, and only then', () => {
    const painted = (appearance_mode: 'light' | 'dark' | 'system', systemDark: boolean) => {
      const element = document.createElement('div');
      applyAppearance(element, { appearance_mode }, systemDark, MAC);
      return element.dataset.theme;
    };
    expect([painted('system', true), painted('system', false)]).toEqual(['dark', 'light']);
    expect([painted('light', true), painted('light', false)]).toEqual(['light', 'light']);
    expect([painted('dark', true), painted('dark', false)]).toEqual(['dark', 'dark']);
  });

  it('paints the attributes and the frame opacity on the element', () => {
    const element = document.createElement('div');
    const applied = applyAppearance(element, { appearance_mode: 'dark', app_theme: 'harbor', sidebar_translucency: 'on', frame_opacity: 70 }, false, MAC);
    expect(applied.mode).toBe('dark');
    expect(applied.skin.id).toBe('tidewater');
    expect(Object.fromEntries([...element.attributes].map(attribute => [attribute.name, attribute.value]))).toMatchObject({
      'data-theme': 'dark', 'data-skin': 'tidewater',
      'data-sidebar-translucency': 'adjustable', 'data-glass': 'on',
    });
    expect(element.style.getPropertyValue('--frame-opacity')).toBe('70');
  });

  it('a Slack theme paints locked and opaque, and the next plain theme gets the stored opacity back', () => {
    const element = document.createElement('div');
    const stored = { appearance_mode: 'light' as const, sidebar_translucency: 'on' as const, frame_opacity: 65 };
    applyAppearance(element, { ...stored, app_theme: 'slack-jade' }, false, MAC);
    expect(element.dataset).toMatchObject({ sidebarTranslucency: 'locked', glass: 'off' });
    expect(element.style.getPropertyValue('--frame-opacity')).toBe('100');
    applyAppearance(element, { ...stored, app_theme: 'porcelain' }, false, MAC);
    expect(element.dataset).toMatchObject({ sidebarTranslucency: 'adjustable', glass: 'on' });
    expect(element.style.getPropertyValue('--frame-opacity')).toBe('65');
  });

  it('skinAttributes matches the catalog for every skin', () => {
    for (const skin of SKIN_CATALOG) {
      expect(skinAttributes(skin, frameState(skin, {}, MAC), false)).toMatchObject({ 'data-theme': skin.mode, 'data-skin': skin.id, 'data-sidebar-translucency': 'adjustable' });
    }
  });

  it('is live on document.body as soon as theme.ts is imported (System default, no glass in a browser)', () => {
    expect(document.body.dataset.skin).toMatch(/^default-(light|dark)$/);
    expect(document.body.dataset.glass).toBe('off');
  });
});
