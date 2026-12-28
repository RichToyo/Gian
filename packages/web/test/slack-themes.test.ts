// v0.8.5 Slack themes: the list, the colours against the measured table
// (fixtures/slack-themes-measured.json, colours only), Surprise me, the
// stored ids the Host also checks, and the exact list of pairs below WCAG
// AA. The Slack set is exempt from contrast correction, so this file pins
// the exceptions instead: a new one, or one that goes away, fails here.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SKIN_IDS } from '@gian/shared';
import { contrast, paint, type Rgb } from '../src/theme-engine/color.js';
import { TOKEN_CSS_VARS, TOKEN_KEYS } from '../src/theme-engine/gate.js';
import { createRng } from '../src/theme-engine/surprise.js';
import { windowThemePaint } from '../src/theme-engine/window-theme.js';
import { SLACK_FAMILIES, SLACK_PALETTE, SLACK_STEPS, type SlackColor, type SlackPaletteMode } from '../src/theme-engine/slack-palette.js';
import {
  isVisionAssistive, presetSkinId, readableOn, readSlackTheme, SLACK_GROUPS, SLACK_NAVIGATION_STEPS, SLACK_PRESETS, slackContentTokens, slackCss,
  slackGradientCss, slackOver, slackSurprise, slackThemeVars, slackWindow, surpriseSkinId, type SlackRecipe, type SlackScope, type SlackTheme,
} from '../src/theme-engine/slack-themes.js';

type Cells = (string | null)[];
interface Measured {
  columns: string[];
  themes: Record<string, Record<SlackPaletteMode, Cells>>;
  surprise: { families: string[]; light?: Cells; dark?: Cells }[];
}
const measured = JSON.parse(readFileSync('test/fixtures/slack-themes-measured.json', 'utf8')) as Measured;
const MODES = ['light', 'dark'] as const;
const theme = (id: string) => readSlackTheme(`slack-${id}`)!;

/** What the engine paints, under the measured table's column names. */
function painted(slack: SlackTheme, mode: SlackPaletteMode): Record<string, string> {
  const w = slackWindow(slack, mode);
  const cell = ([r, g, b, a]: SlackColor) => (a >= 1 ? `${r},${g},${b}` : `${r},${g},${b},${a}`);
  return Object.fromEntries(Object.entries({
    solid: w.solid, gradientCenter: w.gradient[0], gradientSweep: w.gradient[1],
    surface: w.side.surface, text: w.side.text, rowText: w.side.rowText, mutedText: w.side.mutedText, line: w.side.line,
    active: w.side.active, activeText: w.side.activeText, presence: w.side.presence,
    topField: w.top.field, topFieldLayer: w.top.fieldLayer, topText: w.top.text,
    underline: w.underline, badge: w.badge, badgeText: w.badgeText,
    sideBadge: w.side.badge, sideBadgeText: w.side.badgeText, sideHover: w.side.hover, topBadge: w.top.badge, topBadgeText: w.top.badgeText,
  }).map(([name, color]) => [name, cell(color)]));
}

function expectMeasured(slack: SlackTheme, mode: SlackPaletteMode, cells: Cells, what: string): number {
  const actual = painted(slack, mode);
  let compared = 0;
  cells.forEach((value, i) => {
    if (value === null) return;
    expect(actual[measured.columns[i]!], `${what} ${mode} ${measured.columns[i]}`).toBe(value);
    compared += 1;
  });
  return compared;
}

describe('the Slack theme list', () => {
  it('has the 28 themes in four groups, in Slack\'s order', () => {
    expect(SLACK_GROUPS.map(group => [group.title, group.themes.map(entry => entry.name)])).toEqual([
      ['Single color', ['Aubergine', 'Clementine', 'Banana', 'Jade', 'Lagoon', 'Barbra', 'Gray', 'Mood Indigo']],
      ['Vision assistive', ['Tritanopia', 'Protanopia & Deuteranopia']],
      ['Fun and new', ['Raspberry Beret', 'Big Business', 'POG', 'Mint Chip', 'PB&J', 'Chill Vibes', 'Forest Floor', 'Slackr', 'Sea Glass', 'Lemon Lime', 'Falling Leaves', 'Sunrise']],
      ['Updated classics', ['Choco Mint', 'CMYK', 'Haberdashery', 'Hoth', 'Ochin', 'Sweet Treat']],
    ]);
    expect(SLACK_PRESETS).toHaveLength(28);
    expect(new Set(SLACK_PRESETS.map(entry => entry.id)).size).toBe(28);
  });

  it('is a set of its own: no Slack id is a catalog skin', () => {
    for (const entry of SLACK_PRESETS) {
      expect(SKIN_IDS as readonly string[]).not.toContain(presetSkinId(entry));
      expect(SKIN_IDS as readonly string[]).not.toContain(entry.id);
    }
    for (const id of SKIN_IDS) expect(readSlackTheme(id), id).toBeNull();
    expect(readSlackTheme('custom')).toBeNull();
  });

  it('has a complete palette: 20 families of 12 steps per mode', () => {
    expect(SLACK_FAMILIES).toHaveLength(20);
    for (const mode of MODES) {
      expect(Object.keys(SLACK_PALETTE[mode])).toEqual([...SLACK_FAMILIES]);
      for (const family of SLACK_FAMILIES) {
        const steps = SLACK_PALETTE[mode][family].split(' ');
        expect(steps, `${mode} ${family}`).toHaveLength(SLACK_STEPS.length);
        for (const hex of steps) expect(hex).toMatch(/^[0-9a-f]{6}$/);
      }
    }
  });
});

describe('the measured colours', () => {
  it('covers every theme in both modes', () => {
    expect(Object.keys(measured.themes).sort()).toEqual(SLACK_PRESETS.map(entry => entry.id).sort());
    expect(measured.surprise.length).toBeGreaterThanOrEqual(40);
  });

  it.each(SLACK_PRESETS.flatMap(entry => MODES.map(mode => [entry.id, mode] as const)))('%s (%s) paints exactly what was measured', (id, mode) => {
    expect(expectMeasured(theme(id), mode, measured.themes[id]![mode], id)).toBeGreaterThanOrEqual(17);
  });

  it('every recorded Surprise me result follows the same rule', () => {
    let light = 0;
    for (const [index, result] of measured.surprise.entries()) {
      const [navigation, accent, presence, badge] = result.families as [SlackRecipe['navigation'], SlackRecipe['accent'], SlackRecipe['presence'], SlackRecipe['badge']];
      const at = (step: SlackRecipe['step']) => readSlackTheme(surpriseSkinId({ navigation, step, accent, presence, badge }))!;
      if (result.dark) expectMeasured(at(10), 'dark', result.dark, `surprise ${index}`);
      if (!result.light) continue;
      // The step is the one whose gradient centre was measured.
      const center = result.light[measured.columns.indexOf('gradientCenter')];
      const steps = SLACK_NAVIGATION_STEPS.filter(step => painted(at(step), 'light').gradientCenter === center);
      expect(steps, `surprise ${index}`).toHaveLength(1);
      expectMeasured(at(steps[0]!), 'light', result.light, `surprise ${index}`);
      light += 1;
    }
    expect(light).toBeGreaterThanOrEqual(30);
  });
});

describe('the painted properties', () => {
  it('sets every shared token, the window gradient and the same set for every theme', () => {
    // --sb-needs is there only with light text on the rail in light mode (slack-rail.test.ts).
    // The composer of dark mode is every theme's (tokens.css, dark-canvas.test.ts).
    const shared = (vars: [string, string][]) => vars.map(([name]) => name).filter(name => name !== '--sb-needs' && !name.startsWith('--composer'));
    const names = shared(slackThemeVars(theme('aubergine'), 'light', true));
    expect(new Set(names).size).toBe(names.length);
    for (const key of TOKEN_KEYS) expect(names, key).toContain(TOKEN_CSS_VARS[key]);
    for (const entry of SLACK_PRESETS) {
      for (const mode of MODES) {
        for (const gradient of [true, false]) {
          const vars = slackThemeVars(theme(entry.id), mode, gradient);
          expect(shared(vars)).toEqual(names);
          for (const [name, value] of vars) expect(value, `${entry.id} ${mode} ${name}`).not.toMatch(/undefined|NaN/);
        }
      }
    }
  });

  it('draws the gradient with the measured shape, and a solid window without it', () => {
    const vars = (gradient: boolean) => new Map(slackThemeVars(theme('slackr'), 'light', gradient));
    expect(vars(true).get('--wg-image')).toBe(
      'radial-gradient(circle, rgb(255 196 217) 20%, rgba(0, 0, 0, 0) 80%), '
      + 'conic-gradient(from 45deg, rgb(54 197 240) 0%, rgb(255 196 217) 25%, rgb(54 197 240) 50%, rgb(255 196 217) 75%, rgb(54 197 240) 100%)',
    );
    expect(vars(false).get('--wg-image')).toBe('none');
    // The rail over the gradient is the one departure: test/slack-rail.test.ts.
    expect(vars(false).get('--wg-side')).toBe('rgb(255 255 255 / 0.9)');
    for (const gradient of [true, false]) {
      expect(vars(gradient).get('--wg-base')).toBe('rgb(255 196 217)');
      expect(vars(gradient).get('--sb-active')).toBe('rgb(11 82 123)');
    }
  });

  it('inverts only the top bar for the five top-only themes in light mode', () => {
    const topOnly = SLACK_PRESETS.filter(entry => {
      const w = slackWindow(theme(entry.id), 'light');
      return w.topScope !== w.sideScope;
    });
    expect(topOnly.map(entry => entry.id)).toEqual(['clementine', 'jade', 'forest-floor', 'lemon-lime', 'ochin']);
    for (const entry of SLACK_PRESETS) expect(slackWindow(theme(entry.id), 'dark')).toMatchObject({ topScope: 'dark', sideScope: 'dark' });
  });
});

describe('Surprise me', () => {
  it('draws each part on its own: every family and step comes up, never a top-only window', () => {
    const rng = createRng(85);
    const seen = { navigation: new Set<string>(), step: new Set<number>(), accent: new Set<string>(), presence: new Set<string>(), badge: new Set<string>() };
    for (let i = 0; i < 600; i++) {
      const roll = slackSurprise(rng);
      expect(roll.preset).toBeNull();
      const recipe = roll.recipe as SlackRecipe;
      expect(recipe.topOnly).toBeUndefined();
      expect(isVisionAssistive(roll)).toBe(false);
      for (const key of ['navigation', 'accent', 'presence', 'badge'] as const) seen[key].add(recipe[key]);
      seen.step.add(recipe.step);
      expect(readSlackTheme(roll.skinId)).toEqual(roll);
    }
    for (const key of ['navigation', 'accent', 'presence', 'badge'] as const) expect(seen[key].size, key).toBe(20);
    expect([...seen.step].sort((a, b) => a - b)).toEqual([0, 5, 10, 60, 70, 80]);
  });

  it('reads back only what it writes', () => {
    for (const bad of [
      'slack-', 'slack-unknown', 'slack-surprise', 'slack-surprise-rose-10-lagoon-mojito', 'slack-surprise-rose-20-lagoon-mojito-gray',
      'slack-surprise-rose-010-lagoon-mojito-gray', 'slack-surprise-plum-10-lagoon-mojito-gray', 'slack-surprise-rose-10-lagoon-mojito-gray-gray',
      'aubergine', 'Slack-aubergine', '', null, undefined, 5,
    ]) expect(readSlackTheme(bad), String(bad)).toBeNull();
  });
});

describe('the Host checks the same ids', () => {
  const go = readFileSync('../host-go/internal/storage/slack_themes.go', 'utf8');
  const set = (name: string) => {
    const body = new RegExp(`${name} += stringSet\\(([\\s\\S]*?)\\n?\\)`).exec(go);
    expect(body, name).not.toBeNull();
    return [...body![1]!.matchAll(/"([^"]+)"/g)].map(match => match[1]!);
  };
  it('themes, families and navigation steps agree', () => {
    expect(set('slackThemeIDs')).toEqual(SLACK_PRESETS.map(entry => entry.id));
    expect(set('slackFamilies')).toEqual([...SLACK_FAMILIES]);
    expect(set('slackNavigationSteps')).toEqual(SLACK_NAVIGATION_STEPS.map(String));
  });
});

// ── Contrast: measured, reported, never corrected ────────────────────────

const rgb = ([r, g, b]: SlackColor): Rgb => [r / 255, g / 255, b / 255];
/** WCAG contrast of `fg` over the opaque `bg`. */
const ratio = (fg: SlackColor, bg: SlackColor) => contrast(rgb(slackOver(fg, bg)), rgb(bg));

/** The search field over `base`: its layer blended into its tint, as
 *  background-blend-mode does (multiply in light mode, lighten in dark). */
function searchField({ field, fieldLayer }: SlackScope, base: SlackColor, mode: SlackPaletteMode): SlackColor {
  const [tint, layer] = [field[3], fieldLayer[3]];
  const channel = (i: 0 | 1 | 2) => {
    const blended = mode === 'light' ? (field[i] * fieldLayer[i]) / 255 : Math.max(field[i], fieldLayer[i]);
    return Math.round(fieldLayer[i] * layer * (1 - tint) + field[i] * tint * (1 - layer) + blended * tint * layer + base[i] * (1 - tint) * (1 - layer));
  };
  return [channel(0), channel(1), channel(2), 1];
}

/** A theme's window pairs with their AA minimum (text 4.5, marks 3). Each is
 *  measured on the solid window colour and on both gradient colours; the
 *  lowest counts. */
function windowPairs(slack: SlackTheme, mode: SlackPaletteMode): [string, number, number][] {
  const w = slackWindow(slack, mode);
  const windows = [w.solid, ...w.gradient];
  const lowest = (pair: (base: SlackColor) => number) => Math.min(...windows.map(pair));
  const side = (base: SlackColor) => slackOver(w.side.surface, base);
  return [
    ['top bar text', lowest(base => ratio(w.top.text, base)), 4.5],
    ['search text', lowest(base => ratio(w.top.text, searchField(w.top, base, mode))), 4.5],
    ['top bar active item', lowest(base => ratio(w.top.text, slackOver(w.top.field, base))), 4.5],
    ['top bar badge', ratio(w.top.badgeText, w.top.badge), 4.5],
    ['sidebar text', lowest(base => ratio(w.side.text, side(base))), 4.5],
    ['sidebar chip and count', lowest(base => ratio(w.side.text, slackOver(w.side.field, side(base)))), 4.5],
    ['sidebar row', lowest(base => ratio(w.side.rowText, side(base))), 4.5],
    ['sidebar row, hover', lowest(base => ratio(w.side.rowText, slackOver(w.side.hover, side(base)))), 4.5],
    ['sidebar muted text', lowest(base => ratio(w.side.mutedText, side(base))), 4.5],
    ['active row', ratio(readableOn(w.side.activeText, w.side.active), w.side.active), 4.5],
    ['sidebar badge', ratio(w.side.badgeText, w.side.badge), 4.5],
    ['tab badge', ratio(readableOn(w.badgeText, w.badge), w.badge), 4.5],
    ['presence dot', lowest(base => ratio(w.side.presence, side(base))), 3],
    ['sidebar focus ring', lowest(base => ratio(w.side.focus, side(base))), 3],
    ['tab underline', ratio(w.underline, slackContentTokens(mode)['surface.base']!), 3],
  ];
}

/** Text pairs on the content surface, the same for every theme. */
/** A status word on the pane (theme-engine/status-ink.ts), Slack's own where that reads. */
function word(mode: SlackPaletteMode, tone: 'ok' | 'warn' | 'danger', under: SlackColor): number {
  const { vars } = windowThemePaint(readSlackTheme('slack-aubergine')!, mode, { gradientOn: true, forcedSolid: false, pick: null });
  const moved = new Map(vars).get(`--st-pane-${tone}-word`);
  const own = slackContentTokens(mode)[tone === 'ok' ? 'success.fg' : tone === 'warn' ? 'warning.fg' : 'danger.fg']!;
  return contrast(moved ? paint(moved).rgb : rgb(own), rgb(under));
}
function contentPairs(mode: SlackPaletteMode): [string, number, number][] {
  const c = slackContentTokens(mode);
  const at = (key: keyof typeof c) => c[key]!;
  const base = at('surface.base');
  return [
    ['text', ratio(at('text.primary'), base), 4.5],
    ['secondary text', ratio(at('text.secondary'), base), 4.5],
    ['tertiary text', ratio(at('text.tertiary'), base), 4.5],
    ['tertiary text on a tint', ratio(at('text.tertiary'), slackOver(at('fill.subtle'), base)), 4.5],
    ['link', ratio(at('link.fg'), base), 4.5],
    ['accent button', ratio(at('accent.fg'), at('accent.base')), 4.5],
    ['mention', ratio(at('mention.pillFg'), slackOver(at('mention.pillBg'), base)), 4.5],
    ['mention on row hover', ratio(at('mention.pillFg'), slackOver(at('mention.pillBg'), slackOver(at('message.hover'), base))), 4.5],
    ['success chip', word(mode, 'ok', slackOver(at('success.soft'), base)), 4.5],
    ['warning chip', word(mode, 'warn', slackOver(at('warning.soft'), base)), 4.5],
    ['danger chip', word(mode, 'danger', slackOver(at('danger.soft'), base)), 4.5],
    ['danger button', ratio(at('danger.onFill'), at('danger.fg')), 4.5],
    ['badge', ratio(at('badge.fg'), at('badge.bg')), 4.5],
    ['focus ring', ratio(at('focus.ring'), base), 3],
    ['control outline', ratio(at('line.control'), base), 3],
  ];
}

/* On Slack's own rail surface, which the app paints with the gradient off.
   What the frosted rail over the gradient changes: test/slack-rail.test.ts. */
describe('contrast exceptions (the exact Slack colour wins)', () => {
  const below = (pairs: [string, number, number][]) => pairs.filter(([, value, min]) => value < min).map(([name, value]) => `${name} ${value.toFixed(2)}`);

  it('lists every window pair below AA', () => {
    const list = Object.fromEntries(SLACK_PRESETS.flatMap(entry => MODES.map(mode => [`${entry.id} ${mode}`, below(windowPairs(theme(entry.id), mode))]))
      .filter(([, pairs]) => pairs!.length > 0));
    expect(list).toMatchInlineSnapshot(`
      {
        "aubergine dark": [
          "sidebar focus ring 2.35",
        ],
        "aubergine light": [
          "sidebar muted text 4.43",
        ],
        "banana dark": [
          "search text 3.79",
          "top bar active item 4.34",
        ],
        "banana light": [
          "top bar badge 3.45",
          "sidebar muted text 2.70",
          "sidebar badge 3.45",
        ],
        "barbra dark": [
          "sidebar focus ring 2.57",
        ],
        "barbra light": [
          "search text 3.58",
          "sidebar muted text 3.32",
          "presence dot 2.98",
        ],
        "big-business dark": [
          "sidebar focus ring 1.82",
        ],
        "big-business light": [
          "sidebar chip and count 3.93",
          "sidebar row, hover 4.27",
          "sidebar muted text 3.57",
          "presence dot 1.36",
        ],
        "chill-vibes dark": [
          "sidebar focus ring 2.64",
        ],
        "chill-vibes light": [
          "search text 3.50",
          "top bar active item 3.40",
          "sidebar text 4.35",
          "sidebar chip and count 2.91",
          "sidebar row 3.25",
          "sidebar row, hover 2.91",
          "sidebar muted text 2.48",
          "presence dot 1.34",
        ],
        "choco-mint dark": [
          "sidebar focus ring 1.97",
        ],
        "choco-mint light": [
          "sidebar chip and count 4.05",
          "sidebar row, hover 3.92",
          "sidebar muted text 3.24",
          "presence dot 1.63",
        ],
        "clementine dark": [
          "sidebar focus ring 2.73",
        ],
        "clementine light": [
          "top bar text 3.95",
          "search text 3.05",
          "top bar active item 2.92",
          "sidebar muted text 2.72",
          "sidebar badge 4.27",
          "presence dot 2.80",
        ],
        "cmyk dark": [
          "sidebar focus ring 2.57",
        ],
        "cmyk light": [
          "search text 3.40",
          "sidebar muted text 2.97",
          "presence dot 1.97",
        ],
        "falling-leaves dark": [
          "sidebar focus ring 1.97",
        ],
        "falling-leaves light": [
          "search text 3.56",
          "top bar active item 3.37",
          "sidebar text 4.23",
          "sidebar chip and count 2.92",
          "sidebar row 2.90",
          "sidebar row, hover 2.61",
          "sidebar muted text 2.30",
          "presence dot 1.30",
        ],
        "forest-floor dark": [
          "sidebar focus ring 2.47",
        ],
        "forest-floor light": [
          "top bar text 4.18",
          "search text 2.93",
          "top bar active item 2.79",
          "sidebar muted text 2.77",
          "sidebar badge 3.45",
          "presence dot 1.83",
        ],
        "gray dark": [
          "sidebar focus ring 1.82",
        ],
        "gray light": [
          "sidebar muted text 3.25",
        ],
        "haberdashery dark": [
          "sidebar focus ring 2.57",
        ],
        "haberdashery light": [
          "sidebar chip and count 4.34",
          "sidebar muted text 3.75",
          "presence dot 2.30",
        ],
        "hoth dark": [
          "sidebar focus ring 1.82",
        ],
        "hoth light": [
          "sidebar muted text 3.25",
        ],
        "jade dark": [
          "sidebar focus ring 2.64",
        ],
        "jade light": [
          "top bar text 4.08",
          "search text 2.95",
          "top bar active item 2.81",
          "sidebar muted text 2.70",
          "presence dot 2.80",
        ],
        "lagoon dark": [
          "sidebar focus ring 2.57",
        ],
        "lagoon light": [
          "sidebar chip and count 3.82",
          "sidebar row, hover 3.92",
          "sidebar muted text 3.22",
          "presence dot 1.98",
        ],
        "lemon-lime dark": [
          "search text 3.79",
          "top bar active item 4.34",
        ],
        "lemon-lime light": [
          "top bar text 2.70",
          "search text 2.18",
          "top bar active item 2.10",
          "sidebar muted text 2.60",
          "presence dot 2.65",
        ],
        "mint-chip dark": [
          "sidebar focus ring 2.33",
        ],
        "mint-chip light": [
          "top bar text 4.42",
          "search text 2.71",
          "top bar active item 3.69",
          "sidebar muted text 2.87",
        ],
        "mood-indigo dark": [
          "sidebar focus ring 1.81",
        ],
        "mood-indigo light": [
          "sidebar muted text 4.43",
        ],
        "ochin dark": [
          "sidebar focus ring 2.23",
        ],
        "ochin light": [
          "search text 3.97",
          "top bar active item 3.82",
          "sidebar muted text 2.87",
          "presence dot 2.89",
        ],
        "pbj dark": [
          "sidebar focus ring 1.97",
        ],
        "pbj light": [
          "search text 3.57",
          "sidebar muted text 2.91",
        ],
        "pog dark": [
          "sidebar focus ring 2.26",
        ],
        "pog light": [
          "search text 4.31",
          "top bar badge 3.45",
          "sidebar muted text 3.37",
          "sidebar badge 3.45",
          "presence dot 2.01",
        ],
        "protanopia-and-deuteranopia dark": [
          "sidebar focus ring 2.73",
        ],
        "raspberry-beret dark": [
          "sidebar focus ring 2.35",
        ],
        "raspberry-beret light": [
          "search text 3.93",
          "sidebar muted text 3.35",
          "presence dot 2.84",
        ],
        "sea-glass dark": [
          "sidebar focus ring 2.24",
        ],
        "sea-glass light": [
          "search text 3.69",
          "sidebar muted text 2.90",
        ],
        "slackr dark": [
          "sidebar focus ring 2.57",
        ],
        "slackr light": [
          "search text 3.62",
          "sidebar muted text 3.35",
          "presence dot 2.90",
        ],
        "sunrise dark": [
          "sidebar focus ring 2.73",
        ],
        "sunrise light": [
          "search text 3.65",
          "top bar badge 3.85",
          "sidebar muted text 2.80",
          "sidebar badge 3.85",
        ],
        "sweet-treat dark": [
          "sidebar focus ring 2.30",
        ],
        "sweet-treat light": [
          "search text 3.72",
          "sidebar muted text 3.04",
        ],
        "tritanopia dark": [
          "top bar badge 3.47",
          "sidebar badge 3.47",
          "sidebar focus ring 2.71",
        ],
        "tritanopia light": [
          "top bar badge 3.47",
          "sidebar badge 3.47",
        ],
      }
    `);
  });

  it('lists every content pair below AA', () => {
    expect(Object.fromEntries(MODES.map(mode => [mode, below(contentPairs(mode))]))).toMatchInlineSnapshot(`
      {
        "dark": [
          "mention on row hover 4.25",
        ],
        "light": [],
      }
    `);
  });
});

it('writes colours as CSS without rounding', () => {
  expect(slackCss([74, 21, 75, 1])).toBe('rgb(74 21 75)');
  expect(slackCss([249, 237, 255, 0.11])).toBe('rgb(249 237 255 / 0.11)');
  expect(slackGradientCss([[1, 2, 3, 1], [4, 5, 6, 1]])).toContain('conic-gradient(from 45deg, rgb(4 5 6) 0%, rgb(1 2 3) 25%');
});
