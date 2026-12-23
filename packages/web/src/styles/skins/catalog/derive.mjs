// The skin derivation of the 0.8.2 design spec (Theme Skins, round 2),
// carried over unchanged so 0.8.3 skins are built exactly like the 0.8.2
// ones: a skin is a few decisions (neutral hue and chroma, ink, accent,
// sidebar material and palette) from which light() / dark() fill all 64
// tokens. Colours are authored in OKLCH; build-catalog.mjs exports them as
// sRGB hex. A token value with alpha is "#rrggbbaa".

export const ok = (L, C, H, A) => `oklch(${L} ${C} ${H}${A === undefined ? '' : ` / ${A}`})`;
const r3 = (x) => Math.round(x * 1000) / 1000;

function light(p) {
  const [nh, nc] = p.neutral; // surface hue and chroma
  const [th, tc] = p.ink ?? [nh, nc * 2.2]; // text hue and chroma
  const [aL, aC, aH] = p.accent;
  const s = {
    'bg.app': ok(0.952, r3(nc), nh),
    'surface.base': ok(0.993, r3(nc * 0.4), nh),
    'surface.raised': ok(0.999, r3(nc * 0.2), nh),
    'surface.sunken': ok(0.968, r3(nc * 0.75), nh),
    'surface.overlay': ok(0.998, r3(nc * 0.25), nh),
    'fill.subtle': ok(0.958, r3(nc * 0.85), nh),
    'fill.strong': ok(0.922, r3(nc * 1.15), nh),
    'line.hairline': ok(0.28, tc, th, 0.09),
    'line.inset': ok(0.28, tc, th, 0.06),
    'line.border': ok(0.28, tc, th, 0.15),
    'line.control': ok(0.60, r3(tc * 0.8), th),
    'text.primary': ok(0.265, tc, th),
    'text.secondary': ok(0.455, r3(tc * 0.85), th),
    'text.tertiary': ok(0.505, r3(tc * 0.7), th),
    'text.disabled': ok(0.70, r3(tc * 0.5), th),
    'text.inverse': ok(0.985, r3(nc * 0.4), nh),
    'accent.base': ok(aL, aC, aH),
    'accent.hover': ok(r3(aL - 0.05), aC, aH),
    'accent.fg': ok(0.99, 0.005, aH),
    'accent.soft': ok(aL, aC, aH, 0.13),
    'accent.text': ok(r3(Math.min(aL - 0.06, 0.47)), aC, aH),
    'focus.ring': ok(aL, aC, aH),
    'focus.halo': ok(aL, aC, aH, 0.28),
    'link.fg': ok(r3(Math.min(aL - 0.06, 0.47)), aC, aH),
    'selection.bg': ok(aL, aC, aH, 0.22),
    'mention.rowBg': ok(0.86, 0.11, 85, 0.22),
    'mention.bar': ok(0.74, 0.15, 75),
    'mention.pillBg': ok(aL, aC, aH, 0.14),
    'mention.pillFg': ok(r3(Math.min(aL - 0.08, 0.45)), aC, aH),
    'badge.bg': ok(0.54, 0.19, 27),
    'badge.fg': ok(0.995, 0, 0),
    'success.fg': ok(0.49, 0.12, 150),
    'success.soft': ok(0.58, 0.13, 150, 0.13),
    'warning.fg': ok(0.49, 0.12, 60),
    'warning.fill': ok(0.76, 0.14, 75),
    'warning.soft': ok(0.76, 0.14, 75, 0.2),
    'warning.onFill': ok(0.25, 0.04, 70),
    'danger.fg': ok(0.52, 0.19, 27),
    'danger.soft': ok(0.58, 0.19, 27, 0.12),
    'danger.onFill': ok(0.995, 0, 0),
    'info.fg': ok(0.49, 0.13, 245),
    'info.soft': ok(0.58, 0.12, 245, 0.13),
    'code.bg': ok(0.955, r3(nc * 1.0), nh),
    'code.fg': ok(0.43, r3(Math.min(aC, 0.12)), aH),
    'message.hover': ok(0.28, tc, th, 0.035),
    'list.hover': ok(0.28, tc, th, 0.05),
    'list.active': ok(aL, aC, aH, 0.11),
    'scrollbar.thumb': ok(0.28, tc, th, 0.2),
    'scrollbar.thumbHover': ok(0.28, tc, th, 0.36),
    'scrim': ok(0.25, tc, th, 0.3),
    'shadow.sm': `0 0 0 1px ${ok(0.28, tc, th, 0.06)}, 0 1px 2px ${ok(0.28, tc, th, 0.05)}`,
    'shadow.md': `0 0 0 1px ${ok(0.28, tc, th, 0.06)}, 0 8px 28px -10px ${ok(0.28, tc, th, 0.22)}`,
    'shadow.lg': `0 0 0 1px ${ok(0.28, tc, th, 0.07)}, 0 24px 64px -16px ${ok(0.28, tc, th, 0.32)}`,
  };
  return finish(s, p, 'light');
}

function dark(p) {
  const [nh, nc] = p.neutral;
  const [th, tc] = p.ink ?? [nh, nc * 1.3];
  const [aL, aC, aH] = p.accent;
  const s = {
    'bg.app': ok(0.155, nc, nh),
    'surface.base': ok(0.205, r3(nc * 1.05), nh),
    'surface.raised': ok(0.237, r3(nc * 1.1), nh),
    'surface.sunken': ok(0.178, nc, nh),
    'surface.overlay': ok(0.255, r3(nc * 1.15), nh),
    'fill.subtle': ok(0.25, r3(nc * 1.15), nh),
    'fill.strong': ok(0.30, r3(nc * 1.25), nh),
    'line.hairline': ok(0.93, tc, th, 0.12),
    'line.inset': ok(0.93, tc, th, 0.07),
    'line.border': ok(0.93, tc, th, 0.15),
    'line.control': ok(0.55, r3(tc * 1.4), th),
    'text.primary': ok(0.93, tc, th),
    'text.secondary': ok(0.78, r3(tc * 1.3), th),
    'text.tertiary': ok(0.70, r3(tc * 1.4), th),
    'text.disabled': ok(0.50, tc, th),
    'text.inverse': ok(0.19, nc, nh),
    'accent.base': ok(aL, aC, aH),
    'accent.hover': ok(r3(aL + 0.05), aC, aH),
    'accent.fg': ok(0.2, r3(Math.min(aC, 0.05)), aH),
    'accent.soft': ok(aL, aC, aH, 0.18),
    'accent.text': ok(r3(Math.min(aL + 0.06, 0.86)), aC, aH),
    'focus.ring': ok(aL, aC, aH),
    'focus.halo': ok(aL, aC, aH, 0.38),
    'link.fg': ok(r3(Math.min(aL + 0.06, 0.86)), aC, aH),
    'selection.bg': ok(aL, aC, aH, 0.34),
    'mention.rowBg': ok(0.80, 0.13, 80, 0.10),
    'mention.bar': ok(0.80, 0.14, 78),
    'mention.pillBg': ok(aL, aC, aH, 0.2),
    'mention.pillFg': ok(r3(Math.min(aL + 0.08, 0.88)), aC, aH),
    'badge.bg': ok(0.68, 0.18, 27),
    'badge.fg': ok(0.18, 0.03, 27),
    'success.fg': ok(0.78, 0.14, 152),
    'success.soft': ok(0.75, 0.14, 152, 0.16),
    'warning.fg': ok(0.84, 0.13, 82),
    'warning.fill': ok(0.80, 0.14, 78),
    'warning.soft': ok(0.80, 0.14, 78, 0.16),
    'warning.onFill': ok(0.25, 0.04, 70),
    'danger.fg': ok(0.74, 0.16, 25),
    'danger.soft': ok(0.72, 0.17, 25, 0.17),
    'danger.onFill': ok(0.19, 0.03, 25),
    'info.fg': ok(0.78, 0.11, 240),
    'info.soft': ok(0.74, 0.11, 240, 0.17),
    'code.bg': ok(0.175, r3(nc * 1.1), nh),
    'code.fg': ok(0.85, r3(Math.min(aC, 0.09)), aH),
    'message.hover': ok(1, 0, 0, 0.035),
    'list.hover': ok(1, 0, 0, 0.05),
    'list.active': ok(aL, aC, aH, 0.17),
    'scrollbar.thumb': ok(0.93, tc, th, 0.22),
    'scrollbar.thumbHover': ok(0.93, tc, th, 0.38),
    'scrim': ok(0, 0, 0, 0.55),
    'shadow.sm': `0 0 0 1px ${ok(0.93, tc, th, 0.08)}`,
    'shadow.md': `0 0 0 1px ${ok(0.93, tc, th, 0.09)}, 0 10px 32px -8px ${ok(0, 0, 0, 0.55)}`,
    'shadow.lg': `0 0 0 1px ${ok(0.93, tc, th, 0.1)}, 0 24px 64px -12px ${ok(0, 0, 0, 0.7)}`,
  };
  return finish(s, p, 'dark');
}

/** Sidebar defaults: a translucent skin's frame is the app canvas, tinted
 *  over native vibrancy; an opaque skin brings its own sidebar palette. */
function finish(s, p, mode) {
  const sb = p.sidebar;
  s['sidebar.image'] = 'none';
  if (sb.material === 'gradient') {
    const g = sb.gradient;
    const mid = g.stops[Math.floor(g.stops.length / 2)][0];
    Object.assign(s, {
      'sidebar.bg': mid,
      'sidebar.fallback': mid,
      'sidebar.image': gradientCss(g),
      'sidebar.fg': sb.fg,
      'sidebar.muted': sb.muted,
      'sidebar.hover': sb.hover,
      'sidebar.active': sb.active,
      'sidebar.activeFg': sb.activeFg,
      'sidebar.focus': sb.focus,
    });
  } else if (sb.material === 'translucent') {
    const [L, C, H] = sb.base ?? parse(s['bg.app']);
    Object.assign(s, {
      'sidebar.bg': ok(L, C, H, sb.tintAlpha),
      'sidebar.fallback': ok(L, C, H),
      'sidebar.fg': s['text.primary'],
      'sidebar.muted': mode === 'light' ? ok(0.44, ...parse(s['text.secondary']).slice(1)) : s['text.secondary'],
      'sidebar.hover': mode === 'light' ? ok(0.28, ...parse(s['text.primary']).slice(1), 0.06) : ok(1, 0, 0, 0.07),
      'sidebar.active': mode === 'light' ? ok(1, 0, 0, 0.66) : ok(1, 0, 0, 0.11),
      'sidebar.activeFg': s['text.primary'],
      'sidebar.focus': s['focus.ring'],
    });
  } else {
    Object.assign(s, {
      'sidebar.bg': sb.bg,
      'sidebar.fallback': sb.bg,
      'sidebar.fg': sb.fg,
      'sidebar.muted': sb.muted,
      'sidebar.hover': sb.hover,
      'sidebar.active': sb.active,
      'sidebar.activeFg': sb.activeFg,
      'sidebar.focus': sb.focus,
    });
  }
  Object.assign(s, p.override ?? {});
  s['sidebar.badgeBg'] = sb.badgeBg ?? s['badge.bg'];
  s['sidebar.badgeFg'] = sb.badgeFg ?? s['badge.fg'];
  return s;
}

/** CSS for a gradient frame: an optional radial glow layered over a linear
 *  gradient. Colours stay oklch() here; build.mjs exports them as hex, so the
 *  browser interpolates in sRGB, the space the contrast sampler uses. */
export function gradientCss(g) {
  const lin = `linear-gradient(${g.angle}deg, ${g.stops.map(([c, at]) => `${c} ${Math.round(at * 100)}%`).join(', ')})`;
  if (!g.glow) return lin;
  const [L, C, H, A] = g.glow.color;
  return `radial-gradient(ellipse ${g.glow.size} at ${g.glow.at}, ${ok(L, C, H, A)} 0%, ${ok(L, C, H, 0)} 100%), ${lin}`;
}

function parse(str) {
  const m = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)/.exec(str);
  return [+m[1], +m[2], +m[3]];
}

/** All 64 tokens of a skin definition, as oklch() / CSS strings. */
export function resolveSkin(def) {
  return def.mode === 'light' ? light(def) : dark(def);
}
