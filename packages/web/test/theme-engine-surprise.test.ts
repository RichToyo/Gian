// v0.8.4 Surprise me: a seeded harmony randomizer. Property test: every
// roll over 1,000 seeds per mode passes the AA gate in every variant
// (window gradient on and off; darker sidebar where it applies).

import { afterEach, describe, expect, it } from 'vitest';
import { hexToOklch } from '../src/theme-engine/color.js';
import { darkerSidebarAvailable, deriveCustomTheme, passesGate, type ThemeMode } from '../src/theme-engine/custom.js';
import { configureSurpriseSeeds, createRng, randomSeed, rollPasses, SCHEMES, surpriseRoll } from '../src/theme-engine/surprise.js';

const ROLLS = 1000;
const MODES: ThemeMode[] = ['light', 'dark'];

afterEach(() => configureSurpriseSeeds(null));

describe('createRng', () => {
  it('is deterministic per seed and stays in [0, 1)', () => {
    const a = createRng(42);
    const b = createRng(42);
    const values = Array.from({ length: 1000 }, () => a());
    expect(Array.from({ length: 1000 }, () => b())).toEqual(values);
    expect(values.every(value => value >= 0 && value < 1)).toBe(true);
    expect(createRng(43)()).not.toBe(values[0]);
  });

  it('spreads values evenly enough', () => {
    const rng = createRng(7);
    const buckets = new Array(10).fill(0);
    for (let i = 0; i < 10000; i++) buckets[Math.floor(rng() * 10)]++;
    for (const count of buckets) expect(count).toBeGreaterThan(850);
  });
});

describe('surpriseRoll', () => {
  it('is reproducible from its seed', () => {
    for (const mode of MODES) expect(surpriseRoll(mode, 12345)).toEqual(surpriseRoll(mode, 12345));
    expect(surpriseRoll('light', 1).colors).not.toEqual(surpriseRoll('light', 2).colors);
  });

  it('returns four upper-case #RRGGBB colours', () => {
    expect(surpriseRoll('dark', 99).colors.every(color => /^#[0-9A-F]{6}$/.test(color))).toBe(true);
  });

  it('plays configured seeds, then falls back to Math.random', () => {
    const seeds = [11, 22];
    configureSurpriseSeeds(() => seeds.shift() ?? 0);
    expect(randomSeed()).toBe(11);
    expect(randomSeed()).toBe(22);
    configureSurpriseSeeds(null);
    const seed = randomSeed();
    expect(Number.isInteger(seed) && seed >= 0 && seed < 2 ** 32).toBe(true);
  });

  for (const mode of MODES) {
    it(`property: ${ROLLS} seeded rolls in ${mode} mode all pass AA in every variant`, () => {
      const failures: number[] = [];
      const schemes = new Set<string>();
      let darkNav = 0;
      let paleNav = 0;
      for (let seed = 1; seed <= ROLLS; seed++) {
        const roll = surpriseRoll(mode, seed * 2654435761);
        schemes.add(roll.scheme);
        const navL = hexToOklch(roll.colors[0]).l;
        if (navL < 0.6) darkNav++;
        else paleNav++;
        const ok = rollPasses(roll.colors, mode)
          && passesGate(deriveCustomTheme({ colors: roll.colors, windowGradient: true, darkerSidebar: false }, mode))
          && passesGate(deriveCustomTheme({ colors: roll.colors, windowGradient: false, darkerSidebar: false }, mode))
          && (!darkerSidebarAvailable(mode, roll.colors[0])
            || passesGate(deriveCustomTheme({ colors: roll.colors, windowGradient: true, darkerSidebar: true }, mode)));
        if (!ok) failures.push(roll.seed);
      }
      expect(failures).toEqual([]);
      expect([...schemes].sort()).toEqual([...SCHEMES].sort());
      if (mode === 'light') {
        // Both frame bands show up in light mode.
        expect(darkNav).toBeGreaterThan(ROLLS * 0.4);
        expect(paleNav).toBeGreaterThan(ROLLS * 0.25);
      } else {
        expect(darkNav).toBe(ROLLS);
      }
    }, 120_000);
  }
});
