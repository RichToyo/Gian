// Generates skins.css (the per-skin token maps) from skins.json, the skin
// catalog: the 0.8.2 design spec's 20 skins (copied verbatim, frozen) and
// the 0.8.3 gradient skins, which catalog/build-catalog.mjs generates from
// catalog/skins-0.8.3.mjs (docs/releases/0.8.3/skins.md). One rule per skin sets every token's
// CSS variable to the skin's value, plus --accent-h / --accent-c and the
// --content-* copies the frame zone resets overlays to (implementation.md
// §2.1–2.3). The same rule also matches `[data-skin-scope="<id>"]`, so a
// thumbnail on the Appearance page is drawn from the skin's own tokens.
//
//   node packages/web/src/styles/skins/build-skins.mjs           write skins.css
//   node packages/web/src/styles/skins/build-skins.mjs --check   exit 1 if stale
//
// Plain colour tokens (#rrggbb, #rrggbbaa) are written as the same colour
// in oklch(): Chromium treats the hue of a low-chroma sRGB colour as
// powerless inside `color-mix(in oklch, …)`, so mixing two near-neutral hex
// surfaces (the thread drawer, ui.css) came out at hue 0, visibly pink. The
// 0.8.1 tokens were oklch() already. Shadows and gradients stay verbatim.
//
// test/skins-catalog.test.ts regenerates the file and diffs it, so a hand
// edit to skins.css fails the tests; it also checks every oklch() value
// converts back to the skins.json hex.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The frame zone remaps these content tokens to sidebar tokens; overlays
 *  inside the frame reset them from these literal copies (§2.3). */
export const CONTENT_COPIES = [
  ['--content-text', 'text.primary'],
  ['--content-text-2', 'text.secondary'],
  ['--content-text-3', 'text.tertiary'],
  ['--content-row-hover', 'list.hover'],
  ['--content-row-active', 'list.active'],
  ['--content-focus-ring', 'focus.ring'],
  ['--content-badge-bg', 'badge.bg'],
  ['--content-badge-fg', 'badge.fg'],
  ['--content-surface-2', 'fill.subtle'],
  ['--content-surface-3', 'fill.strong'],
  ['--content-surface-inset', 'surface.sunken'],
  ['--content-hairline', 'line.hairline'],
  ['--content-hairline-2', 'line.inset'],
];

/**
 * The generated stylesheet for a parsed skins.json. Pure: the same data
 * always gives the same text.
 * @param {{ version: string, tokens: { key: string, cssVar: string }[], skins: any[] }} data
 * @returns {string}
 */
export function renderSkinsCss(data) {
  const lines = [
    '/* ============================================================',
    `   Theme skin token maps, generated from skins.json (${data.version}).`,
    `   ${data.skins.length} skins x ${data.tokens.length} tokens. Do not edit by hand: change the`,
    '   0.8.3 skins in catalog/skins-0.8.3.mjs, run catalog/build-catalog.mjs, then',
    '   node packages/web/src/styles/skins/build-skins.mjs',
    '   ============================================================ */',
  ];
  for (const skin of data.skins) {
    const kind = skin.sidebar.kind;
    const translucency = skin.sidebar.translucency;
    const range = translucency.locked
      ? 'translucency locked off'
      : `translucent ${pct(translucency.minOpacity)}-${pct(translucency.maxOpacity)}, default ${translucency.default ? 'on' : 'off'} at ${pct(translucency.defaultOpacity)}`;
    lines.push('', `/* ${skin.name} (${skin.mode}, ${kind} sidebar, ${range}) */`);
    lines.push(`body[data-skin="${skin.id}"],`, `[data-skin-scope="${skin.id}"] {`);
    for (const token of data.tokens) {
      const value = skin.tokens[token.key];
      if (value === undefined) throw new Error(`${skin.id}: token ${token.key} is missing`);
      lines.push(`  ${token.cssVar}: ${cssColor(value)};`);
    }
    lines.push(`  --accent-h: ${skin.accentHue};`, `  --accent-c: ${skin.accentChroma};`);
    for (const [cssVar, key] of CONTENT_COPIES) lines.push(`  ${cssVar}: ${cssColor(skin.tokens[key])};`);
    lines.push(`  color-scheme: ${skin.mode};`, '}');
  }
  return `${lines.join('\n')}\n`;
}

const HEX = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i;

/** A skins.json value for CSS: plain hex colours as oklch(), others as is. */
export function cssColor(value) {
  const match = HEX.exec(value);
  if (!match) return value;
  const [r, g, b] = [0, 2, 4].map(i => parseInt(match[1].slice(i, i + 2), 16) / 255);
  const [l, c, h] = oklchFromSrgb(r, g, b);
  const alpha = match[2] === undefined ? '' : ` / ${round(parseInt(match[2], 16) / 255, 4)}`;
  return `oklch(${round(l, 5)} ${round(c, 5)} ${c < 0.00005 ? 'none' : round(h, 3)}${alpha})`;
}

/** sRGB (0–1) to OKLCh (Björn Ottosson's OKLab matrices). */
export function oklchFromSrgb(r, g, b) {
  const lin = v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const [R, G, B] = [lin(r), lin(g), lin(b)];
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  const Bb = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  const h = (Math.atan2(Bb, A) * 180) / Math.PI;
  return [L, Math.hypot(A, Bb), h < 0 ? h + 360 : h];
}

/** OKLCh back to sRGB (0–1, unclamped): the test's round trip. */
export function srgbFromOklch(L, C, H) {
  const A = C * Math.cos((H * Math.PI) / 180);
  const B = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.2914855480 * B) ** 3;
  const R = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const G = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const Bl = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  const enc = v => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
  return [enc(R), enc(G), enc(Bl)];
}

function round(value, digits) {
  return Number(value.toFixed(digits));
}

function pct(fraction) {
  return `${Math.round(fraction * 100)}%`;
}

const here = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const data = JSON.parse(readFileSync(join(here, 'skins.json'), 'utf8'));
  const out = join(here, 'skins.css');
  const next = renderSkinsCss(data);
  if (process.argv.includes('--check')) {
    const current = readFileSync(out, 'utf8');
    if (current !== next) {
      console.error('skins.css is stale: run node packages/web/src/styles/skins/build-skins.mjs');
      process.exit(1);
    }
    console.log(`skins.css ok (${data.skins.length} skins, ${data.tokens.length} tokens)`);
  } else {
    writeFileSync(out, next);
    console.log(`wrote ${out}`);
  }
}
