// The window's tabs (v0.8.4): the row, how a new tab is asked for, and what
// keeps a page while its tab shows something else.
import { useEffect, useState } from 'react';
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MenuProvider } from '../src/ui/index.js';
import { Workbench } from '../src/components/shell/Workbench.js';
import type { TabFace } from '../src/components/shell/TabRow.js';
import { BotMemoryTab } from '../src/bots/BotMemoryTab.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { HoldTab, isTabDirty, tabStays } from '../src/workbench/dirty-tabs.js';
import { activateTab, closeTabs, initialWorkbench, moveTabToNewPane, openTab, type Tab, type TabRef, type WorkbenchState } from '../src/workbench/model.js';
import { OPENS, openHow, watchOpenGestures, type OpenHow } from '../src/workbench/open-gesture.js';
import { forgetScroll } from '../src/workbench/scroll-memory.js';
import { frontTab, openTabs } from './front-tab.js';
import { mockFetch } from './setup.js';

const chat = (sessionId: string): TabRef => ({ kind: 'chat', sessionId });
const several = (...ids: string[]) => ids.reduce((state, id) => openTab(state, chat(id)), initialWorkbench());

let update!: (change: (state: WorkbenchState) => WorkbenchState) => void;
let state!: WorkbenchState;
function Window({ initial, page = tab => <p>{tab.id}</p>, face, onNewTab = () => {}, onScreen }: {
  initial: WorkbenchState;
  page?: (tab: Tab) => React.ReactNode;
  face?: (tab: Tab) => Partial<TabFace>;
  onNewTab?: () => void;
  onScreen?: boolean;
}) {
  const [current, setState] = useState(initial);
  state = current;
  update = setState;
  return (
    <Workbench
      state={current}
      update={setState}
      describe={tab => ({ title: tab.id.replace('chat:', 'Chat '), icon: null, ...face?.(tab) })}
      renderTab={page}
      renderEmpty={() => null}
      tabMenu={tab => [{ id: 'menu', label: `Menu of ${tab.id}`, onSelect: () => {} }]}
      stripMenu={() => []}
      onClose={tab => setState(before => closeTabs(before, [tab.id]))}
      onNewTab={onNewTab}
      onScreen={onScreen}
    />
  );
}
const show = (props: React.ComponentProps<typeof Window>) => render(
  <LocaleProvider locale="en"><MenuProvider><Window {...props} /></MenuProvider></LocaleProvider>);
const tab = (id: string) => screen.getByTestId(`tab-chat:${id}`);

describe('the row of tabs', () => {
  it('is always there: with no tab, with one and with several, over each of two panes', () => {
    show({ initial: initialWorkbench() });
    const row = screen.getByTestId('window-tabs');
    // Nothing in it but the +, and no list of tabs for a screen reader.
    expect([within(row).getAllByRole('button').map(button => button.getAttribute('aria-label')), screen.queryByRole('tablist'), screen.queryByRole('tabpanel')]).toEqual([['New tab'], null, null]);
    act(() => update(before => openTab(before, chat('a'))));
    expect(screen.getByTestId('window-tabs')).toBe(row);
    expect([openTabs(), screen.getByRole('tabpanel').id]).toEqual([['chat:a'], tab('a').getAttribute('aria-controls')]);

    act(() => update(before => openTab(before, chat('b'))));
    expect(openTabs()).toEqual(['chat:a', 'chat:b']);
    act(() => update(before => moveTabToNewPane(before, 'chat:b', 'right')));
    expect(screen.getAllByTestId('window-tabs')).toHaveLength(2);
    act(() => update(before => closeTabs(before, ['chat:b'])));
    act(() => update(before => closeTabs(before, ['chat:a'])));
    expect([screen.getByTestId('window-tabs'), openTabs()]).toEqual([row, []]);
  });

  it('has the menu of a tab, and the page under it keeps its own', () => {
    show({ initial: several('a'), page: item => <div className="chat-head">{item.id}</div> });
    fireEvent.contextMenu(screen.getByText('chat:a'));
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.contextMenu(tab('a'));
    expect(screen.getByRole('menuitem', { name: 'Menu of chat:a' })).toBeInTheDocument();
  });

  it('goes with its view: off screen there is only the page that holds unsaved work', () => {
    const page = (item: Tab) => <>{item.id === 'chat:a' && <HoldTab />}<p>{item.id}</p></>;
    const window = (onScreen: boolean) => (
      <LocaleProvider locale="en"><MenuProvider><Window initial={several('b', 'a')} page={page} onScreen={onScreen} /></MenuProvider></LocaleProvider>);
    const view = render(window(true));
    expect(openTabs()).toEqual(['chat:b', 'chat:a']);
    view.rerender(window(false));
    expect(screen.queryByTestId('window-tabs')).toBeNull();
    expect(screen.getByText('chat:a')).not.toBeVisible();
    act(() => update(before => activateTab(before, 'chat:b')));
    expect(screen.queryByText('chat:b')).toBeNull();
  });

  it('names its tabs and their pages for a screen reader', () => {
    show({ initial: several('a', 'b', 'c'), face: item => (item.id === 'chat:b' ? { dot: 'running', badge: 3, badgeLabel: '3 unread' } : {}) });
    expect(screen.getByRole('tablist', { name: 'Open tabs' })).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map(item => [item.getAttribute('aria-selected'), item.tabIndex])).toEqual([['false', -1], ['false', -1], ['true', 0]]);
    expect(tab('a')).toHaveTextContent('Chat a');
    expect(tab('b')).toHaveTextContent('Chat b3');
    expect(within(tab('b')).getByRole('img', { name: 'Running' })).toBeInTheDocument();
    expect(screen.getByRole('tabpanel').id).toBe(tab('c').getAttribute('aria-controls'));
    expect(tab('a')).not.toHaveAttribute('aria-controls');
    expect(within(tab('a')).getByRole('button', { name: 'Close Chat a' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New tab' })).toBeInTheDocument();
  });

  it('works with the keyboard alone: arrows, Home, End, Enter, Space, Delete and the menu keys', async () => {
    const user = userEvent.setup();
    show({ initial: several('a', 'b', 'c') });
    tab('c').focus();
    await user.keyboard('{ArrowRight}');
    expect([document.activeElement, frontTab()]).toEqual([tab('a'), 'chat:c']); // Moving shows nothing yet.
    await user.keyboard('{Enter}');
    expect(frontTab()).toBe('chat:a');
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(tab('b')).toHaveFocus();
    await user.keyboard(' ');
    expect(frontTab()).toBe('chat:b');
    await user.keyboard('{Home}');
    expect(tab('a')).toHaveFocus();
    await user.keyboard('{End}');
    expect(tab('c')).toHaveFocus();
    await user.keyboard('{Shift>}{F10}{/Shift}');
    expect(screen.getByRole('menuitem', { name: 'Menu of chat:c' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    tab('b').focus();
    // The tab with the focus closes, and the one in front gets it.
    await user.keyboard('{Delete}');
    expect(openTabs()).toEqual(['chat:a', 'chat:c']);
    expect(document.querySelector(`[data-tab-id="${frontTab()}"]`)).toHaveFocus();
    // ⌘← belongs to the text or the app, not to the row.
    const left = createEvent.keyDown(tab('a'), { key: 'ArrowLeft', metaKey: true });
    fireEvent(tab('a'), left);
    expect(left.defaultPrevented).toBe(false);
  });

  it('lists every tab when they do not fit', async () => {
    const user = userEvent.setup();
    const wide = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(900);
    const narrow = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
    try {
      show({ initial: several('a', 'b', 'c') });
      await user.click(screen.getByRole('button', { name: 'Show all tabs' }));
      const rows = screen.getAllByRole('menuitemcheckbox');
      expect(rows.map(row => [row.textContent, row.getAttribute('aria-checked')])).toEqual([['Chat a', 'false'], ['Chat b', 'false'], ['Chat c', 'true']]);
      await user.click(rows[0]!);
      expect(frontTab()).toBe('chat:a');
      // Higher than the window it scrolls: to the one in front, and along with the keys.
      act(() => update(before => activateTab(before, 'chat:b')));
      const top = vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockReturnValue(1200);
      const high = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
      const into = vi.fn(function (this: Element) { return this; });
      HTMLElement.prototype.scrollIntoView = into;
      try {
        await user.click(screen.getByRole('button', { name: 'Show all tabs' }));
        expect(screen.getByRole('menu').querySelector('.ui-menu-list')!.scrollTop).toBe(900);
        await user.keyboard('{ArrowDown}');
        expect(into.mock.results.map(result => (result.value as Element).textContent)).toEqual(['Chat a']);
      } finally { top.mockRestore(); high.mockRestore(); delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView; }
    } finally { wide.mockRestore(); narrow.mockRestore(); }
  });

  it('gives each row of that list the icon of its tab, and what the tab says after its title', async () => {
    const user = userEvent.setup();
    const wide = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(900);
    const faces: Record<string, Partial<TabFace>> = {
      'chat:a': { icon: <svg data-testid="icon-a" /> },
      'chat:b': { badge: 120, badgeLabel: '120 unread' },
      'chat:c': { unreadLabel: 'New messages', dot: 'running' },
    };
    try {
      show({ initial: several('a', 'b', 'c'), face: item => faces[item.id]! });
      await user.click(screen.getByRole('button', { name: 'Show all tabs' }));
      const rows = screen.getAllByRole('menuitemcheckbox');
      expect(within(rows[0]!).getByTestId('icon-a').closest('[aria-hidden]')).not.toBeNull();
      expect(rows.map(row => row.querySelector('.ui-count')?.textContent ?? null)).toEqual([null, '99+', null]);
      // The words a screen reader gets with the row, as with the tab itself.
      expect(rows.map(row => row.querySelectorAll('[data-state="unread"]').length)).toEqual([0, 0, 1]);
      expect(screen.getByRole('menuitemcheckbox', { name: 'Chat a' })).toBe(rows[0]);
      expect(screen.getByRole('menuitemcheckbox', { name: /^Chat b 120 unread/ })).toBe(rows[1]);
      expect(screen.getByRole('menuitemcheckbox', { name: /^Chat c New messages Running/ })).toBe(rows[2]);
      expect(rows.map(row => row.querySelector('[data-state="running"]') !== null)).toEqual([false, false, true]);
    } finally { wide.mockRestore(); }
  });

  it('+ and a double click beside the tabs open a new tab', async () => {
    const user = userEvent.setup();
    const onNewTab = vi.fn();
    show({ initial: several('a', 'b'), onNewTab });
    await user.click(screen.getByTestId('tab-new'));
    fireEvent.doubleClick(screen.getByRole('tablist'));
    fireEvent.doubleClick(tab('a'));
    expect(onNewTab).toHaveBeenCalledTimes(2);
  });
});

describe('how something was clicked', () => {
  let stop = () => {};
  beforeEach(() => { stop = watchOpenGestures(window); });
  afterEach(() => stop());
  const BEHIND = { background: true };

  function Rows({ seen }: { seen: OpenHow[] }) {
    return (
      <>
        <a {...OPENS} href="#row" onClick={() => seen.push(openHow())}>Row</a>
        <button type="button" onPointerDown={() => seen.push(openHow())}>Opens on the press</button>
        <button type="button" onClick={() => seen.push(openHow())}>Not a row</button>
      </>
    );
  }

  it('a plain click asks for nothing; ⌘ and the middle button ask for a tab behind, once', async () => {
    const user = userEvent.setup();
    const seen: OpenHow[] = [];
    render(<Rows seen={seen} />);
    const row = screen.getByText('Row');
    await user.click(row);
    await user.keyboard('{Meta>}');
    await user.click(row);
    await user.keyboard('{/Meta}');
    await user.click(row);
    fireEvent(row, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    await user.click(row);
    row.focus();
    await user.keyboard('{Enter}');
    expect(seen).toEqual([{}, BEHIND, {}, BEHIND, {}, {}]);
    expect(openHow()).toEqual({});
  });

  it('also where a list opens on the press; the middle button does nothing on what opens no tab', async () => {
    const seen: OpenHow[] = [];
    render(<Rows seen={seen} />);
    // jsdom has no PointerEvent with a button.
    for (const button of [1, 0]) {
      fireEvent(screen.getByText('Opens on the press'), new MouseEvent('pointerdown', { bubbles: true, button }));
      await new Promise(done => { setTimeout(done); });
    }
    fireEvent(screen.getByText('Not a row'), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(seen).toEqual([BEHIND, {}]);
    // Chromium's autoscroll would start on a middle press.
    expect(fireEvent.mouseDown(screen.getByText('Row'), { button: 1 })).toBe(false);
    expect(fireEvent.mouseDown(screen.getByText('Not a row'), { button: 1 })).toBe(true);
  });

  it('a row dragged to the tabs opens in front where it is dropped, also where there is none', async () => {
    const opened: OpenHow[] = [];
    const list = <button type="button" {...OPENS} onClick={() => { opened.push(openHow()); update(before => openTab(before, chat('new'), openHow())); }}>List row</button>;
    render(<LocaleProvider locale="en"><MenuProvider>{list}<Window initial={several('a')} /></MenuProvider></LocaleProvider>);
    const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' };
    const settled = () => act(() => new Promise(done => { setTimeout(done, 5); }));
    const row = screen.getByTestId('window-tabs');
    const drop = async (from: string) => {
      fireEvent.dragStart(screen.getByText(from), { dataTransfer });
      await settled();
      const over = fireEvent.dragOver(row, { dataTransfer, clientX: 0 });
      fireEvent.drop(row, { dataTransfer, clientX: 0 });
      return over;
    };
    // Something else that is dragged over changes nothing.
    expect(await drop('chat:a')).toBe(true);
    expect(opened).toEqual([]);

    expect(await drop('List row')).toBe(false);
    expect(dataTransfer.dropEffect).toBe('copy');
    expect(opened).toEqual([{ target: { paneId: state.panes[0]!.id }, index: 0 }]);
    expect([openTabs(), frontTab()]).toEqual([['chat:new', 'chat:a'], 'chat:new']);
    act(() => update(() => initialWorkbench()));
    await drop('List row');
    expect([openTabs(), frontTab()]).toEqual([['chat:new'], 'chat:new']);
  });

  it('a drag that ends elsewhere opens nothing, and the row is not waiting for it any more', async () => {
    const onClick = vi.fn();
    render(<LocaleProvider locale="en"><MenuProvider><button type="button" {...OPENS} onClick={onClick}>List row</button><Window initial={several('a')} /></MenuProvider></LocaleProvider>);
    const dataTransfer = { setData: vi.fn() };
    const settled = () => act(() => new Promise(done => { setTimeout(done, 5); }));
    fireEvent.dragStart(screen.getByText('List row'), { dataTransfer });
    await settled();
    fireEvent.dragEnd(screen.getByText('List row'));
    await settled();
    fireEvent.drop(screen.getByTestId('window-tabs'), { dataTransfer, clientX: 0 });
    expect([onClick.mock.calls, openTabs()]).toEqual([[], ['chat:a']]);
  });
});

describe('many tabs', () => {
  const ids = Array.from({ length: 30 }, (_, index) => `s${index}`);

  it('only the page in front is there, whichever tab it is', async () => {
    const user = userEvent.setup();
    const mounts: string[] = [];
    function Page({ id }: { id: string }) {
      useEffect(() => { mounts.push(id); return () => { mounts.push(`-${id}`); }; }, [id]);
      return <p>{id}</p>;
    }
    show({ initial: activateTab(several(...ids), 'chat:s4'), page: item => <Page id={item.id} /> });
    expect(mounts).toEqual(['chat:s4']);
    await user.click(tab('s17'));
    expect(mounts).toEqual(['chat:s4', '-chat:s4', 'chat:s17']);
    expect(document.querySelectorAll('[data-tab-page]')).toHaveLength(1);
  });

  it('the one in front comes into view, also when what is around it changes its width', () => {
    const seen = new Set<Element>();
    let resized!: () => void;
    vi.stubGlobal('ResizeObserver', class { constructor(run: () => void) { resized = run; } observe(element: Element) { seen.add(element); } disconnect() { seen.clear(); } });
    let width = 100;
    const at = vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) { return [...this.parentElement!.children].indexOf(this) * width; });
    const size = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => width);
    const box = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
    const describe = vi.fn(() => ({}));
    try {
      show({ initial: activateTab(several(...ids), 'chat:s20'), face: describe });
      const list = screen.getByRole('tablist');
      expect(list.scrollLeft).toBe(21 * 100 - 400);
      act(() => update(before => activateTab(before, 'chat:s2')));
      expect(list.scrollLeft).toBe(200);
      // A name that grew, or a narrower window.
      expect(seen).toEqual(new Set([list, ...screen.getAllByRole('tab')]));
      width = 180;
      act(() => resized());
      expect(list.scrollLeft).toBe(3 * 180 - 400 > 200 ? 3 * 180 - 400 : 200);
      // A row narrower than one tab shows where its name starts.
      width = 500;
      act(() => resized());
      expect(list.scrollLeft).toBe(2 * 500);
    } finally { at.mockRestore(); size.mockRestore(); box.mockRestore(); vi.unstubAllGlobals(); }
  });
});

describe('nothing typed gets lost', () => {
  it('a form with something in it stays there behind the tab in front, and is as it was when you come back', async () => {
    const user = userEvent.setup();
    const page = (item: Tab) => (item.id === 'chat:a' ? <Form /> : <p>{item.id}</p>);
    function Form() {
      const [text, setText] = useState('');
      return <>{text && <HoldTab />}<input aria-label="Answer" value={text} onChange={event => setText(event.target.value)} /></>;
    }
    show({ initial: several('a'), page });
    act(() => update(before => openTab(before, chat('b'))));
    expect(screen.queryByLabelText('Answer')).toBeNull(); // Nothing in it: only its tab is there.
    act(() => update(before => openTab(before, chat('a'))));

    await user.type(screen.getByLabelText('Answer'), 'half an ans');
    act(() => update(before => openTab(before, chat('b'))));
    expect(screen.getByLabelText('Answer')).not.toBeVisible();
    await user.click(tab('a'));
    expect(screen.getByLabelText('Answer')).toBeVisible();
    expect(screen.getByLabelText('Answer')).toHaveValue('half an ans');
    // Sent or emptied, it lets go again.
    await user.clear(screen.getByLabelText('Answer'));
    expect(tabStays('chat:a')).toBe(false);
  });

  it('unsaved edits go along when their tab moves to the other pane', async () => {
    const user = userEvent.setup();
    mockFetch(async input => new Response(JSON.stringify(String(input).includes('/memory/file')
      ? { path: 'MEMORY.md', content: 'As saved', modifiedAt: 1 } : { dir: '', files: [], bots: [], agents: [] })));
    show({ initial: several('a', 'b'), page: item => (item.id === 'chat:b'
      ? <BotMemoryTab tabId={item.id} botId="ada" path="MEMORY.md" initialMode="source" onOpenFile={() => {}} /> : null) });
    await waitFor(() => expect(screen.getByTestId('bot-memory-text')).toHaveValue('As saved'));
    const editor = screen.getByTestId('bot-memory-text');
    await user.type(editor, ', and more');
    act(() => update(before => moveTabToNewPane(before, 'chat:b', 'right')));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('bot-memory-text')).not.toBe(editor);
    expect(screen.getByTestId('bot-memory-text')).toHaveValue('As saved, and more');
    expect(isTabDirty('chat:b')).toBe(true);
  });
});

describe('the place in a page', () => {
  const page = (item: Tab) => <div className="page" data-testid={`page-${item.id}`} />;
  const sized = () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000);
    const box = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
    return () => { height.mockRestore(); box.mockRestore(); };
  };
  const scrollTo = (id: string, top: number) => {
    const element = screen.getByTestId(`page-${id}`);
    element.scrollTop = top;
    fireEvent.scroll(element);
  };

  it('is there again when the tab shows the page again', () => {
    const restore = sized();
    try {
      show({ initial: several('a'), page });
      scrollTo('chat:a', 640);
      act(() => update(before => openTab(before, chat('b'))));
      expect(screen.getByTestId('page-chat:b').scrollTop).toBe(0);
      act(() => update(before => openTab(before, chat('a'))));
      expect(screen.getByTestId('page-chat:a').scrollTop).toBe(640);
    } finally { restore(); }
  });

  it('of a coding session is kept only above its end, where new messages are followed', () => {
    const restore = sized();
    try {
      show({ initial: several('a'), page: item => <div className="main-scroll" data-testid={`page-${item.id}`} /> });
      scrollTo('chat:a', 1470); // 30 px above the end of 2000 - 500.
      act(() => update(before => openTab(before, chat('b'))));
      act(() => update(before => openTab(before, chat('a'))));
      expect(screen.getByTestId('page-chat:a').scrollTop).toBe(0); // Left to the transcript.
      scrollTo('chat:a', 900);
      act(() => update(before => openTab(before, chat('b'))));
      act(() => update(before => openTab(before, chat('a'))));
      expect(screen.getByTestId('page-chat:a').scrollTop).toBe(900);
    } finally { restore(); }
  });

  it('is forgotten when the page opens at a message, and at the top', () => {
    const restore = sized();
    try {
      show({ initial: several('a'), page });
      scrollTo('chat:a', 640);
      act(() => update(before => openTab(before, chat('b'))));
      scrollTo('chat:b', 300);
      scrollTo('chat:b', 0);
      forgetScroll('chat:a');
      act(() => update(before => openTab(before, chat('a'))));
      expect(screen.getByTestId('page-chat:a').scrollTop).toBe(0);
      act(() => update(before => openTab(before, chat('b'))));
      expect(screen.getByTestId('page-chat:b').scrollTop).toBe(0);
    } finally { restore(); }
  });
});
