// A small window (v0.8.8): the whole app in a window that has only tabs and what belongs to them.
import { act, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { __resetFeedback } from '../src/feedback.js';
import { frontTab, openTabs } from './front-tab.js';
import { resetPage } from './gian-windows.js';
import { bootApp, menuBar, resetApp, type AppOptions } from './window-app.js';

const gian = await vi.hoisted(async () => (await import('./gian-windows.js')).fakeWindows(true, 'w1'));

const KEY = 'gian.window:w1';
const parcel = (ref: object, more: object = {}) => ({ ref, archived: false, kept: {}, visits: { entries: [], index: 0 }, ...more });
const chat = (sessionId: string) => ({ kind: 'chat', sessionId });
const boot = (more: AppOptions = {}) => bootApp({ ready: 'app-shell', desktop: { windows: gian.api }, answer: url => (/^\/api\/sessions\/\w+\/events/.test(url) ? { events: [], hasMore: false, nextCursor: null } : undefined), ...more });
/** The window as it is made: empty, and the tab comes. */
async function withTab(ref: object = chat('alpha'), more: object = {}) {
  const app = await boot();
  expect(await gian.ask('take', parcel(ref, more))).toBeTruthy();
  return app;
}
const stored = () => JSON.parse(localStorage.getItem(KEY) ?? 'null') as { keys: string[] } | null;
const menuOf = async (id: string) => {
  fireEvent.contextMenu(screen.getByTestId(`tab-${id}`));
  await screen.findAllByRole('menuitem');
  return screen.getAllByRole('menuitem').map(item => item.textContent?.replace(/⌘.*$/, ''));
};

beforeEach(() => { localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); gian.asked.length = 0; gian.closes.length = 0; gian.reply = () => true; gian.now(); });
afterEach(async () => { resetApp(); clearScopeMemory(); __resetFeedback(); await resetPage(); });

describe('what it has', () => {
  it('the tab that came, and nothing of the main window', async () => {
    await withTab();
    expect([openTabs(), frontTab()]).toEqual([['chat:alpha'], 'chat:alpha']);
    for (const id of ['topbar-search', 'topbar-scope', 'ide-sidebar', 'tab-new']) expect(screen.queryByTestId(id)).toBeNull();
    expect(gian.reported).toEqual({ tabs: ['chat:alpha'], name: 'Session alpha' });
    // Beside the main window's tabs, which stay as they are.
    expect([stored()?.keys, localStorage.getItem('gian.ide.layout.v1')]).toEqual([['chat:alpha'], null]);
  });

  it('a tab that is there already comes to the front, once', async () => {
    await withTab();
    expect(await gian.ask('take', parcel(chat('beta')))).toBeTruthy();
    expect([openTabs(), frontTab()]).toEqual([['chat:alpha', 'chat:beta'], 'chat:beta']);
    expect(await gian.ask('open', chat('alpha'), {})).toBe(true);
    await waitFor(() => expect([openTabs(), frontTab()]).toEqual([['chat:alpha', 'chat:beta'], 'chat:alpha']));
  });

  it('words that another version\'s window asks, and that it doesn\'t know, are answered with nothing', async () => {
    await withTab();
    expect(await gian.ask('fold', 'alpha')).toBeNull();
    expect(await gian.ask('toString')).toBeNull();
    expect(await gian.ask('view', 'nowhere')).toBe(false);
    expect(await gian.ask('command', 'app.explode')).toBe(false);
  });

  it('its only tab has no window to go to, and no tab a split', async () => {
    const { user } = await withTab();
    expect(await menuOf('chat:alpha')).not.toContain('Open in new window');
    await user.keyboard('{Escape}');
    await gian.ask('take', parcel(chat('beta')));
    const menu = await menuOf('chat:alpha');
    expect(menu).toContain('Open in new window');
    expect(menu.filter(name => /split|reopen/i.test(name ?? ''))).toEqual([]);
    await user.keyboard('{Escape}{Meta>}\\{/Meta}');
    // What would open beside it is a tab, too.
    await menuOf('chat:alpha');
    await user.click(screen.getByRole('menuitem', { name: 'Pin Summary' }));
    await waitFor(() => expect(openTabs()).toHaveLength(3));
    expect(document.querySelectorAll('.pane')).toHaveLength(1);
  });
});

it('its only tab takes the window along when it is dragged, one of two goes alone', async () => {
  vi.stubGlobal('PointerEvent', MouseEvent);
  await withTab();
  const drag = async () => {
    gian.dragged.length = 0;
    fireEvent.pointerDown(screen.getByTestId('tab-chat:alpha'), { button: 0, buttons: 1 });
    fireEvent.pointerMove(window, { clientX: 1200, clientY: 300, buttons: 1 });
    await waitFor(() => expect(gian.dragged[0]).toMatchObject(['start', { ref: chat('alpha') }]));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(gian.dragged.at(-1)).toEqual(['end', false]);
    return (gian.dragged[0]![1] as { whole: boolean }).whole;
  };
  expect(await drag()).toBe(true);
  await gian.ask('take', parcel(chat('beta')));
  expect(await drag()).toBe(false);
  vi.unstubAllGlobals();
});

describe('what belongs into the main window', () => {
  it('a page, however it is opened, and the other views', async () => {
    const { useIdeLayout } = await import('../src/workbench/use-ide-layout.js');
    const { result } = renderHook(() => useIdeLayout());
    const page = { kind: 'automations', scheduleId: 's1', name: 'Nightly' } as const;
    act(() => { result.current.open(page); result.current.showPage('connectors'); result.current.showView('files'); });
    expect(gian.asked).toEqual([['page', page], ['page', 'connectors'], ['view', 'files']].map(([what, value]) => ({ to: 'main', what, args: [value] })));
    expect([result.current.layout.over, result.current.layout.view]).toEqual([[], 'bots']);
  });

  it('New Tab, New Session, Settings and Reopen are asked for there', async () => {
    const { user } = await withTab();
    await user.keyboard('{Meta>}t{/Meta}{Meta>}n{/Meta}{Meta>},{/Meta}{Meta>}{Shift>}t{/Shift}{/Meta}');
    expect(gian.asked.map(({ to, what, args }) => [to, what, ...args])).toEqual([
      ['main', 'command', 'tab.new'], ['main', 'command', 'session.new'], ['main', 'command', 'app.settings'], ['main', 'command', 'tab.reopen'],
    ]);
    expect(openTabs()).toEqual(['chat:alpha']);
  });

  it('the key of the sidebar does nothing, and none of the tools\' asks for the main window', async () => {
    const { user } = await withTab();
    for (const keys of ['1', '2', '3', '4', '5', '6', 'b', 'j']) await user.keyboard(`{Meta>}${keys}{/Meta}`);
    expect([openTabs(), gian.asked, document.querySelectorAll('.pane').length]).toEqual([['chat:alpha'], [], 1]);
  });

  it('a session that another window has is shown there', async () => {
    const { user } = await withTab();
    gian.now({ id: 'main', small: false, tabs: ['chat:beta'] }, { id: 'w1', small: true, tabs: ['chat:alpha'] });
    await user.keyboard('{Meta>}k{/Meta}');
    await user.click(await screen.findByRole('option', { name: /Session beta/ }));
    await waitFor(() => expect(gian.asked.map(({ to, what, args }) => [to, what, args[0]])).toMatchObject([['main', 'session', { sessionId: 'beta' }]]));
    expect(openTabs()).toEqual(['chat:alpha']);
  });

  it('and one that no window has opens here', async () => {
    const { user } = await withTab();
    await user.keyboard('{Meta>}k{/Meta}');
    await user.click(await screen.findByRole('option', { name: /Session beta/ }));
    await waitFor(() => expect([openTabs(), gian.asked]).toEqual([['chat:alpha', 'chat:beta'], []]));
  });
});

describe('its end', () => {
  it('goes with its last tab, and nothing of it is kept', async () => {
    const { user } = await withTab();
    await gian.ask('take', parcel(chat('beta')));
    await user.keyboard('{Meta>}w{/Meta}');
    expect([openTabs(), gian.closes]).toEqual([['chat:alpha'], []]);
    menuBar('close');
    await waitFor(() => expect(gian.closes).toEqual([true, false]));
    expect(stored()).toBeNull();
  });

  it('is out of sight at once, and works on until what it sent has an answer', async () => {
    const { user } = await withTab();
    const { uploadAttachment } = await import('../src/api.js');
    let answer!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    const upload = uploadAttachment('alpha', new Blob(['x']), 'a.txt').catch(() => null);
    await user.keyboard('{Meta>}w{/Meta}');
    await waitFor(() => expect(gian.closes).toEqual([true]));
    await new Promise(resolve => { setTimeout(resolve, 400); });
    expect(gian.closes).toEqual([true]);
    answer(new Response('{}'));
    await upload;
    await waitFor(() => expect(gian.closes).toEqual([true, false]));
  });

  it('closes its tabs when the window is closed', async () => {
    await withTab();
    await gian.ask('take', parcel(chat('beta')));
    expect(await gian.ask('close')).toBe(true);
    await waitFor(() => expect(gian.closes).toEqual([true, false]));
    expect(stored()).toBeNull();
  });

  it('stays while an unsaved file asks, and after Cancel', async () => {
    const { user } = await withTab();
    // Not a file: its editor, once it is there, says itself that nothing is unsaved.
    await gian.ask('take', parcel(chat('beta')));
    const { setTabDirty } = await import('../src/workbench/dirty-tabs.js');
    const { act } = await import('@testing-library/react');
    act(() => setTabDirty('chat:beta', async () => true));
    await gian.ask('close');
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect([openTabs(), gian.closes]).toEqual([['chat:alpha', 'chat:beta'], []]);
  });
});
