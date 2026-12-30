/**
 * The four dividers of the main area (v0.8.6): the sidebar's, a page's right
 * pane's, the split's and Panel 2's. One drag for all of them, and one rule for
 * how far each goes and where it holds (workbench/fit.ts). The drag itself is in
 * pane-detents.test.tsx.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { useRef, useState, type ReactNode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RightPane, useRightPaneForm } from '../src/components/RightPane.js';
import { paneWidthKey } from '../src/components/pane-resize.js';
import type { TabDescription } from '../src/components/shell/Workbench.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { MenuProvider } from '../src/ui/index.js';
import { IdeShell } from '../src/workbench/IdeShell.js';
import { MAGNET, SIDEBAR_MAGNET, stopsBetween, type Magnet } from '../src/workbench/detents.js';
import { PANE_MIN, RIGHT_PANE_BESIDE, ROOMY, fitRightPane, fitSplit, fitWidths, fitWindow, panel2Stops } from '../src/workbench/fit.js';
import { FRAME_GUTTER, defaultSidebarWidth } from '../src/workbench/frame.js';
import { splitTab } from '../src/workbench/model.js';
import { parseIdeLayout, serializeIdeLayout, useIdeLayout, type IdeLayoutController } from '../src/workbench/use-ide-layout.js';

/** The windows the numbers were chosen for. */
const WINDOWS = [760, 1100, 1440, 1920, 2560];
/** The room beside the rail. */
const room = (window: number) => window - 64;

describe('how far each goes, and where it holds', () => {
  interface Divider { name: string; width: number; min: number; max: number; stops: number[]; neighbour: (width: number) => number; least: number }
  /** Every divider there is in a window with these in it. */
  function dividers(window: number, panel2: number | null, panes: number, pane: boolean): Divider[] {
    const wanted = { window, sidebar: null, panel2, panes, sidePane: false };
    const fit = fitWindow(wanted);
    const beside = fit.sidebar === 'beside';
    const width = fitWidths(wanted, fit, true);
    const held = (min: number, max: number, stops: readonly number[], magnet: Magnet = MAGNET) => stopsBetween(min, max, stops, magnet);
    const main = width.main;
    const shown = fit.panes === 'all' ? panes : 1;
    const all: Divider[] = [];
    if (beside) all.push({ name: 'sidebar', width: width.sidebar, min: 180, max: width.sidebarMax, stops: held(180, width.sidebarMax, [defaultSidebarWidth(window)], SIDEBAR_MAGNET), neighbour: at => main + width.sidebar - at, least: shown * PANE_MIN });
    if (panel2 !== null && fit.panel2 === 'beside') {
      const half = Math.round((main + width.panel2) / 2);
      all.push({ name: 'Panel 2', width: width.panel2, min: 300, max: width.panel2Max, stops: held(300, width.panel2Max, panel2Stops(half)), neighbour: at => main + width.panel2 - at, least: shown * PANE_MIN });
    }
    if (shown === 2) { const split = fitSplit(0.5, main); all.push({ name: 'split', width: split.width, min: split.min, max: split.max, stops: held(split.min, split.max, split.stops), neighbour: at => main - at, least: PANE_MIN }); }
    const page = shown === 2 ? main / 2 : main;
    if (pane && page >= RIGHT_PANE_BESIDE) { const right = fitRightPane(page); all.push({ name: 'right pane', width: right.usual, min: right.min, max: right.max, stops: held(right.min, right.max, right.stops), neighbour: at => page - at, least: PANE_MIN }); }
    return all;
  }
  const every = WINDOWS.flatMap(window => [null, 410].flatMap(panel2 => [1, 2].flatMap(panes => [false, true].map(pane => ({ window, panel2, panes, pane })))));

  it('leaves its neighbour enough, and is between its limits as it is', () => {
    for (const { window, panel2, panes, pane } of every) for (const divider of dividers(window, panel2, panes, pane)) {
      const here = JSON.stringify({ window, panel2, panes, ...divider });
      expect(divider.width, here).toBeGreaterThanOrEqual(divider.min);
      expect(divider.width, here).toBeLessThanOrEqual(divider.max);
      for (const at of [divider.min, divider.max, ...divider.stops]) expect(divider.neighbour(at), here).toBeGreaterThanOrEqual(divider.least);
      expect(divider.min, here).toBeGreaterThanOrEqual(divider.name === 'sidebar' ? 180 : 300);
    }
  });

  it('holds at three places at most, with free way between them and beside the limits', () => {
    for (const { window, panel2, panes, pane } of every) for (const { name, min, max, stops } of dividers(window, panel2, panes, pane)) {
      const here = JSON.stringify({ window, panel2, panes, name, min, max, stops });
      if (stops.length === 0) continue;
      expect(stops.length, here).toBeLessThanOrEqual(name === 'split' ? 3 : name === 'sidebar' ? 1 : 2);
      const points = [...(name === 'sidebar' ? [] : [min, max]), ...stops].sort((a, b) => a - b);
      points.slice(1).forEach((at, i) => expect(at - points[i]!, here).toBeGreaterThan(MAGNET.enter + MAGNET.leave));
    }
  });

  it('the numbers of the table', () => {
    const table = (window: number, panel2: number | null, panes: number) => Object.fromEntries(dividers(window, panel2, panes, true).map(({ name, width, min, max, stops }) => [name, [width, min, max, ...stops]]));
    // Each: its width, least and most, then where it holds.
    expect(table(760, null, 1)).toEqual({ sidebar: [180, 180, 348] });
    expect(table(1100, null, 1)).toEqual({ sidebar: [220, 180, 450, 220], 'right pane': [326, 300, 516, 408] });
    expect(table(1100, 410, 1)).toEqual({ sidebar: [220, 180, 311, 220], 'Panel 2': [410, 300, 512, 406] });
    expect(table(1440, null, 1)).toEqual({ sidebar: [248, 180, 450, 248], 'right pane': [451, 300, 828, 451, 564] });
    expect(table(1440, null, 2)).toEqual({ sidebar: [248, 180, 450, 248], split: [564, 300, 828, 564, 376, 752] });
    expect(table(1440, 410, 1)).toEqual({ sidebar: [248, 180, 450, 248], 'Panel 2': [410, 300, 824, 562, 410], 'right pane': [300, 300, 414, 357] });
    expect(table(1920, 410, 2)).toEqual({ sidebar: [320, 180, 450, 320], 'Panel 2': [410, 300, 932, 766, 410], split: [561, 300, 822, 561, 374, 748] });
    expect(table(2560, 410, 1)).toEqual({ sidebar: [320, 180, 450, 320], 'Panel 2': [410, 300, 1852, 1086, 410], 'right pane': [705, 300, 1462, 705, 881] });
  });

  it('a limit does not move while its own divider does', () => {
    for (const window of WINDOWS) for (const panel2 of [null, 410, 900]) for (const panes of [1, 2]) {
      const wanted = { window, sidebar: null as number | null, panel2, panes, sidePane: false };
      const fit = fitWindow(wanted);
      const { sidebarMax, panel2Max } = fitWidths(wanted, fit, true);
      if (fit.sidebar === 'beside') for (let sidebar = defaultSidebarWidth(window); sidebar <= sidebarMax; sidebar += 7) expect(fitWidths({ ...wanted, sidebar }, fit, true)).toMatchObject({ sidebar, sidebarMax });
      if (panel2 !== null) for (let to = 300; to <= panel2Max; to += 7) expect(fitWidths({ ...wanted, panel2: to }, fit, true)).toMatchObject({ panel2: to, panel2Max });
    }
  });

  it('a share of the split stays that share in every window, exactly half and a third', () => {
    const at = fitSplit(0.5, 1129);
    expect([at.share(565), at.share(376), at.share(753), at.share(500)]).toEqual([1 / 2, 1 / 3, 2 / 3, 500 / 1129]);
    expect(fitSplit(at.share(376), 1800).width).toBe(600);
    // One from before that leaves a pane too little is shown at the limit.
    expect(fitSplit(0.2, 1128).width).toBe(300);
    expect(fitSplit(0.8, 1128).width).toBe(828);
    // Two panes in a window that is just wide enough.
    expect(fitSplit(0.5, 600)).toMatchObject({ width: 300, min: 300, max: 300 });
  });
});

describe('a width from an older version', () => {
  it('is shown inside today’s limit and not lost', () => {
    const stored = { sidebar: { collapsed: false, width: 540, widthChosen: true }, right: { view: null, width: 410 } };
    const layout = parseIdeLayout(stored);
    expect(layout.sidebar.width).toBe(540);
    expect(fitWidths({ window: 1920, sidebar: layout.sidebar.width, panel2: null, panes: 1, sidePane: false }, ROOMY, true).sidebar).toBe(450);
    expect(serializeIdeLayout(layout)).toMatchObject({ sidebar: { width: 540, widthChosen: true } });
  });
});

const pointer = (target: EventTarget, type: string, clientX: number) => act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 })); });
const drag = (handle: HTMLElement, from: number, ...to: number[]) => { pointer(handle, 'pointerdown', from); for (const x of to) pointer(window, 'pointermove', x); };
const drop = (type = 'pointerup') => pointer(window, type, 0);
const chat = (sessionId: string) => ({ kind: 'chat' as const, sessionId });

let ide!: IdeLayoutController;
let drawn = 0;
/** The window with two chats beside each other, the first with a right pane. */
function Window({ pane = true }: { pane?: boolean }) {
  ide = useIdeLayout();
  return (
    <LocaleProvider locale="en"><MenuProvider>
      <IdeShell ide={ide} rail={<nav />} sidebar={<div />} rightPanel={<div />} sideTitle="Bots" page={{ render: () => null, place: () => '' }}
        workbench={{ describe: tab => ({ title: tab.id }) as TabDescription, renderTab: tab => (pane && tab.id === 'chat:a' ? <Page /> : <Body />) as ReactNode, renderEmpty: () => null, tabMenu: () => [], stripMenu: () => [], onClose: vi.fn(), onNewTab: vi.fn() }} />
    </MenuProvider></LocaleProvider>
  );
}
function Body() { drawn += 1; return <p>words</p>; }
function Page() {
  const host = useRef<HTMLDivElement>(null);
  const form = useRightPaneForm(host);
  const [open, setOpen] = useState(true);
  return <div className="right-pane-page"><div ref={host} className="right-pane-host"><Body />{open && <RightPane hostRef={host} form={form} widthId="page" title="Thread" testId="thread" onClose={() => setOpen(false)}>answers</RightPane>}</div></div>;
}

/** What each rule of the sheets says about what lies on what in the window, with the numbers in their place. */
const STACKS = (() => {
  const sheets = ['src', '../chat-ui/styles'].flatMap(dir => readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.css')).map(name => readFileSync(`${dir}/${name}`, 'utf8')));
  const plain = sheets.join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
  const layers = Object.fromEntries([...plain.matchAll(/(--layer-\w+): (\d+)/g)].map(([, name, number]) => [name!, number!]));
  return [...plain.replace(/@(?:media|container)[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selector, body]) => {
    const says = body!.split(';').map(part => part.trim()).filter(part => /^(z-index|position|isolation|pointer-events):/.test(part));
    return says.length > 0 ? [{ selector: selector!.trim().replace(/\s+/g, ' '), says: says.join('; ').replace(/var\((--layer-\w+)\)/g, (_, name: string) => layers[name]!) }] : [];
  });
})();
/** Above 0: `a` is painted over `b`. Each box with numbers of its own counts as one, from the page inwards. */
function over(a: Element, b: Element): number {
  const number = (element: Element) => Number.parseInt(getComputedStyle(element).zIndex, 10) || 0;
  const own = (element: Element) => { const css = getComputedStyle(element); return css.isolation === 'isolate' || ['fixed', 'sticky'].includes(css.position) || (['relative', 'absolute'].includes(css.position) && /^-?\d+$/.test(css.zIndex)); };
  const boxes = (element: Element) => { const all = [element]; for (let at = element.parentElement; at; at = at.parentElement) if (own(at)) all.unshift(at); return all; };
  const [first, second] = [boxes(a), boxes(b)];
  const at = first.findIndex((box, i) => box !== second[i]);
  const [x, y] = [first[at]!, second[at]!];
  return number(x) - number(y) || (y.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : -1);
}

describe('one drag for all four', () => {
  const PAGE = 1000;
  const real = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!;
  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get(this: Element) { return this.classList.contains('right-pane-host') ? PAGE : 0; } });
  });
  afterEach(() => {
    drop();
    vi.unstubAllGlobals();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    Object.defineProperty(Element.prototype, 'clientWidth', real);
  });

  const main = room(1440) - 248;
  const panes = () => [...document.querySelectorAll<HTMLElement>('[data-pane-id]')];
  /** Each: how it is opened, its handle, the width on the screen, one stop beside where it starts, its limits, and the way it grows. */
  const DIVIDERS = {
    'the sidebar': { name: 'Resize sidebar', open: () => ide.setSidebarWidth(320), at: () => ide.layout.sidebar.width ?? 248, start: 320, stop: 248, usual: 248, limits: [180, 450], grows: 1, stored: () => ide.layout.sidebar.width },
    'Panel 2': { name: 'Resize panel', open: () => { ide.setRightView('terminal'); ide.setRightWidth(480); }, at: () => ide.layout.right.width, start: 480, stop: 410, usual: 410, limits: [300, room(1440) - 248 - FRAME_GUTTER - 300], grows: -1, stored: () => ide.layout.right.width },
    'the split': { name: 'Resize panes', open: () => { ide.open(chat('a')); ide.open(chat('b')); ide.updateWorkbench(state => ({ ...splitTab(state, 'chat:b'), split: 480 / main })); }, at: () => Math.round(main * Number.parseFloat(panes()[0]!.style.flex)), start: 480, stop: 564, usual: 564, limits: [300, main - 300], grows: 1, stored: () => ide.layout.views[ide.layout.view].split },
    'the right pane': { name: 'Resize panel', open: () => { ide.open(chat('a')); }, at: () => Number.parseInt(document.querySelector<HTMLElement>('.right-pane-host')!.style.getPropertyValue('--right-pane-w'), 10), start: 460, stop: 400, usual: 400, limits: [300, PAGE - 300], grows: -1, stored: () => localStorage.getItem(paneWidthKey('page')) },
  } as const;

  describe.each(Object.entries(DIVIDERS))('%s', (which, divider) => {
    const handle = () => screen.getByRole('separator', { name: divider.name });
    const open = () => { if (which === 'the right pane') localStorage.setItem(paneWidthKey('page'), '460'); render(<Window pane={which === 'the right pane'} />); act(() => { divider.open(); }); };
    /** Where the pointer has to be for this width. */
    const x = (width: number) => 1000 + divider.grows * (width - divider.start);
    const toward = Math.sign(divider.stop - divider.start);

    it('takes hold 16 px before a stop with a tap, holds against a pull of 32, and lets go', () => {
      const align = vi.fn();
      open();
      vi.stubGlobal('gianDesktop', { haptics: { align } });
      expect(divider.at()).toBe(divider.start);
      drag(handle(), 1000, x(divider.stop - toward * 17));
      expect([divider.at(), handle().className.includes('drag'), handle().className.includes('held'), align.mock.calls.length]).toEqual([divider.stop - toward * 17, true, false, 0]);
      pointer(window, 'pointermove', x(divider.stop - toward * 16));
      pointer(window, 'pointermove', x(divider.stop + toward * 32));
      expect([divider.at(), handle().className.includes('held'), align.mock.calls.length]).toEqual([divider.stop, true, 1]);
      pointer(window, 'pointermove', x(divider.stop + toward * 33));
      expect([divider.at(), handle().className.includes('held')]).toEqual([divider.stop + toward * 33, false]);
      expect(document.body).toHaveClass('pane-resizing');
      drop();
      expect([divider.at(), handle().className.includes('drag'), document.body.className]).toEqual([divider.stop + toward * 33, false, '']);
    });

    it('goes back when the drag is cancelled, and a click is no drag', () => {
      open();
      const before = divider.stored();
      drag(handle(), 1000, x(divider.stop + toward * 40), x(divider.stop + toward * 41));
      expect(divider.at()).toBe(divider.stop + toward * 41);
      drop('pointercancel');
      expect([divider.at(), divider.stored(), document.body.className]).toEqual([divider.start, before, '']);
      drag(handle(), 1000, 1002);
      drop();
      expect([divider.at(), divider.stored()]).toEqual([divider.start, before]);
    });

    it('has the same keys and the same double-click', () => {
      open();
      const key = (name: string, shiftKey = false) => { fireEvent.keyDown(handle(), { key: name, shiftKey }); return divider.at(); };
      const [wider, narrower] = divider.grows === 1 ? ['ArrowRight', 'ArrowLeft'] : ['ArrowLeft', 'ArrowRight'];
      expect([key(wider!), key(narrower!), key('Home'), key('End')]).toEqual([divider.start + 16, divider.start, divider.limits[0], divider.limits[1]]);
      fireEvent.doubleClick(handle());
      expect(divider.at()).toBe(divider.usual);
      key('End');
      expect(key('Enter')).toBe(divider.usual);
      // A stop on the way holds a big step.
      act(() => { key('Home'); });
      expect([handle().getAttribute('tabindex'), handle().getAttribute('aria-orientation'), handle().dataset.tip]).toEqual(['0', 'vertical', 'Drag to resize. Double-click to reset.']);
      expect([handle().getAttribute('aria-valuemin'), handle().getAttribute('aria-valuemax')]).toEqual(divider.limits.map(String));
    });

    it('is released where it was pressed, also inside a pane that takes no pointer meanwhile: a double-click is its own', () => {
      const css = document.head.appendChild(document.createElement('style'));
      css.textContent = readFileSync('src/styles/ide-shell.css', 'utf8').split('\n').filter(line => line.startsWith('body.pane-resizing ') && line.includes('pointer-events')).join('\n');
      open();
      const free = (element: Element) => getComputedStyle(element).pointerEvents !== 'none';
      const card = document.querySelector('.pane-card')!;
      const beside = card.appendChild(document.createElement('div'));
      beside.className = 'pane-resize';
      drag(handle(), 1000);
      expect([free(handle()), free(card), free(beside)]).toEqual([true, false, false]);
      drop();
      expect([free(handle()), free(card), free(beside)]).toEqual([true, true, true]);
      beside.remove();
      css.remove();
    });

    it('has its line over all that stands beside it, and under what comes over the page', () => {
      const css = document.head.appendChild(document.createElement('style'));
      // jsdom cannot read `:has()`, and gives no pseudo-element: here the line is an element.
      css.textContent = STACKS.filter(rule => !rule.selector.includes(':has(')).map(rule => `${rule.selector.replaceAll('::after', ' > .the-line')} { ${rule.says} }`).join('\n');
      open();
      const add = (box: Element, className: string, zIndex = '') => { const thing = box.appendChild(document.createElement('div')); thing.className = className; thing.style.zIndex = zIndex; return thing; };
      const [right, card] = [which === 'the right pane', document.querySelector('.pane-card')!];
      const line = add(right ? screen.getByTestId('thread') : handle(), 'the-line');
      expect(getComputedStyle(line).position).toBe('absolute');
      const beside = [...document.querySelectorAll({ 'the right pane': '.right-pane-host > :not(.pane-resize)', 'the sidebar': '.ide-sidebar > :not(.side-sash), .pane-card' }[which] ?? '.pane-card')];
      expect(beside.length).toBeGreaterThan(1);
      for (const box of beside) {
        // The box under a thread, which stays in view, and one with the highest number there may be.
        const dock = add(box, 'cv-thread-dock');
        expect(getComputedStyle(dock).zIndex).toBe('21');
        for (const thing of [dock, add(box, 'cv-thread-dock', '47')]) expect(over(line, thing), `${box.className} ${thing.style.zIndex}`).toBeGreaterThan(0);
      }
      expect(over(add(document.body, 'ui-toast-region'), line)).toBeGreaterThan(0);
      for (const toasts of document.querySelectorAll('.ui-toast-host')) expect(over(toasts, line)).toBeGreaterThan(0);
      if (right) {
        expect(over(add(card, 'drop show'), line)).toBeGreaterThan(0);
        // It takes no click. Nor does its handle from the marks beside a long conversation, which end 2 px before the pane.
        expect(getComputedStyle(line).pointerEvents).toBe('none');
        expect(over(add(beside[0]!, 'transcript-minimap'), handle())).toBeGreaterThan(0);
      }
      css.remove();
    });

    it('stops at its limits, wherever the pointer goes', () => {
      open();
      drag(handle(), 1000, x(5000), x(5001));
      expect(divider.at()).toBe(divider.limits[1]);
      drop();
      expect(divider.at()).toBe(divider.limits[1]);
      // Over its stops in one go it lands on one first; the next move goes on.
      const least = 1000 - divider.grows * (divider.limits[1] - divider.limits[0] + 30);
      drag(handle(), 1000, least, least);
      expect(divider.at()).toBe(divider.limits[0]);
    });
  });

  it('nothing in a page or a list has a number that reaches the lines; what has one comes over the page', () => {
    const high = STACKS.flatMap(({ selector, says }) => { const number = Number(/(?:^|; )z-index: (\d+)/.exec(says)?.[1] ?? 0); return number >= 48 && number < 1000 ? [`${number} ${selector}`] : []; });
    // A new one here: does it have to lie on the line of a divider?
    expect(high.sort()).toEqual(['48 .pane-resize + .right-pane::after', '48 .side-sash', '50 .drop', '60 .ide-topbar', '60 .ref-pop', '80 .runner-pop', '90 .chip-pop']);
  });

  it('the split and the right pane stay open however far they are pushed; the sidebar and Panel 2 close', () => {
    render(<Window />);
    act(() => { DIVIDERS['the split'].open(); ide.setRightView('terminal'); });
    // On the screen at their least while the hand goes on.
    drag(screen.getByTestId('split-resize'), 1000, -4000, -4001);
    const beside = room(1440) - 248 - FRAME_GUTTER - 410;
    expect(Math.round(beside * Number.parseFloat(panes()[0]!.style.flex))).toBe(300);
    drop();
    expect(panes()).toHaveLength(2);
    drag(screen.getByTestId('pane-resize-page'), 1000, 6000, 6001);
    expect(DIVIDERS['the right pane'].at()).toBe(300);
    drop();
    expect(screen.getByTestId('thread')).toBeInTheDocument();
    drag(screen.getByTestId('panel2-resize'), 1000, 6000, 6001);
    drop();
    expect(ide.layout.right.view).toBeNull();
    drag(screen.getByTestId('sidebar-resize'), 1000, -4000, -4001);
    drop();
    expect(ide.layout.sidebar.collapsed).toBe(true);
  });

  it('a drag of the split or the right pane draws nothing again until it is over', () => {
    render(<Window />);
    act(() => { DIVIDERS['the split'].open(); });
    for (const id of ['split-resize', 'pane-resize-page']) {
      pointer(screen.getByTestId(id), 'pointerdown', 1000);
      drawn = 0;
      for (let x = 1000; x > 900; x -= 3) pointer(window, 'pointermove', x);
      expect([id, drawn]).toEqual([id, 0]);
      drop();
    }
  });

  it('what was wider or narrower before is shown at the limit, and a click there does not cut it', () => {
    localStorage.setItem(paneWidthKey('page'), '900');
    render(<Window />);
    act(() => { ide.open(chat('a')); ide.open(chat('b')); ide.updateWorkbench(state => ({ ...splitTab(state, 'chat:b'), split: 0.2 })); });
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(DIVIDERS['the split'].at()).toBe(300);
    expect(DIVIDERS['the right pane'].at()).toBe(700);
    for (const id of ['split-resize', 'pane-resize-page']) { drag(screen.getByTestId(id), 1000); drop(); }
    expect([ide.layout.views[ide.layout.view].split, localStorage.getItem(paneWidthKey('page'))]).toEqual([0.2, '900']);
  });

  it('a right pane on its default follows the page again; made narrow, it stays narrow', () => {
    localStorage.setItem(paneWidthKey('page'), '460');
    render(<Window />);
    act(() => { ide.open(chat('a')); });
    const grip = () => screen.getByTestId('pane-resize-page');
    drag(grip(), 1000, 1050);
    drop();
    expect([grip().getAttribute('aria-valuenow'), localStorage.getItem(paneWidthKey('page'))]).toEqual(['400', null]);
    fireEvent.keyDown(grip(), { key: 'Home' });
    expect(localStorage.getItem(paneWidthKey('page'))).toBe('300');
  });

  it('a pane that closes in the middle of its drag ends that, and keeps the width it had', () => {
    localStorage.setItem(paneWidthKey('page'), '460');
    render(<Window />);
    act(() => { ide.open(chat('a')); });
    drag(screen.getByTestId('pane-resize-page'), 1000, 900);
    expect(document.body).toHaveClass('pane-resizing');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByTestId('thread')).toBeNull();
    expect(document.body).not.toHaveClass('pane-resizing');
    pointer(window, 'pointermove', 700);
    drop();
    expect(localStorage.getItem(paneWidthKey('page'))).toBe('460');
  });
});
