import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DARK_SKIN_IDS,
  GRADIENT_SKIN_IDS,
  LIGHT_SKIN_IDS,
  SKIN_CATALOG,
  SKIN_IDS,
  SOLID_SKIN_IDS,
  isDarkSkinId,
  isGradientSkinId,
  isLightSkinId,
  isSidebarTranslucency,
  isSkinId,
  isSolidSkinId,
  lookupSkin,
  resolveSkinFrameState,
} from '../dist/index.js';

describe('20-skin catalog and translucency rules', () => {
  it('contains 20 unique skins (12 solid + 8 gradient, 10 light + 10 dark)', () => {
    assert.equal(SKIN_CATALOG.length, 20);
    assert.equal(SKIN_IDS.length, 20);
    assert.equal(LIGHT_SKIN_IDS.length, 10);
    assert.equal(DARK_SKIN_IDS.length, 10);
    assert.equal(SOLID_SKIN_IDS.length, 12);
    assert.equal(GRADIENT_SKIN_IDS.length, 8);
    assert.equal(new Set(SKIN_CATALOG.map(s => s.id)).size, 20);

    for (const skin of SKIN_CATALOG) {
      assert.equal(isSkinId(skin.id), true);
      assert.equal(isLightSkinId(skin.id), skin.mode === 'light');
      assert.equal(isDarkSkinId(skin.id), skin.mode === 'dark');

      const partner = lookupSkin(skin.partner);
      assert.ok(partner, `partner missing for ${skin.id}`);
      assert.notEqual(partner.mode, skin.mode);
      assert.equal(partner.partner, skin.id);

      if (skin.kind === 'solid') {
        assert.equal(isSolidSkinId(skin.id), true);
        assert.equal(isGradientSkinId(skin.id), false);
        assert.equal(skin.vibrancy, skin.mode === 'dark' ? 'sidebar' : 'under-window');
        assert.equal(skin.translucency.adjustable, true);
        assert.equal(skin.translucency.locked, false);
        assert.ok(skin.translucency.minOpacity <= skin.translucency.defaultOpacity);
        assert.ok(skin.translucency.defaultOpacity <= skin.translucency.maxOpacity);
        assert.equal(skin.translucency.step, 0.05);
      } else {
        assert.equal(skin.kind, 'gradient');
        assert.equal(skin.material, 'gradient');
        assert.equal(skin.vibrancy, null);
        assert.equal(isGradientSkinId(skin.id), true);
        assert.equal(isSolidSkinId(skin.id), false);
        assert.equal(skin.translucency.adjustable, false);
        assert.equal(skin.translucency.locked, true);
        assert.equal(skin.translucency.default, false);
        assert.ok(skin.translucency.reason.length > 0);
      }
    }
  });

  it('validates sidebar_translucency values', () => {
    assert.equal(isSidebarTranslucency('on'), true);
    assert.equal(isSidebarTranslucency('off'), true);
    assert.equal(isSidebarTranslucency('auto'), false);
    assert.equal(isSidebarTranslucency(true), false);
  });

  it('resolves skin frame state with clamping and gradient lock', () => {
    // Solid skin defaults
    assert.deepEqual(resolveSkinFrameState('default-light'), {
      locked: false,
      glass: true,
      opacity: 62,
      vibrancy: 'under-window',
    });
    assert.deepEqual(resolveSkinFrameState('harbor'), {
      locked: false,
      glass: false,
      opacity: 100,
      vibrancy: null,
    });
    // Clamping to skin range without mutating stored value
    assert.deepEqual(resolveSkinFrameState('harbor', 'on', 20), {
      locked: false,
      glass: true,
      opacity: 80,
      vibrancy: 'under-window',
    });
    assert.deepEqual(resolveSkinFrameState('terracotta', 'on', 55), {
      locked: false,
      glass: true,
      opacity: 90,
      vibrancy: 'under-window',
    });
    assert.deepEqual(resolveSkinFrameState('default-dark', 'on', 99), {
      locked: false,
      glass: true,
      opacity: 95,
      vibrancy: 'sidebar',
    });
    // Gradient skins are always locked opaque regardless of stored translucency/opacity
    for (const skinId of GRADIENT_SKIN_IDS) {
      assert.deepEqual(resolveSkinFrameState(skinId, 'on', 55), {
        locked: true,
        glass: false,
        opacity: 100,
        vibrancy: null,
      });
    }
  });
});
