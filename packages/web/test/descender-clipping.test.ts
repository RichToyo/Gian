import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const cases = [
  ['src/styles/ide-shell.css', ['.cmdc span']],
  ['src/styles/panels-v08.css', ['.s8-crumb', '.s8-crumbs']],
  ['src/styles/shell-v2.css', ['.runner-pop-name']],
  ['src/styles/documents.css', ['.tool-row', '.file-head', '.insp-tools', '.h-row :is(.subject, .desc)']],
  ['src/styles/browser.css', ['.browser-address input', '.browser-address-display', '.browser-row-text']],
] as const;

function rule(css: string, selector: string) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^{}]+)\\}`));
  expect(match, selector).not.toBeNull();
  return match![1]!;
}

describe('single-line text descender clearance', () => {
  it.each(cases)('%s gives clipped labels a line height of 1.3 or more', (file, selectors) => {
    const css = readFileSync(file, 'utf8');
    for (const selector of selectors) {
      expect(rule(css, selector), selector).toMatch(/(?:font\s*:[^;]*\/1\.[34]\d?\s|line-height\s*:\s*1\.[34]\d?\s*;)/);
    }
  });

  it('cuts a menu item off without shrinking its text line box', () => {
    const css = readFileSync('src/styles/controls.css', 'utf8');
    expect(rule(css, '.ui-menu-label, .ui-menu-detail')).toMatch(/overflow: hidden; text-overflow: ellipsis/);
    // The line is as high as the item, and an item with two lines has 22 + 18 px.
    expect(rule(css, '.ui-menu')).toContain('font: var(--fw-regular) var(--fs-text)/var(--menu-item-h) var(--font-sans)');
    expect(rule(css, '.is-two .ui-menu-label')).toContain('line-height: 22px');
    expect(rule(css, '\n.ui-menu-detail')).toContain('line-height: 18px');
  });

  it('and neither do the rows of the menu bar panel', () => {
    const css = readFileSync('src/menubar/menubar.css', 'utf8') + readFileSync('src/styles/page.css', 'utf8');
    for (const selector of ['.ui-compact .ui-row-label', '.mb-meter-name', '.mb-figure-value']) expect(rule(css, selector), selector).toContain('line-height: 22px');
    for (const selector of ['.ui-compact .ui-row-help', '.mb-figure-label']) expect(rule(css, selector), selector).toContain('line-height: 18px');
    // Its quiet words have the panel's own line, 1.5.
    expect(rule(css, '\n.mb-quiet')).not.toMatch(/line-height|font:/);
  });
});
