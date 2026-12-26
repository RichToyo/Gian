// The window's frame in numbers (v0.8.4): one file has the sizes, the layout's
// sums use the same ones, the skins hold colours only, and the top bar's places
// come from the width of the window and nothing else. jsdom has no layout, so
// this does the stylesheet's sums; harness/check-top-bar.mjs measures the same
// in a browser, on every frame of a drag.
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FRAME_EDGE, FRAME_GUTTER, PANEL1_MIN_WIDTH, RAIL_WIDTH, SIDEBAR_WIDTH, defaultSidebarWidth, searchStart, sidebarWidth } from '../src/workbench/frame.js';

const SKINS = readdirSync('src/styles/skins').filter(file => file.endsWith('.css'));
const read = (file: string) => readFileSync(`src/styles/${file}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rulesOf = (css: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(match => ({ selector: match[1]!.trim().replace(/\s+/g, ' '), body: match[2]! }));
const sizes = read('sizes.css');
const shell = read('ide-shell.css');
const topBar = rulesOf(shell).find(rule => rule.selector === '.ide-topbar')!.body;

/** A length of the stylesheet in px, in a window this wide. */
function px(name: string, windowWidth: number, own: Record<string, string> = {}): number {
  const values = Object.fromEntries([...sizes.matchAll(/(--[\w-]+):\s*([^;]+);/g), ...topBar.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, key, value]) => [key!, value!]));
  let sum = own[name] ?? values[name]!;
  while (sum.includes('var(')) sum = sum.replace(/var\((--[\w-]+)(?:, ([^()]+))?\)/g, (_, key: string, fallback?: string) => `(${own[key] ?? values[key] ?? fallback})`);
  const js = sum.replace(/100vw/g, `${windowWidth}`).replace(/(\d)px/g, '$1').replace(/\bcalc\(/g, '(').replace(/\b(min|max|round)\(/g, 'Math.$1(').replace(/, 1\)/g, ')');
  return new Function('clamp', `return ${js}`)((low: number, value: number, high: number) => Math.max(low, Math.min(high, value))) as number;
}

describe('one place for the sizes', () => {
  it('every page of the app loads it: the workbench and the menubar panel', () => {
    expect(readFileSync('src/styles/index.css', 'utf8')).toContain("@import url('./sizes.css');");
    expect(readFileSync('src/menubar/main.tsx', 'utf8')).toContain("import '../styles/sizes.css';");
    // Its type is there and nowhere else.
    expect(sizes).toMatch(/--font-sans:/);
    expect(read('tokens.css')).not.toMatch(/--font-sans:/);
  });

  it('the stylesheet and the layout have the same rail, edge, gutter, sidebar and start of Search', () => {
    expect([px('--frame-rail', 1440), px('--frame-edge', 1440), px('--frame-gutter', 1440)]).toEqual([RAIL_WIDTH, FRAME_EDGE, FRAME_GUTTER]);
    expect([RAIL_WIDTH, FRAME_EDGE, FRAME_GUTTER, px('--frame-top', 1440), px('--frame-radius', 1440), px('--frame-handle', 1440), px('--frame-line', 1440)]).toEqual([60, 4, 4, 40, 6, 8, 1]);
    for (let width = 360; width <= 3000; width += 7) {
      expect([px('--frame-side', width), px('--frame-search', width)], `${width}px`).toEqual([defaultSidebarWidth(width), searchStart(width)]);
    }
  });

  it('the sidebar starts at 18% of the window without the rail, from 220 to 320, and below 960 at no more than before', () => {
    expect([1440, 1728, 1840, 1920, 5000].map(defaultSidebarWidth)).toEqual([248, 300, 320, 320, 320]);
    expect([1100, 979, 960, 760, 390].map(defaultSidebarWidth)).toEqual([220, 220, 216, 180, 180]);
    for (let width = 360; width < 960; width += 1) expect(defaultSidebarWidth(width)).toBe(Math.max(180, Math.round((width - RAIL_WIDTH) * 0.2395)));
    expect([sidebarWidth(null, 1440), sidebarWidth(331, 1440)]).toEqual([248, 331]);
    // The smallest window the desktop app allows holds it beside Panel 1.
    expect(960 - RAIL_WIDTH - defaultSidebarWidth(960)).toBeGreaterThan(PANEL1_MIN_WIDTH);
  });

  it('the row of tabs is 38 high, with quiet 13px names and a 2px line under the open one; the sidebar’s title is on its line', () => {
    const rule = (selector: string) => rulesOf(shell).find(entry => entry.selector === selector)!.body;
    expect([px('--tabs-h', 1440), px('--fs-small', 1440), px('--fw-regular', 1440)]).toEqual([38, 13, 400]);
    expect(rule('.wtabs')).toContain('height: var(--tabs-h);');
    expect(rule('.side-top')).toContain('height: var(--tabs-h); padding: 0 8px 0 16px;');
    expect(rule('.wtab')).toContain('font: var(--fw-regular) var(--fs-small)/');
    expect(rule('.wtab.on::after')).toContain('height: 2px;');
  });

  it('a skin sets no size: colours only', () => {
    const size = /(?:^|[;\s])((?:(?:min|max)-)?(?:width|height)|(?:row-|column-)?gap|padding[\w-]*|margin[\w-]*|inset[\w-]*|top|right|bottom|left|border-(?:[\w-]+-)?radius|font(?:-size|-weight)?|line-height|letter-spacing|transition[\w-]*|--(?:frame|head|tabs|bar|button|tile|fs|lh|fw|radius|time|font|psd|pane|row-(?:h|inset|radius))\b[\w-]*)\s*:/g;
    // Settings > Appearance (.app8-, .slk-) is a page of its own, not a skin.
    const found = SKINS.filter(file => file !== 'appearance.css').flatMap(file => rulesOf(read(`skins/${file}`))
      .filter(({ selector }) => !/\.slk-/.test(selector))
      .flatMap(({ selector, body }) => [...body.matchAll(size)].map(match => `${selector.replace(/^body\S* /, '')} | ${match[1]}`)));
    // Left for the parts that own these rows, tabs and composers.
    expect(found.sort()).toEqual([
      '.ide-sidebar .ims-count[data-tone="mention"] | font-weight',
      '.ide-sidebar .ims-row[aria-current="page"]:not([data-unread="true"]) | font-weight',
      '.ide-sidebar .rail-item.session-row | border-radius',
      '.ide-sidebar .session-row .ri-state:is(.work, .need, .done, .fail) | border-radius',
      '.ide-sidebar .session-row .ri-state:is(.work, .need, .done, .fail) | padding',
      '.ide-sidebar :is(.ims-row, .b8-row) | border-radius',
      '.ide-sidebar :is(.set-nav-item, .set-nav-profile) | border-radius',
      '.strip .tab.on | border-radius',
      ':is(.cv-composer, .cv-thread-drawer .cv-thread-dock .cv-composer, .composer) | border-radius',
    ]);
  });
});

describe('the top bar rests', () => {
  const places = (width: number, own: Record<string, string> = {}) => ({
    lead: px('--tb-lead', width, own), end: px('--tb-end', width, own), left: px('--tb-left', width, own), field: px('--tb-field', width, own),
  });

  it('Search starts at a share of the window and ends as far from the right edge, whatever the sidebar has', () => {
    for (const width of [1100, 1440, 1920, 2560]) {
      const { left, field } = places(width, { '--frame-side': '999px' });
      expect([left, field], `${width}px`).toEqual([RAIL_WIDTH + searchStart(width), width - 2 * left]);
    }
    expect([1440, 1728].map(width => [places(width).left, places(width).field])).toEqual([[391, 658], [459, 810]]);
  });

  it('it stays at 250px and keeps 288px while there is room, and nothing overlaps down to 390px', () => {
    expect(places(960)).toMatchObject({ left: 276, field: 408 });
    expect(places(760)).toMatchObject({ left: 250, field: 288 });
    for (const lights of ['0px', '82px']) {
      for (let width = 390; width <= 1600; width += 1) {
        const { lead, end, left, field } = places(width, { '--tb-lights': lights });
        expect(left, `${width}px`).toBeGreaterThanOrEqual(lead);
        expect(left + field + end, `${width}px`).toBeLessThanOrEqual(width);
        // Room for its icon, at least.
        expect(field, `${width}px`).toBeGreaterThanOrEqual(60);
        if (width >= 700) expect([left >= 250, field >= 288], `${width}px`).toEqual([true, true]);
      }
    }
  });

  it('the buttons end 9px before Search, 26px each; the last one ends 8px before the edge', () => {
    // 8 before the first button, three of them with 6 between, 9 after.
    expect(places(1440).lead).toBe(8 + 3 * 26 + 2 * 6 + 9);
    // Search leaves room for one button more than the three modes.
    expect(places(1440).end).toBe(8 + 4 * 26 + 3 * 6 + 8);
    const body = (selector: string) => rulesOf(shell).filter(rule => rule.selector === selector).map(rule => rule.body).join('');
    expect(body('.tb-lead')).toContain('padding-right: 9px;');
    expect(body('.tb-end')).toContain('padding-right: 8px;');
    expect(body('.tb-lead, .tb-end')).toContain('justify-content: flex-end;');
    expect([px('--bar-button', 1440), px('--bar-icon', 1440), px('--bar-field', 1440), px('--radius-control', 1440)]).toEqual([26, 20, 28, 4]);
  });

  it('knows the window and nothing else: no sidebar, Panel 2, view or motion', () => {
    const bar = shell.slice(shell.indexOf('.ide-topbar {'), shell.indexOf('.win {'));
    expect(bar).toContain('.cmdc kbd {');
    expect(bar).not.toMatch(/--side-w|--rp-w|--ide-|data-sidebar|\.win\b|side-closed|p2-full/);
    for (const [, moved] of bar.matchAll(/transition:\s*([^;]+);/g)) expect(moved).toMatch(/^background-color [^,]+, color [^,]+$/);
    // The rail's scrim and the skins repaint it, and do not move it.
    for (const file of SKINS) for (const { selector, body } of rulesOf(read(`skins/${file}`))) if (selector.includes('.ide-topbar')) expect(body, selector).not.toMatch(/--tb-|--frame-|grid|flex|padding|margin/);
  });
});

describe('menus', () => {
  it('a menu is never higher than the window: it scrolls (the list of all tabs)', () => {
    expect(read('ide-shell.css')).toMatch(/\.ctx-menu \{[^}]*max-height: calc\(100vh - 16px\);\s*overflow-y: auto;/);
  });
});
