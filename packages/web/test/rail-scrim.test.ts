// v0.8.4 the rail scrims (src/theme-engine/rail-scrim.ts): the three shared
// definitions, the picks as they are stored (per theme and per mode), what
// each scrim paints on a custom theme, and theme.ts putting a stored pick on
// body. The Slack themes' own rules are in slack-rail.test.ts.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyAppearance, configureFrameEnvironment, readAppearance, setThemeDraft, type AppearanceConfig,
} from '../src/theme.js';
import { customThemeVars } from '../src/theme-engine/apply.js';
import { cssPaint, sidebarOverlay } from '../src/theme-engine/backdrop.js';
import { composite, contrast, paint, srgbToOklch, type Paint, type Rgb } from '../src/theme-engine/color.js';
import {
  customDefaultScrim, customScrimChoices, deriveCustomTheme, passesGate, STARTER_CUSTOM_THEME, type CustomTheme, type SlotColors,
} from '../src/theme-engine/custom.js';
import { fitScrim, RAIL_SCRIMS, RAIL_SCRIM_GLASS, readScrims, type RailScrim } from '../src/theme-engine/rail-scrim.js';
import { readSlackTheme, slackRail } from '../src/theme-engine/slack-themes.js';
import { surpriseRoll } from '../src/theme-engine/surprise.js';

const PLAIN = { vibrancy: false, reducedTransparency: false, increasedContrast: false };
const MODES = ['light', 'dark'] as const;
const SURPRISE = 'slack-surprise-rose-10-jade-lagoon-tomato';
const PALE: CustomTheme = { colors: ['#F4D9C6', '#C2410C', '#C2410C', '#B91C1C'], windowGradient: true, darkerSidebar: false };
const setting = ({ colors, windowGradient, darkerSidebar }: CustomTheme) => ({ colors: [...colors], window_gradient: windowGradient, darker_sidebar: darkerSidebar });
const config = (value: Record<string, unknown>) => ({ appearance_mode: 'light', app_theme: 'default', ...value }) as AppearanceConfig;
const custom = (theme: CustomTheme, value: Record<string, unknown> = {}) => config({ app_theme: 'custom', custom_theme: setting(theme), ...value });
const body = (name: string) => document.body.style.getPropertyValue(name);
const scrimOnBody = () => document.body.getAttribute('data-rail-scrim');
const vars = (theme: CustomTheme, mode: 'light' | 'dark', pick: RailScrim | null = null) => new Map(customThemeVars(deriveCustomTheme(theme, mode, true, pick)));

afterEach(() => {
  configureFrameEnvironment(null);
  setThemeDraft(null);
  document.body.removeAttribute('style');
});

describe('the three scrims', () => {
  it('are defined once', () => {
    expect(RAIL_SCRIMS).toEqual(['none', 'light', 'dark']);
    expect(RAIL_SCRIM_GLASS).toEqual({
      none: null,
      light: { tint: { l: 0.99, chroma: 0.1, max: 0.008 }, under: { dark: { start: 44, limit: 90 }, light: { start: 16, limit: 5 } } },
      dark: { tint: { l: 0.16, chroma: 0.5, max: 0.05 }, under: { light: { start: 30, limit: 75 } } },
    });
  });

  it('light is the frost of the custom theme; dark keeps the hue, with more of the colour than that frost', () => {
    for (const hex of ['#4A154B', '#F4D9C6', '#007A5A', '#1264A3', '#FFFFFF']) {
      const navigation = srgbToOklch(paint(hex).rgb);
      expect(fitScrim('light', 'dark', navigation, () => true)).toEqual(sidebarOverlay('frost-light', navigation));
      const dark = fitScrim('dark', 'light', navigation, () => true)!;
      const frost = sidebarOverlay('frost-dark', navigation);
      const [tint, old] = [srgbToOklch(dark.rgb), srgbToOklch(frost.rgb)];
      expect(tint.l).toBeCloseTo(0.16, 2);
      expect(dark.alpha).toBeLessThan(frost.alpha);
      if (navigation.c > 0.02) {
        expect(tint.c).toBeGreaterThan(old.c);
        expect(Math.abs(tint.h - navigation.h)).toBeLessThan(2);
      } else expect(tint.c).toBeLessThan(0.005);
    }
  });

  it('a scrim moves from its start towards its limit only as far as the text needs, and gives up past it', () => {
    const navigation = srgbToOklch(paint('#4A154B').rgb);
    const until = (stop: (fill: Paint) => boolean) => fitScrim('light', 'dark', navigation, stop)?.alpha;
    expect(until(() => true)).toBe(0.44);
    expect(until(({ alpha }) => alpha >= 0.6)).toBe(0.6);
    expect(until(({ alpha }) => alpha >= 0.9)).toBe(0.9);
    expect(until(() => false)).toBeUndefined();
    // Under light text the light scrim is a sheen that can only get thinner.
    expect(fitScrim('light', 'light', navigation, () => true)!.alpha).toBe(0.16);
    expect(fitScrim('light', 'light', navigation, ({ alpha }) => alpha <= 0.05)!.alpha).toBe(0.05);
    // Dark glass never carries dark text.
    expect(fitScrim('dark', 'dark', navigation, () => true)).toBeNull();
  });
});

describe('the stored picks', () => {
  it('read back per theme and mode; anything malformed follows the default', () => {
    expect(readScrims({ light: 'none', dark: 'light' })).toEqual({ light: 'none', dark: 'light' });
    expect(readScrims({ light: 'deep', dark: 'none', x: 'dark' })).toEqual({ dark: 'none' });
    for (const value of [undefined, null, 'dark', [], 7, { light: 3 }]) expect(readScrims(value)).toEqual({});
    const picks = { custom: { light: 'dark' }, [SURPRISE]: { light: 'none', dark: 'light' } };
    expect(readAppearance(config({ app_theme: SURPRISE, rail_scrims: picks })).theme.scrims).toEqual(picks[SURPRISE]);
    expect(readAppearance(custom(PALE, { rail_scrims: picks })).theme.scrims).toEqual(picks.custom);
    expect(readAppearance(config({ rail_scrims: picks })).theme.scrims).toEqual({});
  });
});

describe('a custom theme', () => {
  it('without a pick is painted as before the scrims, in dark mode its frame (192 variants, pinned from the base of the one theme list)', () => {
    // Four picks and eight rolls, written down: a roll depends on the canvas.
    const themes: SlotColors[] = [
      ['#262A6B', '#3D5AFE', '#455C00', '#E53935'], ['#F4D9C6', '#C2410C', '#C2410C', '#B91C1C'],
      ['#1B2E6E', '#E07A1F', '#9DBF2A', '#C2185B'], ['#FFFFFF', '#111111', '#2BAC76', '#E01E5A'],
      ['#ACE7FF', '#0068C6', '#007A81', '#7062D4'], ['#2D4476', '#BB8700', '#847EF7', '#848510'],
      ['#1F375D', '#5E50AE', '#007791', '#B467D3'], ['#52354D', '#65C978', '#E56BB8', '#009672'],
      ['#014374', '#C16853', '#7C6D00', '#6D83E0'], ['#003431', '#00C0E8', '#00A455', '#0388CC'],
      ['#582231', '#B84617', '#9E4F8E', '#D57100'], ['#5F2F00', '#00A385', '#A078E3', '#C7400A'],
    ];
    // The dark content is every theme's canvas now (dark-canvas.test.ts). The "Needs you" count's own colour came later; see below.
    const kept = (mode: 'light' | 'dark') => ([name]: [string, string]) => !['--sb-needs', '--sidebar-bg-image'].includes(name) && (mode === 'light' || /^--(sb|wg)-/.test(name));
    const painted = themes.flatMap(colors => MODES.flatMap(mode => [true, false].flatMap(windowGradient => [true, false].flatMap(darkerSidebar =>
      [true, false].map(environment => customThemeVars(deriveCustomTheme({ colors, windowGradient, darkerSidebar }, mode, environment)).filter(kept(mode)))))));
    expect(painted).toHaveLength(192);
    expect(createHash('sha256').update(JSON.stringify(painted)).digest('hex')).toBe('931be567bdf9927d55018bc0222a60c09941d3301a80fdb2703f308de6bb57d2');
  });

  it('starts with the mode\'s own scrim, which paints the same as no pick', () => {
    for (const theme of [PALE, STARTER_CUSTOM_THEME]) {
      expect(customDefaultScrim(theme, 'light', true)).toBe('light');
      expect(customDefaultScrim(theme, 'dark', true)).toBe('dark');
      for (const mode of MODES) expect([...vars(theme, mode, mode)]).toEqual([...vars(theme, mode)]);
    }
    expect(customDefaultScrim({ ...STARTER_CUSTOM_THEME, darkerSidebar: true }, 'light', true)).toBe('dark');
    for (const mode of MODES) expect(customDefaultScrim(PALE, mode, false)).toBe('none');
  });

  it('none has no fill; light and dark fill the pane, over the gradient and over the solid frame', () => {
    const alpha = (theme: CustomTheme, mode: 'light' | 'dark', pick: RailScrim) => Number(vars(theme, mode, pick).get('--wg-side')?.match(/\/ ([\d.]+)\)/)?.[1]);
    for (const mode of MODES) {
      expect(alpha(PALE, mode, 'none')).toBe(0);
      expect(alpha(PALE, mode, 'light')).toBeGreaterThan(0);
      expect(alpha(PALE, mode, 'dark')).toBeGreaterThan(0.29);
      const solid = { ...PALE, windowGradient: false };
      expect([...vars(solid, mode, 'none')]).toEqual([...vars(solid, mode)]);
      for (const scrim of ['light', 'dark'] as const) {
        const derived = deriveCustomTheme(solid, mode, true, scrim);
        expect(derived.scrim).toBe(scrim);
        const painted = new Map(customThemeVars(derived));
        expect(painted.get('--wg-side')).toBe(cssPaint(derived.solidScrim!.fill));
        // The top bar stays on the bare frame, with the frame's own text.
        expect(painted.get('--wg-top-fg')).toBe(vars(solid, mode).get('--sb-fg'));
      }
    }
  });

  it('the row text also reads on the fill of a count, and the "Needs you" count is light on dark glass in light mode', () => {
    for (const windowGradient of [true, false]) for (const mode of MODES) for (const scrim of ['light', 'dark'] as const) {
      const derived = deriveCustomTheme({ ...PALE, windowGradient }, mode, true, scrim);
      const checked = derived.results.some(result => result.id === 'sb/chip');
      expect(checked, `${mode} ${scrim} ${windowGradient}`).toBe(!windowGradient || scrim !== mode);
      expect(vars({ ...PALE, windowGradient }, mode, scrim).get('--sb-needs')).toBe(mode === 'light' && scrim === 'dark' ? 'var(--sb-fg)' : undefined);
    }
  });

  it('the "Needs you" count reads on the darker sidebar and on a dark solid frame in light mode', () => {
    const rgb = (value: string) => paint(value).rgb;
    // The count sits on the filter's track, a tint of the sidebar's text.
    const worst = (color: string, text: string, under: readonly Rgb[]) => Math.min(...under.map(base => contrast(rgb(color), composite({ rgb: rgb(text), alpha: 0.08 }, base))));
    for (const navigation of ['#262A6B', '#007A7A', '#8A2F2F', '#4A154B', '#46624A']) {
      const theme: CustomTheme = { ...STARTER_CUSTOM_THEME, colors: [navigation, '#C2410C', '#C2410C', '#B91C1C'], darkerSidebar: true };
      const deep = deriveCustomTheme(theme, 'light').gradient!.chrome;
      expect(vars(theme, 'light').get('--sb-needs')).toBe('var(--sb-fg)');
      expect(worst(deep.tokens['sidebar.fg'], deep.tokens['sidebar.fg'], deep.sidebarSamples), navigation).toBeGreaterThanOrEqual(4.5);
      const solid = { ...theme, windowGradient: false };
      const { tokens } = deriveCustomTheme(solid, 'light');
      expect(vars(solid, 'light').get('--sb-needs')).toBe('rgb(255 255 255)');
      expect(worst('#ffffff', tokens['sidebar.fg'], [rgb(tokens['sidebar.bg'])]), navigation).toBeGreaterThanOrEqual(4.5);
      for (const windowGradient of [true, false]) expect(vars({ ...theme, windowGradient }, 'dark').has('--sb-needs')).toBe(false);
    }
    // Dark text on the sidebar: the count stays amber.
    for (const windowGradient of [true, false]) expect(vars({ ...PALE, windowGradient }, 'light').has('--sb-needs')).toBe(false);
  });

  it('the count takes that colour wherever the sidebar is, next to its own rule', () => {
    const css = readFileSync('src/styles/bots-v08.css', 'utf8');
    expect(css).toContain('.ide-sidebar .b8-seg-item:not(.is-selected) .b8-seg-n.is-needs { color: var(--sb-needs, var(--warn-text)); }');
  });

  it('every scrim on offer passes the contrast gate, for 100 rolls in both modes, with the gradient on and off', () => {
    const luminance = (rgb: Rgb) => contrast(rgb, [0, 0, 0]);
    for (let seed = 1; seed <= 50; seed++) for (const rolled of MODES) {
      const { colors } = surpriseRoll(rolled, seed);
      for (const mode of MODES) for (const windowGradient of [true, false]) {
        const theme: CustomTheme = { colors, windowGradient, darkerSidebar: false };
        expect(customScrimChoices(theme, mode, windowGradient), `${seed} ${rolled} ${mode}`).toEqual([...RAIL_SCRIMS]);
        for (const scrim of RAIL_SCRIMS) {
          const derived = deriveCustomTheme(theme, mode, true, scrim);
          const label = `${seed} ${rolled} ${mode} ${windowGradient} ${scrim}`;
          if (!passesGate(derived)) throw new Error(label);
          if (scrim === 'none') continue;
          // Measured again here, on what is painted: 4.5 for the text and the rows.
          const fill = derived.gradient?.chrome.overlay ?? derived.solidScrim!.fill;
          const under = derived.gradient?.backdrop.samples ?? [paint(derived.tokens['sidebar.bg']).rgb];
          const tokens = { ...derived.tokens, ...derived.gradient?.chrome.tokens } as Record<string, string>;
          const sorted = [...under].sort((a, b) => luminance(a) - luminance(b));
          for (const base of [sorted[0]!, sorted.at(-1)!]) for (const role of ['sidebar.fg', 'sidebar.muted']) {
            const now = contrast(paint(tokens[role]!).rgb, composite(fill, base));
            if (now < 4.5) throw new Error(`${label} ${role} ${now.toFixed(2)}`);
          }
        }
      }
    }
  }, 60_000);
});

describe('on body', () => {
  it('a Surprise me result shows its default, then the pick of the mode on screen', () => {
    const slack = readSlackTheme(SURPRISE)!;
    const themed = (value: Record<string, unknown>) => config({ app_theme: SURPRISE, ...value });
    applyAppearance(document.body, themed({}), false, PLAIN);
    expect(scrimOnBody()).toBe('light');
    const start = body('--wg-side');
    const picks = { [SURPRISE]: { light: 'dark' } };
    applyAppearance(document.body, themed({ rail_scrims: picks }), false, PLAIN);
    expect(scrimOnBody()).toBe('dark');
    expect(body('--wg-side')).not.toBe(start);
    expect(body('--sb-fg')).toBe('rgb(255 255 255)');
    // The other mode has no pick, so it keeps its default.
    applyAppearance(document.body, themed({ rail_scrims: picks, appearance_mode: 'dark' }), false, PLAIN);
    expect(scrimOnBody()).toBe(slackRail(slack, 'dark', { gradientOn: true }).scrim);
    applyAppearance(document.body, themed({ rail_scrims: { [SURPRISE]: { light: 'none', dark: 'none' } }, appearance_mode: 'dark' }), false, PLAIN);
    expect([scrimOnBody(), body('--wg-side')]).toEqual(['none', 'transparent']);
    // Away and back again: the pick is still that theme's.
    applyAppearance(document.body, config({ rail_scrims: picks }), false, PLAIN);
    expect([scrimOnBody(), body('--wg-side')]).toEqual([null, '']);
    applyAppearance(document.body, themed({ rail_scrims: picks }), false, PLAIN);
    expect(scrimOnBody()).toBe('dark');
  });

  it('the custom theme shows its pick, and a pick never reaches another theme', () => {
    const picks = { custom: { light: 'dark', dark: 'light' } };
    for (const [mode, scrim] of [['light', 'dark'], ['dark', 'light']] as const) {
      applyAppearance(document.body, custom(PALE, { rail_scrims: picks, appearance_mode: mode }), false, PLAIN);
      expect(scrimOnBody()).toBe(scrim);
      expect(body('--wg-side')).toBe(vars(PALE, mode, scrim).get('--wg-side'));
    }
    applyAppearance(document.body, config({ app_theme: SURPRISE, custom_theme: setting(PALE), rail_scrims: picks }), false, PLAIN);
    expect(scrimOnBody()).toBe('light');
  });

  it('the 28 Slack themes keep their curated default whatever is stored', () => {
    const picks = { 'slack-lagoon': { light: 'none', dark: 'none' } } as const;
    applyAppearance(document.body, config({ app_theme: 'slack-lagoon', rail_scrims: picks }), false, PLAIN);
    expect(scrimOnBody()).toBe('dark');
  });

  it('a window the system keeps solid shows no scrim; the user\'s own solid window does', () => {
    const picks = { rail_scrims: { custom: { light: 'dark' }, [SURPRISE]: { light: 'dark' } } };
    for (const environment of [{ ...PLAIN, reducedTransparency: true }, { ...PLAIN, increasedContrast: true }]) {
      applyAppearance(document.body, config({ app_theme: SURPRISE, ...picks }), false, environment);
      expect(scrimOnBody()).toBeNull();
      applyAppearance(document.body, custom(PALE, picks), false, environment);
      expect([scrimOnBody(), body('--wg-side')]).toEqual([null, '']);
    }
    applyAppearance(document.body, config({ app_theme: SURPRISE, window_gradient: false, ...picks }), false, PLAIN);
    expect([scrimOnBody(), document.body.getAttribute('data-window-gradient')]).toEqual(['dark', 'off']);
    applyAppearance(document.body, custom({ ...PALE, windowGradient: false }, picks), false, PLAIN);
    expect([scrimOnBody(), document.body.getAttribute('data-window-gradient')]).toEqual(['dark', 'off']);
  });

  it('a plain theme has no scrim attribute and no pane colour left over', () => {
    applyAppearance(document.body, custom({ ...PALE, windowGradient: false }, { rail_scrims: { custom: { light: 'dark' } } }), false, PLAIN);
    expect(scrimOnBody()).toBe('dark');
    applyAppearance(document.body, config({ app_theme: 'harbor', window_gradient: true, rail_scrims: { custom: { light: 'dark' } } }), false, PLAIN);
    expect([scrimOnBody(), body('--wg-side')]).toEqual([null, '']);
  });
});
