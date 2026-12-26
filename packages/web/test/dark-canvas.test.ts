// v0.8.4: dark mode has one neutral canvas in every theme (theme-engine/
// dark-canvas.ts). A theme colours the frame, the rail, the sidebar and the
// accents. This keeps the four places that carry the canvas equal: the dark
// skins, the custom theme, the Slack themes and tokens.css.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { composite, contrast, paint, srgbToOklch, toHex, type Rgb } from '../src/theme-engine/color.js';
import { deriveCustomTheme, STARTER_CUSTOM_THEME, type SlotColors } from '../src/theme-engine/custom.js';
import { DARK_CANVAS, DARK_CANVAS_TOKENS, DARK_SHADOWS, darkCanvasEntries } from '../src/theme-engine/dark-canvas.js';
import { TOKEN_CSS_VARS, type TokenKey } from '../src/theme-engine/gate.js';
import { RAIL_SCRIMS } from '../src/theme-engine/rail-scrim.js';
import { SLACK_PRESETS, slackContentTokens, slackThemeVars, type SlackTheme } from '../src/theme-engine/slack-themes.js';

interface Skin { id: string; mode: 'light' | 'dark'; tokens: Record<TokenKey, string> }
const read = (file: string) => readFileSync(`src/styles/${file}`, 'utf8');
const { skins } = JSON.parse(read('skins/skins.json')) as { skins: Skin[] };
const dark = skins.filter(({ mode }) => mode === 'dark');
const CUSTOM: SlotColors[] = [
  STARTER_CUSTOM_THEME.colors, ['#262A6B', '#3D5AFE', '#455C00', '#E53935'], ['#F4D9C6', '#C2410C', '#C2410C', '#B91C1C'],
  ['#5F2F00', '#00A385', '#A078E3', '#C7400A'], ['#FFFFFF', '#FFFFFF', '#FFFFFF', '#FFFFFF'], ['#000000', '#000000', '#000000', '#000000'],
];
const canvasOf = (tokens: Partial<Record<string, string>>) => Object.fromEntries(Object.keys(DARK_CANVAS_TOKENS).map(key => [key, tokens[key]]));

/** The declarations of the rule that starts with `selector {`. */
function rule(css: string, selector: string): Map<string, string> {
  const at = css.indexOf(`${selector} {`);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  const body = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at)).replace(/\/\*[\s\S]*?\*\//g, '');
  return new Map(body.split(';').map(line => line.trim()).filter(Boolean).map(line => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim().replace(/\s+/g, ' ')]));
}

describe('the dark canvas', () => {
  it('is a soft charcoal with paired text and lines', () => {
    expect(DARK_CANVAS_TOKENS).toMatchObject({
      'bg.app': '#1a1d21', 'surface.base': '#1a1d21', 'surface.raised': '#212428', 'surface.overlay': '#212428', 'surface.sunken': '#15171a',
      'fill.subtle': '#26292d', 'fill.strong': '#303336',
      'text.primary': '#f8f8f8', 'text.secondary': '#b9babd', 'text.tertiary': '#9a9b9e',
      'line.hairline': '#797c814d', 'line.border': '#797c8180', 'line.control': '#797c81',
      'code.bg': '#1a1d21', 'message.hover': '#f8f8f80f', scrim: '#10121499',
    });
  });

  it('has no tint: every tone is as good as grey', () => {
    for (const [key, [hex]] of darkCanvasEntries()) expect(srgbToOklch(paint(`#${hex}`).rgb).c, key).toBeLessThan(0.0105);
  });

  it('is what every skin with a dark mode has, Default too', () => {
    expect(dark.map(({ id }) => id)).toEqual(['default-dark', 'basalt', 'lantern', 'tidewater', 'fernlight', 'mulberry']);
    for (const { id, tokens } of dark) expect(canvasOf(tokens), id).toEqual(DARK_CANVAS_TOKENS);
  });

  it('is what every custom theme has, whatever its colours, gradient and scrim', () => {
    for (const colors of CUSTOM) for (const windowGradient of [true, false]) for (const darkerSidebar of [true, false]) for (const scrim of [null, ...RAIL_SCRIMS]) {
      expect(canvasOf(deriveCustomTheme({ colors, windowGradient, darkerSidebar }, 'dark', true, scrim).tokens), colors.join()).toEqual(DARK_CANVAS_TOKENS);
    }
  });

  it('is what the Slack themes have', () => {
    const tokens = slackContentTokens('dark');
    const written = Object.fromEntries(darkCanvasEntries().map(([key]) => { const [r, g, b, a] = tokens[key]!; return [key, toHex([r / 255, g / 255, b / 255], a)]; }));
    expect({ ...written, ...DARK_SHADOWS }).toEqual(DARK_CANVAS_TOKENS);
  });

  it('is what tokens.css has before a skin is on', () => {
    const [base, skin] = [rule(read('tokens.css'), 'body[data-theme="dark"]'), rule(read('skins/skins.css'), '[data-skin-scope="default-dark"]')];
    // --bg is the frame's there; the code colours follow the surfaces for every mode.
    for (const key of Object.keys(DARK_CANVAS_TOKENS) as TokenKey[]) {
      const name = TOKEN_CSS_VARS[key];
      if (['bg.app', 'code.bg', 'code.fg', 'scrollbar.thumb', 'scrollbar.thumbHover'].includes(key)) continue;
      expect(base.get(name), name).toBe(skin.get(name));
    }
  });

  it('leaves the frame as it was: the sidebar of the dark skins and their accents', () => {
    const rest = dark.map(({ id, tokens }) => [id, Object.fromEntries(Object.entries(tokens).filter(([key]) => !(key in DARK_CANVAS_TOKENS)))]);
    // Computed from the commit before the canvas, without the gradient token.
    expect(createHash('sha256').update(JSON.stringify(rest)).digest('hex')).toBe('0fedc79143de3d0055bb5ffa9f913b46e668b7ee183e656d7ba8ca2aa9e364f3');
  });
});

describe('what a dark sidebar takes from the content', () => {
  const frame = read('skins/frame.css').replace(/\/\*[\s\S]*?\*\//g, '');

  it('stays in the sidebar\'s hue: a selected chat\'s card and a selected row\'s edge', () => {
    expect(frame).toContain('body[data-theme="dark"]:not([data-skin^="slack-"]) .ide-sidebar .session-row { --surface: oklch(from var(--sb-fg) 0.195 0.012 h); }');
    expect(frame).toContain('body[data-theme="dark"]:not([data-skin^="slack-"], [data-skin="custom"]) .ide-sidebar { --shadow-1: 0 0 0 1px color-mix(in srgb, var(--sb-fg) 8%, transparent); }');
  });

  it('is no lighter than the card was, so the text on it reads as before', () => {
    // The surface of the six skins before the canvas.
    for (const old of ['#1a1614', '#16171a', '#181424', '#0c1824', '#111915', '#1d1515']) expect(srgbToOklch(paint(old).rgb).l).toBeGreaterThan(0.194);
  });

  it('a done button under the pointer has dark ink on its light green', () => {
    expect(read('chat-list.css')).toContain('[data-theme="dark"] .ri-later-done:is(:hover, :focus-visible) { color: var(--text-inv); }');
    for (const { id, tokens } of dark) expect(contrast(paint(tokens['text.inverse']).rgb, paint(tokens['success.fg']).rgb), id).toBeGreaterThanOrEqual(4.5);
  });
});

describe('menus, lists and cards that float over the content', () => {
  it('have the raised ground and a shadow, not a light glow', () => {
    const frame = read('skins/frame.css');
    const at = frame.indexOf('body[data-theme="dark"] :is(\n  .ctx-menu');
    expect(at).toBeGreaterThan(0);
    expect(frame.slice(at, frame.indexOf('}', at))).toContain('--surface: var(--surface-overlay)');
    expect(frame).toContain('body[data-theme="dark"] :is(.ctx-menu, .tab-ghost.lift) { box-shadow: var(--shadow-3); }');
    expect(DARK_CANVAS_TOKENS['surface.overlay']).not.toBe(DARK_CANVAS_TOKENS['surface.base']);
  });
});

describe('what is on the canvas reads', () => {
  const at = (key: keyof typeof DARK_CANVAS) => paint(DARK_CANVAS_TOKENS[key]);
  const surfaces = ['surface.base', 'surface.raised', 'surface.sunken', 'fill.subtle'] as const;
  const ratio = (key: keyof typeof DARK_CANVAS, under: Rgb) => contrast(composite(at(key), under), under);

  it.each(surfaces)('text on %s, at rest and under the pointer', surface => {
    const rest = at(surface).rgb;
    // A neutral fill goes to the strong one instead (below).
    for (const under of surface === 'fill.subtle' ? [rest] : [rest, composite(at('list.hover'), rest)]) {
      for (const text of ['text.primary', 'text.secondary', 'text.tertiary'] as const) expect(ratio(text, under), text).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('the quietest text also on the strong fill, the edge of a field on every surface', () => {
    expect(ratio('text.tertiary', at('fill.strong').rgb)).toBeGreaterThanOrEqual(4.5);
    for (const surface of ['surface.base', 'surface.raised', 'surface.sunken'] as const) expect(ratio('line.control', at(surface).rgb), surface).toBeGreaterThanOrEqual(3);
  });

  it('a neutral button, a chip or a track shows on a card and on the page', () => {
    const steps = (['surface.sunken', 'surface.base', 'surface.raised', 'fill.subtle', 'fill.strong'] as const).map(key => srgbToOklch(at(key).rgb).l);
    for (const [i, l] of steps.entries()) if (i) expect(l - steps[i - 1]!).toBeGreaterThan(0.018);
  });

  it('what people wrote, code and the composer have Slack\'s tones in every theme', () => {
    const css = rule(read('tokens.css'), 'body[data-theme="dark"]');
    expect(css.get('--msg-text')).toBe('#d1d2d3');
    expect(css.get('--msg-code')).toBe('var(--code-bg)');
    expect(css.get('--composer')).toBe('var(--surface-raised)');
    expect(css.get('--composer-edge')).toBe('inset 0 0 0 1px #565856');
    // A theme that sets them again in dark mode would bring a second truth.
    for (const theme of SLACK_PRESETS) {
      const names = slackThemeVars(theme as SlackTheme, 'dark', true).map(([name]) => name);
      expect(names.filter(name => /^--(msg-(text|code)|composer)/.test(name))).toEqual([]);
    }
  });
});

describe('the editor', () => {
  it('draws the canvas in dark mode, not a colour of its own', () => {
    const source = readFileSync('src/editor/monaco.ts', 'utf8');
    const themes = source.slice(source.indexOf("defineTheme('gian-warm-dark'"));
    expect(themes.length).toBeGreaterThan(100);
    expect(themes).toMatch(/'editor\.background': DARK_CANVAS_TOKENS\['surface\.base'\]/);
    expect(themes).toMatch(/'editorGutter\.background': DARK_CANVAS_TOKENS\['surface\.base'\]/);
    expect(themes).toMatch(/'editor\.foreground': DARK_CANVAS_TOKENS\['code\.fg'\]/);
  });
});
