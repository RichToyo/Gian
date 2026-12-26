// v0.8.4: small text in the Slack themes has 4.5:1 without changing one of
// Slack's fills. A status word on its own tint goes a step towards the text
// colour, a name on a selected row and the count on a tab take white or dark
// text where Slack's own has less. Everything else stays as measured.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contrast, cssExactOklch, type Rgb } from '../src/theme-engine/color.js';
import type { SlackColor } from '../src/theme-engine/slack-palette.js';
import {
  readableOn, readSlackTheme, SLACK_PRESETS, slackContentTokens, slackOver, slackStatusWord, slackSurprise, slackThemeVars, slackWindow, type SlackTheme,
} from '../src/theme-engine/slack-themes.js';
import { createRng } from '../src/theme-engine/surprise.js';

const MODES = ['light', 'dark'] as const;
const rgb = ([r, g, b]: SlackColor): Rgb => [r / 255, g / 255, b / 255];
const ratio = (top: SlackColor, under: SlackColor) => contrast(rgb(slackOver(top, under)), rgb(under));
const WORDS = [['success.fg', 'success.soft'], ['danger.fg', 'danger.soft'], ['info.fg', 'info.soft'], ['accent.text', 'accent.soft']] as const;
const themes: [string, SlackTheme][] = [
  ...SLACK_PRESETS.map(({ id }) => [id, readSlackTheme(`slack-${id}`)!] as [string, SlackTheme]),
  ...Array.from({ length: 100 }, (_, i) => [`surprise ${i + 1}`, slackSurprise(createRng(i + 1))] as [string, SlackTheme]),
];

describe('a status word on its own tint', () => {
  it.each(MODES)('%s: reads on the page and on a card, at rest, under the pointer and on a selected row', mode => {
    const at = slackContentTokens(mode);
    for (const [word, tint] of WORDS) {
      const tone = slackStatusWord(mode, word, tint);
      for (const surface of [at['surface.base']!, at['surface.raised']!]) {
        for (const under of [surface, slackOver(at['list.hover']!, surface)]) expect(ratio(tone, slackOver(at[tint]!, under)), word).toBeGreaterThanOrEqual(4.5);
      }
      expect(ratio(tone, slackOver(at[tint]!, slackOver(at['list.active']!, at['surface.base']!))), `${word}, selected`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('is Slack\'s own colour where that reads already, and close to it where not', () => {
    const own = (mode: 'light' | 'dark') => WORDS.filter(([word, tint]) => slackStatusWord(mode, word, tint).join() === slackContentTokens(mode)[word]!.join()).map(([word]) => word);
    expect(own('light')).toEqual(['danger.fg', 'info.fg', 'accent.text']);
    expect(own('dark')).toEqual([]);
    for (const mode of MODES) for (const [word, tint] of WORDS) {
      const [a, b] = [slackStatusWord(mode, word, tint), slackContentTokens(mode)[word]!];
      expect(Math.max(...[0, 1, 2].map(i => Math.abs(a[i]! - b[i]!))), `${mode} ${word}`).toBeLessThanOrEqual(46);
    }
  });

  it('is what the page gets', () => {
    for (const mode of MODES) {
      const vars = new Map(slackThemeVars(themes[0]![1], mode, true));
      for (const [i, name] of (['--ok-word', '--danger-word', '--info-word', '--accent-word'] as const).entries()) {
        const [word, tint] = WORDS[i]!;
        expect(vars.get(name), `${mode} ${name}`).toBe(cssExactOklch(rgb(slackStatusWord(mode, word, tint))));
      }
    }
  });

  it('is used everywhere a rule writes a status colour on its tint', () => {
    const plain = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');
    const slack = plain(readFileSync('src/styles/skins/slack.css', 'utf8'));
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.css') && !/skins\/(skins|slack|sidebar-ink)\.css$|menubar/.test(file)).map(file => `src/${file}`);
    let found = 0;
    for (const file of [...files, '../chat-ui/styles/chat-ui.css']) {
      for (const [, selector, body] of plain(readFileSync(file, 'utf8')).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        for (const tone of ['danger', 'ok', 'info']) {
          if (!new RegExp(`background(-color)?:\\s*var\\(--${tone}-soft\\)`).test(body!) || !new RegExp(`(?<![-\\w])color:\\s*var\\(--${tone}\\)`).test(body!)) continue;
          found += 1;
          const name = selector!.trim().replace(/\s+/g, ' ');
          const rule = slack.split('}').find(part => part.includes(`color: var(--${tone}-word)`))!;
          expect(rule.split(/:is\(|,|\)/).map(part => part.trim()), `${file}: ${name}`).toContain(name);
        }
      }
    }
    expect(found).toBeGreaterThan(20);
    // The shared chips and the quiet danger button have it at the source.
    const ui = plain(readFileSync('src/styles/ui.css', 'utf8'));
    for (const tone of ['ok', 'danger', 'info']) expect(ui).toContain(`--ui-tone-fg: var(--${tone}-word, var(--${tone}))`);
    expect(ui).toMatch(/\.ui-btn-danger-soft \{ background: var\(--danger-soft\); color: var\(--danger-word, var\(--danger\)\); \}/);
  });
});

describe('small text on one of Slack\'s fills', () => {
  it('reads on every selected row and on the count of every tab', () => {
    for (const [name, theme] of themes) for (const mode of MODES) {
      const { side, badge, badgeText } = slackWindow(theme, mode);
      expect(ratio(readableOn(side.activeText, side.active), side.active), `${name} ${mode} row`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(readableOn(badgeText, badge), badge), `${name} ${mode} tab`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('has another tone in four dark selections and seven tab counts, and the fills stay Slack\'s', () => {
    const changed: string[] = [];
    for (const [name, theme] of themes.slice(0, 28)) for (const mode of MODES) {
      const { side, badge, badgeText } = slackWindow(theme, mode);
      const vars = new Map(slackThemeVars(theme, mode, true));
      const css = ([r, g, b]: SlackColor) => `rgb(${r} ${g} ${b})`;
      expect([vars.get('--sb-active'), vars.get('--slk-badge')]).toEqual([css(side.active), css(badge)]);
      expect([vars.get('--sb-badge-bg'), vars.get('--sb-badge-fg')]).toEqual([css(side.badge), css(side.badgeText)]);
      expect(vars.get('--sb-active-fg')).toBe(css(readableOn(side.activeText, side.active)));
      expect(vars.get('--slk-badge-text')).toBe(css(readableOn(badgeText, badge)));
      if (readableOn(side.activeText, side.active) !== side.activeText) changed.push(`${name} ${mode} row ${readableOn(side.activeText, side.active).slice(0, 3)}`);
      if (readableOn(badgeText, badge) !== badgeText) changed.push(`${name} ${mode} tab ${readableOn(badgeText, badge).slice(0, 3)}`);
    }
    expect(changed).toEqual([
      'clementine light tab 255,255,255', 'banana light tab 12,15,15', 'banana dark row 12,15,15', 'tritanopia light tab 12,15,15', 'tritanopia dark tab 12,15,15',
      'pog light tab 12,15,15', 'pog dark row 255,255,255', 'forest-floor light tab 12,15,15', 'falling-leaves dark row 12,15,15',
      'sunrise light tab 0,0,0', 'haberdashery dark row 12,15,15',
    ]);
  });
});
