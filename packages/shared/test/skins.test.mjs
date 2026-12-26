import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DARK_SKIN_IDS,
  LIGHT_SKIN_IDS,
  PLAIN_THEMES,
  SKIN_CATALOG,
  SKIN_IDS,
  isDarkSkinId,
  isLightSkinId,
  isSidebarTranslucency,
  isSkinId,
  lookupSkin,
  resolveSkinFrameState,
} from '../dist/index.js';

describe('the skin catalog', () => {
  it('holds six light and six dark skins', () => {
    assert.deepEqual([LIGHT_SKIN_IDS.length, DARK_SKIN_IDS.length], [6, 6]);
    assert.deepEqual(SKIN_CATALOG.map(s => s.id), [...SKIN_IDS]);
    assert.equal(new Set(SKIN_IDS).size, 12);
    for (const skin of SKIN_CATALOG) {
      assert.equal(isSkinId(skin.id), true);
      assert.equal(isLightSkinId(skin.id), skin.mode === 'light');
      assert.equal(isDarkSkinId(skin.id), skin.mode === 'dark');
      assert.equal(skin.vibrancy, skin.mode === 'dark' ? 'sidebar' : 'under-window');
      assert.ok(skin.translucency.minOpacity <= skin.translucency.defaultOpacity);
      assert.ok(skin.translucency.defaultOpacity <= skin.translucency.maxOpacity);
      assert.equal(skin.translucency.step, 0.05);
    }
  });

  it('pairs them to six themes, each skin with its partner', () => {
    assert.deepEqual(PLAIN_THEMES.map(theme => theme.id), ['default', 'porcelain', 'wisteria', 'harbor', 'spruce', 'terracotta']);
    assert.deepEqual(new Set(PLAIN_THEMES.flatMap(theme => [theme.light, theme.dark])), new Set(SKIN_IDS));
    for (const { light, dark } of PLAIN_THEMES) {
      assert.equal(lookupSkin(light).partner, dark);
      assert.equal(lookupSkin(dark).partner, light);
      assert.deepEqual([lookupSkin(light).mode, lookupSkin(dark).mode], ['light', 'dark']);
    }
  });

  it('knows none of the 20 gradient skins any more', () => {
    for (const id of ['opaline', 'celadon', 'marmalade', 'kingfisher', 'peony-mist', 'apricot-glow', 'meadow-sky', 'almond-rose', 'sky-blush',
      'lagoon-iris', 'coral-silk', 'nocturne', 'abyssal', 'cinder', 'moonstone', 'indigo-slate', 'emerald-tide', 'olive-grove', 'amber-canopy', 'chestnut-gold']) {
      assert.deepEqual([isSkinId(id), isLightSkinId(id), isDarkSkinId(id), lookupSkin(id)], [false, false, false, undefined], id);
    }
  });

  it('validates sidebar_translucency values', () => {
    assert.equal(isSidebarTranslucency('on'), true);
    assert.equal(isSidebarTranslucency('off'), true);
    assert.equal(isSidebarTranslucency('auto'), false);
    assert.equal(isSidebarTranslucency(true), false);
  });

  it('resolves skin frame state with clamping', () => {
    assert.deepEqual(resolveSkinFrameState('default-light'), {
      glass: true,
      opacity: 62,
      vibrancy: 'under-window',
    });
    assert.deepEqual(resolveSkinFrameState('harbor'), {
      glass: false,
      opacity: 100,
      vibrancy: null,
    });
    // Clamping to skin range without mutating stored value
    assert.deepEqual(resolveSkinFrameState('harbor', 'on', 20), {
      glass: true,
      opacity: 80,
      vibrancy: 'under-window',
    });
    assert.deepEqual(resolveSkinFrameState('terracotta', 'on', 55), {
      glass: true,
      opacity: 90,
      vibrancy: 'under-window',
    });
    assert.deepEqual(resolveSkinFrameState('default-dark', 'on', 99), {
      glass: true,
      opacity: 95,
      vibrancy: 'sidebar',
    });
  });
});
