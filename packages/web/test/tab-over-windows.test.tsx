// A tab that is dragged from one window into another (v0.8.8), in the whole app of the
// main window: what it asks the others, and what it does for them.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { __resetFeedback } from '../src/feedback.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { openTabs } from './front-tab.js';
import { resetPage } from './gian-windows.js';
import { bootApp, here, rail, resetApp, searchRow, toastText, type AppOptions, type User } from './window-app.js';

const gian = await vi.hoisted(async () => (await import('./gian-windows.js')).fakeWindows(false, 'main'));

const chat = (sessionId: string) => ({ kind: 'chat', sessionId });
const parcel = (ref: object, more: object = {}) => ({ ref, archived: false, kept: {}, visits: { entries: [], index: 0 }, ...more });
const small = (...tabs: string[]) => ({ id: 'w2', small: true, tabs });
const main = { id: 'main', small: false, tabs: [] };
const AT = { paneId: 'pane-1', index: 1 };
const session = { events: [], hasMore: false, nextCursor: null };
const archive = (url: string) => (/^\/api\/sessions\/\w+\/events/.test(url) ? session : /archived/.test(url) ? ['old', 'older'].map(id => sessionContractFixture({ id, name: `Session ${id}`, workspace_id: 'ws-1', executor: 'claude', archived: 1 })) : undefined);
const boot = (more: AppOptions = {}) => bootApp({ desktop: { windows: gian.api }, answer: url => (/^\/api\/sessions\/\w+\/events/.test(url) ? session : undefined), ...more });
const show = async (user: User, ...ids: string[]) => {
  for (const id of ids) await user.click(await searchRow(user, `Session ${id}`));
  await waitFor(() => expect(openTabs()).toEqual(ids.map(id => `chat:${id}`)));
};
const twoSessions = async (more?: AppOptions) => { const app = await boot(more); await show(app.user, 'beta', 'alpha'); return app; };

/** The hand: a tab, out over the right edge, and let go there. */
const settle = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 60); }); });
const drag = async (id: string) => {
  fireEvent.pointerDown(screen.getByTestId(`tab-${id}`), { button: 0, buttons: 1 });
  fireEvent.pointerMove(window, { clientX: 1200, clientY: 300, buttons: 1 });
  await settle();
};
const letGo = async () => { fireEvent.pointerUp(window, { clientX: 1200, clientY: 300 }); await settle(); };
const said = () => gian.dragged.map(([what, value]) => (what === 'end' ? `end ${String(value)}` : String(what))).filter(what => what !== 'sign');
const asked = () => gian.asked.map(({ to, what, args }) => [to, what, ...args.slice(1).filter(Boolean)]);

beforeEach(() => {
  vi.stubGlobal('PointerEvent', MouseEvent);
  localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1');
  gian.asked.length = 0; gian.dragged.length = 0; gian.reply = () => true; gian.onDrag = { start: () => true, picture: () => true, drop: () => null };
  gian.now(main);
});
afterEach(async () => { vi.unstubAllGlobals(); resetApp(); clearScopeMemory(); __resetFeedback(); await resetPage(); });

describe('a tab dropped outside', () => {
  it('has a window of its own, and nothing of it is left on the screen after that', async () => {
    gian.onDrag.drop = () => ({ to: 'new' });
    let drawn!: (there: unknown) => void;
    gian.reply = () => new Promise(resolve => { drawn = resolve; });
    await twoSessions();
    await drag('chat:alpha');
    expect(gian.dragged[0]).toMatchObject(['start', { whole: false, ref: chat('alpha') }]);
    await letGo();
    expect([asked(), openTabs(), said()]).toEqual([[['new', 'take']], ['chat:beta', 'chat:alpha'], ['start', 'picture', 'drop']]);
    await act(async () => { drawn({ x: 0, y: 0, width: 0 }); await Promise.resolve(); });
    await waitFor(() => expect([openTabs(), said().at(-1), toastText()]).toEqual([['chat:beta'], 'end true', null]));
  });

  it('goes to its place in the row of another window', async () => {
    gian.onDrag.drop = () => ({ to: 'w2', at: AT });
    await twoSessions();
    await drag('chat:alpha'); await letGo();
    expect([asked(), openTabs(), said().at(-1)]).toEqual([[['w2', 'take', AT]], ['chat:beta'], 'end true']);
  });

  it('packs it only when it is dropped: what was typed on the way goes, too', async () => {
    gian.onDrag.drop = () => ({ to: 'new' });
    await twoSessions();
    await drag('chat:alpha');
    expect(gian.asked).toEqual([]);
  });

  it('stays, with a word, when the other window doesn’t take it', async () => {
    gian.onDrag.drop = () => ({ to: 'w2', at: AT });
    gian.reply = () => null;
    await twoSessions();
    await drag('chat:alpha'); await letGo();
    expect([openTabs(), said().at(-1), toastText()]).toEqual([['chat:beta', 'chat:alpha'], 'end false', expect.stringMatching(/other window/)]);
  });

  it('stays, without a word, when it was dropped into nothing', async () => {
    await twoSessions();
    await drag('chat:alpha'); await letGo();
    expect([gian.asked, openTabs(), said().at(-1), toastText()]).toEqual([[], ['chat:beta', 'chat:alpha'], 'end false', null]);
  });

  it('is where it was when the desktop app fails at the drop', async () => {
    gian.onDrag.drop = () => { throw new Error('gone'); };
    await twoSessions();
    await drag('chat:alpha'); await letGo();
    expect([openTabs(), said().at(-1), document.querySelector('.drag-src, .tab-ghost')]).toEqual([['chat:beta', 'chat:alpha'], 'end false', null]);
  });

  it('is where it was when the desktop app says that the drag is over', async () => {
    await twoSessions();
    await drag('chat:alpha');
    expect(document.querySelector('.drag-src')).not.toBeNull();
    expect(await gian.ask('dragLost')).toBe(true);
    await settle();
    expect(document.querySelector('.drag-src, .tab-ghost')).toBeNull();
    await letGo();
    expect([openTabs(), said()]).toEqual([['chat:beta', 'chat:alpha'], ['start', 'picture']]);
  });

  it('does nothing when it was closed on the way', async () => {
    let free!: () => void;
    gian.onDrag.drop = () => new Promise(resolve => { free = () => resolve({ to: 'new' }); }) as never;
    const { user } = await twoSessions();
    await drag('chat:alpha'); await letGo();
    await user.keyboard('{Meta>}w{/Meta}');
    await waitFor(() => expect(openTabs()).toEqual(['chat:beta']));
    await act(async () => { free(); await Promise.resolve(); });
    await waitFor(() => expect([gian.asked, said().at(-1)]).toEqual([[], 'end false']));
  });

  it('the main window shows its empty view after the last one', async () => {
    gian.onDrag.drop = () => ({ to: 'new' });
    const { user } = await boot();
    await show(user, 'beta');
    await drag('chat:beta'); await letGo();
    // It isn't the window that moves: this one has more than its tabs.
    expect(gian.dragged[0]).toMatchObject(['start', { whole: false }]);
    expect(here()).toEqual(['bots', [], null]);
  });
});

describe('what can’t move says so at the drop', () => {
  beforeEach(() => { gian.onDrag.drop = () => ({ to: 'new' }); });
  const stays = async (id: string) => {
    const before = openTabs();
    await drag(id); await letGo();
    expect([gian.asked, openTabs(), said().at(-1), toastText()]).toEqual([[], before, 'end false', expect.stringMatching(/can’t move yet/)]);
  };

  it('something in it that isn’t finished; and it moves once that is done', async () => {
    await twoSessions();
    const { HoldTab, TabIdContext } = await import('../src/workbench/dirty-tabs.js');
    const form = render(<TabIdContext.Provider value="chat:alpha"><HoldTab /></TabIdContext.Provider>);
    await stays('chat:alpha');
    form.unmount();
    await drag('chat:alpha'); await letGo();
    expect([asked(), openTabs()]).toEqual([[['new', 'take']], ['chat:beta']]);
  });

  it('a file that only this page has', async () => {
    const { user } = await boot();
    await show(user, 'beta');
    await gian.ask('open', { kind: 'attachment', key: 'k', name: 'note.txt', url: 'blob:http://localhost/1' }, {});
    await waitFor(() => expect(openTabs()).toContain('attachment:k'));
    await stays('attachment:k');
  });

  it('what somebody reads beside an archived session', async () => {
    await boot({ answer: archive });
    await gian.ask('take', parcel(chat('old'), { archived: true }));
    await waitFor(() => expect(openTabs()).toEqual(['chat:old']));
    const panel = { kind: 'panel', sessionId: 'old', panel: { kind: 'summary', sessionId: 'old' } };
    await gian.ask('open', panel, {});
    await waitFor(() => expect(openTabs()).toHaveLength(2));
    await stays(openTabs().find(id => id !== 'chat:old')!);
    // The session itself can go: it is opened to read there, too.
    await drag('chat:old'); await letGo();
    expect(gian.asked.at(-1)).toMatchObject({ to: 'new', what: 'take', args: [{ ref: chat('old'), archived: true }, undefined] });
  });
});

describe('a tab that comes', () => {
  const beside = () => boot({ sessions: ['alpha', 'beta', 'gamma', 'delta'].map(id => ({ id })) });

  it('to the place where it was dropped, in front', async () => {
    const { user } = await beside();
    await show(user, 'alpha', 'beta');
    expect(await gian.ask('take', parcel(chat('gamma')), AT)).toMatchObject({ width: expect.any(Number) });
    expect(here()).toEqual(['bots', ['chat:alpha', 'chat:gamma', 'chat:beta'], 'chat:gamma']);
    expect(await gian.ask('take', parcel(chat('delta')))).toBeTruthy();
    expect(openTabs()).toEqual(['chat:alpha', 'chat:gamma', 'chat:delta', 'chat:beta']);
  });

  it('an archived session, too, to be read; one that isn’t there is none', async () => {
    const { user } = await boot({ answer: archive });
    await show(user, 'beta', 'alpha');
    expect(await gian.ask('take', parcel(chat('old'), { archived: true }), AT)).toBeTruthy();
    expect(openTabs()).toEqual(['chat:beta', 'chat:old', 'chat:alpha']);
    await rail(user, 'im');
    await waitFor(() => expect(here()[0]).toBe('im'));
    await gian.ask('take', parcel(chat('older'), { archived: true }), { paneId: 'pane-1', index: 0 });
    expect(here()).toEqual(['bots', ['chat:beta', 'chat:old', 'chat:alpha', 'chat:older'], 'chat:older']);
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now += 1_000);
    expect(await gian.ask('take', parcel(chat('nobody'), { archived: true }), AT)).toBe(false);
    clock.mockRestore();
  });

  it('into the gap that the row has made for it: there is only the tab then', async () => {
    const { user } = await beside();
    await show(user, 'alpha', 'beta');
    expect(await gian.ask('visit', { x: 0, y: 0, width: 80, ref: chat('gamma') })).toMatchObject({ paneId: 'pane-1' });
    expect(await screen.findByTestId('tab-slot')).toBeInTheDocument();
    await gian.ask('take', parcel(chat('gamma')), AT);
    expect(screen.queryByTestId('tab-slot')).toBeNull();
  });

  it('to the end of its own view, which is shown', async () => {
    const { user } = await beside();
    await show(user, 'alpha', 'beta');
    await user.click(screen.getByTestId('tab-chat:alpha'));
    await rail(user, 'im');
    await user.click(await screen.findByTestId('channel:build'));
    await waitFor(() => expect(here()).toEqual(['im', ['conversation:build'], 'conversation:build']));
    expect(await gian.ask('take', parcel(chat('gamma')), { paneId: 'pane-1', index: 0 })).toBeTruthy();
    expect(here()).toEqual(['bots', ['chat:alpha', 'chat:beta', 'chat:gamma'], 'chat:gamma']);
  });

  it('is given to a window that asks for it, at the place it says', async () => {
    const { user } = await beside();
    await show(user, 'alpha', 'beta');
    expect(await gian.ask('give', 'chat:alpha', 'w2', AT)).toBe('moved');
    expect(asked()).toEqual([['w2', 'take', AT]]);
    await waitFor(() => expect(openTabs()).toEqual(['chat:beta']));
    expect([await gian.ask('give', 'chat:nobody', 'w2', AT), asked().length]).toEqual(['failed', 1]);
  });
});

describe('a row of a list on the tabs', () => {
  const drop = async (id: string) => {
    const row = await screen.findByTestId(id);
    const dataTransfer = { effectAllowed: '', dropEffect: '', types: [], setData: () => {}, getData: () => '' };
    fireEvent.dragStart(row, { dataTransfer });
    await settle();
    fireEvent.dragOver(screen.getByTestId('window-tabs'), { dataTransfer, clientX: 0 });
    fireEvent.drop(screen.getByTestId('window-tabs'), { dataTransfer, clientX: 0 });
    await settle();
  };

  it('a session that another window has comes here', async () => {
    const { user } = await boot();
    await show(user, 'beta');
    gian.now(main, small('chat:alpha'));
    await drop('session-row-alpha');
    expect(gian.asked).toMatchObject([{ to: 'w2', what: 'give', args: ['chat:alpha', 'main', { paneId: 'pane-1' }], quiet: true }]);
    expect(openTabs()).toEqual(['chat:beta']);
  });

  it('and opens here when that window was closed just then', async () => {
    const { user } = await boot();
    await show(user, 'beta');
    gian.now(main, small('chat:alpha'));
    gian.reply = () => { gian.now(main); return null; };
    await drop('session-row-alpha');
    await waitFor(() => expect(openTabs()).toContain('chat:alpha'));
  });

  it('a channel that another window has comes here, and doesn’t show there', async () => {
    const { user } = await boot();
    await user.click(await screen.findByTestId('channel:build'));
    await waitFor(() => expect(openTabs()).toEqual(['conversation:build']));
    const row = (await screen.findAllByTestId(/^channel:[^:]+$/)).map(one => one.dataset.testid!).find(id => id !== 'channel:build')!;
    gian.now(main, small(row.replace('channel:', 'conversation:')));
    await drop(row);
    expect(gian.asked).toMatchObject([{ to: 'w2', what: 'give', args: [row.replace('channel:', 'conversation:'), 'main', { paneId: 'pane-1', index: 0 }], quiet: true }]);
  });

  it('says why when it stays there', async () => {
    const { user } = await boot();
    await show(user, 'beta');
    gian.now(main, small('chat:alpha'));
    gian.reply = () => 'stays';
    await drop('session-row-alpha');
    expect([openTabs(), toastText()]).toEqual([['chat:beta'], expect.stringMatching(/can’t move yet/)]);
  });

  it('says so when nobody answers there', async () => {
    const { user } = await boot();
    await show(user, 'beta');
    gian.now(main, small('chat:alpha'));
    gian.reply = () => null;
    await drop('session-row-alpha');
    expect([openTabs(), toastText()]).toEqual([['chat:beta'], expect.stringMatching(/other window/)]);
  });
});
