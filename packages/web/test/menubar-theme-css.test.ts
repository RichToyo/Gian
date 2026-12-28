/**
 * The menubar panel's own rules for a Slack theme and the custom theme
 * (src/menubar/menubar.css). The colours come from the theme engine
 * (menubar-root.test.tsx checks that they are the app window's); these are
 * the few things the stylesheet decides.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync('src/menubar/menubar.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const page = readFileSync('src/styles/page.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rule = (selector: string, sheet = css) => {
  const found = sheet.split('}').map(block => block.split('{')).filter(([name]) => name?.trim() === selector).map(([, body]) => body!.replace(/\s+/g, ' ').trim());
  expect(found, selector).toHaveLength(1);
  return found[0]!;
};
const ENGINE = 'body:is([data-skin^="slack-"], [data-skin="custom"])';

describe('the menubar panel under a Slack theme or the custom theme', () => {
  it('is one sheet: the window under the scrim, without an outline', () => {
    const frame = rule(`${ENGINE} .mb-panel`);
    expect(frame).toContain('background-image: linear-gradient(var(--wg-side, transparent), var(--wg-side, transparent)), var(--wg-image, none);');
    expect(frame).toContain('background-color: var(--wg-base, var(--sb-bg-solid));');
    expect(frame).toContain('box-shadow: none;');
  });

  it('has the list on the content\'s own surface, told from the frame by its fill alone', () => {
    const sheet = rule('.mb-sheet');
    expect(sheet).toContain('background: var(--surface);');
    expect(sheet).not.toMatch(/box-shadow|border:/);
    // As far from the edge, and as round, as the boxes in the app's window.
    expect(sheet).toContain('margin: 0 var(--frame-edge) var(--frame-edge);');
    expect(sheet).toContain('border-radius: var(--frame-radius);');
  });

  it('writes on the frame in the one colour that every theme has at 4.5 there', () => {
    const head = rule('body[data-skin] .mb-head');
    for (const name of ['--text', '--text-2']) expect(head).toContain(`${name}: var(--sb-fg);`);
    // Nothing else of the panel stands on the frame, so nothing else changes its colours.
    expect(css.match(/--text(?:-\d)?: /g)).toHaveLength(2);
  });
});

describe('the menubar panel\'s sizes', () => {
  it('are the window\'s: rows of 28 and 52, text of 15 and 13, one number of 18', () => {
    expect(rule('.ui-compact .ui-row', page)).toContain('min-height: var(--menu-item-h);');
    expect(rule('.ui-compact .ui-row:has(.ui-row-help)', page)).toBe('min-height: var(--menu-two-h);');
    expect(rule('.mb-sheet .mb-meter-row')).toContain('min-height: var(--menu-two-h);');
    const sizes = [...css.matchAll(/(?:font-size: |\bfont: [^;]*?)(var\(--fs-\w+\)|\d[\d.]*px)/g)].map(([, size]) => size);
    expect(sizes.length).toBeGreaterThan(5);
    // 11 is the letter in the sign of an agent without a picture, as in the app.
    expect(new Set(sizes)).toEqual(new Set(['var(--fs-text)', 'var(--fs-small)', 'var(--fs-head)', 'var(--fs-label)']));
    expect(css.match(/var\(--fs-head\)/g)).toHaveLength(1);
    expect(css.match(/var\(--fs-label\)/g)).toHaveLength(1);
  });

  it('a question lies over the panel and not over the clear corners around it', () => {
    expect(rule('.ui-scrim')).toBe('position: absolute; border-radius: var(--radius-float);');
    expect(rule('body, body[data-skin], body[data-skin][data-glass="on"]')).toContain('position: relative;');
    expect(rule('.mb-panel')).toContain('border-radius: var(--radius-float);');
    // It wins only behind the sheets that src/ui brings along.
    const main = readFileSync('src/menubar/main.tsx', 'utf8');
    expect(main.lastIndexOf('import ')).toBe(main.indexOf("import './menubar.css';"));
  });
});
