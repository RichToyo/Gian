/**
 * The one menu (v0.8.5): how it opens, what the keyboard does in it, its
 * submenus and what ends it. The places are test/ui-place.test.ts.
 */
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Copy } from 'lucide-react';
import { Menu, MenuProvider, useAnchoredMenu, useContextMenu, useMenuButton, useRowMenu, type MenuEntry } from '../src/ui/index.js';
import { headsFor, SUBMENU_DELAY, SUBMENU_REACH, tidyEntries } from '../src/ui/Menu.js';
import { chosenItem } from './ui.js';

const picked = vi.fn();
const item = (id: string, more: Partial<Extract<MenuEntry, { onSelect: unknown }>> = {}): MenuEntry => ({ id, label: id, onSelect: () => picked(id), ...more });
const FRUIT: MenuEntry[] = [
  item('Apple'), item('Apricot'), { kind: 'separator', id: 's' }, item('Banana', { disabled: true, tip: 'None left' }), item('Cherry'),
  item('More', { submenu: [item('Date'), item('Elder')] }),
];

function Picker({ entries = FRUIT, ...options }: { entries?: MenuEntry[] } & Parameters<typeof useMenuButton>[1]) {
  const { button, menu } = useMenuButton(() => entries, { label: 'Fruit', ...options });
  return <><button type="button" {...button}>Pick</button>{menu}<button type="button">Elsewhere</button></>;
}
const pick = () => screen.getByRole('button', { name: 'Pick' });
const menu = (name = 'Fruit') => screen.getByRole('menu', { name });
const now = () => chosenItem()?.textContent ?? null;
const key = (name: string, init: object = {}) => fireEvent.keyDown(document.activeElement!, { key: name, ...init });
/** jsdom lays nothing out: says where an element is. */
const put = (element: Element, left: number, top: number, width: number, height: number) => { element.getBoundingClientRect = () => new DOMRect(left, top, width, height); };

beforeEach(() => { picked.mockClear(); });
afterEach(() => { vi.useRealTimers(); });

describe('opening', () => {
  it('with the mouse nothing is chosen yet, with the keyboard the first item is; the button says it is open', async () => {
    const user = userEvent.setup();
    render(<Picker />);
    expect(pick()).toHaveAttribute('aria-haspopup', 'menu');
    expect(pick()).toHaveAttribute('aria-expanded', 'false');
    await user.click(pick());
    expect(menu()).toHaveFocus();
    expect(now()).toBeNull();
    expect(pick()).toHaveAttribute('aria-expanded', 'true');
    // The same button closes it.
    await user.click(pick());
    expect(screen.queryByRole('menu')).toBeNull();
    expect(pick()).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard('{Enter}');
    expect(now()).toBe('Apple');
  });

  it('its button closes it also where the row around keeps the click to itself', () => {
    render(<div role="presentation" onClick={event => event.stopPropagation()}><Picker /></div>);
    fireEvent.click(pick());
    expect(menu()).toBeInTheDocument();
    fireEvent.click(pick());
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('on a choice of one, the keyboard starts at what is chosen now', async () => {
    const user = userEvent.setup();
    render(<Picker entries={[item('Low', { radio: true, checked: false }), item('High', { radio: true, checked: true })]} />);
    pick().focus();
    await user.keyboard('{Enter}');
    expect(now()).toBe('High');
    expect(screen.getAllByRole('menuitemradio').map(row => row.getAttribute('aria-checked'))).toEqual(['false', 'true']);
  });

  it('lies over everything, outside of what clips its button', async () => {
    const { container } = render(<Picker />);
    fireEvent.click(pick());
    expect(menu().parentElement).toBe(document.body);
    expect(container.contains(menu())).toBe(false);
  });

  it('asks for its entries when it draws them, so they follow what changes meanwhile', () => {
    function Counting() {
      const { button, menu: open } = useMenuButton(() => [item('count', { label: `Again (${count})`, keepOpen: true, onSelect: () => setCount(count + 1) })], { label: 'Count' });
      // Worked out after the hook: the entries may use it all the same.
      const [count, setCount] = useState(0);
      return <><button type="button" {...button}>Pick</button>{open}</>;
    }
    render(<Counting />);
    fireEvent.click(pick());
    fireEvent.click(screen.getByRole('menuitem', { name: 'Again (0)' }));
    expect(screen.getByRole('menuitem', { name: 'Again (1)' })).toBeInTheDocument();
  });

  it('draws nothing when there is nothing to choose', () => {
    render(<Picker entries={[]} />);
    fireEvent.click(pick());
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('the keyboard', () => {
  const opened = () => { render(<Picker />); pick().focus(); fireEvent.click(pick()); };

  it('goes over greyed items, around the ends, and to the first and last one', () => {
    opened();
    expect(now()).toBe('Apple');
    key('ArrowDown'); key('ArrowDown');
    expect(now()).toBe('Cherry');
    key('ArrowDown'); key('ArrowDown');
    expect(now()).toBe('Apple');
    key('ArrowUp');
    expect(now()).toBe('More');
    key('Home');
    expect(now()).toBe('Apple');
    key('End');
    expect(now()).toBe('More');
    key('Escape');
    // Opened with the mouse, nothing chosen: ↑ starts at the end.
    fireEvent.click(pick(), { detail: 1 });
    key('ArrowUp');
    expect(now()).toBe('More');
  });

  it('finds an item by its letters: the same one goes on, several spell a word', () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    opened();
    key('a');
    expect(now()).toBe('Apricot');
    key('a');
    expect(now()).toBe('Apple');
    vi.advanceTimersByTime(2_000);
    key('a'); key('p'); key('r');
    expect(now()).toBe('Apricot');
    // A greyed one cannot be reached.
    vi.advanceTimersByTime(2_000);
    key('b');
    expect(now()).toBe('Apricot');
    vi.advanceTimersByTime(2_000);
    key('c');
    expect(now()).toBe('Cherry');
  });

  it('Enter and Space choose it, Esc leaves; the focus goes back to the button', () => {
    opened();
    key('ArrowDown'); key('Enter');
    expect(picked.mock.calls).toEqual([['Apricot']]);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(pick()).toHaveFocus();
    fireEvent.click(pick());
    key(' ');
    expect(picked.mock.calls).toEqual([['Apricot'], ['Apple']]);
    fireEvent.click(pick());
    key('Escape');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(pick()).toHaveFocus();
    expect(picked).toHaveBeenCalledTimes(2);
  });

  it('keeps its keys: what is behind the menu hears none of them', () => {
    const behind = vi.fn();
    window.addEventListener('keydown', behind);
    opened();
    for (const name of ['ArrowDown', 'c', 'Home', ' ']) key(name);
    expect(behind).not.toHaveBeenCalled();
    window.removeEventListener('keydown', behind);
  });

  it('a command\'s own keys work while the menu shows them', () => {
    render(<Picker entries={[item('Reply', { shortcut: 'im.reply' }), item('Edit', { shortcut: 'im.edit' }), item('Copy')]} />);
    fireEvent.click(pick());
    expect(screen.getByRole('menuitem', { name: /Edit/ }).querySelector('kbd')).toHaveTextContent('E');
    key('e');
    expect(picked.mock.calls).toEqual([['Edit']]);
  });

  it('→ and Enter open a submenu on its first item, ← goes back to where it was', () => {
    opened();
    key('End'); key('ArrowRight');
    expect(menu('More')).toHaveFocus();
    expect(now()).toBe('Date');
    key('ArrowLeft');
    expect(screen.queryByRole('menu', { name: 'More' })).toBeNull();
    expect(menu()).toHaveFocus();
    expect(now()).toBe('More');
    key('Enter'); key('ArrowDown'); key('Enter');
    expect(picked.mock.calls).toEqual([['Elder']]);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(pick()).toHaveFocus();
  });
});

describe('a submenu under the mouse', () => {
  const more = () => screen.getByTestId('ctx-More');
  const sub = () => screen.queryByRole('menu', { name: 'More' });
  const opened = () => {
    vi.useFakeTimers();
    render(<Picker />);
    fireEvent.click(pick(), { detail: 1 });
  };
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

  it('opens after a short rest, not on the way past', () => {
    opened();
    fireEvent.pointerMove(more(), { clientX: 10, clientY: 100 });
    wait(SUBMENU_DELAY - 20);
    expect(sub()).toBeNull();
    fireEvent.pointerMove(screen.getByTestId('ctx-Cherry'), { clientX: 10, clientY: 80 });
    wait(SUBMENU_DELAY * 2);
    expect(sub()).toBeNull();
    fireEvent.pointerMove(more(), { clientX: 10, clientY: 100 });
    wait(SUBMENU_DELAY);
    expect(sub()).toBeInTheDocument();
    expect(more()).toHaveAttribute('aria-expanded', 'true');
  });

  it('survives a diagonal move across the item below, and closes when the pointer stays there', () => {
    opened();
    fireEvent.pointerMove(more(), { clientX: 100, clientY: 100 });
    wait(SUBMENU_DELAY);
    put(sub()!, 200, 90, 240, 200);
    // On the way to the submenu's lower part, over another item.
    fireEvent.pointerMove(more(), { clientX: 110, clientY: 102 });
    fireEvent.pointerMove(screen.getByTestId('ctx-Cherry'), { clientX: 130, clientY: 118 });
    wait(SUBMENU_REACH - 50);
    expect(sub()).toBeInTheDocument();
    wait(60);
    expect(sub()).toBeNull();
    expect(now()).toBe('Cherry');
  });

  it('closes at once when the pointer goes elsewhere in the menu', () => {
    opened();
    fireEvent.pointerMove(more(), { clientX: 100, clientY: 100 });
    wait(SUBMENU_DELAY);
    put(sub()!, 200, 90, 240, 200);
    fireEvent.pointerMove(screen.getByTestId('ctx-Cherry'), { clientX: 90, clientY: 70 });
    expect(sub()).toBeNull();
  });

  it('knows a way to it from one past it', () => {
    const box = { left: 200, top: 90, right: 440, bottom: 290 };
    expect(headsFor({ x: 110, y: 102 }, { x: 130, y: 118 }, box)).toBe(true);
    expect(headsFor({ x: 110, y: 102 }, { x: 105, y: 118 }, box)).toBe(false);
    expect(headsFor({ x: 110, y: 102 }, { x: 112, y: 140 }, box)).toBe(false);
    // One that opened to the left.
    expect(headsFor({ x: 500, y: 102 }, { x: 480, y: 110 }, box)).toBe(true);
    expect(headsFor({ x: 500, y: 102 }, { x: 510, y: 110 }, box)).toBe(false);
  });
});

describe('what ends it', () => {
  const opened = () => { render(<Picker />); pick().focus(); fireEvent.click(pick(), { detail: 1 }); };
  it.each([
    ['a press elsewhere', () => fireEvent.pointerDown(screen.getByRole('button', { name: 'Elsewhere' }))],
    ['a right-click elsewhere', () => fireEvent.contextMenu(screen.getByRole('button', { name: 'Elsewhere' }))],
    ['the wheel elsewhere', () => fireEvent.wheel(document.body)],
    ['Tab', () => key('Tab')],
    ['the window getting another size', () => fireEvent(window, new Event('resize'))],
    ['the window losing the focus', () => fireEvent(window, new Event('blur'))],
  ])('%s', (_name, end) => {
    opened();
    end();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(picked).not.toHaveBeenCalled();
  });

  it('scrolling that moves its button does, scrolling elsewhere and in the menu does not', () => {
    render(<div data-testid="pane"><Picker /></div>);
    put(pick(), 10, 100, 60, 28);
    fireEvent.click(pick());
    fireEvent.scroll(screen.getByTestId('pane'));
    expect(menu()).toBeInTheDocument();
    put(pick(), 10, 60, 60, 28);
    fireEvent.scroll(menu().querySelector('.ui-menu-list')!);
    expect(menu()).toBeInTheDocument();
    fireEvent.scroll(screen.getByTestId('pane'));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('a greyed item does nothing and keeps it open, with its reason in the tooltip', async () => {
    opened();
    const greyed = screen.getByRole('menuitem', { name: 'Banana' });
    expect(greyed).toBeDisabled();
    expect(greyed).toHaveAttribute('data-tip', 'None left');
    await userEvent.setup().click(greyed);
    expect(picked).not.toHaveBeenCalled();
    expect(menu()).toBeInTheDocument();
  });

  it('an item that says "Copied" closes it a moment later; one that failed closes it at once', async () => {
    vi.useFakeTimers();
    const copy = vi.fn(async (): Promise<unknown> => undefined);
    render(<Picker entries={[item('copy', { label: 'Copy link', icon: Copy, done: 'Copied', onSelect: copy })]} />);
    fireEvent.click(pick());
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Copy link' })); });
    expect(screen.getByRole('status')).toHaveTextContent('Copied');
    act(() => { vi.advanceTimersByTime(1_300); });
    expect(screen.queryByRole('menu')).toBeNull();
    copy.mockResolvedValue(false);
    fireEvent.click(pick());
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Copy link' })); });
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('what is in it', () => {
  it('has a check on what is on, its keys and quiet words on the right, a heading and a second line', () => {
    render(<Picker entries={[
      { kind: 'header', id: 'h', label: 'Theme' }, item('Dark', { checked: true, hint: 'now', detail: 'For the evening' }), item('Light', { checked: false }), item('Search', { shortcut: 'im.search' }), item('Delete', { danger: true }),
    ]} />);
    fireEvent.click(pick());
    const dark = screen.getByRole('menuitemcheckbox', { name: /Dark/ });
    expect(dark).toHaveAttribute('aria-checked', 'true');
    expect(dark.querySelector('.ui-menu-check')).not.toBeNull();
    expect(dark).toHaveClass('is-two');
    expect(dark).toHaveTextContent('DarkFor the eveningnow');
    expect(screen.getByRole('menuitemcheckbox', { name: 'Light' }).querySelector('.ui-menu-check')).toBeNull();
    expect(screen.getByRole('menuitem', { name: /Search/ }).querySelector('kbd')).toHaveTextContent('⌘F');
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveClass('is-danger');
    expect(menu()).toHaveTextContent('Theme');
  });

  it('has the room for icons only when one item has one, and then every label starts at the same place', () => {
    const { rerender } = render(<Picker entries={[item('a'), item('b')]} />);
    fireEvent.click(pick());
    expect(menu().querySelectorAll('.ui-menu-picture')).toHaveLength(0);
    rerender(<Picker entries={[item('a', { icon: Copy }), item('b')]} />);
    expect(menu().querySelectorAll('.ui-menu-picture')).toHaveLength(2);
  });

  it('has no separator at an end, and never two', () => {
    const line = (id: string): MenuEntry => ({ kind: 'separator', id });
    expect(tidyEntries([line('1'), item('a'), line('2'), line('3'), item('b'), line('4')]).map(entry => entry.id)).toEqual(['a', '2', 'b']);
  });

  it('looks for items as somebody types: Enter takes the first, the foot stays', async () => {
    const user = userEvent.setup();
    render(<Picker filter={{ placeholder: 'Search fruit', empty: 'No fruit' }} entries={[item('Apple'), item('Banana', { words: 'yellow' }), { kind: 'separator', id: 's' }, item('New fruit', { foot: true })]} />);
    await user.click(pick());
    const field = screen.getByRole('textbox', { name: 'Search fruit' });
    expect(field).toHaveFocus();
    await user.type(field, 'yel');
    const names = () => within(screen.getByTestId('context-menu')).getAllByRole('menuitem').map(row => row.textContent);
    expect(names()).toEqual(['Banana', 'New fruit']);
    expect(now()).toBe('Banana');
    await user.clear(field);
    await user.type(field, 'zzz');
    expect(names()).toEqual(['New fruit']);
    expect(screen.getByRole('status')).toHaveTextContent('No fruit');
    await user.clear(field);
    await user.type(field, 'app{Enter}');
    expect(picked.mock.calls).toEqual([['Apple']]);
  });

  it('a value to type keeps its letters', async () => {
    const user = userEvent.setup();
    const typed = vi.fn();
    render(<Picker entries={[item('Apple'), { kind: 'field', id: 'budget', label: 'Budget', field: <input aria-label="Budget" onChange={event => typed(event.target.value)} /> }]} />);
    await user.click(pick());
    await user.click(screen.getByRole('textbox', { name: 'Budget' }));
    await user.keyboard('a {Enter}');
    expect(typed).toHaveBeenLastCalledWith('a ');
    expect(menu()).toBeInTheDocument();
    expect(picked).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('a menu of a row or a message', () => {
  function Rows() {
    const open = useContextMenu();
    const rowMenu = useRowMenu();
    const under = useAnchoredMenu();
    return (
      <>
        <div data-testid="message" onContextMenu={event => open(event, FRUIT, undefined, 'Fruit')}>message<button type="button" aria-haspopup="menu" onClick={event => open(event, FRUIT, undefined, 'Fruit')}>⋯</button></div>
        <button type="button" data-testid="row" {...rowMenu('Fruit', FRUIT)}>row</button>
        <button type="button" onClick={event => under(event, FRUIT, { label: 'Fruit' })}>under</button>
      </>
    );
  }
  const show = () => render(<MenuProvider><Rows /></MenuProvider>);

  it('is at the pointer on a right-click and at the button on a click, and marks what it is about', () => {
    show();
    const message = screen.getByTestId('message');
    fireEvent.contextMenu(message, { clientX: 40, clientY: 50 });
    expect([menu().style.left, menu().style.top]).toEqual(['40px', '50px']);
    expect(message).toHaveClass('ctx-on');
    key('Escape');
    expect(message).not.toHaveClass('ctx-on');
    const button = screen.getByRole('button', { name: '⋯' });
    put(button, 100, 200, 28, 28);
    fireEvent.click(button, { clientX: 110, clientY: 210, detail: 1 });
    // Under the button, so it never lies on it.
    expect([menu().style.left, menu().style.top]).toEqual(['100px', '232px']);
    expect(now()).toBeNull();
    // It says itself that its menu is open; the mark is for what has no button.
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).not.toHaveClass('ctx-on');
    fireEvent.click(button, { detail: 1 });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens from the keyboard with ⇧F10 and the menu key, on its first item', () => {
    show();
    const row = screen.getByTestId('row');
    expect(row).toHaveAttribute('aria-keyshortcuts', 'Shift+F10');
    for (const press of [() => key('F10', { shiftKey: true }), () => key('ContextMenu')]) {
      row.focus();
      press();
      expect(now()).toBe('Apple');
      expect(row).toHaveClass('ctx-on');
      key('Escape');
      expect(row).toHaveFocus();
      expect(row).not.toHaveClass('ctx-on');
    }
  });

  it('there is one at a time, and its own button closes it', () => {
    show();
    const under = screen.getByRole('button', { name: 'under' });
    fireEvent.click(under);
    fireEvent.click(under);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(under);
    fireEvent.contextMenu(screen.getByTestId('message'), { clientX: 1, clientY: 1 });
    expect(screen.getAllByRole('menu')).toHaveLength(1);
  });
});

it('stays while its entries change, and goes when its owner says so', () => {
  const close = vi.fn();
  const { rerender } = render(<Menu anchor={document.body} label="Fruit" entries={[item('a')]} onClose={close} />);
  rerender(<Menu anchor={document.body} label="Fruit" entries={[item('a'), item('b')]} onClose={close} />);
  expect(screen.getAllByRole('menuitem')).toHaveLength(2);
  key('Escape');
  expect(close).toHaveBeenCalledTimes(1);
  rerender(<Menu anchor={null} label="Fruit" entries={[]} onClose={close} />);
  expect(screen.queryByRole('menu')).toBeNull();
});
