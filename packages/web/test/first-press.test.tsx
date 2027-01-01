// The first press on a window that is behind (v0.8.8), in the whole app: what the page
// says of its tabs, what it does with such a press, and what it never does with one.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { __resetFeedback } from '../src/feedback.js';
import { frontTab, openTabs } from './front-tab.js';
import { resetPage } from './gian-windows.js';
import { bootApp, rail, resetApp, searchRow } from './window-app.js';

const gian = await vi.hoisted(async () => (await import('./gian-windows.js')).fakeWindows(false, 'main'));

const event = (id: string, kind: string, data: object) => ({ session_id: 'alpha', turn: 1, call_id: id, event: kind, ts: 1, data });
const SAID = [
  event('u', 'user_message', { text: 'Tidy the seeds' }),
  event('t', 'assistant_text', { text: 'See [the plan](https://example.test/plan) first.' }),
  event('ap', 'approval_requested', { approvalId: 'ap', category: 'command', title: 'Run a command', subject: 'rm -rf build/seeds', risk: 'medium' }),
];

/** Where things are: jsdom has no layout. The row shows 0 to 400, a tab has 150, its x is at its end. */
const ROW = { left: 0, right: 400, top: 0, bottom: 40 };
let away = 0, mirrored = false, over: Element | null = null;
const box = (left: number, right: number, top = 5, bottom = 35) => ({ left, right, top, bottom, x: left, y: top, width: right - left, height: bottom - top, toJSON: () => '' });
const tabs = () => screen.getAllByTestId(/^tab-(?!new)/).filter(one => one.matches('[data-tab-id]'));
function placeOf(one: Element): ReturnType<typeof box> | null {
  if (one.matches('.wtabs, .wtabs-list')) return box(ROW.left, ROW.right, ROW.top, ROW.bottom);
  const tab = one.closest('[data-tab-id]');
  if (!tab || !tab.parentElement?.matches('.wtabs-list')) return null;
  const left = [...tab.parentElement.querySelectorAll(':scope > [data-tab-id]')].indexOf(tab) * 150 - away;
  if (one === tab) return box(left, left + 150);
  return one.matches('button, input') ? (mirrored ? box(left + 5, left + 25) : box(left + 125, left + 145)) : null;
}
const inside = ({ left, right, top, bottom }: ReturnType<typeof box>, x: number, y: number) => x >= left && x < right && y >= top && y < bottom;
function underneath(x: number, y: number): Element | null {
  if (over) return over;
  if (!inside(box(ROW.left, ROW.right, ROW.top, ROW.bottom), x, y)) return document.body;
  const tab = tabs().find(one => inside(placeOf(one)!, x, y));
  return [...tab?.querySelectorAll('button, input') ?? []].find(one => inside(placeOf(one)!, x, y)) ?? tab ?? document.querySelector('.wtabs-list');
}

let inFront = false, measured: { mockRestore(): void };
const turn = (to: boolean) => act(async () => { inFront = to; fireEvent(window, new Event(to ? 'focus' : 'blur')); await Promise.resolve(); });
const settle = (ms = 130) => act(async () => { await new Promise(resolve => { setTimeout(resolve, ms); }); });
const said = () => gian.places.at(-1)?.tabs.map(({ x, width }) => [x, x + width]);
const press = (x: number, y = 20) => gian.ask('press', { x, y });
const move = (x: number, y = 20, buttons = 1) => fireEvent.pointerMove(window, { clientX: x, clientY: y, buttons });
const dragged = () => document.querySelector<HTMLElement>('.drag-src')?.dataset.tabId ?? null;

async function boot() {
  const app = await bootApp({ desktop: { windows: gian.api }, answer: url => (/^\/api\/sessions\/\w+\/events/.test(url) ? { events: url.includes('/alpha/') ? SAID : [], hasMore: false, nextCursor: null } : undefined) });
  for (const id of ['beta', 'alpha']) await app.user.click(await searchRow(app.user, `Session ${id}`));
  await waitFor(() => expect(openTabs()).toEqual(['chat:beta', 'chat:alpha']));
  await settle();
  return app;
}
/** The window is behind, and has said where its tabs are. */
async function behind() { const app = await boot(); await turn(false); await settle(); return app; }

beforeEach(() => {
  vi.stubGlobal('PointerEvent', MouseEvent);
  localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1');
  gian.asked.length = 0; gian.dragged.length = 0; gian.places.length = 0;
  away = 0; mirrored = false; over = null; inFront = true;
  document.hasFocus = () => inFront;
  const empty = box(0, 0, 0, 0);
  measured = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) { return placeOf(this) ?? empty; });
  document.elementFromPoint = underneath;
});
afterEach(async () => {
  vi.unstubAllGlobals(); measured.mockRestore(); delete (document as { elementFromPoint?: unknown }).elementFromPoint;
  resetApp(); clearScopeMemory(); __resetFeedback(); await resetPage();
});

describe('where a tab can be taken', () => {
  it('is said only while the window is behind, with the size of the page, and without the x', async () => {
    await boot();
    expect(gian.places).toEqual([]);
    await turn(false); await settle();
    expect(gian.places).toEqual([{ width: window.innerWidth, height: window.innerHeight, tabs: [{ x: 0, y: 5, width: 125, height: 30 }, { x: 150, y: 5, width: 125, height: 30 }] }]);
    await turn(true); await settle();
    expect(gian.places).toHaveLength(1);
    // What it said then can be another window's of itself by now: it says it again.
    await turn(false); await settle();
    expect(gian.places).toHaveLength(2);
    // Gone again before it was said.
    fireEvent(window, new Event('resize')); await turn(true); await settle();
    await turn(false); await turn(true); await settle();
    expect(gian.places).toHaveLength(2);
  });

  it('leaves out the x on the other side, too', async () => {
    mirrored = true;
    await behind();
    expect(said()).toEqual([[25, 150], [175, 300]]);
  });

  it('ends at the edge of a row that is scrolled, and follows it', async () => {
    await behind();
    away = 60;
    fireEvent.scroll(document.querySelector('.wtabs-list')!);
    await settle();
    expect(said()).toEqual([[0, 65], [90, 215]]);
    away = 140;
    fireEvent.scroll(document.querySelector('.wtabs-list')!);
    await settle();
    // Only its x is left of the first one.
    expect(said()).toEqual([[10, 135]]);
  });

  it('is said again after another size, another tab, and when something lies over the row', async () => {
    const { user } = await behind();
    fireEvent(window, new Event('resize')); await settle();
    expect(gian.places).toHaveLength(1);
    await user.click(within(tabs()[1]!).getByRole('button')); await settle();
    expect([openTabs(), said()]).toEqual([['chat:beta'], [[0, 125]]]);
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    document.body.append(menu); await settle();
    expect(said()).toEqual([]);
    menu.remove(); await settle();
    expect(said()).toEqual([[0, 125]]);
    over = document.body;
    fireEvent(window, new Event('resize')); await settle();
    expect(said()).toEqual([]);
  });

  it('is nowhere while the search or a dialog is open, and while a tab is dragged over the row', async () => {
    const { user } = await behind();
    await user.click(screen.getByTestId('topbar-search')); await settle();
    expect([document.querySelector('.pal-list') !== null, said(), await press(40)]).toEqual([true, [], false]);
    await user.keyboard('{Escape}'); await settle();
    expect(said()).toHaveLength(2);
    expect(await gian.ask('visit', { x: 40, y: 20, width: 80, ref: { kind: 'chat', sessionId: 'gamma' } })).toBeTruthy();
    await screen.findByTestId('tab-slot'); await settle();
    expect([gian.places.at(-1), await press(40)]).toEqual([{ width: 0, height: 0, tabs: [] }, false]);
    await gian.ask('visit', null);
    await waitFor(() => expect(screen.queryByTestId('tab-slot')).toBeNull()); await settle();
    expect(said()).toHaveLength(2);
  });

  it('is the row that shows: another view has its own', async () => {
    const { user } = await behind();
    await rail(user, 'im');
    await user.click(await screen.findByTestId('channel:build')); await settle();
    expect([openTabs(), said()]).toEqual([['conversation:build'], [[0, 125]]]);
    expect(gian.places).toContainEqual({ width: 0, height: 0, tabs: [] });
  });
});

it('a row of tabs alone says it again when only the height of its window is another one', async () => {
  const { Workbench } = await import('../src/components/shell/Workbench.js'), { LocaleProvider } = await import('../src/i18n/index.js'), { MenuProvider } = await import('../src/ui/index.js');
  const { initialWorkbench, openTab } = await import('../src/workbench/model.js');
  const none = () => {}, state = openTab(initialWorkbench(), { kind: 'chat', sessionId: 'a' });
  inFront = false;
  const { unmount } = render(<LocaleProvider locale="en"><MenuProvider><Workbench state={state} update={none} describe={({ id }) => ({ title: id, icon: null })}
    renderTab={() => null} renderEmpty={() => null} tabMenu={() => []} stripMenu={() => []} onClose={none} onNewTab={none} /></MenuProvider></LocaleProvider>);
  await settle();
  const height = window.innerHeight;
  window.innerHeight = height - 100;
  fireEvent(window, new Event('resize')); await settle();
  window.innerHeight = height;
  expect(gian.places.map(place => [place.height, place.tabs.length])).toEqual([[height, 1], [height - 100, 1]]);
  unmount();
  expect(gian.places.at(-1)).toEqual({ width: 0, height: 0, tabs: [] });
});

describe('the press that brought the window to the front', () => {
  it('drags the tab once the pointer moves, though another one is in front', async () => {
    await behind();
    expect([await press(40), dragged(), frontTab()]).toEqual([true, null, 'chat:alpha']);
    move(40); await settle(20);
    move(70); await settle(20);
    expect([dragged(), frontTab()]).toEqual(['chat:beta', 'chat:alpha']);
    // From where it was pressed, not from where the page heard of it.
    move(1200, 300); await settle(60);
    expect(gian.dragged[0]).toMatchObject(['start', { ref: { kind: 'chat', sessionId: 'beta' }, grip: { x: 40, y: 15 } }]);
    fireEvent.pointerUp(window, { clientX: 1200, clientY: 300 }); await settle(60);
    expect([dragged(), openTabs(), frontTab()]).toEqual([null, ['chat:beta', 'chat:alpha'], 'chat:alpha']);
  });

  it('can put it at another place of its row', async () => {
    await behind();
    await press(40);
    move(40); await settle(20);
    move(290); await settle(20);
    fireEvent.pointerUp(window, { clientX: 290, clientY: 20 }); await settle(60);
    expect([openTabs(), gian.asked]).toEqual([['chat:alpha', 'chat:beta'], []]);
  });

  it('does nothing when it was let go again: no other tab, no focus', async () => {
    await behind();
    const focused = document.activeElement;
    await press(40);
    expect(await gian.ask('press', null)).toBe(false);
    move(70); move(200); await settle(20);
    expect([dragged(), frontTab(), document.activeElement, gian.dragged]).toEqual([null, 'chat:alpha', focused, []]);
  });

  it.each([
    ['the button is up by now', () => { move(70, 20, 0); }],
    ['another press came', () => { fireEvent.pointerDown(document.body, { button: 2, buttons: 2 }); }],
    ['it was let go here', () => { fireEvent.pointerUp(window, { clientX: 40, clientY: 20 }); }],
  ])('and no later move drags anything: %s', async (_name, then) => {
    await behind();
    await press(40);
    then();
    move(80); move(200); await settle(20);
    expect([dragged(), gian.dragged]).toEqual([null, []]);
  });

  it('the second click works as ever', async () => {
    const { user } = await behind();
    await press(40); await gian.ask('press', null);
    await turn(true);
    await user.click(screen.getByTestId('tab-chat:beta'));
    await waitFor(() => expect(frontTab()).toBe('chat:beta'));
    fireEvent.pointerDown(screen.getByTestId('tab-chat:beta'), { button: 0, buttons: 1, clientX: 40, clientY: 20 });
    move(80); await settle(20);
    expect(dragged()).toBe('chat:beta');
    fireEvent.pointerUp(window, { clientX: 80, clientY: 20 }); await settle(60);
  });
});

describe('does nothing at all on', () => {
  const costly: Array<[string, () => HTMLElement]> = [
    ['Send', () => screen.getAllByRole('button', { name: 'Send' })[0]!],
    ['Allow', () => within(document.querySelector<HTMLElement>('[data-transcript-interaction-id="ap"]')!).getAllByRole('button', { name: /allow|approve/i })[0]!],
    ['a link', () => screen.getByRole('link', { name: 'the plan' })],
    ['the message box', () => document.querySelector<HTMLElement>('[contenteditable="true"]')!],
    ['the x of a tab', () => within(tabs()[0]!).getByRole('button')],
    ['the +', () => screen.getByTestId('tab-new')],
    ['a row of the sidebar', () => screen.getByTestId('session-row-beta')],
  ];
  it.each(costly)('%s: the desktop app hears no, and no move does anything', async (_name, find) => {
    const { requests } = await behind();
    await waitFor(() => expect(find()).toBeVisible());
    const target = find(), heard = vi.fn(), before = { tabs: openTabs(), front: frontTab(), focus: document.activeElement, calls: requests.filter(({ call }) => !call.startsWith('GET')).length };
    for (const name of ['pointerdown', 'mousedown', 'click', 'focus']) target.addEventListener(name, heard);
    over = target;
    fireEvent(window, new Event('resize')); await settle();
    expect([said(), await press(200, 20)]).toEqual([[], false]);
    move(210); move(400, 300); fireEvent.pointerUp(window, { clientX: 400, clientY: 300 }); await settle(60);
    expect(heard).not.toHaveBeenCalled();
    expect({ tabs: openTabs(), front: frontTab(), focus: document.activeElement, calls: requests.filter(({ call }) => !call.startsWith('GET')).length }).toEqual(before);
    expect([dragged(), gian.dragged]).toEqual([null, []]);
  });
});
