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
  GRADIENT_TRANSLUCENCY_REASON,
  GRADIENT_LIGHT_SKIN_IDS_083,
  GRADIENT_DARK_SKIN_IDS_083,
} from '../dist/index.js';

// The 20 skins shipped in 0.8.2. Saved settings may hold any of them, so
// they stay valid, in the same mode and kind, at the head of the catalog.
const V082_SKINS = [
  ['default-light', 'light', 'solid'], ['porcelain', 'light', 'solid'], ['wisteria', 'light', 'solid'],
  ['harbor', 'light', 'solid'], ['spruce', 'light', 'solid'], ['terracotta', 'light', 'solid'],
  ['opaline', 'light', 'gradient'], ['celadon', 'light', 'gradient'], ['marmalade', 'light', 'gradient'],
  ['kingfisher', 'light', 'gradient'],
  ['default-dark', 'dark', 'solid'], ['basalt', 'dark', 'solid'], ['lantern', 'dark', 'solid'],
  ['tidewater', 'dark', 'solid'], ['fernlight', 'dark', 'solid'], ['mulberry', 'dark', 'solid'],
  ['nocturne', 'dark', 'gradient'], ['abyssal', 'dark', 'gradient'], ['cinder', 'dark', 'gradient'],
  ['moonstone', 'dark', 'gradient'],
];
const V083_LIGHT = ['peony-mist', 'apricot-glow', 'meadow-sky', 'almond-rose', 'sky-blush', 'lagoon-iris', 'coral-silk'];
const V083_DARK = ['indigo-slate', 'emerald-tide', 'olive-grove', 'amber-canopy', 'chestnut-gold'];
// 0.8.3 adds 7 light and 5 dark gradient skins, so two light skins suggest a
// dark partner that is already paired with another light skin.
const ONE_WAY_PARTNERS = { 'peony-mist': 'indigo-slate', 'coral-silk': 'chestnut-gold' };

describe('32-skin catalog and translucency rules', () => {
  it('contains 32 unique skins (12 solid + 20 gradient, 17 light + 15 dark)', () => {
    assert.equal(SKIN_CATALOG.length, 32);
    assert.equal(SKIN_IDS.length, 32);
    assert.equal(LIGHT_SKIN_IDS.length, 17);
    assert.equal(DARK_SKIN_IDS.length, 15);
    assert.equal(SOLID_SKIN_IDS.length, 12);
    assert.equal(GRADIENT_SKIN_IDS.length, 20);
    assert.equal(new Set(SKIN_CATALOG.map(s => s.id)).size, 32);
    assert.deepEqual(SKIN_CATALOG.map(s => s.id), [...SKIN_IDS]);

    for (const skin of SKIN_CATALOG) {
      assert.equal(isSkinId(skin.id), true);
      assert.equal(isLightSkinId(skin.id), skin.mode === 'light');
      assert.equal(isDarkSkinId(skin.id), skin.mode === 'dark');

      const partner = lookupSkin(skin.partner);
      assert.ok(partner, `partner missing for ${skin.id}`);
      assert.notEqual(partner.mode, skin.mode);
      if (skin.id in ONE_WAY_PARTNERS) {
        assert.equal(skin.partner, ONE_WAY_PARTNERS[skin.id]);
        assert.notEqual(partner.partner, skin.id);
      } else {
        assert.equal(partner.partner, skin.id, `partner of ${skin.id} is not symmetric`);
      }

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

  it('keeps every 0.8.2 skin id valid, in its mode and kind, in its 0.8.2 order', () => {
    for (const [id, mode, kind] of V082_SKINS) {
      const skin = lookupSkin(id);
      assert.ok(skin, `0.8.2 skin ${id} is missing`);
      assert.equal(skin.mode, mode, id);
      assert.equal(skin.kind, kind, id);
      assert.equal(mode === 'light' ? isLightSkinId(id) : isDarkSkinId(id), true, id);
    }
    // Append-only: the 0.8.2 skins are the first 20, in their 0.8.2 order.
    assert.deepEqual(SKIN_IDS.slice(0, 20), V082_SKINS.map(([id]) => id));
    assert.deepEqual(SKIN_IDS.slice(20), [...V083_LIGHT, ...V083_DARK]);
  });

  it('adds 12 gradient skins in 0.8.3: 7 light after the 0.8.2 light skins, 5 dark after the 0.8.2 dark skins', () => {
    assert.deepEqual(GRADIENT_LIGHT_SKIN_IDS_083, V083_LIGHT);
    assert.deepEqual(GRADIENT_DARK_SKIN_IDS_083, V083_DARK);
    assert.deepEqual(LIGHT_SKIN_IDS.slice(10), V083_LIGHT);
    assert.deepEqual(DARK_SKIN_IDS.slice(10), V083_DARK);
    assert.deepEqual(GRADIENT_SKIN_IDS.filter(id => V083_LIGHT.includes(id) || V083_DARK.includes(id)), [...V083_LIGHT, ...V083_DARK]);
    for (const id of [...V083_LIGHT, ...V083_DARK]) {
      const skin = lookupSkin(id);
      assert.equal(skin.kind, 'gradient', id);
      assert.equal(skin.material, 'gradient', id);
      assert.equal(skin.vibrancy, null, id);
      assert.deepEqual(skin.translucency, { adjustable: false, locked: true, default: false, reason: GRADIENT_TRANSLUCENCY_REASON });
      assert.equal(isLightSkinId(id), V083_LIGHT.includes(id), id);
      assert.equal(isDarkSkinId(id), V083_DARK.includes(id), id);
      assert.match(id, /^[a-z]+(-[a-z]+)*$/);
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
