// 0.8 UI v2 refinement (owner-confirmed): IM, Bot and Session share ONE
// seamless main surface inside Panel 1's single `.pane-card`, and one inner
// sidebar: Claude's 0.8 mockup inset rounded warm card (`PanelSideDrawer`).
//  - No horizontal divider under the Panel tab strip or under a view's title
//    row (the Session line and the 2 Bot lines came from the embedded
//    conversation's `.main` island card chrome and the scrolled chat-head
//    hairline).
//  - Docked: inset rounded card with white margins (top/right/bottom), a
//    hairline border, `--surface-2`; its head is centred on the 48px title row.
//  - Floating: the same card, elevated, starting BELOW the main title row.
//  - The resize handle never paints a visible vertical line.
//  - The sidebar tabs live in the main title row (`.psd-tabs`).
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

type Rule = { selectors: string[]; body: string };

function parse(file: string): Rule[] {
  const css = readFileSync(`src/styles/${file}`, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@import[^;]+;/g, '')
    // Flatten @container / @media blocks: keep their inner rules.
    .replace(/@(container|media)[^{]*\{/g, '');
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({
    selectors: selectors!.split(',').map(part => part.trim().replace(/\s+/g, ' ')),
    body: body!,
  }));
}

const ruleIn = (rules: Rule[], selector: string) => (rules.find(item => item.selectors.length === 1 && item.selectors[0] === selector)
  ?? rules.find(item => item.selectors.includes(selector)))?.body ?? null;
const rulesFor = (rules: Rule[], selector: string) => rules.filter(item => item.selectors.includes(selector)).map(item => item.body);
const decl = (body: string | null, property: string) => (body === null ? null
  : new RegExp(`(^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(body)?.[2]?.trim().replace(/\s+/g, ' ') ?? null);

const drawer = parse('panel-side-drawer.css');
const resize = parse('pane-resize.css');
const bots = parse('bots-v08.css');
const panels = parse('panels-v08.css');
const conversations = parse('conversations.css');
const shell = parse('ide-shell.css');
const chatHead = parse('chat-head.css');
const tokens = readFileSync('src/styles/tokens.css', 'utf8');

describe('Panel 1 keeps ONE outer card', () => {
  it('the .pane-card shell clips its children to its own radius', () => {
    const card = ruleIn(shell, '.pane-card');
    expect(decl(card, 'overflow')).toBe('hidden');
    expect(decl(card, 'border-radius')).toBe('var(--r-3)');
  });
});

describe('one seamless main surface across IM, Bot and Session (no horizontal dividers)', () => {
  const lineFree = (body: string | null) => {
    expect(decl(body, 'border-bottom')).toBeNull();
    expect(decl(body, 'border-top')).toBeNull();
    const shadow = decl(body, 'box-shadow');
    if (shadow !== null) expect(shadow).toMatch(/^(none|0 1px 0 transparent)$/);
  };

  it('no line under the Panel tab strip', () => {
    lineFree(ruleIn(shell, '.strip'));
  });

  it('no line under the IM, Bot or Session title row', () => {
    lineFree(ruleIn(conversations, '.cv-head'));
    lineFree(ruleIn(bots, '.bot8-head'));
    lineFree(ruleIn(panels, '.s8-chat .chat-head'));
    // The scrolled transcript's hairline is suppressed inside Panel 1 views.
    expect(decl(ruleIn(chatHead, '.chat-head.scrolled'), 'box-shadow')).toBe('0 1px 0 var(--hairline)');
    expect(decl(ruleIn(panels, '.s8-chat .chat-head.scrolled'), 'box-shadow')).toBe('none');
  });

  it('the Session line: the conversation `.main` island drops its card chrome inside the frame', () => {
    const main = ruleIn(panels, '.s8-chat > .main');
    expect(decl(main, 'margin')).toBe('0');
    expect(decl(main, 'border-radius')).toBe('0');
    expect(decl(main, 'box-shadow')).toBe('none');
  });

  it('the 2 Bot lines: the embedded conversation `.main` island drops its card chrome too', () => {
    const main = ruleIn(bots, '.bot8-embed > .main');
    expect(decl(main, 'margin')).toBe('0');
    expect(decl(main, 'border-radius')).toBe('0');
    expect(decl(main, 'box-shadow')).toBe('none');
  });

  it('the main columns themselves are flush (no inner card, no gap)', () => {
    expect(decl(ruleIn(bots, '.bot8-inner'), 'gap')).toBe('0');
    const botMain = ruleIn(bots, '.bot8-main');
    expect(decl(botMain, 'margin')).toBe('0');
    expect(decl(botMain, 'box-shadow')).toBe('none');
    const chat = ruleIn(panels, '.s8-chat');
    expect(decl(chat, 'margin')).toBe('0');
    expect(decl(chat, 'border-radius')).toBe('0');
    expect(decl(ruleIn(panels, '.s8-frame'), 'gap')).toBe('0');
  });

  it('every main head is 48px with the same horizontal inset', () => {
    const inset = '0 var(--pane-head-pad-r, 14px) 0 var(--pane-head-pad-l, 20px)';
    expect(decl(ruleIn(conversations, '.cv-head'), 'height')).toBe('var(--pane-head-h, 48px)');
    expect(decl(ruleIn(conversations, '.cv-head'), 'padding')).toBe(inset);
    expect(decl(ruleIn(bots, '.bot8-head'), 'height')).toBe('var(--pane-head-h, 48px)');
    expect(decl(ruleIn(bots, '.bot8-head'), 'padding')).toBe(inset);
    const session = ruleIn(panels, '.s8-chat .chat-head');
    expect(decl(session, 'height')).toBe('var(--pane-head-h, 48px)');
    expect(decl(session, 'padding')).toBe('0 var(--pane-head-pad-r, 14px) 0 calc(var(--pane-head-pad-l, 20px) - 6px)');
  });

  it('defines the shared head and sidebar card tokens once', () => {
    expect(tokens).toMatch(/--pane-head-h:\s*48px;/);
    expect(tokens).toMatch(/--pane-head-pad-l:\s*20px;/);
    expect(tokens).toMatch(/--pane-head-pad-r:\s*14px;/);
    expect(tokens).toMatch(/--psd-inset:\s*8px;/);
    expect(tokens).toMatch(/--psd-radius:\s*16px;/);
  });
});

describe('PanelSideDrawer: Claude\'s inset rounded warm card', () => {
  const docked = ruleIn(drawer, '.psd-shell');
  const overlay = ruleIn(drawer, '.psd-shell[data-mode="overlay"]');

  it('docks as an inset card: white margin top/right/bottom, rounded, hairline border, warm surface', () => {
    expect(decl(docked, 'margin')).toBe('var(--psd-inset, 8px) var(--psd-inset, 8px) var(--psd-inset, 8px) 0');
    expect(decl(docked, 'border-radius')).toBe('var(--psd-radius, 16px)');
    expect(decl(docked, 'border')).toMatch(/^1px solid /);
    expect(decl(docked, 'background')).toBe('var(--surface-2)');
    expect(decl(docked, 'overflow')).toBe('hidden');
  });

  it('is NOT the flush full-bleed split (no left-only seam, no full height)', () => {
    expect(decl(docked, 'border-left')).toBeNull();
    expect(decl(docked, 'height')).toBeNull();
    expect(decl(docked, 'border-radius')).not.toBe('0');
  });

  it('keeps its outer footprint at --psd-width so the handle sits on the card edge', () => {
    expect(decl(docked, 'width')).toBe('calc(var(--psd-width, 320px) - var(--psd-inset, 8px))');
    expect(decl(docked, 'box-sizing')).toBe('border-box');
  });

  it('centres its docked title row on the 48px main title row', () => {
    const head = ruleIn(drawer, '.psd-head');
    expect(decl(head, 'height')).toBe('var(--psd-head-h, calc(var(--pane-head-h, 48px) - 2 * var(--psd-inset, 8px) - 2px))');
    expect(decl(ruleIn(drawer, '.psd-title'), 'text-overflow')).toBe('ellipsis');
  });

  it('floats below the main title row, elevated, leaving the title row and its tabs uncovered', () => {
    expect(decl(overlay, 'position')).toBe('absolute');
    expect(decl(overlay, 'top')).toBe('var(--pane-head-h, 48px)');
    expect(decl(overlay, 'right')).toBe('var(--psd-inset, 8px)');
    expect(decl(overlay, 'bottom')).toBe('var(--psd-inset, 8px)');
    expect(decl(overlay, 'margin')).toBe('0');
    expect(decl(overlay, 'background')).toBe('var(--surface-2)');
    expect(decl(overlay, 'box-shadow')).toMatch(/0 16px 40px/);
    // The click-outside catcher also starts below the title row and paints nothing.
    const backdrop = ruleIn(drawer, '.psd-backdrop');
    expect(decl(backdrop, 'top')).toBe('var(--pane-head-h, 48px)');
    expect(decl(backdrop, 'background')).toBe('transparent');
  });

  it('lays the Git footer actions out on a grid instead of wrapping', () => {
    const actions = ruleIn(drawer, '.psd-inspector-body .changes-foot .changes-actions');
    expect(decl(actions, 'display')).toBe('grid');
    expect(decl(actions, 'flex-wrap')).toBeNull();
    expect(decl(ruleIn(drawer, '.psd-inspector-body .changes-foot .changes-commit'), 'grid-column')).toBe('1 / -1');
  });

  it('drops the bespoke sidebar heads and the Bot settings sheet overlay', () => {
    for (const rules of [bots, panels, conversations, drawer]) {
      for (const { selectors } of rules) {
        for (const selector of selectors) {
          expect(selector).not.toMatch(/\.bp8-head|\.gear8-head|\.bot8-pane-toggle|\.s8-toggles|\.s8-side-head|\.bp8 \.tabs8/);
        }
      }
    }
    const gear = ruleIn(bots, '.gear8');
    expect(decl(gear, 'position')).toBeNull();
    expect(decl(gear, 'inset')).toBeNull();
  });
});

describe('the sidebar tabs sit in the main title row', () => {
  it('render as a compact segmented pill with a clear active state', () => {
    expect(decl(ruleIn(drawer, '.psd-tabs'), 'min-width')).toBe('0');
    expect(decl(ruleIn(drawer, '.psd-tab'), 'height')).toBe('26px');
    const on = ruleIn(drawer, '.psd-tab.on');
    expect(decl(on, 'background')).toBe('var(--surface)');
    expect(decl(on, 'box-shadow')).toBe('var(--shadow-1)');
  });

  it('collapse to icons in a narrow main column while staying accessible', () => {
    const narrow = rulesFor(drawer, '.psd-tab:has(svg) .psd-tab-label');
    expect(narrow.length).toBeGreaterThan(0);
    expect(decl(narrow[0]!, 'clip')).toBe('rect(0 0 0 0)');
    expect(decl(narrow[0]!, 'display')).toBeNull();
    for (const [rules, selector] of [[conversations, '.cv-col'], [bots, '.bot8-main'], [panels, '.s8-chat']] as const) {
      expect(decl(ruleIn(rules, selector), 'container')).toBe('p1main / inline-size');
    }
  });
});

describe('the sidebar resize handle never paints a visible vertical line', () => {
  it('is an invisible 8px col-resize hit zone centred on the card edge', () => {
    const handle = ruleIn(resize, '.pane-resize');
    expect(decl(handle, 'width')).toBe('8px');
    expect(decl(handle, 'transform')).toBe('translateX(50%)');
    expect(decl(handle, 'cursor')).toBe('col-resize');
    expect(decl(handle, 'background')).toBe('transparent');
  });

  it('suppresses its pseudo-element stripe in every state', () => {
    const pseudo = ruleIn(resize, '.pane-resize::after');
    expect(decl(pseudo, 'content')).toBe('none');
    expect(decl(pseudo, 'display')).toBe('none');
    for (const state of ['.pane-resize:hover', '.pane-resize:focus-visible', '.pane-resize[data-dragging]']) {
      expect(decl(ruleIn(resize, state), 'background')).toBe('transparent');
    }
  });

  it('spans only the floating card (below the main title row) in overlay mode', () => {
    expect(decl(ruleIn(drawer, '[data-panel-side-mode="overlay"] > .pane-resize'), 'top')).toBe('var(--pane-head-h, 48px)');
  });

  it('no stylesheet paints the handle or its pseudo-elements', () => {
    for (const file of readdirSync('src/styles').filter(name => name.endsWith('.css'))) {
      for (const { selectors, body } of parse(file)) {
        if (!selectors.some(selector => selector.includes('.pane-resize'))) continue;
        const background = decl(body, 'background') ?? decl(body, 'background-color');
        if (background !== null) expect([file, background]).toEqual([file, 'transparent']);
        const content = decl(body, 'content');
        if (content !== null) expect([file, content]).toEqual([file, 'none']);
        expect([file, decl(body, 'border-left')]).toEqual([file, null]);
        expect([file, decl(body, 'border-right')]).toEqual([file, null]);
      }
    }
  });
});
