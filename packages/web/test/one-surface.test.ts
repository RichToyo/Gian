// IM, a bot and a session share ONE seamless main surface inside Panel 1's
// `.pane-card`, and one right pane in it (v0.8.5, right-pane.css).
//  - No horizontal divider under the window's tabs or under a page's name.
//  - The pane: from the tabs to the bottom, the same fill, one line on its left.
//  - Too narrow for both, it is in the messages' place, without a line.
//  - The resize handle never paints a visible vertical line.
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

const pane = parse('right-pane.css');
const resize = parse('pane-resize.css');
const bots = parse('bots-v08.css');
const panels = parse('panels-v08.css');
const conversations = parse('conversations.css');
const rows = parse('message-row.css');
const contentHead = parse('content-head.css');
const shell = parse('ide-shell.css');
const tokens = readFileSync('src/styles/tokens.css', 'utf8');
const sizes = readFileSync('src/styles/sizes.css', 'utf8');

describe('two boxes: the sidebar with Panel 1, and Panel 2', () => {
  it('each clips what is in it to its radius; a pane has no corners of its own', () => {
    for (const selector of ['.win-main', '.rpanel > .pane-card']) {
      const box = rulesFor(shell, selector).find(body => decl(body, 'overflow'))!;
      expect([decl(box, 'overflow'), decl(box, 'border-radius')], selector).toEqual(['clip', 'var(--frame-radius)']);
    }
    expect(decl(ruleIn(shell, '.win-panes'), 'gap')).toBe('var(--frame-gutter)');
    const card = ruleIn(shell, '.pane-card');
    expect(decl(card, 'overflow')).toBe('hidden');
    expect(decl(card, 'border-radius')).toBeNull();
  });
});

describe('the sidebar over the main pane of a narrow window (v0.8.5)', () => {
  // A see-through window has a frame of glass (--bg-frame): over the chat its words would show in the list.
  it('is painted on a closed ground, never on the frame of glass', () => {
    const over = shell.filter(rule => rule.selectors.some(selector => selector.endsWith('.win.side-over .ide-sidebar'))).map(rule => decl(rule.body, 'background')!);
    expect(over).toHaveLength(2);
    expect(over.map(paint => paint.split(', ').at(-1))).toEqual(['var(--sb-bg-solid)', 'var(--wg-base)']);
    for (const paint of over) expect(paint).not.toContain('--bg-frame');
  });
});

describe('what a file, a page of changes or a terminal scrolls in (v0.8.5)', () => {
  // Each line that comes in is a new element. With :has() on what is around it Chrome looks at the whole file again: 1,081 ms of style work instead of 107 for the same wheel.
  it('has no :has() on what is around it', () => {
    const around = /(\.doc-body|\.doc-view|\.pane-card|\.rpanel|\.file-body|\.sheet-review-slot|\.cs-files|\.sheet-term|\.gian-terminal)[^\s>+~,]*:has\(/;
    const all = ['documents.css', 'panels-v08.css', 'ide-shell.css', 'browser.css', 'gian-v2.css'].flatMap(file => parse(file).flatMap(rule => rule.selectors));
    expect(all.filter(selector => around.test(selector))).toEqual([]);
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

  it('no line under a page’s name; the one line is under its tabs', () => {
    lineFree(ruleIn(contentHead, '.content-head'));
    expect(decl(ruleIn(contentHead, '.content-tabs'), 'box-shadow')).toBe('inset 0 calc(-1 * var(--frame-line)) 0 var(--hairline)');
  });

  it('the page of a session, a bot or a Worker fills its panel: no island, no gap, no width of its own', () => {
    const page = ruleIn(pane, '.right-pane-page')!, chat = ruleIn(conversations, '.cv-chat')!;
    for (const body of [page, chat]) for (const property of ['margin', 'border', 'border-radius', 'box-shadow', 'max-width', 'gap']) expect(decl(body, property), property).toBeNull();
    // Nothing of a page is put right again where it is shown, as the islands were.
    for (const rules of [bots, panels]) for (const { selectors } of rules) for (const selector of selectors) {
      expect(selector).not.toMatch(/\.main\b|\.main-|\.chat-head|\.bot8-(head|main|inner|embed)|\.s8-(chat|frame)/);
    }
  });

  it('one height and one inset for every name, and no head sizes beside sizes.css', () => {
    expect(decl(ruleIn(contentHead, '.content-head'), 'height')).toBe('var(--head-h)');
    expect(decl(ruleIn(contentHead, '.content-head'), 'padding')).toBe('0 12px 0 18px');
    expect(sizes).toMatch(/--head-h:\s*49px;/);
    expect(sizes).toMatch(/--tabs-h:\s*38px;/);
    expect(tokens).not.toMatch(/--(pane-head|psd)-/);
  });
});

describe('the one right pane', () => {
  const beside = ruleIn(pane, '.right-pane');

  it('is no card: no gap, corner or shadow, the fill of the conversation, one line on its left', () => {
    for (const property of ['margin', 'border', 'border-radius', 'box-shadow']) expect(decl(beside, property), property).toBeNull();
    expect(decl(beside, 'border-left')).toBe('var(--frame-line) solid var(--hairline)');
    expect(decl(beside, 'background')).toBe('var(--surface)');
  });

  it('is as wide as it says, its line in it, so the handle sits on it', () => {
    expect(decl(beside, 'width')).toBe('var(--right-pane-w, 40%)');
    expect(decl(beside, 'box-sizing')).toBe('border-box');
  });

  it('its head is as high as the page’s', () => {
    expect(decl(ruleIn(pane, '.right-pane-head'), 'height')).toBe('var(--head-h)');
    expect(decl(ruleIn(pane, '.right-pane-title'), 'text-overflow')).toBe('ellipsis');
  });

  it('covers what is under the tabs, or the page, and hides what it covers without taking it out', () => {
    const over = ruleIn(pane, '.right-pane:not([data-form="beside"])');
    expect([decl(over, 'position'), decl(over, 'inset'), decl(over, 'border-left')]).toEqual(['absolute', '0', '0']);
    expect(decl(ruleIn(pane, '.right-pane-covered'), 'visibility')).toBe('hidden');
  });

  it('lays the Git footer actions out on a grid instead of wrapping', () => {
    const actions = ruleIn(parse('documents.css'), '.changes-actions');
    expect(decl(actions, 'display')).toBe('grid');
    expect(decl(actions, 'flex-wrap')).toBeNull();
    expect(decl(ruleIn(parse('documents.css'), '.changes-actions .ui-btn-primary'), 'grid-column')).toBe('1 / -1');
  });

  it('a bot’s settings are in it, and no sheet over it', () => {
    // A page as its other tabs are (page.css), and nothing of its own.
    expect(readFileSync('src/styles/bots-v08.css', 'utf8')).not.toMatch(/\.gear8(?![\w-])/);
    expect(readFileSync('src/botsv8/GearSheet.tsx', 'utf8')).toMatch(/<PageBody side [^>]*testId="gear-sheet"/);
  });
});

describe('the end of the messages', () => {
  it('is free for the pill over it, in a session as in IM', () => {
    expect(ruleIn(rows, '.cv-scroll[data-asked="true"] .cv-end')).toContain('height: 28px');
    expect(decl(ruleIn(rows, '.main-scroll.cv-scroll'), 'padding')).toBe('0 0 12px');
  });
});

describe('the edge of the right pane', () => {
  it('is a handle as wide as the others, centred on the pane\'s edge', () => {
    const handle = ruleIn(resize, '.pane-resize');
    expect(decl(handle, 'width')).toBe('var(--frame-handle)');
    expect(decl(handle, 'transform')).toBe('translateX(50%)');
    expect(decl(handle, 'cursor')).toBe('col-resize');
  });

  it('has the sidebar\'s line, in the same rules: under the pointer, dragged, with the keyboard\'s focus; the split and Panel 2 too', () => {
    for (const state of ['', ':hover', '.drag', ':focus-visible']) {
      const rules = shell.filter(rule => rule.selectors.includes(`.side-sash${state}::after`));
      expect([state, rules.length]).toEqual([state, 1]);
      expect([state, rules[0]!.selectors]).toEqual([state, expect.arrayContaining([`.sash${state}::after`, `.rp-sash${state}::after`, `.pane-resize${state} + .right-pane::after`])]);
    }
    // On a stop, and on the way there, all four in one.
    for (const rule of ['body.pane-resizing :is(.side-sash, .rp-sash, .sash)::after, body.pane-resizing .pane-resize + .right-pane::after', ':is(.side-sash, .rp-sash, .sash).held::after, .pane-resize.held + .right-pane::after']) expect(readFileSync('src/styles/ide-shell.css', 'utf8')).toContain(rule);
    // Nothing of its own that could take it away.
    expect(resize.filter(rule => rule.selectors.some(selector => selector.includes('::')))).toEqual([]);
  });
});

it("Panel 2's tabs end before its own two buttons, and scroll by themselves", () => {
  // Two buttons and their gap, 8 from the edge.
  const tools = ruleIn(panels, '.rp8-tools');
  expect(decl(tools, 'gap')).toBe('2px');
  expect(decl(tools, 'right')).toBe('8px');
  expect(decl(ruleIn(panels, '.rpanel .wtabs'), 'margin-right')).toBe('calc(2 * var(--icon-button) + 10px)');
  expect(decl(ruleIn(shell, '.wtabs-list'), 'overflow-x')).toBe('auto');
});
