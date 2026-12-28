// The bubble of a message in Bots and Sessions (v0.8.5, styles/chat-column.css) is made from two
// colours every theme has: the ground of the page and the theme's own colour for words. So nobody
// has to choose one for a new theme, and all of them are checked here as the app paints them: the
// 12 skins, the 28 Slack themes, Surprise me and themes of one's own, light and dark.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { composite, contrast, mixOklab, paint, type Rgb } from '../src/theme-engine/color.js';
import { EXPECTED, painted, type Painted } from './painted-themes.js';

const css = readFileSync('src/styles/chat-column.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const tintOf = (rule: RegExp) => Number(rule.exec(css)![1]) / 100;
const TINT = { light: tintOf(/\.chat-column \{\s*--bubble-tint: (\d+)%/), dark: tintOf(/\[data-theme="dark"\] \*\) \{ --bubble-tint: (\d+)%/) };
const colour = ({ t }: Painted, name: string, under?: Rgb): Rgb => (under ? composite(paint(t[name]!), under) : paint(t[name]!).rgb);

/** The grounds of a bubble: the owner's, under the pointer, and a bot's for its Worker. */
const grounds = (one: Painted): [string, Rgb][] => {
  const page = colour(one, 'surface.base'), own = colour(one, 'accent.text', page), tint = TINT[one.mode], bot = colour(one, 'fill.subtle', page);
  return [['the bubble', mixOklab(page, own, tint)], ['the bubble under the pointer', mixOklab(page, own, tint + 0.05)],
    ['a bot’s bubble', bot], ['a bot’s bubble under the pointer', mixOklab(bot, colour(one, 'fill.strong', page), 0.6)]];
};
/** Every theme once: the window's gradient and the sidebar change nothing here. */
const themes = [...new Map(painted.map(one => [[one.mode, ...['surface.base', 'fill.subtle', 'fill.strong', 'text.primary', 'text.secondary', 'text.tertiary', 'accent.text', 'link.fg'].map(name => one.t[name])].join(), one])).values()];
/** The lowest value over all themes, and whose it is. */
const lowest = (of: (one: Painted, ground: Rgb) => number) => themes
  .flatMap(one => grounds(one).map(([name, ground]) => ({ value: of(one, ground), where: `${one.name}, ${name}` })))
  .reduce((least, one) => (one.value < least.value ? one : least));
const reads = (text: string) => lowest((one, ground) => contrast(colour(one, text, ground), ground));

describe('the bubble in every theme', () => {
  it('is checked in all of them', () => {
    expect(painted).toHaveLength(EXPECTED);
    expect(themes.length).toBeGreaterThan(50);
    expect(css).toMatch(/--bubble: color-mix\(in oklab, var\(--accent-text\) var\(--bubble-tint\), var\(--surface\)\)/);
    expect(css).toMatch(/--bubble-on: color-mix\(in oklab, var\(--accent-text\) calc\(var\(--bubble-tint\) \+ 5%\), var\(--surface\)\)/);
    expect(css).toMatch(/\[data-shown\] \{ --bubble: var\(--surface-2\); --bubble-on: color-mix\(in oklab, var\(--surface-3\) 60%, var\(--surface-2\)\); \}/);
  });

  it.each([['the words', 'text.primary'], ['a small heading', 'text.secondary'], ['a link', 'link.fg']])('%s can be read on it: 4.5:1', (_what, text) => {
    const { value, where } = reads(text);
    expect(value, where).toBeGreaterThanOrEqual(4.5);
  });

  it('the time and what stands over a bubble can be read on the page', () => {
    for (const text of ['text.secondary', 'text.tertiary']) for (const one of themes) {
      const page = colour(one, 'surface.base');
      expect(contrast(colour(one, text, page), page), `${one.name}: ${text}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('the line of a quote is seen on it: 3:1', () => {
    expect(css).toMatch(/\.user-text blockquote \{ border-color: color-mix\(in oklab, var\(--text\) 55%, transparent\); \}/);
    const { value, where } = lowest((one, ground) => contrast(composite({ rgb: colour(one, 'text.primary'), alpha: 0.55 }, ground), ground));
    expect(value, where).toBeGreaterThanOrEqual(3);
  });

  it('is seen on the page, and the owner’s is not the one of a bot', () => {
    for (const one of themes) {
      const page = colour(one, 'surface.base'), [[, own], [, on], [, bot]] = grounds(one) as [[string, Rgb], [string, Rgb], [string, Rgb]];
      expect(contrast(own, page), `${one.name}: the bubble on the page`).toBeGreaterThan(1.1);
      expect(contrast(on, own), `${one.name}: under the pointer`).toBeGreaterThan(1.04);
      expect(Math.hypot(...own.map((value, i) => value - bot[i]!)), `${one.name}: own and a bot’s`).toBeGreaterThan(0.01);
    }
  });
});
