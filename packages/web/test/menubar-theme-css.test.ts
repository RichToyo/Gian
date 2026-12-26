/**
 * The menubar panel's own rules for a Slack theme and the custom theme
 * (src/menubar/menubar.css). The colours come from the theme engine
 * (menubar-root.test.tsx checks that they are the app window's); these are
 * the few things the stylesheet decides.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contrast, type Rgb } from '../src/theme-engine/color.js';
import { SLACK_FAMILIES, slackColor, type SlackColor } from '../src/theme-engine/slack-palette.js';
import { readSlackTheme, SLACK_PRESETS, slackWindow } from '../src/theme-engine/slack-themes.js';

const css = readFileSync('src/menubar/menubar.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rule = (selector: string) => {
  const found = css.split('}').map(block => block.split('{')).filter(([name]) => name?.trim() === selector).map(([, body]) => body!.replace(/\s+/g, ' ').trim());
  expect(found, selector).toHaveLength(1);
  return found[0]!;
};
const ENGINE = 'body:is([data-skin^="slack-"], [data-skin="custom"])';
const rgb = ([r, g, b]: SlackColor, scale = 1): Rgb => [r * scale / 255, g * scale / 255, b * scale / 255];

describe('the menubar panel under a Slack theme or the custom theme', () => {
  it('is one sheet: the window under the scrim, without an outline', () => {
    const frame = rule(`${ENGINE} .mb-panel`);
    expect(frame).toContain('background-image: linear-gradient(var(--wg-side, transparent), var(--wg-side, transparent)), var(--wg-image, none);');
    expect(frame).toContain('background-color: var(--wg-base, var(--sb-bg-solid));');
    expect(frame).toContain('box-shadow: none;');
  });

  it('tells a card from the frame by its fill alone, in both modes', () => {
    expect(rule(`${ENGINE} .mb-card`)).toContain('box-shadow: none;');
    const shadows = css.split('}').map(block => block.split('{')).filter(([name, body]) =>
      name?.includes('.mb-card') && /data-skin\^="slack-"|data-skin="custom"/.test(name) && /box-shadow:(?!\s*none)/.test(body ?? ''));
    expect(shadows).toEqual([]);
  });

  it('gives the selected range 4.5 on every accent in both modes', () => {
    const pill = rule('body[data-skin^="slack-"][data-theme="dark"] .mb-segm.mini .mb-segm-item.active');
    const share = Number(/^background: color-mix\(in srgb, var\(--sb-active\) (\d+)%, black\);$/.exec(pill)![1]) / 100;
    for (const family of SLACK_FAMILIES) {
      const [bg, fg] = [slackColor('dark', family, 30), slackColor('dark', family, 100)];
      expect(contrast(rgb(fg), rgb(bg, share)), family).toBeGreaterThanOrEqual(4.5);
    }
    for (const { id } of SLACK_PRESETS) for (const mode of ['light', 'dark'] as const) {
      const { side } = slackWindow(readSlackTheme(`slack-${id}`)!, mode);
      expect(contrast(rgb(side.activeText), rgb(side.active, mode === 'dark' ? share : 1)), `${id} ${mode}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
