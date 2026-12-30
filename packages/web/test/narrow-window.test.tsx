/**
 * v0.8.5: a window too narrow for the sidebar, the main pane and Panel 2 side by
 * side (workbench/fit.ts has the widths). The sidebar opens over the main pane
 * from the rail, Panel 2 takes the main pane's place, and of two panes the one
 * in use shows.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MenuProvider } from '../src/ui/index.js';
import { SideRail } from '../src/components/shell/SideRail.js';
import type { TabDescription } from '../src/components/shell/Workbench.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { IdeShell } from '../src/workbench/IdeShell.js';
import { onScreen, ShowsSession } from '../src/workbench/on-screen.js';
import type { ViewId } from '../src/workbench/views.js';
import { IDE_LAYOUT_STORAGE_KEY, useIdeLayout, type IdeLayoutController } from '../src/workbench/use-ide-layout.js';

const inApp = (node: ReactNode) => <LocaleProvider locale="en"><MenuProvider>{node}</MenuProvider></LocaleProvider>;
const setWidth = (px: number) => Object.defineProperty(window, 'innerWidth', { configurable: true, value: px });
const width = (px: number) => act(() => { setWidth(px); window.dispatchEvent(new Event('resize')); });

let ide!: IdeLayoutController;
const sided = new Set<string>();
const chat = (sessionId: string) => ({ kind: 'chat', sessionId }) as const;

function Window() {
  ide = useIdeLayout(undefined, sessionId => sided.has(sessionId));
  const rail = (item: string) => {
    if (item === 'im' || item === 'bots' || item === 'files') { ide.showView(item as ViewId); return; }
    ide.showPage(item as 'agents'); ide.setSidebarOpen(true);
  };
  return inApp(
    <IdeShell
      ide={ide}
      rail={<SideRail active={ide.layout.view} sidebarOpen={ide.sidebarOpen} onSelect={rail} onToggleSidebar={() => ide.setSidebarOpen(!ide.sidebarOpen)} />}
      sideTitle="Bots"
      sidebar={<nav key={ide.layout.view} className="side-list" data-testid="side-list">
        <input aria-label="Filter" />
        {['a', 'b'].map(id => <button key={id} type="button" aria-current={id === 'a' ? 'page' : undefined} onClick={() => ide.open(chat(id))}>{`Chat ${id}`}</button>)}
      </nav>}
      page={{ render: () => <p>Agents</p>, place: ref => ref.kind }}
      workbench={{
        describe: tab => ({ title: tab.id, icon: null }) as TabDescription,
        renderTab: tab => <><ShowsSession sessionId={tab.id} /><button type="button">{`In ${tab.id}`}</button></>,
        renderEmpty: () => <p>Nothing open</p>,
        tabMenu: () => [], stripMenu: () => [], onClose: vi.fn(), onNewTab: vi.fn(),
      }}
      rightPanel={<button type="button">In Panel 2</button>}
    />,
  );
}

const sidebar = () => screen.queryByTestId('ide-sidebar');
const shell = () => screen.getByTestId('ide-shell');
const rail = (item: string) => screen.getByTestId(`topbar-scope-${item}`);
const stored = () => ide.layout.sidebar;
const shown = () => onScreen().surfaces.map(item => (item.kind === 'session' ? item.sessionId : item.channelId));

beforeEach(() => { localStorage.clear(); sided.clear(); setWidth(1440); });
afterEach(() => { localStorage.removeItem(IDE_LAYOUT_STORAGE_KEY); setWidth(1024); });

describe('the list of the sidebar', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('comes back where it was scrolled to, from another view', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
    render(<Window />);
    const list = () => screen.getByTestId('side-list');
    fireEvent.click(rail('bots'));
    list().scrollTop = 300;
    fireEvent.scroll(list());
    fireEvent.click(rail('im'));
    expect(list().scrollTop).toBe(0);
    fireEvent.click(rail('bots'));
    expect(list().scrollTop).toBe(300);
  });
});

describe('the sidebar in a narrow window', () => {
  it('goes by itself and comes back, and only if it was open: the stored choice stays', () => {
    render(<Window />);
    const before = stored();
    expect(sidebar()).not.toBeNull();
    width(599);
    expect(sidebar()).toBeNull();
    expect(stored()).toBe(before);
    width(610);
    expect(sidebar()).toBeNull();
    width(616);
    expect(sidebar()).not.toBeNull();
    act(() => ide.setSidebarOpen(false));
    width(500);
    width(1440);
    expect(sidebar()).toBeNull();
    expect(stored().collapsed).toBe(true);
  });

  it('opens over the main pane from the rail, takes the focus, and a choice closes it', async () => {
    const user = userEvent.setup();
    width(390);
    render(<Window />);
    act(() => ide.open(chat('a')));
    await user.click(rail('im'));
    expect(shell()).toHaveClass('side-over');
    expect(within(sidebar()!).getByText('Chat a')).toHaveFocus();
    // What is under it neither takes a click nor the focus, and nobody reads it.
    expect(document.querySelector('.wb-host')).toHaveAttribute('inert');
    await user.click(screen.getByText('Chat b'));
    expect(sidebar()).toBeNull();
    expect(document.querySelector('.wb-host')).not.toHaveAttribute('inert');
    expect(document.activeElement).toHaveAttribute('data-tab-page', 'chat:b');
    expect(stored().collapsed).toBe(false);
  });

  it('the one open now closes it too; one opened to wait behind does not', async () => {
    const user = userEvent.setup();
    width(390);
    render(<Window />);
    act(() => ide.open(chat('a')));
    await user.click(rail('bots'));
    act(() => ide.open(chat('b'), {}, { background: true }));
    expect(sidebar()).not.toBeNull();
    await user.click(screen.getByText('Chat a'));
    expect(sidebar()).toBeNull();
  });

  it.each(['Escape in it', 'Escape on the rail', 'Escape from nowhere', 'a click beside it', 'the rail again'])('%s closes it, and the focus is on the rail', async how => {
    const user = userEvent.setup();
    width(390);
    render(<Window />);
    await user.click(rail('bots'));
    expect(sidebar()).not.toBeNull();
    if (how === 'Escape on the rail') rail('bots').focus();
    if (how === 'Escape from nowhere') (document.activeElement as HTMLElement).blur();
    const other = vi.fn();
    window.addEventListener('keydown', other);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', keyCode: 229 });
    expect(sidebar()).not.toBeNull();
    other.mockClear();
    if (how === 'a click beside it') await user.click(screen.getByTestId('sidebar-cover'));
    else if (how === 'the rail again') await user.click(rail('bots'));
    else {
      await user.keyboard('{Escape}');
      // A thread or Panel 2 behind it hears nothing of it, or that it is used.
      expect(other.mock.calls.every(([event]) => (event as KeyboardEvent).defaultPrevented)).toBe(true);
    }
    window.removeEventListener('keydown', other);
    expect(sidebar()).toBeNull();
    expect(rail('bots')).toHaveFocus();
  });

  it('Escape is a menu’s first', async () => {
    const user = userEvent.setup();
    width(390);
    render(<Window />);
    await user.click(rail('bots'));
    const menu = document.body.appendChild(document.createElement('div'));
    menu.setAttribute('role', 'menu');
    (document.activeElement as HTMLElement).blur();
    await user.keyboard('{Escape}');
    expect(sidebar()).not.toBeNull();
    menu.remove();
  });

  it('a page of the rail has its list over it; Back and Forward leave it closed', async () => {
    const user = userEvent.setup();
    width(390);
    render(<Window />);
    await user.click(rail('agents'));
    expect(screen.getByTestId('page-agents')).toBeVisible();
    expect(screen.getByTestId('page-list')).toBeInTheDocument();
    act(() => ide.leavePage());
    expect(sidebar()).toBeNull();
    act(() => ide.showView('files', { quiet: true }));
    expect(sidebar()).toBeNull();
    act(() => ide.showView('files'));
    expect(sidebar()).not.toBeNull();
  });
});

describe('Panel 2 in a narrow window', () => {
  it('the sidebar steps aside for it and comes back when it closes', () => {
    width(990);
    render(<Window />);
    act(() => ide.setRightView('preview'));
    expect(sidebar()).toBeNull();
    expect(stored().collapsed).toBe(false);
    act(() => ide.setRightView(null));
    expect(sidebar()).not.toBeNull();
    // A session with its own side pane needs more room beside Panel 2.
    width(1300);
    act(() => { sided.add('a'); ide.open(chat('a')); ide.setRightView('preview'); });
    expect(sidebar()).toBeNull();
    act(() => ide.open(chat('b')));
    expect(sidebar()).not.toBeNull();
  });

  it('takes the main pane’s place where there is no room for both; what opens there brings that back', () => {
    width(668);
    render(<Window />);
    act(() => { ide.open(chat('a')); ide.setRightView('preview'); });
    expect(shell()).not.toHaveClass('p2-full');
    expect(shown()).toEqual(['chat:a']);
    width(667);
    expect(shell()).toHaveClass('p2-full');
    // Nobody reads what is under it, and it has no button for the whole width.
    expect(shown()).toEqual([]);
    expect(screen.queryByTestId('panel2-fullscreen')).toBeNull();
    act(() => ide.open(chat('b')));
    expect([ide.layout.right.view, shell().classList.contains('p2-full'), shown()]).toEqual([null, false, ['chat:b']]);
    act(() => ide.setRightView('terminal'));
    expect(shell()).toHaveClass('p2-full');
    act(() => ide.open(chat('c'), {}, { background: true }));
    expect(ide.layout.right.view).toBe('terminal');
    // An input method drops a word with it: that is not for Panel 2.
    fireEvent.keyDown(document.body, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(document.body, { key: 'Escape', keyCode: 229 });
    expect(ide.layout.right.view).toBe('terminal');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(ide.layout.right.view).toBeNull();
  });

  it('over it the sidebar opens the same way, and Escape closes only that', async () => {
    const user = userEvent.setup();
    width(390);
    render(<Window />);
    act(() => ide.setRightView('preview'));
    await user.click(rail('bots'));
    expect(sidebar()).not.toBeNull();
    expect(screen.getByTestId('right-panel')).toHaveAttribute('inert');
    await user.keyboard('{Escape}');
    expect([sidebar(), ide.layout.right.view]).toEqual([null, 'preview']);
    await user.click(rail('bots'));
    await user.click(screen.getByText('Chat b'));
    expect([sidebar(), ide.layout.right.view, shown()]).toEqual([null, null, ['chat:b']]);
  });

  it('at its whole width in a wide window, something that opens in the main pane ends that', () => {
    render(<Window />);
    act(() => ide.setRightView('preview'));
    fireEvent.click(screen.getByTestId('panel2-fullscreen'));
    expect(shell()).toHaveClass('p2-full');
    act(() => ide.open(chat('a')));
    expect([shell().classList.contains('p2-full'), ide.layout.right.view]).toEqual([false, 'preview']);
  });

  it('a drag changes the widths and moves nothing else until it is over', () => {
    const pointer = (target: EventTarget, type: string, clientX: number) => act(() => {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 }));
    });
    width(990);
    render(<Window />);
    act(() => ide.setRightView('preview'));
    expect(sidebar()).toBeNull();
    pointer(screen.getByTestId('panel2-resize'), 'pointerdown', 600);
    pointer(window, 'pointermove', 690);
    expect([sidebar(), ide.layout.right.width]).toEqual([null, 320]);
    pointer(window, 'pointerup', 690);
    expect(sidebar()).not.toBeNull();
    // Its widest leaves the main pane 300. (Over half in one go: it lands there first.)
    width(1400);
    pointer(screen.getByTestId('panel2-resize'), 'pointerdown', 1000);
    pointer(window, 'pointermove', -5000);
    pointer(window, 'pointermove', -5001);
    pointer(window, 'pointerup', -5001);
    expect(shell().style.getPropertyValue('--rp-w')).toBe('791px');
    // And the sidebar's, without Panel 2, is its own limit.
    act(() => ide.setRightView(null));
    pointer(screen.getByTestId('sidebar-resize'), 'pointerdown', 0);
    pointer(window, 'pointermove', 5000);
    pointer(window, 'pointerup', 5000);
    expect(shell().style.getPropertyValue('--side-w')).toBe('450px');
    // In a smaller window both give back what they have more than usual.
    act(() => ide.setRightView('preview'));
    width(1100);
    expect([shell().style.getPropertyValue('--side-w'), shell().style.getPropertyValue('--rp-w')]).toEqual(['311px', '410px']);
    expect(ide.layout.sidebar.width).toBe(450);
  });
});

describe('Panel 2 in fullscreen', () => {
  const full = () => fireEvent.click(screen.getByTestId('panel2-fullscreen'));
  const isFull = () => shell().classList.contains('p2-full');

  it.each([['open', false, null], ['open, with a width of its own', false, 333], ['hidden', true, 280]] as const)('takes the sidebar\'s place, and leaves it as it was: %s', (_name, collapsed, px) => {
    render(<Window />);
    act(() => { if (px) ide.setSidebarWidth(px); ide.setSidebarOpen(!collapsed); ide.setRightView('preview'); ide.setRightWidth(500); });
    const before = JSON.stringify(ide.layout);
    const side = shell().getAttribute('style');
    full();
    expect([isFull(), sidebar(), screen.queryByTestId('sidebar-edge')]).toEqual([true, null, null]);
    // Neither while it is there nor after a restart does anything say otherwise.
    expect(JSON.stringify(ide.layout)).toBe(before);
    fireEvent.click(rail('im'));
    expect(sidebar()).not.toBeNull();
    expect(JSON.stringify(ide.layout)).toBe(before);
    fireEvent.click(rail('im'));
    full();
    expect([isFull(), JSON.stringify(ide.layout), shell().getAttribute('style')]).toEqual([false, before, side]);
    expect(sidebar() === null).toBe(collapsed);
  });

  it.each(['the rail', '⌘B'])('%s brings the sidebar over Panel 2, and Escape closes that first', async how => {
    const user = userEvent.setup();
    render(<Window />);
    act(() => { ide.open(chat('a')); ide.setRightView('preview'); });
    full();
    if (how === 'the rail') await user.click(rail('im')); else act(() => ide.setSidebarOpen(!ide.sidebarOpen));
    expect(shell()).toHaveClass('side-over', 'p2-full');
    expect(screen.getByTestId('right-panel')).toHaveAttribute('inert');
    expect(within(sidebar()!).getByText('Chat a')).toHaveFocus();
    expect(screen.queryByTestId('sidebar-resize')).toBeNull();
    await user.keyboard('{Escape}');
    expect([sidebar(), isFull()]).toEqual([null, true]);
    await user.keyboard('{Escape}');
    expect(isFull()).toBe(false);
    expect(sidebar()).not.toBeNull();
  });

  it('Escape closes the sidebar first from a button outside of it, too', () => {
    render(<Window />);
    act(() => ide.setRightView('preview'));
    full();
    act(() => ide.setSidebarOpen(true));
    const button = document.body.appendChild(document.createElement('button'));
    fireEvent.keyDown(button, { key: 'Escape' });
    expect([sidebar(), isFull()]).toEqual([null, true]);
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(isFull()).toBe(false);
    button.remove();
  });

  it('a click beside the sidebar closes only that', async () => {
    const user = userEvent.setup();
    render(<Window />);
    act(() => ide.setRightView('preview'));
    full();
    await user.click(rail('im'));
    await user.click(screen.getByTestId('sidebar-cover'));
    expect([sidebar(), isFull()]).toEqual([null, true]);
  });

  it('another list comes over Panel 2; what is chosen there, and a page of the rail, end fullscreen', async () => {
    const user = userEvent.setup();
    render(<Window />);
    act(() => { ide.setSidebarOpen(false); ide.setRightView('preview'); });
    full();
    await user.click(rail('bots'));
    expect([ide.layout.view, isFull(), ide.layout.sidebar.collapsed]).toEqual(['bots', true, true]);
    await user.click(screen.getByText('Chat b'));
    expect([isFull(), sidebar(), shown(), ide.layout.right.view]).toEqual([false, null, ['chat:b'], 'preview']);
    full();
    // Its list opens beside the page, as without fullscreen.
    await user.click(rail('agents'));
    expect([isFull(), ide.layout.sidebar.collapsed]).toEqual([false, false]);
    expect(sidebar()).not.toBeNull();
  });

  it('closed with the sidebar over it, it starts without the sidebar next time', () => {
    render(<Window />);
    act(() => ide.setRightView('preview'));
    full();
    act(() => ide.setSidebarOpen(true));
    act(() => ide.setRightView(null));
    expect(isFull()).toBe(false);
    act(() => ide.setRightView('preview'));
    full();
    expect(sidebar()).toBeNull();
  });

  it('a window with room for one of them only is not fullscreen: the button says that it leads back', () => {
    width(1440);
    render(<Window />);
    act(() => ide.setRightView('preview'));
    expect(screen.getByTestId('panel2-collapse')).toHaveAccessibleName('Collapse panel');
    width(600);
    expect(isFull()).toBe(true);
    expect(screen.queryByTestId('panel2-fullscreen')).toBeNull();
    expect(screen.getByTestId('panel2-collapse')).toHaveAccessibleName('Close panel, back to the page');
    fireEvent.click(screen.getByTestId('panel2-collapse'));
    expect([isFull(), ide.layout.right.view]).toEqual([false, null]);
  });
});

describe('two panes in a narrow window', () => {
  const panes = () => [...document.querySelectorAll<HTMLElement>('.pane')].filter(pane => !pane.hidden);

  it('the one in use shows, and the list at the end of its row has the tabs of both', async () => {
    const user = userEvent.setup();
    render(<Window />);
    act(() => { ide.open(chat('a')); ide.open(chat('b'), { target: 'other', relativeTo: 'pane-1' }); });
    expect([panes().length, shown().sort()]).toEqual([2, ['chat:a', 'chat:b']]);
    width(663);
    expect([panes().length, shown()]).toEqual([1, ['chat:b']]);
    // It has the whole width: no share of its own, and nothing left of the other's.
    expect(panes()[0]!.style.flex).toBe('');
    expect(readFileSync('src/styles/ide-shell.css', 'utf8')).toMatch(/^\.pane\[hidden\] \{ display: none; \}/m);
    expect(document.querySelector('.sash')).toBeNull();
    await user.click(screen.getByTestId('tabs-all'));
    const items = screen.getAllByRole('menuitemcheckbox').map(item => item.textContent);
    expect(items).toEqual(['chat:b', 'chat:a']);
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'chat:a' }));
    expect([panes().length, shown()]).toEqual([1, ['chat:a']]);
    width(1440);
    expect([panes().length, shown().sort()]).toEqual([2, ['chat:a', 'chat:b']]);
    expect(screen.queryByTestId('tabs-all')).toBeNull();
  });
});
