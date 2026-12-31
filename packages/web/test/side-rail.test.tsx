// The slim rail (v0.8.4): seven places and you, one click in every
// state, the sidebar's switch, its signals, its keys, and the room it takes.
import { readFileSync } from 'node:fs';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useRef, type ComponentProps, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@gian/shared';
import type { TabDescription } from '../src/components/shell/Workbench.js';
import { SIDEBAR_ID, SideRail, type RailItem } from '../src/components/shell/SideRail.js';
import { MenuProvider } from '../src/ui/index.js';
import { useAppShortcuts } from '../src/controllers/use-app-shortcuts.js';
import { useImNews, type HostConversationsRuntime } from '../src/conversations/HostConversations.js';
import { useOnScreen } from '../src/workbench/on-screen.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { setKeymapPreferences } from '../src/shortcut-prefs.js';
import { FRAME_GUTTER, PANEL1_MIN_WIDTH, RAIL_WIDTH } from '../src/workbench/frame.js';
import { ROOMY, fitWidths } from '../src/workbench/fit.js';
import { IdeShell } from '../src/workbench/IdeShell.js';
import { IDE_LAYOUT_STORAGE_KEY, parseIdeLayout, useIdeLayout } from '../src/workbench/use-ide-layout.js';
import { pageOf } from '../src/workbench/views.js';
import { tipOf } from './ui.js';

const inApp = (node: ReactNode) => <LocaleProvider locale="en"><MenuProvider>{node}</MenuProvider></LocaleProvider>;
const rail = (props: Partial<ComponentProps<typeof SideRail>> = {}) => inApp(<SideRail active="im" sidebarOpen onSelect={vi.fn()} onToggleSidebar={vi.fn()} {...props} />);

beforeEach(() => localStorage.clear());
afterEach(() => act(() => setKeymapPreferences(undefined)));

describe('the rail', () => {
  const items = () => screen.getAllByRole('button');

  const IDS = ['im', 'bots', 'agents', 'automations', 'connectors', 'files', 'settings'] as const;

  it('is one stack, then what the app says about itself, then you: Tab follows what you see', async () => {
    const user = userEvent.setup();
    render(rail({ foot: <button type="button">Update</button>, avatar: <button type="button">Avatar</button> }));
    const nav = screen.getByRole('navigation', { name: 'View' });
    expect(items().map(item => item.textContent)).toEqual(['IM', 'Bots', 'Agents', 'Automate', 'Connect', 'Files', 'Settings', 'Update', 'Avatar']);
    expect(nav.lastElementChild).toHaveTextContent('Avatar');
    // Only the stack scrolls in a low window.
    expect([...nav.querySelector('.rail-items')!.children]).toEqual(items().slice(0, 7));
    for (const item of items()) { await user.tab(); expect(item).toHaveFocus(); }
  });

  it('has the whole word for the two short labels, in the name and the tooltip', () => {
    const { rerender } = render(rail());
    const said = () => ['automations', 'connectors'].map(id => screen.getByTestId(`topbar-scope-${id}`)).map(item => [item.textContent, item.getAttribute('aria-label'), tipOf(item)]);
    expect(said()).toEqual([['Automate', 'Automations', 'Automations'], ['Connect', 'Connectors', 'Connectors']]);
    rerender(rail({ active: 'automations' }));
    expect(said()[0]).toEqual(['Automate', 'Automations', 'Automations: Hide sidebar  ⌘B']);
  });

  it.each(IDS)('%s: a click on it while it is active asks for the sidebar, on another item for that item', async active => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onToggleSidebar = vi.fn();
    render(rail({ active, onSelect, onToggleSidebar }));
    for (const id of IDS) await user.click(screen.getByTestId(`topbar-scope-${id}`));
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls.map(([id]) => id)).toEqual(IDS.filter(id => id !== active));
  });

  it('says where you are and what a click does, by name, state and tooltip', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const { rerender } = render(rail({ onSelect }));
    const [im, bots, files, settings] = [0, 1, 5, 6].map(at => items()[at]!) as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];
    const state = (name: string) => items().map(item => item.getAttribute(name));
    const only = (at: number, value: string, rest: string | null) => IDS.map((_, index) => (index === at ? value : rest));
    expect(state('aria-current')).toEqual(only(0, 'page', null));
    expect(state('aria-expanded')).toEqual(only(0, 'true', 'false'));
    expect(state('aria-controls')).toEqual(Array(7).fill(SIDEBAR_ID));
    expect([im, bots, files, settings].map(tipOf)).toEqual(['Hide sidebar  ⌘B', 'Bots & Sessions  ⌘⌥2', 'Files  ⌘1', 'Settings  ⌘,']);
    bots.focus();
    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenLastCalledWith('bots');
    rerender(rail({ active: 'bots', sidebarOpen: false }));
    expect(state('aria-current')).toEqual(only(1, 'page', null));
    expect(state('aria-expanded')).toEqual(Array(7).fill('false'));
    expect(state('aria-controls')).toEqual(Array(7).fill(null));
    expect([im, bots].map(tipOf)).toEqual(['IM: threads, channels and DMs  ⌘⌥1', 'Show sidebar  ⌘B']);
  });

  it('shows the keys as they are set', () => {
    setKeymapPreferences({ preset: 'default', bindings: { 'layout.toggleSidebar': 'mod+shift+s' } });
    render(rail());
    expect(tipOf(screen.getByRole('button', { name: 'IM' }))).toBe('Hide sidebar  ⌘⇧S');
  });

  it('says what waits: a dot for unread IM, the count that needs you on Bots', () => {
    const { rerender } = render(rail());
    expect(screen.queryByTestId('rail-im-unread')).toBeNull();
    expect(screen.queryByTestId('topbar-bots-badge')).toBeNull();
    rerender(rail({ imUnread: true, botsBadge: 2 }));
    expect(screen.getByRole('button', { name: 'Unread messages IM' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '2 need you Bots' })).toHaveTextContent('2');
    rerender(rail({ botsBadge: 140 }));
    expect(screen.getByTestId('topbar-bots-badge')).toHaveTextContent('99+');
  });
});

describe('the rail in the window', () => {
  function Shell({ settings = false }: { settings?: boolean }) {
    const ide = useIdeLayout();
    useEffect(() => { if (settings) ide.showPage('settings'); }, [settings, ide.showPage]);
    return (
      <IdeShell
        ide={ide}
        rail={(
          <SideRail
            active={pageOf(ide.layout) ? 'settings' : ide.layout.view}
            sidebarOpen={ide.sidebarOpen}
            onSelect={(item: RailItem) => (item === 'settings' ? ide.showPage(item) : ide.showView(item))}
            onToggleSidebar={() => ide.setSidebarOpen(!ide.sidebarOpen)}
          />
        )}
        sidebar={<button type="button" data-testid="to-history" onClick={() => ide.showView('files', 'history')} />}
        sideTitle="List"
        page={{ render: () => null, place: () => '' }}
        workbench={{ describe: () => ({ title: 'tab' }) as TabDescription, renderTab: () => null, renderEmpty: () => null, tabMenu: () => [], stripMenu: () => [], onClose: vi.fn() }}
        rightPanel={null}
      />
    );
  }
  const stored = (sidebar: object, right: object = {}) => localStorage.setItem(IDE_LAYOUT_STORAGE_KEY, JSON.stringify({ sidebar: { scope: 'im', width: 280, ...sidebar }, right }));

  it.each([
    ['the sidebar open', false, { collapsed: false }, {}],
    ['the sidebar collapsed', false, { collapsed: true }, {}],
    ['Panel 2 open', false, { collapsed: true }, { view: 'terminal', width: 380 }],
    ['Settings', true, { collapsed: false }, {}],
  ] as const)('comes first, outside the sidebar, with %s', async (_name, settings, sidebar, right) => {
    stored(sidebar, right);
    render(inApp(<Shell settings={settings} />));
    const shell = screen.getByTestId('ide-shell');
    expect(shell.firstElementChild).toBe(screen.getByTestId('topbar-scope'));
    await userEvent.setup().click(screen.getByTestId('topbar-scope-bots'));
    expect(screen.getByTestId('ide-sidebar')).toHaveAttribute('data-view', 'bots');
  });

  it.each([['IM', 'im', false], ['Files', 'files', false], ['Settings', 'settings', true]] as const)('hides the sidebar from the active item and brings the same one back: %s', async (_name, id, settings) => {
    const user = userEvent.setup();
    stored({ collapsed: false });
    render(inApp(<Shell settings={settings} />));
    if (id === 'files') await user.click(screen.getByTestId('topbar-scope-files'));
    const item = screen.getByTestId(`topbar-scope-${id}`);
    const before = screen.getByTestId('ide-sidebar').dataset.view;
    expect(document.getElementById(item.getAttribute('aria-controls')!)).toBe(screen.getByTestId('ide-sidebar'));
    await user.click(item);
    expect(screen.queryByTestId('ide-sidebar')).toBeNull();
    expect(item).toHaveAttribute('aria-current', 'page');
    await user.click(item);
    expect(screen.getByTestId('ide-sidebar')).toHaveAttribute('data-view', before);
  });

  it('stays with Panel 2 in fullscreen', async () => {
    stored({ collapsed: true }, { view: 'terminal', width: 380 });
    render(inApp(<Shell />));
    await userEvent.setup().click(screen.getByTestId('panel2-fullscreen'));
    expect(screen.getByTestId('ide-shell')).toHaveClass('p2-full');
    expect(screen.getByTestId('topbar-scope-bots')).toBeVisible();
  });

  it('takes its width from the room the sidebar and Panel 2 can grow into, not from Panel 1', () => {
    const { sidebarMax, panel2Max } = fitWidths({ window: 1040, sidebar: 280, panel2: 380, panes: 1, sidePane: false }, ROOMY, true);
    expect(1040 - RAIL_WIDTH - 380 - FRAME_GUTTER - sidebarMax).toBe(PANEL1_MIN_WIDTH);
    expect(1040 - RAIL_WIDTH - 280 - FRAME_GUTTER - panel2Max).toBe(PANEL1_MIN_WIDTH);
    // The stylesheet's own width is the same number (test/frame-sizes.test.ts).
    expect(readFileSync('src/styles/side-rail.css', 'utf8')).toContain('width: var(--frame-rail);');
  });

  it('a count sits on the tile\'s corner, over the icon\'s own corner only', () => {
    const css = readFileSync('src/styles/side-rail.css', 'utf8');
    const place = /\.rail-count \{([^}]*)\}/.exec(css)![1]!;
    const sizes = readFileSync('src/styles/sizes.css', 'utf8');
    const px = (from: string, name: string) => Number(new RegExp(`(?:^|[;\\s])${name}:\\s*(-?\\d+)px;`).exec(from)![1]);
    // As measured: 18 high, 9 to each side, so 25 wide with one digit of 7.
    const [height, pad] = [px(sizes, '--count-h'), px(sizes, '--count-pad')];
    expect([height, pad]).toEqual([18, 9]);
    expect([px(place, 'top'), px(place, 'right')]).toEqual([-4, -6]);
    // It starts 17 into the tile of 36, whose icon of 20 ends at 28, and covers
    // no more than the icon's upper right quarter.
    expect(36 - px(place, 'right') - (2 * pad + 7)).toBe(17);
    expect(px(place, 'top') + height - 8).toBeLessThanOrEqual(10);
  });

  it('has no fill, line or shadow of its own: it is the frame', () => {
    const css = readFileSync('src/styles/side-rail.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const own = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector]) => /\.ide-rail\s*$/.test(selector!.trim()));
    expect(own.length).toBeGreaterThan(1);
    for (const [, , body] of own) expect(body).not.toMatch(/(?:^|[;\s])(?:background|border|box-shadow|outline|filter)[\w-]*\s*:/);
  });
});

describe('the keys', () => {
  function Keys({ onScope }: { onScope: (scope: string) => void }) {
    const sessions = useRef<Session[]>([]);
    useAppShortcuts({ authenticated: true, activeSessionId: null, sessionsRef: sessions, ops: { dispatch: vi.fn() } as never, paletteOpen: false, setPaletteOpen: vi.fn(), onScope });
    return <textarea aria-label="field" />;
  }
  // macOS types a symbol for Option and a digit: the key itself counts.
  const press = (target: Element | Document, digit: 1 | 2) => fireEvent.keyDown(target, { key: digit === 1 ? '\u00a1' : '\u2122', code: `Digit${digit}`, metaKey: true, altKey: true });

  it('⌘⌥1 and ⌘⌥2 switch, while typing too; a binding of the same keys wins', () => {
    const onScope = vi.fn();
    render(<Keys onScope={onScope} />);
    press(document, 2);
    press(screen.getByLabelText('field'), 1);
    expect(onScope.mock.calls).toEqual([['bots'], ['im']]);
    fireEvent.keyDown(document, { key: '1', code: 'Digit1', metaKey: true });
    expect(onScope).toHaveBeenCalledTimes(2);
    act(() => setKeymapPreferences({ preset: 'default', bindings: { 'session.archive': 'mod+alt+2' } }));
    press(document, 2);
    expect(onScope).toHaveBeenCalledTimes(2);
  });
});

describe('unread in IM', () => {
  it('has a number for what is addressed to the owner, else a dot', () => {
    const view = render(rail({ active: 'bots', imUnread: false, imBadge: 3 }));
    expect(screen.getByTestId('topbar-im-badge')).toHaveTextContent('3');
    expect(screen.queryByTestId('rail-im-unread')).toBeNull();
    view.rerender(rail({ active: 'bots', imUnread: true, imBadge: 0 }));
    expect(screen.queryByTestId('topbar-im-badge')).toBeNull();
    expect(screen.getByTestId('rail-im-unread')).toBeInTheDocument();
  });

  it('counts what is on the screen while the window is in the back', () => {
    document.hasFocus = () => false;
    render(<Probe of={runtime({ build: { unread: 1, badge: 1 } })} shows="build" />);
    expect(JSON.parse(screen.getByRole('status').textContent!)).toEqual({ count: 1, unread: false });
  });
  type Row = number | { unread: number; badge: number; threadBadge?: number; notificationLevel?: 'none' };
  const runtime = (unread: Record<string, Row>, threads = 0) => ({
    store: { subscribe: () => () => undefined, getSnapshot: () => directory(unread) },
    followed: { subscribe: () => () => undefined, getSnapshot: () => ({ unreadThreadCount: threads }) },
  }) as unknown as HostConversationsRuntime;
  const cache = new Map<string, object>();
  function directory(unread: Record<string, Row>) {
    const key = JSON.stringify(unread);
    if (!cache.has(key)) cache.set(key, { directory: Object.entries(unread).map(([channelId, row]) => ({ channelId, ...(typeof row === 'number' ? { unread: row } : row) })) });
    return cache.get(key)!;
  }
  function Shows({ channelId }: { channelId: string }) {
    useOnScreen({ kind: 'conversation', channelId, threadRootId: null });
    return null;
  }
  function Probe({ of, shows = null }: { of: HostConversationsRuntime | null; shows?: string | null }) {
    return <>{shows && <Shows channelId={shows} />}<output>{JSON.stringify(useImNews(of))}</output></>;
  }
  it.each([
    ['no Host conversations', null, null, 0, false],
    ['all read', runtime({ build: 0 }), null, 0, false],
    ['an unread conversation', runtime({ build: 2 }), null, 0, true],
    ['only the one on screen', runtime({ build: 2, ops: 0 }), 'build', 0, false],
    ['an unread thread', runtime({ build: 0 }, 1), 'build', 0, true],
    // A Host since v0.8.7 says how much of it is addressed to the owner.
    ['messages for the owner, in two conversations', runtime({ dm: { unread: 2, badge: 2 }, build: { unread: 5, badge: 1 } }), null, 3, false],
    ['a channel with nothing for the owner', runtime({ build: { unread: 5, badge: 0 } }), null, 0, true],
    ['a muted one', runtime({ build: { unread: 5, badge: 0, notificationLevel: 'none' } }), null, 0, false],
    ['the one on the screen, but for its threads', runtime({ build: { unread: 5, badge: 4, threadBadge: 1 } }), 'build', 1, false],
  ])('%s', (_name, of, shows, count, unread) => {
    render(<Probe of={of} shows={shows} />);
    expect(JSON.parse(screen.getByRole('status').textContent!)).toEqual({ count, unread });
  });
});
