/**
 * The measured sizes of dialogs, the search, toasts, notices and fields
 * (v0.8.5). jsdom has no layout, so this reads the stylesheets; the browser
 * comparison measures the same on the page.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const plain = (name: string) => readFileSync(`src/styles/${name}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const tokens = Object.fromEntries([...plain('sizes.css').matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!]));
const filled = (value: string): string => (/var\((--[\w-]+)\)/.test(value) ? filled(value.replace(/var\((--[\w-]+)\)/g, (_, name: string) => tokens[name] ?? `none(${name})`)) : value);
const rules = ['overlays.css', 'fields.css', 'search.css'].flatMap(name => [...plain(name).replace(/@(?:media|container)[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body! })));
const says = (selector: string, ...properties: string[]) => properties.map(property => {
  const found = rules.filter(rule => rule.selector === selector).flatMap(rule => rule.body.split(';')).map(part => part.trim()).filter(part => part.startsWith(`${property}:`)).at(-1);
  return found === undefined ? undefined : filled(found.slice(property.length + 1).trim());
});

describe('sizes', () => {
  it.each<[string, string[], string[]]>([
    ['.ui-dialog', ['width', 'border-radius'], ['580px', '8px']],
    ['.ui-dialog.is-ask', ['width'], ['440px']],
    ['.ui-dialog-head', ['padding'], ['20px 28px 12px']],
    ['.ui-dialog-title', ['font'], ['900 22px/1.25 "Lato"']],
    ['.ui-ibtn.ui-dialog-close', ['width', 'height', 'top', 'right'], ['36px', '36px', '20px', '20px']],
    ['.ui-dialog-footer', ['padding', 'justify-content', 'gap'], ['20px 28px 28px', 'flex-end', '12px']],
    ['.pal-modal', ['top', 'border-radius'], ['4px', '8px']],
    ['.pal-search-row', ['height'], ['48.5px']],
    ['.pal-section-head', ['height', 'font-size', 'font-weight'], ['32px', '13px', '700']],
    ['.pal-modal > .ui-key-help', ['height'], ['45px']],
    ['.ui-pick-row', ['min-height', 'font'], ['40px', '400 15px/1.5 "Lato"']],
    ['.ui-toast', ['padding', 'border-radius', 'gap', 'font'], ['12px 16px', '8px', '8px', '400 15px/1.5 "Lato"']],
    ['.ui-banner', ['min-height', 'font-weight'], ['48px', '700']],
    ['.ui-alert', ['padding', 'border-radius'], ['12px 16px', '8px']],
    ['.ui-input-sm, .ui-select.ui-select-sm', ['height', 'padding', 'font-size'], ['28px', '0 8px', '13px']],
    ['.ui-input-lg', ['height', 'font-size'], ['44px', '18px']],
    ['textarea.ui-input', ['min-height', 'padding', 'line-height'], ['104px', '8px 12px 4px', '22px']],
    ['.ui-field-label', ['font'], ['700 15px/1.5 "Lato"']],
    ['.ui-switch', ['width', 'height'], ['28px', '18px']],
    ['.ui-switch-knob', ['width', 'height', 'top', 'left'], ['12px', '12px', 'calc(3px - 1px)', 'calc(3px - 1px)']],
    ['.ui-check', ['width', 'height'], ['13px', '13px']],
  ])('%s', (selector, properties, expected) => {
    expect(says(selector, ...properties).map(value => value?.replace(/("Lato").*/, '$1'))).toEqual(expected);
  });

  it('a field and a select are the same box, 36 high', () => {
    const box = rules.find(rule => /\.ui-input\b/.test(rule.selector) && /\.ui-select\b/.test(rule.selector) && /height: var\(--field-h\)/.test(rule.body))!;
    expect(filled(box.body)).toMatch(/height: 36px; padding: 0 12px;/);
    expect(filled(box.body)).toMatch(/border-radius: 8px;/);
  });

  it('the search is as much wider than its field on both sides, and as wide as the window has room', () => {
    const [width, left] = says('.pal-modal', '--w', 'left');
    expect(width).toContain('var(--field-w, 643px) + 2 * 8px');
    expect(left).toContain('- 8px');
  });
});

describe('where they come in', () => {
  it('through src/ui, before the sheets of the pages, so that a page can place one', () => {
    const ui = readFileSync('src/ui/index.ts', 'utf8');
    expect(ui.match(/^import .*$/gm)).toEqual(["import '../styles/fields.css';", "import '../styles/overlays.css';", "import '../styles/page.css';"]);
    expect(readFileSync('src/styles/index.css', 'utf8')).not.toMatch(/url\('\.\/(?:fields|overlays)\.css'\)/);
  });
});
