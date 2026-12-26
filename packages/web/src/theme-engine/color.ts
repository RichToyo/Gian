/**
 * Colour math for the theme engine (v0.8.4): sRGB <-> OKLab / OKLCH,
 * gamut mapping, WCAG 2 contrast and alpha compositing. Hand-written (no
 * colour library); the OKLab matrices are Björn Ottosson's published ones,
 * the same as styles/skins/build-skins.mjs.
 *
 * Conventions: an `Rgb` is gamma-encoded sRGB in 0..1. A `Paint` is an Rgb
 * with an alpha. Compositing happens in gamma-encoded sRGB, as browsers
 * composite. Hues are degrees in [0, 360).
 *
 * Erasable TypeScript only (no enums or namespaces): the build script
 * styles/skins/build-backdrop.mjs runs this file under Node's type
 * stripping.
 */

export type Rgb = readonly [number, number, number];

export interface Paint {
  rgb: Rgb;
  alpha: number;
}

export interface Oklch {
  l: number;
  c: number;
  h: number;
}

const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** `#rgb`, `#rrggbb` or `#rrggbbaa` (the `#` optional) as a paint, or null. */
export function parseHex(value: string): Paint | null {
  const match = HEX.exec(value.trim());
  if (!match) return null;
  let digits = match[1]!;
  if (digits.length === 3) digits = digits.split('').map(d => d + d).join('');
  const byte = (i: number) => parseInt(digits.slice(i, i + 2), 16) / 255;
  return { rgb: [byte(0), byte(2), byte(4)], alpha: digits.length === 8 ? byte(6) : 1 };
}

/** A paint that must parse; throws on a malformed value (build-time data). */
export function paint(value: string): Paint {
  const parsed = parseHex(value);
  if (!parsed) throw new Error(`not a hex colour: ${value}`);
  return parsed;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const byteHex = (v: number) => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0');

/** `#rrggbb` (or `#rrggbbaa` when alpha < 1), lower case, clamped. */
export function toHex(rgb: Rgb, alpha = 1): string {
  const base = `#${byteHex(rgb[0])}${byteHex(rgb[1])}${byteHex(rgb[2])}`;
  return alpha >= 1 ? base : `${base}${byteHex(alpha)}`;
}

/** `#RRGGBB`, upper case: the custom theme's stored and shared form. */
export function toSlotHex(rgb: Rgb): string {
  return toHex(rgb).toUpperCase();
}

const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toGamma = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.sign(v) * Math.abs(v) ** (1 / 2.4) - 0.055);

/** sRGB to OKLab [L, a, b]. */
export function srgbToOklab(rgb: Rgb): [number, number, number] {
  const [r, g, b] = rgb.map(toLinear) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** OKLab to sRGB, unclamped (out-of-gamut channels leave 0..1). */
export function oklabToSrgb(lab: readonly [number, number, number]): Rgb {
  const [L, A, B] = lab;
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    toGamma(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    toGamma(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    toGamma(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

export function srgbToOklch(rgb: Rgb): Oklch {
  const [l, a, b] = srgbToOklab(rgb);
  const c = Math.hypot(a, b);
  const h = (Math.atan2(b, a) * 180) / Math.PI;
  return { l, c, h: c < 1e-6 ? 0 : (h + 360) % 360 };
}

export function oklchToOklab(color: Oklch): [number, number, number] {
  const rad = (color.h * Math.PI) / 180;
  return [color.l, color.c * Math.cos(rad), color.c * Math.sin(rad)];
}

/** OKLCH to sRGB, unclamped. */
export function oklchToSrgbRaw(color: Oklch): Rgb {
  return oklabToSrgb(oklchToOklab(color));
}

export function inGamut(rgb: Rgb, epsilon = 1e-5): boolean {
  return rgb.every(v => v >= -epsilon && v <= 1 + epsilon);
}

/**
 * The colour with its lightness and hue kept and its chroma reduced (by
 * bisection) until it fits sRGB. Lightness is clamped to 0..1 first.
 */
export function gamutMap(color: Oklch): Oklch {
  const l = Math.min(1, Math.max(0, color.l));
  const c = Math.max(0, color.c);
  const target = { l, c, h: color.h };
  if (inGamut(oklchToSrgbRaw(target))) return target;
  let lo = 0;
  let hi = c;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (inGamut(oklchToSrgbRaw({ l, c: mid, h: color.h }))) lo = mid;
    else hi = mid;
  }
  return { l, c: lo, h: color.h };
}

/** OKLCH to clamped sRGB, gamut-mapped first. */
export function oklchToSrgb(color: Oklch): Rgb {
  const rgb = oklchToSrgbRaw(gamutMap(color));
  return [clamp01(rgb[0]), clamp01(rgb[1]), clamp01(rgb[2])];
}

export function hexToOklch(value: string): Oklch {
  return srgbToOklch(paint(value).rgb);
}

export function oklchToHex(color: Oklch, alpha = 1): string {
  return toHex(oklchToSrgb(color), alpha);
}

/** WCAG 2 relative luminance. */
export function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map(toLinear) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio of two opaque colours (1..21). */
export function contrast(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** `top` over the opaque `under`, in gamma-encoded sRGB. */
export function composite(top: Paint, under: Rgb): Rgb {
  const a = top.alpha;
  return [
    top.rgb[0] * a + under[0] * (1 - a),
    top.rgb[1] * a + under[1] * (1 - a),
    top.rgb[2] * a + under[2] * (1 - a),
  ];
}

/** OKLab interpolation between two colours (t = 0 gives `a`). */
export function mixOklab(a: Rgb, b: Rgb, t: number): Rgb {
  const la = srgbToOklab(a);
  const lb = srgbToOklab(b);
  const rgb = oklabToSrgb([la[0] + (lb[0] - la[0]) * t, la[1] + (lb[1] - la[1]) * t, la[2] + (lb[2] - la[2]) * t]);
  return [clamp01(rgb[0]), clamp01(rgb[1]), clamp01(rgb[2])];
}

const round = (v: number, digits: number) => Number(v.toFixed(digits));

/** A CSS `oklch()` value. Near-neutral colours get hue `none` (Chromium
 *  treats their hue as powerless in color-mix, see build-skins.mjs). */
export function cssOklch(color: Oklch, alpha = 1): string {
  const mapped = gamutMap(color);
  const hue = mapped.c < 0.0005 ? 'none' : String(round(((mapped.h % 360) + 360) % 360, 2));
  const a = alpha >= 1 ? '' : ` / ${round(alpha, 3)}`;
  return `oklch(${round(mapped.l, 4)} ${round(mapped.c, 4)} ${hue}${a})`;
}

/** The same colour as `oklch()`, with enough digits to convert back to the
 *  exact 8-bit value (as build-skins.mjs writes the catalog). */
export function cssExactOklch(rgb: Rgb, alpha = 1): string {
  const { l, c, h } = srgbToOklch(rgb);
  const hue = c < 0.00005 ? 'none' : String(round(((h % 360) + 360) % 360, 3));
  return `oklch(${round(l, 5)} ${round(c, 5)} ${hue}${alpha >= 1 ? '' : ` / ${alpha}`})`;
}

/** Shortest signed hue distance a → b in degrees. */
export function hueDelta(a: number, b: number): number {
  return ((((b - a) % 360) + 540) % 360) - 180;
}
