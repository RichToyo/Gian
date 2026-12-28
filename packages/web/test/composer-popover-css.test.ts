import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The composer's menus are one family: "+", an option's choices, "…", the
// ways to send, the picker for another conversation, and the one that opens
// while you type. Since v0.8.5 they are the shared menu (controls.css), so
// their surface, corners and shadow are said once. The picker once had a
// tinted sheet of its own beside a clean "+" menu.
const read = (path: string) => readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const composer = read('src/components/composer/composer.css');
const rules = (css: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body! }));

describe('the composer’s menus', () => {
  it('have no surface, corners or shadow of their own', () => {
    const own = rules(composer).filter(rule => /menu|suggest|-pop/.test(rule.selector) && /(?:background|border-radius|box-shadow|z-index):/.test(rule.body));
    expect(own).toEqual([]);
  });

  it.each([
    ['"+" and the ways to send', 'src/components/composer/write-tools.tsx', /useMenuButton\(/],
    ['the options and "…"', 'src/components/composer/composer-options.tsx', /useMenuButton\(/],
    ['the picker for another conversation', 'src/components/composer/session-reference-picker.tsx', /<Menu\b/],
    ['the menu while typing', 'src/components/composer/suggest.tsx', /className="ui-menu suggest"/],
  ])('%s: the shared menu', (_name, path, part) => {
    expect(readFileSync(path, 'utf8')).toMatch(part);
  });
});

// The composer's options (model, effort, approval) use the UI font:
// monospace is for code only (owner 2026-12-03). They sit apart by spacing
// only; the "|" separators are gone (owner 2026-12-05).
describe('the composer’s options', () => {
  it('are in the UI font', () => {
    const body = rules(composer).find(rule => rule.selector === '.composer-option')!.body;
    expect(body).toMatch(/font:[^;]*var\(--font-sans\)/);
    expect(body).not.toContain('var(--font-mono)');
  });

  it('stand apart by space, without a line between them', () => {
    const row = rules(composer).find(rule => rule.selector === '.composer-options')!.body;
    expect(row).toMatch(/gap:\s*4px/);
    expect(composer).not.toMatch(/\.composer-option[\w-]*(?:::before|::after|\s*\+)/);
    expect(readFileSync('src/components/composer/composer-options.tsx', 'utf8')).not.toContain('composer-divider');
  });
});
