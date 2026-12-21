// 0.8.2 skin engine (WS-6a; WS-2 shipped the plumbing for the two default
// skins). theme.ts now reads the @gian/shared catalog and settings types
// instead of its own mirror: the appearance settings are read (and 0.8.1
// configs migrated, settings-ux.md §6), the skin on screen resolves from
// the mode, and the frame follows resolveSkinFrameState (§4.2).
//
// Replaced WS-2 tests, and why: "ships only the two default skins" (the
// catalog has 20 now; skins-catalog.test.ts checks it against skins.json);
// "maps light and warm to Default Light…" / "treats a missing or unknown
// theme as light" (resolveSkin takes the appearance settings, not a
// theme; the theme cases are the migration table below); "reads the
// inline legacy frame opacity", "syncs the attributes from data-theme and
// --frame-opacity" and "follows theme and frame changes once installed"
// (the body observer is gone: the App applies the settings directly with
// applyAppearance). The frameState and legacy frame_opacity cases are kept
// with the shared catalog's skins.

import { afterEach, describe, expect, it } from 'vitest';
import { SKIN_CATALOG, getSkinEntry, type SkinId } from '@gian/shared';
import {
  applyAppearance,
  frameState,
  migrateLegacyAppearance,
  previewSkin,
  readAppearance,
  resolveSkin,
  skinAttributes,
  type FrameEnvironment,
} from '../src/theme.js';

const MAC: FrameEnvironment = { vibrancy: true, reducedTransparency: false };
const BROWSER: FrameEnvironment = { vibrancy: false, reducedTransparency: false };

afterEach(() => {
  document.body.removeAttribute('style');
});

describe('readAppearance', () => {
  it('defaults a new install to System with Default Light / Default Dark and no translucency key (Q17)', () => {
    for (const config of [null, undefined, {}]) {
      expect(readAppearance(config)).toEqual({
        appearance_mode: 'system', skin_light: 'default-light', skin_dark: 'default-dark', source: 'stored',
      });
    }
  });

  it('reads the 0.8.2 keys and falls back for unknown or wrong-mode skin ids', () => {
    expect(readAppearance({ appearance_mode: 'dark', skin_light: 'harbor', skin_dark: 'nocturne', sidebar_translucency: 'on', frame_opacity: 70 }))
      .toEqual({ appearance_mode: 'dark', skin_light: 'harbor', skin_dark: 'nocturne', sidebar_translucency: 'on', frame_opacity: 70, source: 'stored' });
    expect(readAppearance({ appearance_mode: 'light', skin_light: 'tidewater' as never, skin_dark: 'retired' as never }))
      .toMatchObject({ skin_light: 'default-light', skin_dark: 'default-dark' });
  });

  it('migrates a config that has only the 0.8.1 keys', () => {
    expect(readAppearance({ theme: 'dark', accent: 'teal', frame_opacity: 100 })).toEqual({
      appearance_mode: 'dark', skin_light: 'harbor', skin_dark: 'tidewater', sidebar_translucency: 'off', source: 'migrated',
    });
  });

  it('fills a partly migrated config from the 0.8.1 keys, not the new-install defaults', () => {
    expect(readAppearance({ theme: 'warm', accent: 'moss', frame_opacity: 100, skin_dark: 'basalt' })).toEqual({
      appearance_mode: 'light', skin_light: 'spruce', skin_dark: 'basalt', sidebar_translucency: 'off', source: 'stored',
    });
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

describe('resolveSkin', () => {
  const settings = { appearance_mode: 'system' as const, skin_light: 'harbor' as const, skin_dark: 'nocturne' as const };
  it('shows the light or dark skin for the mode, System following the OS', () => {
    expect(resolveSkin(settings, false).id).toBe('harbor');
    expect(resolveSkin(settings, true).id).toBe('nocturne');
    expect(resolveSkin({ ...settings, appearance_mode: 'light' }, true).id).toBe('harbor');
    expect(resolveSkin({ ...settings, appearance_mode: 'dark' }, false).id).toBe('nocturne');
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
      if (skin.translucency.locked) continue;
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

  it('locks every gradient skin opaque whatever is stored', () => {
    for (const skin of SKIN_CATALOG.filter(entry => entry.kind === 'gradient')) {
      expect(frameState(skin, { sidebar_translucency: 'on', frame_opacity: 50 }, MAC))
        .toMatchObject({ locked: true, on: false, glass: false, opacity: 100 });
    }
  });
});

describe('applyAppearance', () => {
  it('paints the five attributes and the frame opacity on the element', () => {
    const element = document.createElement('div');
    const applied = applyAppearance(element, { appearance_mode: 'dark', skin_light: 'harbor', skin_dark: 'tidewater', sidebar_translucency: 'on', frame_opacity: 70 }, false, MAC);
    expect(applied.mode).toBe('dark');
    expect(applied.skin.id).toBe('tidewater');
    expect(Object.fromEntries([...element.attributes].map(attribute => [attribute.name, attribute.value]))).toMatchObject({
      'data-theme': 'dark', 'data-skin': 'tidewater', 'data-sidebar-kind': 'solid',
      'data-sidebar-translucency': 'adjustable', 'data-glass': 'on',
    });
    expect(element.style.getPropertyValue('--frame-opacity')).toBe('70');
  });

  it('a gradient skin paints locked and opaque, and the next solid skin gets the stored opacity back', () => {
    const element = document.createElement('div');
    const stored = { appearance_mode: 'light' as const, skin_dark: 'default-dark' as const, sidebar_translucency: 'on' as const, frame_opacity: 65 };
    applyAppearance(element, { ...stored, skin_light: 'marmalade' }, false, MAC);
    expect(element.dataset).toMatchObject({ sidebarKind: 'gradient', sidebarTranslucency: 'locked', glass: 'off' });
    expect(element.style.getPropertyValue('--frame-opacity')).toBe('100');
    applyAppearance(element, { ...stored, skin_light: 'porcelain' }, false, MAC);
    expect(element.dataset).toMatchObject({ sidebarKind: 'solid', glass: 'on' });
    expect(element.style.getPropertyValue('--frame-opacity')).toBe('65');
  });

  it('skinAttributes matches the catalog for every skin', () => {
    for (const skin of SKIN_CATALOG) {
      const attributes = skinAttributes(skin, frameState(skin, {}, MAC));
      expect(attributes['data-theme']).toBe(skin.mode);
      expect(attributes['data-skin']).toBe(skin.id);
      expect(attributes['data-sidebar-kind']).toBe(skin.kind);
      expect(attributes['data-sidebar-translucency']).toBe(skin.kind === 'gradient' ? 'locked' : 'adjustable');
    }
  });

  it('previews a skin without storing it, then returns to the applied one', () => {
    const element = document.createElement('div');
    applyAppearance(element, { appearance_mode: 'light', skin_light: 'default-light', skin_dark: 'default-dark' }, false, BROWSER);
    const stop = previewSkin(element, 'nocturne' as SkinId);
    expect(element.dataset.skin).toBe('nocturne');
    expect(element.dataset.theme).toBe('dark');
    stop();
    expect(element.dataset.skin).toBe('default-light');
  });

  it('is live on document.body as soon as theme.ts is imported (System default, no glass in a browser)', () => {
    expect(document.body.dataset.skin).toMatch(/^default-(light|dark)$/);
    expect(document.body.dataset.glass).toBe('off');
  });
});
