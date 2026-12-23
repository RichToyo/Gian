#!/usr/bin/env node
// Adds the 0.8.3 gradient skins (skins-0.8.3.mjs) to skins.json.
//
// skins.json is the skin catalog: the 20 skins of the 0.8.2 design spec
// (Theme Skins, round 2) followed by the 0.8.3 additions. The 0.8.2 entries
// are frozen: this script copies them through byte for byte and only
// (re)generates the entries whose ids are in skins-0.8.3.mjs, with the
// 0.8.2 derivation (derive.mjs), the catalog's own 50 WCAG 2.2 checks and
// its gradient sampling (every stop plus 24 samples per segment, each with
// the glow at 11 strengths). The catalog is append-only: the 0.8.2 skins
// stay a byte-identical prefix, then the 0.8.3 light and dark skins, the
// order of SKIN_IDS in @gian/shared.
//
//   node packages/web/src/styles/skins/catalog/build-catalog.mjs            write skins.json
//   node packages/web/src/styles/skins/catalog/build-catalog.mjs --check    exit 1 if skins.json is stale or a check fails
//   node packages/web/src/styles/skins/catalog/build-catalog.mjs --report   print every contrast result of the 0.8.3 skins
//   node packages/web/src/styles/skins/catalog/build-catalog.mjs --distances  print the nearest gradient skin of each 0.8.3 skin
//
// Then run ../build-skins.mjs to regenerate skins.css.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contrast, mix, over, parseHex, toHex, withAlpha } from './color.mjs';
import { resolveSkin } from './derive.mjs';
import { SKINS_083 } from './skins-0.8.3.mjs';
import { oklchFromSrgb } from '../build-skins.mjs';

export const CATALOG_VERSION = '0.8.3-skins-1';

/** The 0.8.2 catalog, in order. Never regenerated, never reordered. */
export const FROZEN_082_IDS = [
  'default-light', 'porcelain', 'wisteria', 'harbor', 'spruce', 'terracotta',
  'opaline', 'celadon', 'marmalade', 'kingfisher',
  'default-dark', 'basalt', 'lantern', 'tidewater', 'fernlight', 'mulberry',
  'nocturne', 'abyssal', 'cinder', 'moonstone',
];

const hexAll = (value) => value.replace(/oklch\([^)]*\)/g, (match) => toHex(match));
const floor2 = (x) => Math.floor(x * 100) / 100;

/** A 0.8.3 definition as a skins.json entry (same schema as the 0.8.2 gradient skins). */
function resolveEntry(def, catalog, reason) {
  if (def.sidebar.material !== 'gradient') throw new Error(`${def.id}: 0.8.3 skins are gradient skins`);
  const raw = resolveSkin(def);
  const tokens = {};
  for (const { key } of catalog.tokens) {
    if (!(key in raw)) throw new Error(`${def.id}: missing token ${key}`);
    tokens[key] = hexAll(raw[key]);
  }
  for (const key of Object.keys(raw)) {
    if (!catalog.tokens.some((token) => token.key === key)) throw new Error(`${def.id}: token ${key} is not in the catalog`);
  }
  const g = def.sidebar.gradient;
  const glow = g.glow ? toHex(`oklch(${g.glow.color[0]} ${g.glow.color[1]} ${g.glow.color[2]} / ${g.glow.color[3]})`) : null;
  return {
    id: def.id,
    name: def.name,
    mode: def.mode,
    character: def.character,
    partner: def.partner,
    pairing: def.pairing,
    accentHue: def.accent[2],
    accentChroma: def.accent[1],
    sidebar: {
      kind: 'gradient',
      material: 'gradient',
      vibrancy: null,
      tint: null,
      fallback: tokens['sidebar.fallback'],
      gradient: {
        css: tokens['sidebar.image'],
        angle: g.angle,
        stops: g.stops.map(([color, at]) => ({ color: toHex(color), at })),
        glow: glow ? { color: glow, at: g.glow.at, size: g.glow.size } : null,
      },
      translucency: { adjustable: false, locked: true, default: false, reason },
      rationale: def.sidebarWhy,
    },
    tokens,
  };
}

/** Every colour the gradient frame can paint (0.8.2 README "Contrast method"). */
function gradientSamples(gradient, sampling) {
  const base = [];
  for (let i = 0; i < gradient.stops.length - 1; i++) {
    const a = gradient.stops[i];
    const b = gradient.stops[i + 1];
    for (let k = 0; k < sampling.perSegment; k++) {
      const t = k / sampling.perSegment;
      base.push({ c: mix(a.color, b.color, t), at: a.at + (b.at - a.at) * t });
    }
  }
  const last = gradient.stops[gradient.stops.length - 1];
  base.push({ c: last.color, at: last.at });
  const glowAlpha = gradient.glow ? parseHex(gradient.glow.color).a : 0;
  const out = [];
  for (const sample of base) {
    const steps = gradient.glow ? sampling.glowSteps : 0;
    for (let k = 0; k <= steps; k++) {
      const c = k === 0 ? sample.c : over(withAlpha(gradient.glow.color, (glowAlpha * k) / steps), sample.c);
      out.push({ label: `gradient at ${Math.round(sample.at * 100)}%${k ? `, glow ${k * 10}%` : ''}`, stack: [c] });
    }
  }
  return out;
}

/** The catalog's checks for one gradient skin: worst ratio per check over every frame sample. */
export function measure(entry, catalog) {
  const t = entry.tokens;
  const frames = [{ label: 'solid', stack: [t['sidebar.fallback']] }, ...gradientSamples(entry.sidebar.gradient, catalog.gradientSampling)];
  return catalog.checks.map((check) => {
    const onSidebar = check.on.includes('@sidebar');
    let worst = null;
    for (const frame of onSidebar ? frames : [{ label: '', stack: [] }]) {
      const layers = check.on.flatMap((key) => (key === '@sidebar' ? frame.stack : [t[key]]));
      const bg = over(...layers);
      const fg = t[check.fg].length === 9 ? over(t[check.fg], bg) : t[check.fg];
      const ratio = contrast(fg, bg);
      if (!worst || ratio < worst.ratio) worst = { ratio, variant: frame.label, fg, bg };
    }
    return { ...check, ...worst, pass: worst.ratio >= check.min - 1e-9, samples: frames.length - 1 };
  });
}

function summarise(results, samples) {
  const worstOf = (list, min) => {
    const worst = list.filter((r) => r.min === min).sort((a, b) => a.ratio - b.ratio)[0];
    return worst ? { check: worst.id, ratio: floor2(worst.ratio), variant: worst.variant || null } : null;
  };
  const isSidebar = (r) => r.id.startsWith('sb/');
  return {
    worstText: worstOf(results, 4.5),
    worstNonText: worstOf(results, 3),
    sidebar: { worstText: worstOf(results.filter(isSidebar), 4.5), worstNonText: worstOf(results.filter(isSidebar), 3), samples },
    content: { worstText: worstOf(results.filter((r) => !isSidebar(r)), 4.5), worstNonText: worstOf(results.filter((r) => !isSidebar(r)), 3) },
    failures: results.filter((r) => !r.pass).map((r) => r.id),
  };
}

/** The catalog with the 0.8.3 skins (re)generated from their definitions. */
export function buildCatalog(current) {
  const frozen = FROZEN_082_IDS.map((id) => {
    const entry = current.skins.find((skin) => skin.id === id);
    if (!entry) throw new Error(`skins.json lost the 0.8.2 skin ${id}`);
    return entry;
  });
  // Gradient skins share one reason string (the 0.8.2 one, also in @gian/shared and skins.go).
  const reason = frozen.find((skin) => skin.sidebar.kind === 'gradient').sidebar.translucency.reason;
  const ids = new Set(FROZEN_082_IDS);
  const added = SKINS_083.map((def) => {
    if (ids.has(def.id)) throw new Error(`duplicate skin id ${def.id}`);
    ids.add(def.id);
    const entry = resolveEntry(def, current, reason);
    const results = measure(entry, current);
    entry.contrast = summarise(results, results[0].samples);
    return entry;
  });
  const unknown = current.skins.filter((skin) => !ids.has(skin.id)).map((skin) => skin.id);
  if (unknown.length) throw new Error(`skins.json has skins with no definition: ${unknown.join(', ')}`);
  const skins = [...frozen, ...added.filter((skin) => skin.mode === 'light'), ...added.filter((skin) => skin.mode === 'dark')];
  const { $comment: _comment, version: _version, ...rest } = current;
  return {
    $comment: 'Skin catalog. The 0.8.2 skins were generated by the 0.8.2 design spec tools and are frozen; the 0.8.3 skins are generated by catalog/build-catalog.mjs from catalog/skins-0.8.3.mjs. Do not edit by hand.',
    version: CATALOG_VERSION,
    ...rest,
    skins,
  };
}

/* ---------- near-duplicates ---------- */
// Frame distance between two gradient skins: the mean OKLab distance (x100)
// between the two linear gradients sampled at the same 25 positions (glow
// left out). A gradient read upside down looks much the same, so the
// distance is the smaller of the aligned and the reversed comparison.
const oklab = (hex) => {
  const { r, g, b } = parseHex(hex);
  const [L, C, H] = oklchFromSrgb(r, g, b);
  return [L, C * Math.cos((H * Math.PI) / 180), C * Math.sin((H * Math.PI) / 180)];
};
const deltaE = (a, b) => {
  const [x, y] = [oklab(a), oklab(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) * 100;
};
function sampleAt(stops, t) {
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (t <= b.at || i === stops.length - 2) return mix(a.color, b.color, Math.min(1, Math.max(0, (t - a.at) / (b.at - a.at))));
  }
  return stops[stops.length - 1].color;
}
export function frameDistance(a, b, n = 25) {
  const positions = Array.from({ length: n }, (_, i) => i / (n - 1));
  const sa = positions.map((t) => sampleAt(a.sidebar.gradient.stops, t));
  const sb = positions.map((t) => sampleAt(b.sidebar.gradient.stops, t));
  const mean = (list) => list.reduce((sum, x) => sum + x, 0) / list.length;
  const aligned = mean(sa.map((c, i) => deltaE(c, sb[i])));
  const reversed = mean(sa.map((c, i) => deltaE(c, sb[n - 1 - i])));
  return Math.min(aligned, reversed);
}
export function accentDistance(a, b) {
  return deltaE(a.tokens['accent.base'], b.tokens['accent.base']);
}

/* ---------- CLI ---------- */
const here = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = new Set(process.argv.slice(2));
  const file = join(here, '..', 'skins.json');
  const current = JSON.parse(readFileSync(file, 'utf8'));
  const next = buildCatalog(current);
  const text = `${JSON.stringify(next, null, 2)}\n`;
  const added = next.skins.filter((skin) => !FROZEN_082_IDS.includes(skin.id));
  let failed = false;
  for (const skin of added) {
    if (skin.contrast.failures.length) {
      failed = true;
      console.error(`${skin.id}: contrast failures ${skin.contrast.failures.join(', ')}`);
    }
  }
  if (args.has('--report')) {
    for (const skin of added) {
      console.log(`\n${skin.name} (${skin.id}, ${skin.mode}, gradient, ${skin.contrast.sidebar.samples} frame samples)`);
      for (const r of measure(skin, next)) console.log(`  ${r.pass ? 'ok  ' : 'FAIL'} ${r.id.padEnd(18)} ${floor2(r.ratio).toFixed(2).padStart(6)}:1  min ${r.min}  ${r.variant}`);
    }
  }
  if (args.has('--distances')) {
    const gradients = next.skins.filter((skin) => skin.sidebar.kind === 'gradient');
    for (const skin of added) {
      const others = gradients.filter((other) => other.id !== skin.id && other.mode === skin.mode)
        .map((other) => ({ id: other.id, frame: frameDistance(skin, other), accent: accentDistance(skin, other) }))
        .sort((a, b) => a.frame - b.frame);
      console.log(`${skin.id.padEnd(16)} ${others.slice(0, 3).map((o) => `${o.id} frame ${o.frame.toFixed(1)} accent ${o.accent.toFixed(1)}`).join(' | ')}`);
    }
  }
  if (args.has('--check')) {
    if (readFileSync(file, 'utf8') !== text) {
      failed = true;
      console.error('skins.json is stale: run node packages/web/src/styles/skins/catalog/build-catalog.mjs');
    }
    console.log(failed ? 'check: FAILED' : `check: ok (${next.skins.length} skins, ${added.length} from 0.8.3, ${next.checks.length} checks each, 0 failures)`);
  } else if (!args.has('--report') && !args.has('--distances')) {
    writeFileSync(file, text);
    console.log(`wrote ${file} (${next.skins.length} skins)`);
  }
  process.exit(failed ? 1 : 0);
}
