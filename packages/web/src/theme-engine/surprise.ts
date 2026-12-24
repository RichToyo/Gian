/**
 * Surprise me (v0.8.4): a harmony-based random custom theme.
 *
 * A roll picks a base hue, then a harmony scheme, and places the four
 * slots on it in OKLCH:
 *
 *   analogous       neighbours within about 40 degrees
 *   complementary   the base and its opposite
 *   triadic         three hues 120 degrees apart
 *   split           the base and the two hues either side of its opposite
 *
 * Each slot draws its lightness and chroma from a band for its role and
 * the mode (a light-mode frame is either a pale tint or a deep tone; a
 * selection is a mid-tone that can carry text; presence and notifications
 * are vivid). Then the slots are corrected for their roles and the whole
 * derived theme must pass the AA gate; a roll that does not is rolled
 * again (with a bounded number of tries, after which the last corrected
 * roll is used, which the gate has already made pass).
 *
 * The random source is injected: `createRng(seed)` gives a seeded
 * generator (a small 32-bit mixing function) for tests and reproducible
 * rolls; the UI passes a seed from Math.random.
 */

import { gamutMap, oklchToHex, type Oklch } from './color.js';
import { correctSlots, darkerSidebarAvailable, deriveCustomTheme, passesGate, type SlotColors, type ThemeMode } from './custom.js';

export type Rng = () => number;

/** A seeded uniform generator on [0, 1). */
export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

export const SCHEMES = ['analogous', 'complementary', 'triadic', 'split'] as const;
export type Scheme = (typeof SCHEMES)[number];

/** Hue offsets from the base for [navigation, selection, presence, notifications]. */
function offsets(scheme: Scheme, rng: Rng): [number, number, number, number] {
  const jitter = () => (rng() - 0.5) * 16;
  switch (scheme) {
    case 'analogous': return [0, 28 + jitter(), -32 + jitter(), 52 + jitter()];
    case 'complementary': return [0, 180 + jitter(), 18 + jitter(), 200 + jitter()];
    case 'triadic': return [0, 120 + jitter(), 240 + jitter(), -20 + jitter()];
    case 'split': return [0, 150 + jitter(), 210 + jitter(), 30 + jitter()];
  }
}

const between = (rng: Rng, lo: number, hi: number) => lo + (hi - lo) * rng();

/** Lightness and chroma bands per role and mode. */
function bands(mode: ThemeMode, rng: Rng): { nav: [number, number]; navC: [number, number] } {
  if (mode === 'dark') return { nav: [0.28, 0.46], navC: [0.05, 0.13] };
  // Light mode: a pale frame two times in five, otherwise a deep one.
  return rng() < 0.4 ? { nav: [0.84, 0.93], navC: [0.03, 0.09] } : { nav: [0.26, 0.42], navC: [0.06, 0.15] };
}

export interface Roll {
  seed: number;
  scheme: Scheme;
  baseHue: number;
  /** The corrected slot colours (what gets stored). */
  colors: SlotColors;
  /** How many draws it took (1 = the first passed). */
  tries: number;
}

function draw(mode: ThemeMode, rng: Rng): { scheme: Scheme; baseHue: number; colors: SlotColors } {
  const baseHue = rng() * 360;
  const scheme = SCHEMES[Math.floor(rng() * SCHEMES.length)]!;
  const [o0, o1, o2, o3] = offsets(scheme, rng);
  const band = bands(mode, rng);
  const hue = (offset: number) => (((baseHue + offset) % 360) + 360) % 360;
  const color = (l: number, c: number, h: number) => oklchToHex(gamutMap({ l, c, h } satisfies Oklch)).toUpperCase();
  const colors: SlotColors = [
    color(between(rng, ...band.nav), between(rng, ...band.navC), hue(o0)),
    color(mode === 'light' ? between(rng, 0.45, 0.62) : between(rng, 0.6, 0.76), between(rng, 0.1, 0.18), hue(o1)),
    color(between(rng, 0.6, 0.74), between(rng, 0.12, 0.19), hue(o2)),
    color(between(rng, 0.55, 0.68), between(rng, 0.14, 0.21), hue(o3)),
  ];
  return { scheme, baseHue, colors };
}

/** The gate for a roll: the derived theme passes with the window gradient
 *  on and off, and with the darker sidebar where it applies. */
export function rollPasses(colors: SlotColors, mode: ThemeMode): boolean {
  const variants = [
    { windowGradient: true, darkerSidebar: false },
    { windowGradient: false, darkerSidebar: false },
    ...(darkerSidebarAvailable(mode, colors[0]) ? [{ windowGradient: true, darkerSidebar: true }] : []),
  ];
  return variants.every(variant => passesGate(deriveCustomTheme({ colors, ...variant }, mode)));
}

/** One roll for a mode, reproducible from `seed`. */
export function surpriseRoll(mode: ThemeMode, seed: number, maxTries = 12): Roll {
  const rng = createRng(seed);
  let last: Roll | null = null;
  for (let tries = 1; tries <= maxTries; tries++) {
    const drawn = draw(mode, rng);
    const corrected = correctSlots(drawn.colors, mode).colors;
    last = { seed, scheme: drawn.scheme, baseHue: drawn.baseHue, colors: corrected, tries };
    if (rollPasses(corrected, mode)) return last;
  }
  return last!;
}

let seedSource: (() => number) | null = null;

/** A fresh seed for the UI (Math.random unless a source is configured). */
export function randomSeed(): number {
  return seedSource ? seedSource() >>> 0 : Math.floor(Math.random() * 2 ** 32);
}

/** Plays a fixed seed sequence (the acceptance harness, tests); `null`
 *  restores Math.random. */
export function configureSurpriseSeeds(source: (() => number) | null): void {
  seedSource = source;
}
