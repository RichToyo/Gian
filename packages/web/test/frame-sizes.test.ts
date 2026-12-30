// The window's frame in numbers (v0.8.4): one file has the sizes, the layout's
// sums use the same ones, the skins hold colours only, and the top bar's places
// come from the width of the window and nothing else. jsdom has no layout, so
// this does the stylesheet's sums; harness/check-top-bar.mjs measures the same
// in a browser, on every frame of a drag.
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SIDEBAR_BESIDE } from '../src/workbench/fit.js';
import { FRAME_EDGE, FRAME_GUTTER, PANEL1_MIN_WIDTH, RAIL_WIDTH, SIDEBAR_WIDTH, defaultSidebarWidth, sidebarWidth } from '../src/workbench/frame.js';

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
  for (let turn = 0; sum.includes('var('); turn += 1) sum = turn > 20 ? 'no end' : sum.replace(/var\((--[\w-]+)(?:, ([^()]+))?\)/g, (_, key: string, fallback?: string) => `(${own[key] ?? values[key] ?? fallback})`);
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

  it('the stylesheet and the layout have the same rail, edge, gutter and sidebar', () => {
    expect([px('--frame-rail', 1440), px('--frame-edge', 1440), px('--frame-gutter', 1440)]).toEqual([RAIL_WIDTH, FRAME_EDGE, FRAME_GUTTER]);
    expect([RAIL_WIDTH, FRAME_EDGE, FRAME_GUTTER, px('--frame-top', 1440), px('--frame-radius', 1440), px('--frame-handle', 1440), px('--frame-line', 1440)]).toEqual([60, 4, 4, 40, 6, 8, 1]);
    for (let width = 360; width <= 3000; width += 7) {
      expect(px('--frame-side', width), `${width}px`).toBe(defaultSidebarWidth(width));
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

  it('the row of tabs is 38 high, with quiet 13px names and a 2px line under the open one; the sidebar’s title has a line of 49', () => {
    const rule = (selector: string) => rulesOf(shell).find(entry => entry.selector === selector)!.body;
    expect([px('--tabs-h', 1440), px('--fs-small', 1440), px('--fw-regular', 1440)]).toEqual([38, 13, 400]);
    expect(rule('.wtabs')).toContain('height: var(--tabs-h);');
    expect(px('--head-h', 1440)).toBe(49);
    expect(rule('.side-top')).toContain('height: var(--head-h); padding: 0 8px 0 16px;');
    expect(rule('.wtab')).toContain('font: var(--fw-regular) var(--fs-small)/');
    expect(rule('.wtab.on::after')).toContain('height: 2px;');
  });

  it('a skin sets no size: colours only', () => {
    const size = /(?:^|[;\s])((?:(?:min|max)-)?(?:width|height)|(?:row-|column-)?gap|padding[\w-]*|margin[\w-]*|inset[\w-]*|top|right|bottom|left|border-(?:[\w-]+-)?radius|font(?:-size|-weight)?|line-height|letter-spacing|transition[\w-]*|--(?:frame|head|tabs|bar|button|tile|fs|lh|fw|radius|time|font|psd|pane|row-(?:h|inset|radius))\b[\w-]*)\s*:/g;
    // Settings > Appearance (.app8-, .slk-) is a page of its own, not a skin.
    const found = SKINS.filter(file => file !== 'appearance.css').flatMap(file => rulesOf(read(`skins/${file}`))
      .filter(({ selector }) => !/\.slk-/.test(selector))
      .flatMap(({ selector, body }) => [...body.matchAll(size)].map(match => `${selector.replace(/^body\S* /, '')} | ${match[1]}`)));
    expect(found).toEqual([]);
  });
});

describe('the line on Panel 2’s edge', () => {
  // Everything in px from the panel's left side. The browser's page is a native view: it covers what the app draws from there on.
  // In the order they are loaded; the last one only hides the handle, in fullscreen.
  const FILES = ['browser.css', 'ide-shell.css', 'panels-v08.css'];
  const STATES = ['is-hover', 'drag', 'drag held', 'is-hover drag held', 'is-focus', 'is-hover is-focus', 'drag is-focus', 'drag held is-focus'];
  const PAGE = px('--frame-page', 1440);
  const sum = (value: string) => px('--it', 1440, { '--it': value });
  /** A list's items: commas and spaces inside brackets don't part them. */
  const items = (list: string, by: RegExp) => list.replace(/\([^()]*(?:\([^()]*(?:\([^()]*\)[^()]*)*\)[^()]*)*\)/g, part => part.replace(/,/g, '¦').replace(/ /g, '·')).split(by).map(item => item.replace(/¦/g, ',').replace(/·/g, ' ').trim());
  /** Classes, attributes and states: `:is(…)` counts as its strongest part. */
  const weight = (selector: string): number => (selector.replace(/:is\(([^()]*)\)/g, (_, list: string) => list.split(',').sort((a, b) => weight(b) - weight(a))[0]!).match(/[.[]/g) ?? []).length;

  /** What the stylesheets say about the handle, or its line, in a state. */
  function style(view: string, state: string, part: '' | '::after'): Record<string, string> {
    document.body.innerHTML = `<div class="win"><section class="rpanel" data-mode="${view}"><div class="rp-sash ${state}"></div></section></div>`;
    document.body.className = state.includes('drag') ? 'pane-resizing' : '';
    const handle = document.querySelector('.rp-sash')!;
    const found = FILES.flatMap(file => rulesOf(read(file))).flatMap(({ selector, body }, order) => items(selector, /,/)
      .map(one => one.replaceAll(':hover', '.is-hover').replaceAll(':focus-visible', '.is-focus'))
      .filter(one => (part ? one.endsWith(part) : !one.includes('::')) && handle.matches(one.replace(part, '')))
      .map(one => ({ weight: weight(one), order, body })));
    const result: Record<string, string> = {};
    for (const { body } of found.sort((a, b) => a.weight - b.weight || a.order - b.order)) {
      for (const [, name, value] of body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)) {
        if (name === 'inset') [result.top, result.right, result.bottom, result.left] = items(value!, / /) as [string, string, string, string];
        else result[name!] = value!.trim();
      }
    }
    return result;
  }
  function handleOf(view: string, state = ''): [number, number] {
    const own = style(view, state, '');
    const from = sum(own.left!) + sum(own['margin-left'] ?? '0px');
    return [from, from + sum(own.width!)];
  }
  /** The line's box, and each of its shadows. */
  function painted(view: string, state: string): { from: number; to: number; color: string }[] {
    const own = style(view, state, '::after');
    const [from, to] = handleOf(view, state);
    const box = { from: from + sum(own.left!), to: to - sum(own.right!), color: own.background! };
    return [box, ...items(own['box-shadow']!, /,/).map(shadow => {
      const [x, , blur, spread, ...color] = items(shadow, / /);
      const reach = sum(spread!) + sum(blur!);
      return { from: box.from + sum(x!) - reach, to: box.to + sum(x!) + reach, color: color.join(' ') };
    })];
  }
  const whole = (parts: { from: number; to: number }[]) => [Math.min(...parts.map(part => part.from)), Math.max(...parts.map(part => part.to))];

  it('has its rules in these files only', () => {
    expect(readdirSync('src/styles').filter(file => file.endsWith('.css') && read(file).includes('.rp-sash')).sort()).toEqual([...FILES].sort());
    expect(read('index.css').indexOf('./browser.css')).toBeGreaterThan(0);
    expect(read('index.css').indexOf('./browser.css')).toBeLessThan(read('index.css').indexOf('./ide-shell.css'));
  });

  it('in Preview and Terminal it ends where Panel 2 begins, and a stop makes it thicker and lets it glow to both sides', () => {
    for (const view of ['preview', 'terminal']) {
      expect(handleOf(view), view).toEqual([-6, 2]);
      expect(['is-hover', 'drag', 'is-focus'].map(state => whole(painted(view, state))), view).toEqual([[-3, 0], [-3, 0], [-3, 0]]);
      const [, bar, glow] = painted(view, 'drag held');
      expect([bar!.from, bar!.to, glow!.from, glow!.to], view).toEqual([-4, 1, -9, 6]);
    }
  });

  it('with the browser it reaches the page in every state, never past it, and has one colour from side to side', () => {
    expect(rulesOf(read('browser.css')).find(rule => rule.selector === '.browser-stage')!.body).toContain('margin-inline: var(--frame-page);');
    expect(PAGE).toBe(1);
    for (const state of STATES) {
      const parts = painted('browser', state);
      expect([state, Math.max(...parts.map(part => part.to))]).toEqual([state, PAGE]);
      expect([state, [...new Set(parts.map(part => part.color))]]).toEqual([state, [state.includes('is-focus') ? 'var(--focus-ring)' : 'var(--accent)']]);
    }
    // One box in every state: on the way from one to another no shadow gets further than in one of the two.
    expect(new Set(['', ...STATES].map(state => painted('browser', state)[0]!).map(({ from, to }) => `${from} ${to}`))).toEqual(new Set([`-2 ${PAGE}`]));
  });

  it('with the browser its end is the box’s own edge, without a shadow, and goes where the page begins', () => {
    for (const state of STATES) {
      const own = style('browser', state, '::after');
      const [x, , , spread] = items(own['box-shadow']!, / /);
      // A shadow of 1.1 pixels has a pale edge, a box is drawn to a whole one.
      expect([state, sum(x!) + sum(spread!)]).toEqual([state, 0]);
      expect(own.right).toContain(' - var(--page-left, 0px))');
    }
  });

  it('with the browser a stop shows on Panel 1’s side: nearly twice as thick', () => {
    expect(['is-hover', 'drag', 'drag held'].map(state => whole(painted('browser', state)))).toEqual([[-3, PAGE], [-3, PAGE], [-6, PAGE]]);
  });

  it('with the browser as much of the handle is free as in the other views', () => {
    expect(PAGE - handleOf('browser')[0]).toBe(8);
  });
});

describe('the top bar rests', () => {
  const places = (width: number, own: Record<string, string> = {}) => ({
    lead: px('--tb-lead', width, own), end: px('--tb-end', width, own), left: px('--tb-left', width, own), field: px('--tb-field', width, own),
  });

  it('Search starts exactly where the content does beside a sidebar nobody has dragged, wherever that stands beside the page', () => {
    // The line is the first px of the content (.ide-sidebar::after), so it is under the first px of Search.
    for (const lights of ['0px', '82px']) {
      for (let width = SIDEBAR_BESIDE; width <= 3000; width += 1) {
        expect(places(width, { '--tb-lights': lights }).left, `${width}px`).toBe(RAIL_WIDTH + defaultSidebarWidth(width));
      }
    }
  });

  it('Search ends as far from the right edge as it starts from the left one', () => {
    for (let width = 860; width <= 3000; width += 7) expect(places(width).field, `${width}px`).toBe(width - 2 * places(width).left);
    expect([1100, 1440, 1728, 1920].map(width => [places(width).left, places(width).field])).toEqual([[280, 540], [308, 824], [360, 1008], [380, 1160]]);
  });

  it('it keeps 288px while there is room, then gets shorter where it is, and nothing overlaps down to 390px', () => {
    expect(places(960)).toMatchObject({ left: 276, field: 408 });
    expect(places(760)).toMatchObject({ left: 240, field: 288 });
    expect(places(600)).toMatchObject({ left: 240, field: 222 });
    for (const lights of ['0px', '82px']) {
      for (let width = 390; width <= 1600; width += 1) {
        const { lead, end, left, field } = places(width, { '--tb-lights': lights });
        expect(left, `${width}px`).toBeGreaterThanOrEqual(lead);
        expect(left + field + end, `${width}px`).toBeLessThanOrEqual(width);
        // Room for its icon, at least.
        expect(field, `${width}px`).toBeGreaterThanOrEqual(60);
        if (width >= 700) expect(field, `${width}px`).toBeGreaterThanOrEqual(288);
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

  it('knows the window and nothing else: not the sidebar on screen, Panel 2, a view or motion', () => {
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
    expect(read('controls.css')).toMatch(/\.ui-menu \{[^}]*max-height: calc\(100vh - 16px\);/);
    expect(read('controls.css')).toMatch(/\.ui-menu-list \{[^}]*overflow: hidden auto;/);
  });
});
