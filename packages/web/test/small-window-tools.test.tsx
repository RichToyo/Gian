// Panel 2 of a small window (v0.8.8): Browser, Terminal and Files. The Browser
// that moves is in browser-elsewhere.test.tsx, what a terminal draws in
// terminal-wire.test.ts.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GianTerminal } from '@gian/shared';
import { fakeLocalFiles } from '../harness/local-files.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { __resetFeedback } from '../src/feedback.js';
import { filesTree } from '../src/files/files-tree.js';
import { onScreen } from '../src/workbench/on-screen.js';
import { frontTab, openTabs } from './front-tab.js';
import { resetPage } from './gian-windows.js';
import { getMockWebSockets } from './setup.js';
import { bootApp, resetApp, tree, workspace, type AppOptions } from './window-app.js';

const gian = await vi.hoisted(async () => (await import('./gian-windows.js')).fakeWindows(true, 'w1'));
vi.mock('../src/components/Terminal.js', () => import('./fake-terminal.js'));
// Monaco does not run in jsdom.
vi.mock('../src/editor/CodeEditor.js', () => ({ CodeEditor: () => null }));

const HOME = '/Users/owner', SHOP = `${HOME}/Work/shop`;
const KEY = 'gian.window:w1';
const chat = (sessionId: string) => ({ kind: 'chat', sessionId });
const parcel = (ref: object, more: object = {}) => ({ ref, archived: false, kept: {}, visits: { entries: [], index: 0 }, ...more });
const shell = (id: string, session: string | null = 'alpha'): GianTerminal => ({ id, name: `shell ${id}`, session, drawing: { said: 7, sizes: [[90, 20, 0]] }, profile: {} });
/** The window had the session in front, and this open. */
const keep = (view: string) => localStorage.setItem(KEY, JSON.stringify({ v: 1, panes: [{ id: 'p1', tabs: [{ ref: chat('alpha'), kept: true }], active: 'chat:alpha' }], focused: 'p1', split: null, keys: ['chat:alpha'], right: { view, width: 410 } }));
const boot = (more: AppOptions = {}) => bootApp({
  ready: 'app-shell', desktop: { windows: gian.api },
  disk: fakeLocalFiles({ Work: { shop: { 'app.ts': '', src: { 'cart.ts': '' } }, other: { 'x.md': '' } } }, HOME),
  workspaces: [{ ...workspace, path: SHOP }], trees: [{ ...tree, path: SHOP }],
  answer: url => (/^\/api\/sessions\/\w+\/events/.test(url) ? { events: [], hasMore: false, nextCursor: null } : undefined), ...more,
});
async function withTab(ref: object = chat('alpha'), more: object = {}, options?: AppOptions) {
  const app = await boot(options);
  expect(await gian.ask('take', parcel(ref, more))).toBeTruthy();
  // A terminal's folder is the session's as soon as the folders are known.
  await waitFor(() => expect(app.requests.map(({ call }) => call.split('?')[0])).toEqual(expect.arrayContaining(['GET /api/working_trees', 'GET /api/workspaces'])));
  await act(() => new Promise(resolve => { setTimeout(resolve, 0); }));
  return app;
}
const button = (mode: string) => screen.getByTestId(`topbar-mode-${mode}`);
const press = (mode: string) => act(async () => { fireEvent.click(button(mode)); });
const shown = () => (screen.getByTestId('right-panel').hidden ? null : screen.getByTestId('right-panel').dataset.mode ?? null);
const strip = () => [...(screen.queryByTestId('sheet-strip-term')?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])].map(tab => `${tab.dataset.tabId}${tab.getAttribute('aria-selected') === 'true' ? '*' : ''}`);
/** What was said to the Host about terminals. */
const said = () => getMockWebSockets().at(-1)!.parsedSent<{ type: string; term_id?: string; cwd?: string }>().filter(({ type }) => type.startsWith('term:')).map(({ type, term_id, cwd }) => [type.slice(5), term_id, ...(cwd ? [cwd] : [])]);
const main = (...terminals: GianTerminal[]) => ({ id: 'main', small: false, tabs: [], terminals });
const me = (...tabs: string[]) => ({ id: 'w1', small: true, tabs });

beforeEach(() => {
  localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); filesTree.resetForTests();
  gian.asked.length = 0; gian.closes.length = 0; gian.reply = () => true; gian.now();
});
afterEach(async () => { resetApp(); clearScopeMemory(); __resetFeedback(); await resetPage(); });

describe('its buttons', () => {
  it('are at the end of the row of tabs: Browser, Terminal and Files; it starts without the panel', async () => {
    await withTab();
    const row = document.querySelector<HTMLElement>('.wtabs')!;
    expect(within(row).getAllByTestId(/^topbar-mode-/).map(one => [one.dataset.testid, one.getAttribute('aria-pressed')]))
      .toEqual([['topbar-mode-browser', 'false'], ['topbar-mode-terminal', 'false'], ['topbar-mode-files', 'false']]);
    expect(shown()).toBeNull();
  });

  it('and the keys open and close a tool, and what is open comes back with the window', async () => {
    const { user, unmount } = await withTab();
    await press('files');
    expect([shown(), button('files').getAttribute('aria-pressed')]).toEqual(['files', 'true']);
    await user.keyboard('{Meta>}6{/Meta}');
    expect([shown(), button('files').getAttribute('aria-pressed')]).toEqual(['terminal', 'false']);
    await user.keyboard('{Meta>}6{/Meta}');
    expect(shown()).toBeNull();
    await user.keyboard('{Meta>}j{/Meta}');
    expect(shown()).toBe('terminal');
    await user.keyboard('{Meta>}1{/Meta}');
    expect(shown()).toBe('files');
    expect(gian.asked).toEqual([]);
    await waitFor(() => expect((JSON.parse(localStorage.getItem(KEY)!) as { right: { view: string } }).right.view).toBe('files'));
    expect(localStorage.getItem('gian.ide.layout.v1')).toBeNull();
    unmount();
    resetApp();
    await boot();
    expect([shown(), openTabs()]).toEqual(['files', ['chat:alpha']]);
  });

  it('a mode that a small window hasn’t got is none', async () => {
    keep('preview');
    await boot();
    expect([shown(), openTabs()]).toEqual([null, ['chat:alpha']]);
  });
});

describe('the panel', () => {
  const setWidth = (px: number) => act(() => { Object.defineProperty(window, 'innerWidth', { configurable: true, value: px }); window.dispatchEvent(new Event('resize')); });
  const wide = window.innerWidth;
  afterEach(() => { setWidth(wide); });
  /** How wide the tab in front makes room for it; null: it lies over the tab. */
  const beside = () => { const shell = screen.getByTestId('ide-shell'); return shell.classList.contains('p2-full') ? null : shell.classList.contains('p2-beside') ? shell.style.getPropertyValue('--rp-w') : '-'; };
  /** What is said to be read, and not notified of. */
  const seen = () => JSON.stringify(onScreen()).includes('alpha');
  const toastsIn = (testId: string) => screen.getByTestId(testId).querySelector('.ui-toast-host') !== null;

  it('stands beside the tab in front, and over it where there is no room for both', async () => {
    const { user } = await withTab();
    expect(beside()).toBe('-');
    setWidth(1000);
    await press('files');
    expect([beside(), toastsIn('right-panel'), seen()]).toEqual(['410px', false, true]);
    setWidth(700);
    expect(beside()).toBe('400px');
    setWidth(480);
    expect([beside(), toastsIn('right-panel'), document.querySelectorAll('.ui-toast-host').length, seen()]).toEqual([null, true, 1, false]);
    await user.keyboard('{Escape}');
    expect([shown(), beside(), toastsIn('right-panel')]).toEqual([null, '-', false]);
    await press('files');
    expect(shown()).toBe('files');
    setWidth(1000);
    expect(beside()).toBe('410px');
  });

  it('is closed with its edge, and comes back with the tool it had', async () => {
    setWidth(1000);
    await withTab();
    await press('files');
    const edge = screen.getByTestId('panel2-resize');
    const pointer = (type: string, clientX: number) => act(() => { edge.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 }), { pointerId: 1, isPrimary: true })); });
    pointer('pointerdown', 590);
    pointer('pointermove', 990);
    await waitFor(() => expect(shown()).toBeNull());
    pointer('pointermove', 590);
    await waitFor(() => expect(shown()).toBe('files'));
    pointer('pointerup', 590);
  });
});

describe('a terminal', () => {
  it('starts here in the folder of the session in front, and the other windows hear of it', async () => {
    await withTab();
    await press('terminal');
    await waitFor(() => expect(gian.terminals).toMatchObject([{ session: 'alpha', profile: { cwd: SHOP } }]));
    const [{ id }] = gian.terminals as [GianTerminal];
    // Two windows that start one in the same moment give it two names.
    expect(id).toMatch(/^tab-term-.*-w1$/);
    expect(strip()).toEqual([`${id}*`]);
    await waitFor(() => expect(said()).toEqual([['spawn', id, SHOP]]));
  });

  // Question 170: the window shows both, as the one that the tab came from.
  it('that comes with the tab a window was made for is on the screen there, as wide as it was: none is started', async () => {
    await withTab(chat('alpha'), { terminals: [shell('t1')], panel: 520 });
    expect([shown(), strip(), button('terminal').getAttribute('aria-pressed')]).toEqual(['terminal', ['t1*'], 'true']);
    await waitFor(() => expect(said()).toEqual([['replay-request', 't1']]));
    expect((JSON.parse(localStorage.getItem(KEY)!) as { right: unknown }).right).toEqual({ view: 'terminal', width: 520 });
    await press('terminal');
    expect(shown()).toBeNull();
    await press('terminal');
    expect([shown(), strip()]).toEqual(['terminal', ['t1*']]);
    expect(said().map(([type]) => type)).not.toContain('spawn');
  });

  it('that comes into a window that was there already is its first one, and the panel stays as it is', async () => {
    await withTab(chat('beta'));
    expect(await gian.ask('take', parcel(chat('alpha'), { terminals: [shell('t1')], panel: 520 }))).toBeTruthy();
    expect([shown(), strip(), openTabs()]).toEqual([null, ['t1*'], ['chat:beta', 'chat:alpha']]);
    await press('files');
    expect(await gian.ask('take', parcel({ kind: 'conversation', source: 'local', conversationId: 'build' }, { terminals: [shell('t2')] }))).toBeTruthy();
    expect([shown(), strip()]).toEqual(['files', ['t1', 't2*']]);
  });

  it('goes along with its session’s tab if it is on the screen, and the shell hears nothing', async () => {
    const { user } = await withTab(chat('alpha'), { terminals: [shell('t1'), shell('t2'), shell('t3', 'beta')] });
    await gian.ask('take', parcel(chat('beta')));
    gian.now(main(), me('chat:alpha', 'chat:beta'), { id: 'w2', small: true, tabs: [] });
    Object.defineProperty(screen.getByTestId('right-panel').querySelector('.pane-card')!, 'clientWidth', { value: 420 });
    const move = async () => {
      fireEvent.contextMenu(screen.getByTestId('tab-chat:alpha'));
      await user.click(await screen.findByRole('menuitem', { name: 'Open in new window' }));
    };
    // The other window didn't come: nothing has changed.
    gian.reply = () => null;
    await move();
    await waitFor(() => expect(gian.asked).toHaveLength(1));
    // The new window is so much wider that both have the room they had, and the line between them its own.
    expect([gian.asked[0]!.args[0], gian.asked[0]!.size]).toMatchObject([{ terminals: [shell('t1')], panel: 421 }, { width: 421 }]);
    await waitFor(() => expect(document.querySelector('.ui-toast')).not.toBeNull());
    expect(strip()).toEqual(['t1*', 't2', 't3']);
    gian.reply = () => true;
    await move();
    await waitFor(() => expect(strip()).toEqual(['t2*', 't3']));
    expect(openTabs()).toEqual(['chat:beta']);
    expect(said().map(([type]) => type)).not.toContain('close');
  });

  it('stays when the panel shows something else, or it is another session’s', async () => {
    const { user } = await withTab(chat('alpha'), { terminals: [shell('t1', 'beta')] });
    await gian.ask('take', parcel(chat('beta')));
    const goes = async (id: string) => {
      gian.asked.length = 0;
      gian.reply = () => null;
      fireEvent.contextMenu(screen.getByTestId(`tab-${id}`));
      await user.click(await screen.findByRole('menuitem', { name: 'Open in new window' }));
      await waitFor(() => expect(gian.asked).toHaveLength(1));
      const { terminals, panel } = gian.asked[0]!.args[0] as { terminals?: unknown; panel?: unknown };
      return [terminals, panel];
    };
    await press('terminal');
    expect([shown(), await goes('chat:beta')]).toEqual([null, [undefined, undefined]]);
    await press('terminal');
    expect([shown(), await goes('chat:alpha')]).toEqual(['terminal', [undefined, undefined]]);
  });

  it('of this session in another window comes when Terminal is opened here, before a new one is started', async () => {
    await withTab();
    gian.now(main(shell('t1'), shell('t2', 'beta')), me('chat:alpha'));
    gian.reply = (_to, what) => (what === 'giveTerminals' ? gian.ask('terminals', [shell('t1')], true) : true);
    fireEvent.click(button('terminal'));
    await waitFor(() => expect([shown(), strip()]).toEqual(['terminal', ['t1*']]));
    expect(gian.asked).toEqual([{ to: 'main', what: 'giveTerminals', args: ['alpha', 'w1'], quiet: true }]);
    expect(said().map(([type]) => type)).not.toContain('spawn');
  });

  it('that didn’t come: a new one is started', async () => {
    await withTab();
    gian.now(main(shell('t1')), me('chat:alpha'));
    gian.reply = () => null;
    await press('terminal');
    await waitFor(() => expect(strip()).toHaveLength(1));
    expect([shown(), strip()[0] === 't1*']).toEqual(['terminal', false]);
  });

  it('of a session is given to the window that asks for it, and stays if that one is gone', async () => {
    await withTab(chat('alpha'), { terminals: [shell('t1', 'beta'), shell('t2')] });
    gian.reply = () => null;
    expect(await gian.ask('giveTerminals', 'beta', 'main')).toBe(false);
    expect(strip()).toEqual(['t1*', 't2']);
    gian.reply = () => true;
    expect(await gian.ask('giveTerminals', 'beta', 'main')).toBe(true);
    expect(gian.asked.at(-1)).toEqual({ to: 'main', what: 'terminals', args: [[shell('t1', 'beta')], true], quiet: true });
    expect(strip()).toEqual(['t2*']);
  });

  it('that starts with the window begins in the folder of its session, as soon as that is known', async () => {
    keep('terminal');
    await boot();
    expect(shown()).toBe('terminal');
    await waitFor(() => expect(said()).toHaveLength(1));
    expect(said()[0]).toEqual(['spawn', expect.any(String), SHOP]);
  });

  it('is in front if it comes with its session, and not if a window left it behind', async () => {
    await withTab(chat('alpha'), { terminals: [shell('t1')] });
    await gian.ask('terminals', [shell('t2')], false);
    expect(strip()).toEqual(['t1*', 't2']);
    await gian.ask('terminals', [shell('t3')], true);
    expect(strip()).toEqual(['t1', 't2', 't3*']);
  });

  it('that a window left behind is there, and opens nothing', async () => {
    await withTab();
    expect(await gian.ask('terminals', [shell('t1')], false)).toBe(true);
    expect(await gian.ask('terminals', [shell('t2'), shell('t1')], false)).toBe(true);
    expect([shown(), strip()]).toEqual([null, ['t1*', 't2']]);
    expect(await gian.ask('terminals', 'nonsense', false)).toBe(false);
  });

  it('goes as the window closes: the desktop app is told how much it has said by then, and the page that still works on has none', async () => {
    let told: GianTerminal[] = [];
    const close = vi.spyOn(gian.api, 'close').mockImplementationOnce(() => { told = gian.terminals; });
    const { user } = await withTab(chat('alpha'), { terminals: [shell('t1')] });
    act(() => { getMockWebSockets().at(-1)!.fakeMessage({ type: 'term:replay', term_id: 't1', chunks: [btoa('0123456789')], alive: true, code: null, signal: null } as never); });
    await user.keyboard('{Meta>}w{/Meta}');
    await waitFor(() => expect(close.mock.calls).toEqual([[true]]));
    expect(told).toEqual([{ ...shell('t1'), drawing: { said: 10, sizes: [[90, 20, 0]] }, front: true }]);
    expect([screen.queryByTestId('terminal'), strip(), gian.closes]).toEqual([null, [], []]);
    expect(said().map(([type]) => type)).not.toContain('close');
    await waitFor(() => expect(gian.closes).toEqual([false]));
  });
});

describe('Files', () => {
  const row = (name: string) => within(screen.getByTestId('panel2-files')).findByRole('treeitem', { name });

  it('begins in the folder of the session in front; a file is a tab of this window', async () => {
    const { user } = await withTab();
    await press('files');
    await user.click(await row('app.ts'));
    await waitFor(() => expect(frontTab()).toBe('file:ws:ws-1:app.ts'));
    expect([openTabs(), gian.asked, shown()]).toEqual([['chat:alpha', 'file:ws:ws-1:app.ts'], [], 'files']);
    expect([filesTree.top(), localStorage.getItem('gian.files.tree.v1')]).toEqual([SHOP, null]);
  });

  it('and later it is where somebody left it', async () => {
    await withTab();
    await press('files');
    await row('app.ts');
    act(() => { filesTree.setRoot(`${HOME}/Work/other`); });
    await press('files');
    await press('files');
    await row('x.md');
    expect(filesTree.top()).toBe(`${HOME}/Work/other`);
  });

  it('shows the file whose tab says "Show in Files", here', async () => {
    const { user } = await withTab({ kind: 'file', path: 'src/cart.ts', workingTreeId: 'ws:ws-1' });
    fireEvent.contextMenu(document.querySelector('[data-testid="window-tabs"] [data-tab-id]')!);
    await user.click(await screen.findByRole('menuitem', { name: 'Show in Files' }));
    expect(await row('cart.ts')).toHaveAttribute('aria-selected', 'true');
    expect([shown(), filesTree.top(), gian.asked]).toEqual(['files', SHOP, []]);
  });

  it('that one, not the one in front, whose row is marked otherwise', async () => {
    const { user } = await withTab({ kind: 'file', path: 'src/cart.ts', workingTreeId: 'ws:ws-1' });
    await press('files');
    expect(await row('cart.ts')).toHaveAttribute('aria-selected', 'true');
    await gian.ask('take', parcel({ kind: 'file', path: 'app.ts', workingTreeId: 'ws:ws-1' }));
    await waitFor(async () => expect(await row('app.ts')).toHaveAttribute('aria-selected', 'true'));
    fireEvent.contextMenu(document.querySelector('[data-testid="window-tabs"] [data-tab-id$="cart.ts"]')!);
    await user.click(await screen.findByRole('menuitem', { name: 'Show in Files' }));
    await waitFor(async () => expect(await row('cart.ts')).toHaveAttribute('aria-selected', 'true'));
  });

  it('starts where the main window’s is, if nothing in front has a folder', async () => {
    localStorage.setItem('gian.files.tree.v1', JSON.stringify({ root: `${HOME}/Work/other` }));
    filesTree.resetForTests();
    await withTab({ kind: 'conversation', source: 'local', conversationId: 'build' });
    await press('files');
    await row('x.md');
    expect(filesTree.top()).toBe(`${HOME}/Work/other`);
  });
});
