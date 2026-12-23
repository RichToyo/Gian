// Colour math for the skin catalog: OKLCH -> sRGB hex (chroma-reduced into
// gamut), alpha compositing and WCAG 2.2 contrast. No dependencies.

const clamp01 = (x) => Math.min(1, Math.max(0, x));

function oklabToLinear(L, a, b) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ ** 3, m = m_ ** 3, s = s_ ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

const encode = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const decode = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** OKLCH -> [r,g,b] in 0..1 (gamma-encoded sRGB). Out-of-gamut colours keep
 *  their lightness and hue and lose chroma until they fit. */
export function oklchToRgb(L, C, H) {
  const inGamut = (c) => c.every((v) => v >= -1e-5 && v <= 1 + 1e-5);
  const lin = (c) => oklabToLinear(L, c * Math.cos((H * Math.PI) / 180), c * Math.sin((H * Math.PI) / 180));
  let rgb = lin(C);
  if (!inGamut(rgb)) {
    let lo = 0, hi = C;
    for (let i = 0; i < 30; i++) {
      const mid = (lo + hi) / 2;
      if (inGamut(lin(mid))) lo = mid; else hi = mid;
    }
    rgb = lin(lo);
  }
  return rgb.map((v) => clamp01(encode(clamp01(v))));
}

const hex2 = (v) => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0');

/** "oklch(L C H)" or "oklch(L C H / A)" -> "#rrggbb" / "#rrggbbaa". */
export function toHex(oklch) {
  const m = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+))?\s*\)$/.exec(oklch);
  if (!m) throw new Error(`Not an oklch() colour: ${oklch}`);
  const [r, g, b] = oklchToRgb(+m[1], +m[2], +m[3]);
  const a = m[4] === undefined ? 1 : +m[4];
  return `#${hex2(r)}${hex2(g)}${hex2(b)}${a < 1 ? hex2(a) : ''}`;
}

export function parseHex(hex) {
  const h = hex.replace('#', '');
  const v = (i) => parseInt(h.slice(i, i + 2), 16) / 255;
  return { r: v(0), g: v(2), b: v(4), a: h.length === 8 ? v(6) : 1 };
}

const fmt = ({ r, g, b }) => `#${hex2(r)}${hex2(g)}${hex2(b)}`;

/** Paint `top` (may carry alpha) over each backdrop in turn, bottom-up, the
 *  way a browser composites in gamma-encoded sRGB. Returns opaque hex. */
export function over(top, ...backdrops) {
  const layers = [top, ...backdrops].reverse();
  let acc = parseHex(layers[0]);
  if (acc.a < 1) throw new Error(`Bottom layer must be opaque: ${layers[0]}`);
  for (const layer of layers.slice(1)) {
    const c = parseHex(layer);
    acc = { r: c.r * c.a + acc.r * (1 - c.a), g: c.g * c.a + acc.g * (1 - c.a), b: c.b * c.a + acc.b * (1 - c.a), a: 1 };
  }
  return fmt(acc);
}

export function luminance(hex) {
  const { r, g, b, a } = parseHex(hex);
  if (a < 1) throw new Error(`Composite ${hex} before measuring`);
  return 0.2126 * decode(r) + 0.7152 * decode(g) + 0.0722 * decode(b);
}

/** WCAG 2.2 contrast ratio of two opaque colours. */
export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** Interpolate two opaque colours in gamma-encoded sRGB, the space CSS uses
 *  for gradients between legacy (hex) colours. */
export function mix(a, b, t) {
  const x = parseHex(a), y = parseHex(b);
  return fmt({ r: x.r + (y.r - x.r) * t, g: x.g + (y.g - x.g) * t, b: x.b + (y.b - x.b) * t });
}

/** Same colour with a new alpha (0..1): "#rrggbbaa". */
export function withAlpha(hex, a) {
  return `${hex.slice(0, 7)}${hex2(a)}`;
}
