/**
 * The measured sizes, states and times of buttons, menus and tooltips
 * (v0.8.5). jsdom has no layout, so this reads the stylesheet; the browser
 * comparison measures the same on the page.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const plain = (file: string) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const [controls, narrow = '', threads = ''] = plain('src/styles/controls.css').split(/@container (?:ui-page|cv-threads) /) as [string, string?, string?];
const tokens = Object.fromEntries([...plain('src/styles/sizes.css').matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!]));
const filled = (value: string): string => (value.includes('var(--') && /var\((--[\w-]+)\)/.test(value) ? filled(value.replace(/var\((--[\w-]+)\)/g, (_, name: string) => tokens[name] ?? `none(${name})`)) : value);
const rules = [...controls.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body! }));
/** What a rule says, with the numbers of sizes.css in it. */
const says = (selector: string, property: string) => {
  const body = rules.filter(rule => rule.selector === selector).map(rule => rule.body).join(';');
  return filled(body.split(';').map(part => part.trim()).filter(part => part.startsWith(`${property}:`)).at(-1)?.slice(property.length + 1).trim() ?? '');
};
const all = (selector: string, ...properties: string[]) => properties.map(property => says(selector, property));

describe('buttons', () => {
  it.each([
    ['.ui-btn', ['36px', '0 12px 1px', '8px', '700 15px/1']],
    ['.ui-btn-sm', ['28px', '', '4px', '13px']],
    ['.ui-btn-head', ['28px', '0 8px', '', '13px']],
    ['.ui-btn-lg', ['44px', '0 16px 3px', '12px', '18px']],
  ])('%s has its height, room, corners and type', (selector, [height, padding, radius, type]) => {
    expect(all(selector, 'height', 'padding', 'border-radius')).toEqual([height, padding, radius]);
    expect(`${says(selector, 'font')} ${says(selector, 'font-size')}`).toContain(type);
  });

  it('an edge is part of the height and comes on top of the room at the sides', () => {
    expect(says('.ui-btn-secondary', 'border')).toMatch(/^1px solid/);
    expect(all('.ui-btn-secondary', 'padding', 'height')).toEqual(['', '']);
    expect(says('.ui-btn', 'box-sizing')).toBe('border-box');
  });

  it('in the narrowest page their words break, and they get higher instead of wider', () => {
    for (const [where, rule] of [['ui-page', narrow], ['cv-threads', threads]] as const) {
      expect(rule, where).toMatch(/\(max-width: 240px\) \{ \.ui-btn \{ [^}]*height: auto; min-height: var\(--button-sm-h\); white-space: normal; \} \}\s*$/);
    }
  });

  it.each([
    ['.ui-ibtn', '28px', '20px', '8px'], ['.ui-ibtn-bar', '26px', '20px', '4px'], ['.ui-ibtn-tool', '32px', '18px', ''], ['.ui-ibtn-sm', '24px', '16px', '4px'], ['.ui-ibtn-row', '20px', '16px', '4px'],
  ])('an icon button (%s) is square, its icon in the middle', (selector, side, icon, radius) => {
    expect(all(selector, 'width', 'height', 'border-radius')).toEqual([side, side, radius]);
    expect(all(`${selector} svg`, 'width', 'height')).toEqual([icon, icon]);
  });

  it('every icon has the same 1.5 px line, whatever its size', () => {
    // On lucide's grid of 24.
    for (const size of [16, 18, 20]) expect(Number(tokens[`--icon-line-${size}`]) * size / 24, String(size)).toBeCloseTo(1.5);
    for (const [selector, size] of [['.ui-ibtn', '20px'], ['.ui-ibtn-tool', '18px'], ['.ui-ibtn-sm', '16px'], ['.ui-ibtn-row', '16px'], ['.ui-btn-icon', '18px'], ['.ui-btn-sm .ui-btn-icon', '16px'], ['.ui-btn-head .ui-btn-icon', '20px']] as const) {
      expect([selector, says(`${selector} svg.lucide`, 'stroke-width')]).toEqual([selector, tokens[`--icon-line-${parseInt(size, 10)}`]]);
    }
  });

  it('every kind has a look for rest, hover and pressed; focus and greyed are the same for all', () => {
    for (const kind of ['primary', 'secondary', 'ghost', 'danger', 'danger-soft']) {
      const looks = ['', ':hover', ':active'].map(state => says(`.ui-btn-${kind}${state}`, 'background'));
      expect(new Set(looks).size, kind).toBe(3);
      expect(looks, kind).not.toContain('');
    }
    expect(says(':is(.ui-btn, .ui-ibtn):focus-visible', 'outline')).toBe('2px solid var(--focus-ring)'.replace(/var\((--[\w-]+)\)/, 'none($1)'));
    expect(says(':is(.ui-btn, .ui-ibtn):disabled:not([aria-busy="true"])', 'color')).toContain('--text-disabled');
  });

  it('a busy button keeps its colour in every theme, also where a theme paints the main one itself', () => {
    const themes = readdirSync('src/styles/skins').map(file => plain(join('src/styles/skins', file))).join('\n');
    const own = [...themes.matchAll(/([^{}]+)\{[^{}]*background[^{}]*\}/g)].map(rule => rule[1]!.trim()).filter(selector => /\.ui-(btn|ibtn-fill)-primary/.test(selector) && !selector.includes(':hover'));
    expect(own.length).toBeGreaterThan(0);
    const button = document.body.appendChild(document.createElement('button'));
    document.body.dataset.skin = 'slack-aubergine';
    button.className = 'ui-btn ui-btn-primary'; button.disabled = true;
    expect(own.some(selector => button.matches(selector))).toBe(false);
    button.setAttribute('aria-busy', 'true');
    expect(own.some(selector => button.matches(selector))).toBe(true);
    button.remove(); delete document.body.dataset.skin;
  });

  it('move as measured: the colours in 80 ms', () => {
    expect(all(':is(.ui-btn, .ui-ibtn)', 'transition-property')).toEqual(['color, background-color, border-color']);
    expect(controls).toMatch(/transition: var\(--time-control\) var\(--ease-control\)/);
    expect(tokens['--ease-control']).toBe('cubic-bezier(0.36, 0.19, 0.29, 1)');
  });
});

describe('menus', () => {
  it('are 300 wide, 320 from the sidebar, 240 for a submenu, with 12 above and below', () => {
    expect(says('.ui-menu', 'width')).toBe('min(300px, calc(100vw - 16px))');
    expect(says('.ui-menu.is-wide', 'width')).toBe('min(320px, calc(100vw - 16px))');
    expect(says('.ui-menu.is-sub', 'width')).toBe('240px');
    expect(all('.ui-menu', 'padding', 'border-radius')).toEqual(['12px 0', '4px']);
  });

  it('have items over the whole width, 28 high or 52 with a second line, and separators of 17', () => {
    expect(all('.ui-menu-item', 'width', 'height')).toEqual(['100%', '28px']);
    expect(says('.ui-menu-item.is-two', 'height')).toBe('52px');
    expect(all('.ui-menu-sep', 'height', 'margin')).toEqual(['1px', '8px 0']);
  });

  it('have the icon at 24 and the text at 52, or at 24 without icons', () => {
    expect(says('.ui-menu-item', 'padding')).toMatch(/^0 24px/);
    const [icon, gap] = [says('.ui-menu-picture', 'width'), says('.ui-menu-picture', 'margin-right')].map(parseFloat);
    expect([icon, 24 + icon! + gap!]).toEqual([18, 52]);
    // A person is 28 wide in the same place, and the text stays where it is.
    const [, right, , left] = says('.ui-menu-picture.is-face', 'margin').split(' ').map(parseFloat);
    expect(24 + left! + 28 + right!).toBe(52);
  });
});

describe('tooltips', () => {
  it('are small bold words, 8 and 12 px of room, round corners, an arrow', () => {
    expect(all('.ui-tip', 'padding', 'border-radius')).toEqual(['8px 12px', '8px']);
    expect(says('.ui-tip', 'font')).toMatch(/^700 13px/);
    expect(says('.ui-tip::after', 'width')).toBe('9px');
    // Else the one before it at the window's edge would make it narrow.
    expect(says('.ui-tip', 'width')).toBe('max-content');
    // The pointer goes through: a tooltip never takes a click.
    expect(says('.ui-tip', 'pointer-events')).toBe('none');
  });

  it('lie over menus, and a menu over the dialog it opened from', () => {
    const layer = (sheet: string, selector: string) => Number(filled(new RegExp(`(?:^|})\\s*${selector.replace(/\./g, '\\.')}\\s*\\{[^}]*z-index:\\s*([^;}]+)`).exec(plain(sheet))?.[1] ?? ''));
    const menu = layer('src/styles/controls.css', '.ui-menu');
    expect(layer('src/styles/controls.css', '.ui-tip')).toBeGreaterThan(menu);
    // One layer for both: each goes to the end of the page when it opens, so the last one lies on top.
    expect([menu, layer('src/styles/overlays.css', '.ui-scrim'), layer('src/styles/search.css', '.pal-modal')]).toEqual([1300, 1300, 1300]);
  });
});

describe('one place for them', () => {
  it('the window and the menu bar panel load it', () => {
    expect(readFileSync('src/styles/index.css', 'utf8')).toContain("@import url('./controls.css');");
    expect(readFileSync('src/menubar/main.tsx', 'utf8')).toContain("import '../styles/controls.css';");
  });

  it('no other stylesheet gives a button, an icon button or a menu another height, corner or type', () => {
    const found: string[] = [];
    for (const name of readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.css') && !file.endsWith('controls.css'))) {
      for (const [, selector, body] of plain(join('src', name)).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        for (const part of selector!.split(',').map(one => one.trim().replace(/\s+/g, ' '))) {
          if (/\.(?:ui-btn|ui-ibtn|ui-menu|ui-menu-item|ui-tip)[\w-]*(?:\[[^\]]*\]|:[\w-]+(?:\([^)]*\))?)*$/.test(part) && /(?:^|[;\s])(?:height|border-radius|font-size|font):/.test(body!)) found.push(`${name}: ${part}`);
        }
      }
    }
    expect(found).toEqual([]);
  });
});
