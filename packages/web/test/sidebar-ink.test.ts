// Readable text in both sidebars on every theme (v0.8.4): theme-engine/
// sidebar-ink.ts finds where a theme's sidebar colours do not go together with
// what is drawn on them, styles/skins/sidebar-ink.css paints those cases
// apart. Contrast is computed here from the tokens of all 12 skins, all 28
// Slack themes, Surprise me and the custom theme, so a new skin or theme
// cannot bring white on white back.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { composite, contrast, oklabToSrgb, paint, srgbToOklab, toHex, type Rgb } from '../src/theme-engine/color.js';
import { deriveCustomTheme, STARTER_CUSTOM_THEME, type CustomTheme } from '../src/theme-engine/custom.js';
import { skinBackdrop, type CatalogData } from '../src/theme-engine/skin-backdrops.js';
import { COUNT_FILL, DOTS, MARK, sidebarInk, SKIN_SIDEBAR_INK, STATUS, type SidebarInk } from '../src/theme-engine/sidebar-ink.js';
import type { SlackColor } from '../src/theme-engine/slack-palette.js';
import { readableOn, readSlackTheme, SLACK_PRESETS, slackContentTokens, railSolid, slackRail, slackSurprise, slackWindow, type SlackTheme } from '../src/theme-engine/slack-themes.js';
import { createRng, surpriseRoll } from '../src/theme-engine/surprise.js';
import { windowThemePaint } from '../src/theme-engine/window-theme.js';
import { applyAppearance } from '../src/theme.js';

const MODES = ['light', 'dark'] as const;
const data = JSON.parse(readFileSync('src/styles/skins/skins.json', 'utf8')) as CatalogData;
const css = readFileSync('src/styles/skins/sidebar-ink.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const hex = ([r, g, b, alpha]: SlackColor) => toHex([r / 255, g / 255, b / 255], alpha);

/** What a theme paints in the sidebar, and what its body says about it. */
interface Painted { name: string; mode: 'light' | 'dark'; ink: readonly SidebarInk[]; t: Record<string, string>; under: readonly Rgb[]; slack: boolean; field: string; countText: string; presence?: string }

const painted: Painted[] = [];
for (const skin of data.skins) {
  const { chrome } = skinBackdrop(skin, data);
  for (const [state, tokens, under] of [
    ['solid', {}, [paint(skin.tokens['sidebar.fallback']!).rgb]], ['gradient', chrome.tokens, chrome.sidebarSamples],
  ] as const) {
    const t = { ...skin.tokens, ...tokens } as Record<string, string>;
    painted.push({
      name: `${skin.id} ${state}`, mode: skin.mode, ink: SKIN_SIDEBAR_INK[skin.id as keyof typeof SKIN_SIDEBAR_INK]?.[state] ?? [], t, under, slack: false,
      field: toHex(paint(t['sidebar.fg']!).rgb, COUNT_FILL), countText: t['sidebar.muted']!,
    });
  }
}
const slackThemes: [string, SlackTheme][] = [
  ...SLACK_PRESETS.map(({ id }) => [id, readSlackTheme(`slack-${id}`)!] as [string, SlackTheme]),
  ...Array.from({ length: 20 }, (_, i) => [`surprise ${i + 1}`, slackSurprise(createRng(i + 1))] as [string, SlackTheme]),
];
for (const [id, theme] of slackThemes) for (const mode of MODES) for (const gradientOn of [true, false]) {
  const rail = slackRail(theme, mode, { gradientOn });
  const { side } = rail;
  painted.push({
    name: `slack ${id} ${mode} ${gradientOn ? 'gradient' : 'solid'}`, mode, slack: true, ink: windowThemePaint(theme, mode, { gradientOn, forcedSolid: false, pick: null }).ink,
    t: {
      ...Object.fromEntries(Object.entries(slackContentTokens(mode)).map(([key, color]) => [key, hex(color!)])),
      'sidebar.fg': hex(side.text), 'sidebar.muted': hex(side.rowText), 'sidebar.active': hex(side.active), 'sidebar.activeFg': hex(readableOn(side.activeText, side.active)),
    },
    under: [paint(hex(railSolid(slackWindow(theme, mode), rail, gradientOn))).rgb], field: hex(side.field), countText: hex(side.text), presence: hex(side.presence),
  });
}
const customThemes: [string, CustomTheme][] = [
  ['starter', STARTER_CUSTOM_THEME],
  ...(['#262A6B', '#007A7A', '#8A2F2F', '#101218', '#F4D9C6'] as const).map(navigation => [navigation, { ...STARTER_CUSTOM_THEME, colors: [navigation, '#C2410C', '#C2410C', '#B91C1C'] }] as [string, CustomTheme]),
  ...Array.from({ length: 20 }, (_, i) => [`roll ${i + 1}`, { ...STARTER_CUSTOM_THEME, colors: surpriseRoll(i % 2 ? 'dark' : 'light', i + 1).colors }] as [string, CustomTheme]),
];
for (const [id, base] of customThemes) for (const mode of MODES) for (const darkerSidebar of [true, false]) for (const windowGradient of [true, false]) {
  const theme = { ...base, darkerSidebar, windowGradient };
  const derived = deriveCustomTheme(theme, mode, windowGradient);
  const t = { ...derived.tokens, ...derived.gradient?.chrome.tokens } as Record<string, string>;
  painted.push({
    name: `custom ${id} ${mode}${darkerSidebar ? ' darker' : ''} ${windowGradient ? 'gradient' : 'solid'}`, mode, slack: false, t,
    ink: windowThemePaint(theme, mode, { gradientOn: windowGradient, forcedSolid: false, pick: null }).ink,
    under: derived.gradient?.chrome.sidebarSamples ?? [paint(t['sidebar.fallback']!).rgb], field: toHex(paint(t['sidebar.fg']!).rgb, COUNT_FILL), countText: t['sidebar.muted']!,
  });
}

const over = (color: string, under: readonly Rgb[]) => under.map(rgb => composite(paint(color), rgb));
const lowest = (text: string, under: readonly Rgb[]) => Math.min(...under.map(rgb => contrast(composite(paint(text), rgb), rgb)));
const activeOf = ({ t, under }: Painted) => over(t['sidebar.active']!, under);
const surface = ({ t }: Painted) => [paint(t['surface.base']!).rgb];
/** The text of a chat's row as painted: the sidebar's, or on the selection its own (or, on a card of the content panes, theirs). */
const rowText = ({ t, ink, slack }: Painted, selected: boolean) => (!selected || (!slack && !ink.includes('rows')) ? t['sidebar.fg']! : t['sidebar.activeFg']!);
const has = ({ ink }: Painted, word: SidebarInk) => ink.includes(word);

describe('the themes', () => {
  it('covers every skin, every Slack theme, Surprise me and the custom theme', () => {
    expect(painted.length).toBe(data.skins.length * 2 + (SLACK_PRESETS.length + 20) * 4 + customThemes.length * 8);
    expect(SLACK_PRESETS).toHaveLength(28);
  });

  it('knows the cases of every built-in skin: SKIN_SIDEBAR_INK is what skins.json gives', () => {
    const list = Object.fromEntries(painted.slice(0, data.skins.length * 2).map(({ name, mode, t, under, field, countText }) => [name, sidebarInk({
      fg: t['sidebar.fg']!, muted: t['sidebar.muted']!, active: t['sidebar.active']!, activeFg: t['sidebar.activeFg']!, under,
      status: STATUS.map(key => t[key]!), accent: t['accent.text']!, dots: DOTS.map(key => t[key]!), marks: MARK.map(key => t[key]!), count: { text: countText, fill: field },
    }, mode, false)]));
    expect(Object.fromEntries(painted.slice(0, data.skins.length * 2).map(({ name, ink }) => [name, [...ink]]))).toEqual(list);
    expect(data.skins.filter(skin => SKIN_SIDEBAR_INK[skin.id as 'harbor']?.solid.includes('rows')).map(skin => skin.id).sort()).toEqual(['harbor', 'spruce', 'terracotta']);
  });

  it('writes them to body, and takes them away again', () => {
    const show = (config: Parameters<typeof applyAppearance>[1]) => { applyAppearance(document.body, config, false); return document.body.getAttribute('data-sidebar-ink'); };
    expect(show({ appearance_mode: 'light', skin_light: 'harbor', window_gradient: false })).toBe('rows selected words dots muted accent count faded dimmed running on-running failed on-failed done on-done');
    expect(show({ appearance_mode: 'light', skin_light: 'default-light' })).toBeNull();
    expect(show({ appearance_mode: 'light', skin_light: 'slack-aubergine' })).toMatch(/^rows /);
    const custom = { colors: ['#262A6B', '#3D5AFE', '#455C00', '#E53935'], window_gradient: true, darker_sidebar: true };
    expect(show({ appearance_mode: 'light', skin_light: 'custom', custom_theme: custom })).toMatch(/^rows /);
    expect(show({ appearance_mode: 'light', skin_light: 'custom', custom_theme: { ...custom, darker_sidebar: false } })).not.toMatch(/rows/);
  });
});

describe('1. Deny, next to Allow', () => {
  it('has a label that reads on its own fill, on every theme, selected or not', () => {
    for (const theme of painted) for (const selected of [false, true]) {
      const { t, name } = theme;
      const label = has(theme, selected ? 'selected' : 'rows') ? t['text.primary']! : rowText(theme, selected);
      expect(lowest(label, surface(theme)), `${name} ${selected}`).toBeGreaterThanOrEqual(4.5);
      expect(lowest(t['warning.onFill']!, [paint(t['warning.fill']!).rgb]), `${name} Allow`).toBeGreaterThanOrEqual(4.5);
      // Two fills that are far apart, and a focus ring in the row's own text.
      expect(contrast(paint(t['warning.fill']!).rgb, surface(theme)[0]!), `${name} apart`).toBeGreaterThan(1.7);
    }
  });

  it('is the rule in the stylesheet', () => {
    expect(css).toMatch(/~="rows"\] \.ide-sidebar \.session-row:not\(\.active\) \.ri-mini button:not\(\.go\),\s*body\[data-sidebar-ink~="selected"\] \.ide-sidebar \.session-row\.active \.ri-mini button:not\(\.go\) \{ color: var\(--content-text\); \}/);
    expect(css).toMatch(/button:focus-visible \{ outline-color: var\(--text\); outline-offset: 2px; \}/);
  });
});

describe('2. The selected chat', () => {
  it('has the sidebar\'s selection and its text wherever the sidebar\'s text is not the content panes\'', () => {
    for (const theme of painted) {
      if (theme.slack || !has(theme, 'rows')) continue;
      expect(lowest(theme.t['sidebar.activeFg']!, activeOf(theme)), theme.name).toBeGreaterThanOrEqual(4.5);
    }
    expect(css).toMatch(/~="rows"\]:not\(\[data-skin\^="slack-"\]\) \.ide-sidebar :is\(\.rail-item\.session-row\.active, \.rail-item\.session-row\.active:hover\) \{\s*--text: var\(--sb-active-fg\);\s*--text-2: var\(--sb-active-fg\);\s*--text-3: var\(--sb-active-fg\);\s*background: var\(--sb-active\);/);
  });

  it('stays a card with readable text everywhere else', () => {
    for (const theme of painted) if (!theme.slack && !has(theme, 'rows')) expect(lowest(theme.t['sidebar.fg']!, surface(theme)), theme.name).toBeGreaterThanOrEqual(4.5);
  });
});

describe('3. Running, Done, Failed and Needs you', () => {
  it('keep the light mode\'s colour on an opaque fill, on the built-in skins and the custom theme', () => {
    for (const theme of painted) {
      if (theme.slack || !has(theme, 'rows')) continue;
      for (const [text, soft] of [['success.fg', 'success.soft'], ['danger.fg', 'danger.soft'], ['info.fg', 'info.soft'], ['warning.fg', 'warning.soft'], ['accent.text', 'accent.soft']] as const) {
        expect(paint(theme.t['surface.base']!).alpha).toBe(1);
        expect(lowest(theme.t[text]!, over(theme.t[soft]!, surface(theme))), `${theme.name} ${text}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(css).toContain('background: linear-gradient(var(--ui-tone-bg) 0 0), var(--surface);');
    expect(css).toContain('background: linear-gradient(var(--state-soft) 0 0), var(--surface);');
  });
});

describe('the status dots of the Workers', () => {
  it('show on every sidebar and on its selection: 3 or more', () => {
    // How much of the row's text the stylesheet mixes in, on each ground.
    const shareOf = (row: string) => Number(css.split(`${row} .b8-wdot.ui-tone-info { background: color-mix(in oklab, var(--ui-tone-fg), var(--text) `)[1]!.split('%')[0]) / 100;
    const [plain, onSelection] = [shareOf('.b8-row:not([aria-current="page"])'), shareOf('.b8-row[aria-current="page"]')];
    const mix = (color: string, text: string, share: number): Rgb => {
      const [a, b] = [srgbToOklab(paint(color).rgb), srgbToOklab(paint(text).rgb)];
      return oklabToSrgb([0, 1, 2].map(i => a[i]! * (1 - share) + b[i]! * share) as [number, number, number]);
    };
    for (const theme of painted) for (const selected of [false, true]) MARK.forEach((key, i) => {
      // On a Slack theme, green is its own presence colour (slack.css).
      const own = (i === 0 && theme.presence) || theme.t[key]!;
      const mark = (['running', 'failed', 'done'] as const)[i]!;
      const row = theme.t[selected ? 'sidebar.activeFg' : 'sidebar.fg']!;
      const color = has(theme, selected ? `on-${mark}` : mark) ? toHex(mix(own, row, selected ? onSelection : plain)) : own;
      const ground = selected ? activeOf(theme) : theme.under;
      expect(lowest(color, ground), `${theme.name} ${mark}${selected ? ' selected' : ''}`).toBeGreaterThanOrEqual(3);
    });
  });

  it('no pseudo-element hides in an :is() list, where it would match nothing', () => {
    expect(css).not.toMatch(/:is\([^)]*::/);
    expect(css).toContain('.session-row.unread .ri-title::after { background: var(--sb-badge-bg); }');
  });
});

describe('4. Counts and words on the selection', () => {
  it('no status word is left in a colour that does not read, on any Slack theme', () => {
    for (const theme of painted) {
      if (!theme.slack) continue;
      for (const key of STATUS) {
        if (!has(theme, 'words')) expect(lowest(theme.t[key]!, activeOf(theme)), `${theme.name} selected ${key}`).toBeGreaterThanOrEqual(4.5);
        // Where the row's text stands in, it is the text the title has.
        else expect(lowest(rowText(theme, true), activeOf(theme)), theme.name).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('a count on the selection reads, or takes the selection\'s own text without a fill', () => {
    for (const theme of painted) {
      const active = activeOf(theme);
      if (!has(theme, 'muted')) expect(lowest(theme.t['sidebar.muted']!, active), `${theme.name} filter`).toBeGreaterThanOrEqual(4.5);
      if (!has(theme, 'icons')) expect(lowest(theme.t['sidebar.muted']!, active), `${theme.name} icons`).toBeGreaterThanOrEqual(3);
      if (!has(theme, 'count')) expect(lowest(theme.countText, active.map(rgb => composite(paint(theme.field), rgb))), `${theme.name} count`).toBeGreaterThanOrEqual(4.5);
      if (theme.slack && !has(theme, 'chip')) expect(lowest(theme.t['sidebar.activeFg']!, active.map(rgb => composite(paint(theme.field), rgb))), `${theme.name} chip`).toBeGreaterThanOrEqual(4.5);
      const faded = (alpha: number) => toHex(paint(theme.t['sidebar.activeFg']!).rgb, alpha);
      if (!theme.slack && !has(theme, 'faded')) expect(lowest(faded(0.66), active), `${theme.name} faded`).toBeGreaterThanOrEqual(4.5);
      if (!theme.slack && !has(theme, 'dimmed')) expect(lowest(faded(0.8), active), `${theme.name} dimmed`).toBeGreaterThanOrEqual(4.5);
      expect(lowest(theme.t['sidebar.activeFg']!, active), theme.name).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('the dot of a chip on a Slack theme shows on the chip, or goes towards its text', () => {
    let mixed = 0;
    for (const theme of painted) {
      if (!theme.slack) continue;
      const back = activeOf(theme).map(rgb => composite(paint(theme.field), rgb));
      if (has(theme, 'chip-dots')) { mixed++; expect(has(theme, 'chip')).toBe(false); }
      else if (!has(theme, 'chip')) for (const key of [...STATUS, ...DOTS]) expect(lowest(theme.t[key]!, back), `${theme.name} ${key}`).toBeGreaterThanOrEqual(3);
    }
    expect(mixed).toBeGreaterThan(0);
    expect(css).toMatch(/~="chip-dots"\] \.ide-sidebar \.b8-row\[aria-current="page"\] \.ui-chip-dot \{ background: color-mix\(in oklab, var\(--ui-tone-fg\), var\(--text\) 70%\); \}/);
  });

  it('leaves the count on a built-in skin to its own fill', () => {
    expect(css).toMatch(/~="muted"\]:is\(\[data-skin\^="slack-"\], \[data-skin="custom"\]\) \.ide-sidebar \.b8-seg-item\.is-selected \.b8-seg-n,\s*body\[data-sidebar-ink~="muted"\] \.ide-sidebar \.b8-seg-item\.is-selected \.b8-seg-n:not\(\.is-needs\)/);
  });
});

describe('the stylesheet', () => {
  it('matches nothing without data-sidebar-ink, and sets no colour of a theme', () => {
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim(), body: body! }));
    expect(rules.length).toBeGreaterThan(15);
    for (const { selector, body } of rules) {
      for (const part of selector.split(/,\s*(?=body)/)) expect(part).toMatch(/^body(?:\[data-skin\^="slack-"\])?\[data-sidebar-ink(?:~="[\w-]+")?\].*? \.ide-sidebar /);
      expect(body).not.toMatch(/--(?:sb|slk|wg)-[\w-]+\s*:|#[0-9a-f]{3}|rgb\(|oklch\(/);
    }
    expect(readFileSync('src/styles/index.css', 'utf8')).toMatch(/slack\.css'\);\n@import url\('\.\/skins\/rail-scrim\.css'\);\n@import url\('\.\/skins\/sidebar-ink\.css'\);/);
  });
});
