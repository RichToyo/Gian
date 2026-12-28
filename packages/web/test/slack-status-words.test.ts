// v0.8.4: small text in the Slack themes has 4.5:1 without changing one of
// Slack's fills: a name on a selected row and the count on a tab take white or
// dark text where Slack's own has less. Everything else stays as measured. The
// words of a status: status-ink.test.ts.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contrast, paint, type Rgb } from '../src/theme-engine/color.js';
import type { SlackColor } from '../src/theme-engine/slack-palette.js';
import {
  readableOn, readSlackTheme, SLACK_PRESETS, slackContentTokens, slackOver, slackSurprise, slackThemeVars, slackWindow, type SlackTheme,
} from '../src/theme-engine/slack-themes.js';
import { createRng } from '../src/theme-engine/surprise.js';
import { windowThemePaint } from '../src/theme-engine/window-theme.js';

const MODES = ['light', 'dark'] as const;
const rgb = ([r, g, b]: SlackColor): Rgb => [r / 255, g / 255, b / 255];
const ratio = (top: SlackColor, under: SlackColor) => contrast(rgb(slackOver(top, under)), rgb(under));
const WORDS = [['ok', 'success.fg'], ['danger', 'danger.fg'], ['info', 'info.fg'], ['accent', 'accent.text'], ['warn', 'warning.fg']] as const;
const themes: [string, SlackTheme][] = [
  ...SLACK_PRESETS.map(({ id }) => [id, readSlackTheme(`slack-${id}`)!] as [string, SlackTheme]),
  ...Array.from({ length: 100 }, (_, i) => [`surprise ${i + 1}`, slackSurprise(createRng(i + 1))] as [string, SlackTheme]),
];

describe('a status word on its own tint', () => {
  const words = (mode: 'light' | 'dark') => new Map(windowThemePaint(themes[0]![1], mode, { gradientOn: true, forcedSolid: false, pick: null }).vars.filter(([name]) => /^--st-pane-\w+-word$/.test(name)));

  it('is Slack\'s own colour where that reads already, and close to it where not', () => {
    expect([...words('light').keys()].sort()).toEqual(['--st-pane-ok-word']);
    expect([...words('dark').keys()].sort()).toEqual(['--st-pane-accent-word', '--st-pane-danger-word', '--st-pane-info-word', '--st-pane-ok-word']);
    for (const mode of MODES) for (const [tone, word] of WORDS) {
      const moved = words(mode).get(`--st-pane-${tone}-word`);
      const own = rgb(slackContentTokens(mode)[word]!);
      if (moved) expect(Math.max(...paint(moved).rgb.map((value, i) => Math.abs(value - own[i]!) * 255)), `${mode} ${word}`).toBeLessThanOrEqual(46);
    }
  });

  it('is used everywhere a rule writes a status colour on its tint', () => {
    const plain = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');
    const slack = plain(readFileSync('src/styles/skins/slack.css', 'utf8'));
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.css') && !/skins\/(skins|slack|sidebar-ink)\.css$/.test(file)).map(file => `src/${file}`);
    let found = 0;
    for (const file of [...files, '../chat-ui/styles/chat-ui.css']) {
      for (const [, selector, body] of plain(readFileSync(file, 'utf8')).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        for (const tone of ['danger', 'ok', 'info']) {
          if (!new RegExp(`background(-color)?:\\s*var\\(--${tone}-soft\\)`).test(body!) || !new RegExp(`(?<![-\\w])color:\\s*var\\(--${tone}\\)`).test(body!)) continue;
          found += 1;
          const name = selector!.trim().replace(/\s+/g, ' ');
          const rule = slack.split('}').find(part => part.includes(`color: var(--st-${tone}-word)`))!;
          expect(rule.split(/:is\(|,|\)/).map(part => part.trim()), `${file}: ${name}`).toContain(name);
        }
      }
    }
    // The chips and words of a state are gone from the pages (ui-one-status.test.ts), error boxes too
    // (ui-one-dialog.test.ts), and a step's number is grey (page.css): this is a button.
    expect(found).toBeGreaterThan(0);
    expect(readFileSync('src/styles/controls.css', 'utf8')).toMatch(/\.ui-btn-danger-soft \{[^}]*color: var\(--st-danger-word\)/);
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
