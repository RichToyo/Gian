/**
 * The IDE shell chrome (0.7.0 Track A): the top bar (the focused pane's path,
 * status chips only when needed, search, then Panel 2's [Browser] [Terminal]
 * [Preview] modes, Rev 5), the activity bar, the panes' folder tabs with
 * status dots, and right-click menus.
 */
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Profiler, useState, type ReactNode } from 'react';
import { AvatarQuickPopover } from '../src/components/shell/AvatarQuickPopover.js';
import { PreviewEmptyState } from '../src/components/shell/PreviewEmptyState.js';
import { Sheet, type SheetTab } from '../src/components/Sheet.js';
import type { SheetActions } from '../src/components/sheet-model.js';
import { HostStatusChip } from '../src/components/shell/StatusChips.js';
import { SideHead } from '../src/components/shell/SideHead.js';
import { Workbench, type TabDescription } from '../src/components/shell/Workbench.js';
import { ContextMenuProvider, tidyEntries, useContextMenu } from '../src/components/ContextMenu.js';
import { Topbar } from '../src/components/Topbar.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { IdeShell } from '../src/workbench/IdeShell.js';
import { nextPanel2View, useIdeLayout, type RightPanelView } from '../src/workbench/use-ide-layout.js';
import {
  initialWorkbench,
  openTab,
  type Tab,
  type WorkbenchState,
} from '../src/workbench/model.js';

function inApp(node: ReactNode) {
  return <LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider>;
}

/** Every Topbar prop, for tests that only care about a few. */
function topbarProps(overrides: Partial<React.ComponentProps<typeof Topbar>> = {}): React.ComponentProps<typeof Topbar> {
  return {
    onOpenSearch: vi.fn(), sidebarWidth: 280, sidebarCollapsed: false, onToggleSidebar: vi.fn(),
    scope: 'im', onSelectScope: vi.fn(), canGoBack: false, canGoForward: false, onBack: vi.fn(), onForward: vi.fn(),
    panel2View: null, onSelectPanel2: vi.fn(), browserAvailable: true, ...overrides,
  };
}

describe('top bar (0.8 shell, Rev 2 B2.4)', () => {
  it('reads: sidebar toggle · IM | Bots · ← → · Search · Panel 2 modes · Avatar; no path, no split toggle', () => {
    render(inApp(<Topbar {...topbarProps({ avatar: <AvatarQuickPopover onOpenSettings={vi.fn()} /> })} />));
    const bar = screen.getByTestId('topbar');
    const left = screen.getByTestId('topbar-left');
    expect(Array.from(left.querySelectorAll('button')).map(node => node.dataset.testid)).toEqual([
      'topbar-toggle-sidebar', 'topbar-scope-im', 'topbar-scope-bots', 'topbar-back', 'topbar-forward',
    ]);
    expect(left.nextElementSibling).toBe(screen.getByTestId('topbar-search'));
    expect(screen.getByTestId('topbar-search')).toHaveTextContent('Search chats, files, commands');
    expect(bar.lastElementChild).toContainElement(screen.getByTestId('topbar-avatar'));
    expect(screen.getByTestId('topbar-avatar').closest('.tb-avatar-wrap')?.previousElementSibling)
      .toBe(screen.getByTestId('topbar-panel2-modes'));
    for (const id of ['topbar-where', 'topbar-toggle-right', 'activity-bar']) expect(screen.queryByTestId(id)).toBeNull();
    // Search starts at the sidebar seam.
    expect(bar.style.getPropertyValue('--tb-side-w')).toBe('280px');
  });

  it('switches IM | Bots, shows the needs-you badge on Bots, and selects neither for other views', async () => {
    const user = userEvent.setup();
    const onSelectScope = vi.fn();
    const { rerender } = render(inApp(<Topbar {...topbarProps({ onSelectScope, botsBadge: 2 })} />));
    expect(screen.getByTestId('topbar-scope-im')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('topbar-scope-bots')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('topbar-scope-bots')).toHaveAttribute('title', 'Bots & Sessions');
    expect(screen.getByTestId('topbar-bots-badge')).toHaveTextContent('2');
    await user.click(screen.getByTestId('topbar-scope-bots'));
    expect(onSelectScope).toHaveBeenLastCalledWith('bots');
    // Keyboard: Tab onto IM, Enter.
    screen.getByTestId('topbar-scope-im').focus();
    await user.keyboard('{Enter}');
    expect(onSelectScope).toHaveBeenLastCalledWith('im');
    rerender(inApp(<Topbar {...topbarProps({ scope: null })} />));
    expect(screen.getByTestId('topbar-scope-im')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('topbar-scope-bots')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('topbar-bots-badge')).toBeNull();
  });

  it('toggles the sidebar; collapsed, ← → and Search sit beside the switcher', async () => {
    const user = userEvent.setup();
    const onToggleSidebar = vi.fn();
    const { rerender } = render(inApp(<Topbar {...topbarProps({ onToggleSidebar })} />));
    const toggle = screen.getByTestId('topbar-toggle-sidebar');
    expect(toggle).toHaveAccessibleName('Hide sidebar');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await user.click(toggle);
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);
    rerender(inApp(<Topbar {...topbarProps({ sidebarCollapsed: true })} />));
    expect(screen.getByTestId('topbar')).toHaveClass('side-collapsed');
    expect(screen.getByTestId('topbar-toggle-sidebar')).toHaveAccessibleName('Show sidebar');
  });

  it('← → follow the history: disabled at either end, and step when pressed', async () => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    const onForward = vi.fn();
    const { rerender } = render(inApp(<Topbar {...topbarProps({ onBack, onForward })} />));
    expect(screen.getByTestId('topbar-back')).toBeDisabled();
    expect(screen.getByTestId('topbar-forward')).toBeDisabled();
    rerender(inApp(<Topbar {...topbarProps({ onBack, onForward, canGoBack: true, canGoForward: true })} />));
    expect(screen.getByTestId('topbar-back')).toHaveAttribute('title', 'Back  ⌘[');
    await user.click(screen.getByTestId('topbar-back'));
    await user.click(screen.getByTestId('topbar-forward'));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onForward).toHaveBeenCalledTimes(1);
  });

  it('opens search; status chips sit right of it only when given', async () => {
    const user = userEvent.setup();
    const onOpenSearch = vi.fn();
    const { rerender } = render(inApp(<Topbar {...topbarProps({ onOpenSearch })} />));
    expect(document.querySelector('.tb-status')).toBeNull();
    await user.click(screen.getByTestId('topbar-search'));
    expect(onOpenSearch).toHaveBeenCalledTimes(1);
    rerender(inApp(<Topbar {...topbarProps({ chips: <span data-testid="chip">x</span> })} />));
    expect(screen.getByTestId('chip')).toBeInTheDocument();
    expect(document.querySelector('.tb-status')?.nextElementSibling).toBe(screen.getByTestId('topbar-panel2-modes'));
  });
});

describe('Avatar Quick Popover (Rev 2 B5, Q6)', () => {
  it('opens from the Avatar with who you are, Local · this Mac, and Settings… ⌘,', async () => {
    const user = userEvent.setup();
    const onOpenSettings = vi.fn();
    render(inApp(<AvatarQuickPopover onOpenSettings={onOpenSettings} />));
    const avatar = screen.getByTestId('topbar-avatar');
    expect(avatar).toHaveAttribute('aria-haspopup', 'dialog');
    expect(avatar).toHaveAttribute('aria-expanded', 'false');
    await user.click(avatar);
    const pop = screen.getByTestId('avatar-popover');
    expect(pop).toHaveAttribute('role', 'dialog');
    expect(pop).toHaveTextContent('You');
    expect(screen.getByTestId('avatar-status')).toHaveTextContent('Local · this Mac');
    expect(screen.getByTestId('avatar-settings')).toHaveTextContent('Settings…⌘,');
    expect(screen.getByTestId('avatar-settings')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('avatar-popover')).toBeNull();
  });

  it('closes on Esc (focus back on the Avatar) and on a click elsewhere', async () => {
    const user = userEvent.setup();
    render(inApp(<><AvatarQuickPopover onOpenSettings={vi.fn()} /><button type="button">elsewhere</button></>));
    await user.click(screen.getByTestId('topbar-avatar'));
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('avatar-popover')).toBeNull();
    expect(screen.getByTestId('topbar-avatar')).toHaveFocus();
    await user.click(screen.getByTestId('topbar-avatar'));
    await user.click(screen.getByRole('button', { name: 'elsewhere' }));
    expect(screen.queryByTestId('avatar-popover')).toBeNull();
  });

  it('closes the popover and calls onOpenProfile (or falls back to onOpenSettings) when Edit is clicked', async () => {
    const user = userEvent.setup();
    const onOpenSettings = vi.fn();
    const onOpenProfile = vi.fn();
    const { rerender } = render(inApp(<AvatarQuickPopover onOpenSettings={onOpenSettings} onOpenProfile={onOpenProfile} />));
    await user.click(screen.getByTestId('topbar-avatar'));
    await user.click(screen.getByTestId('avatar-edit'));
    expect(screen.queryByTestId('avatar-popover')).toBeNull();
    expect(onOpenProfile).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).not.toHaveBeenCalled();

    rerender(inApp(<AvatarQuickPopover onOpenSettings={onOpenSettings} />));
    await user.click(screen.getByTestId('topbar-avatar'));
    await user.click(screen.getByTestId('avatar-edit'));
    expect(screen.queryByTestId('avatar-popover')).toBeNull();
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});

describe('connection chip', () => {
  it('shows only while the Host is not connected, and says nothing is blocked', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const { rerender } = render(inApp(
      <HostStatusChip wsState="open" wsAttempt={0} authed runner={null} onRetry={onRetry} />,
    ));
    expect(screen.queryByTestId('runner-chip')).toBeNull();
    rerender(inApp(<HostStatusChip wsState="connecting" wsAttempt={2} authed={false} runner={null} onRetry={onRetry} />));
    const chip = screen.getByTestId('runner-chip');
    expect(chip).toHaveTextContent('Reconnecting to Host…');
    expect(chip.getAttribute('title')).toMatch(/Nothing is blocked/);
    await user.click(chip);
    await user.click(screen.getByRole('button', { name: 'Retry now' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe('sidebar (no icon rails, Rev 2 B1.1)', () => {
  function Shell({ onSettingsBack, view = 'messages', scope = 'im' }: { onSettingsBack?: () => void; view?: string; scope?: 'im' | 'bots' }) {
    const ide = useIdeLayout();
    return (
      <>
        <Topbar {...topbarProps({ scope: ide.layout.sidebar.view === 'messages' ? ide.layout.sidebar.scope : null, onSelectScope: ide.setSidebarScope,
          sidebarCollapsed: ide.layout.sidebar.collapsed, onToggleSidebar: () => ide.setSidebarCollapsed(!ide.layout.sidebar.collapsed) })} />
        <button type="button" data-testid="seed" onClick={() => { ide.setSidebarScope(scope); if (view !== 'messages') ide.setSidebarView(view as never); }}>seed</button>
        <IdeShell
          ide={ide}
          sidebar={<div data-testid="sidebar-body" />}
          {...(onSettingsBack ? { onSettingsBack } : {})}
          workbench={{ describe: () => ({ title: 'tab' }) as TabDescription, renderTab: () => null, renderEmpty: () => null, tabMenu: () => [], stripMenu: () => [], onClose: vi.fn() }}
          rightPanel={null}
        />
      </>
    );
  }

  it('titles the messages view by scope, switches with IM | Bots, and folds from the toggle', async () => {
    localStorage.clear();
    const user = userEvent.setup();
    render(inApp(<Shell />));
    const sidebar = () => screen.queryByTestId('ide-sidebar');
    expect(sidebar()).toHaveAttribute('data-scope', 'im');
    expect(screen.getByTestId('sidebar-title')).toHaveTextContent('IM');
    await user.click(screen.getByTestId('topbar-scope-bots'));
    expect(sidebar()).toHaveAttribute('data-scope', 'bots');
    expect(screen.getByTestId('sidebar-title')).toHaveTextContent('Bots & Sessions');
    await user.click(screen.getByTestId('topbar-toggle-sidebar'));
    expect(sidebar()).toBeNull();
    // IM | Bots brings it back.
    await user.click(screen.getByTestId('topbar-scope-im'));
    expect(sidebar()).toHaveAttribute('data-scope', 'im');
  });

  it('omits the removed left-rail overflow "…" button and legacy views menu', () => {
    localStorage.clear();
    render(inApp(<Shell />));
    expect(screen.queryByTestId('sidebar-more')).toBeNull();
  });

  it('offers ← Back while Settings is focused', async () => {
    localStorage.clear();
    const user = userEvent.setup();
    const onSettingsBack = vi.fn();
    render(inApp(<Shell onSettingsBack={onSettingsBack} />));
    expect(screen.queryByTestId('sidebar-title')).toBeNull();
    await user.click(screen.getByTestId('settings-back'));
    expect(onSettingsBack).toHaveBeenCalledTimes(1);
  });
});

describe('shell chrome has no full-row dividers', () => {
  it('Panel 1\'s tab strip, the top bar, the sidebar header and the conversation headers draw no line along their bottom edge', async () => {
    const { readFile } = await import('node:fs/promises');
    const rule = (css: string, selector: string) => {
      const start = css.indexOf(`\n${selector} {`);
      return start < 0 ? '' : css.slice(start, css.indexOf('}', start));
    };
    const files: Array<[string, string[]]> = [
      ['src/styles/ide-shell.css', ['.strip', '.ide-topbar', '.side-top']],
      // The channel, thread / Status pane and Worker headers (owner lock: headers are divider-free).
      ['src/styles/conversations.css', ['.cv-head', '.cv-pane-hd', '.cv-worker-hd']],
    ];
    for (const [file, selectors] of files) {
      const css = await readFile(file, 'utf8');
      for (const selector of selectors) {
        expect(rule(css, selector), selector).not.toBe('');
        expect(rule(css, selector), selector).not.toMatch(/border-bottom|inset 0 -1px/);
      }
    }
  });
});

describe('Panel 2 modes in the top bar (Rev 5)', () => {
  function bar(panel2View: RightPanelView | null, onSelectPanel2 = vi.fn(), browserAvailable = true) {
    return inApp(
      <Topbar {...topbarProps({ panel2View, onSelectPanel2, browserAvailable })} />,
    );
  }

  it('holds [Browser] [Terminal] [Preview] in that order; each opens its own mode', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(bar(null, onSelect));
    const buttons = Array.from(screen.getByTestId('topbar-panel2-modes').children) as HTMLElement[];
    expect(buttons.map(node => node.dataset.testid))
      .toEqual(['topbar-mode-browser', 'topbar-mode-terminal', 'topbar-mode-preview']);
    expect(buttons.map(node => node.getAttribute('aria-label'))).toEqual(['Browser', 'Terminal', 'Preview']);
    for (const button of buttons) expect(button).toHaveAttribute('aria-pressed', 'false');
    await user.click(screen.getByTestId('topbar-mode-browser'));
    await user.click(screen.getByTestId('topbar-mode-terminal'));
    await user.click(screen.getByTestId('topbar-mode-preview'));
    expect(onSelect.mock.calls.map(call => call[0])).toEqual(['browser', 'terminal', 'preview']);
  });

  it('marks only the active mode (soft fill) and is reachable by keyboard', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(bar('preview', onSelect));
    expect(screen.getByTestId('topbar-mode-preview')).toHaveClass('on');
    expect(screen.getByTestId('topbar-mode-preview')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('topbar-mode-browser')).not.toHaveClass('on');
    expect(screen.getByTestId('topbar-mode-terminal')).not.toHaveClass('on');
    screen.getByTestId('topbar-mode-terminal').focus();
    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenLastCalledWith('terminal');
  });

  it('greys the Browser off the desktop app', () => {
    render(bar(null, vi.fn(), false));
    expect(screen.getByTestId('topbar-mode-browser')).toBeDisabled();
    expect(screen.getByTestId('topbar-mode-preview')).toBeEnabled();
  });

  it('R5-D1: the active mode collapses Panel 2; another mode switches without collapsing', () => {
    expect(nextPanel2View(null, 'terminal')).toBe('terminal');
    expect(nextPanel2View('terminal', 'terminal')).toBeNull();
    expect(nextPanel2View('terminal', 'preview')).toBe('preview');
    expect(nextPanel2View('preview', 'browser')).toBe('browser');
    expect(nextPanel2View('preview', 'preview')).toBeNull();
  });

  it('opens Panel 2 in the pressed mode, collapses it on the active one, and has no right icon bar', async () => {
    const user = userEvent.setup();
    function Harness() {
      const ide = useIdeLayout();
      return (
        <>
          <Topbar {...topbarProps({
            panel2View: ide.layout.right.view,
            onSelectPanel2: view => ide.setRightView(nextPanel2View(ide.layoutRef.current.right.view, view)),
          })} />
          <IdeShell
            ide={ide}
            sidebar={null}
            onSelectView={vi.fn()}
            workbench={{ describe: () => ({ title: 'tab' }) as TabDescription, renderTab: () => null, renderEmpty: () => null, tabMenu: () => [], stripMenu: () => [], onClose: vi.fn() }}
            rightPanel={ide.layout.right.view === 'preview' ? <PreviewEmptyState /> : <div data-testid="tool-body" />}
          />
        </>
      );
    }
    localStorage.clear();
    render(inApp(<Harness />));
    const panel = screen.getByTestId('right-panel');
    expect(panel).not.toBeVisible();
    expect(screen.queryByTestId('right-bar')).toBeNull();
    await user.click(screen.getByTestId('topbar-mode-terminal'));
    expect(panel).toBeVisible();
    expect(panel).toHaveAttribute('data-mode', 'terminal');
    await user.click(screen.getByTestId('topbar-mode-preview'));
    expect(panel).toHaveAttribute('data-mode', 'preview');
    expect(screen.getByTestId('panel2-preview-empty')).toHaveTextContent('Open a file, diff or Side Chat to preview it here.');
    await user.click(screen.getByTestId('topbar-mode-preview'));
    expect(panel).not.toBeVisible();
    expect(screen.getByTestId('topbar-mode-preview')).toHaveAttribute('aria-pressed', 'false');
  });
});

describe('Panel 2 tabs per mode', () => {
  const tabs: SheetTab[] = [
    { id: 't1', group: 'term', name: 'zsh', kind: 'term', icoKind: 'term', ico: '>' },
    { id: 't2', group: 'term', name: 'zsh (2)', kind: 'term', icoKind: 'term', ico: '>' },
    { id: 'b1', group: 'browser', name: 'Docs', kind: 'browser', icoKind: 'browser', ico: '◎' },
  ];
  const actions: SheetActions = { activateTab: vi.fn(), closeTab: vi.fn(), pinTab: vi.fn(), setTabViewMode: vi.fn(), setTabName: vi.fn() };
  function sheet(activeGroup: 'term' | 'browser' | null, hidden = false) {
    return inApp(
      <Sheet
        tabs={tabs}
        activeByGroup={{ term: 't2', browser: 'b1' }}
        activeGroup={activeGroup}
        actions={actions}
        hidden={hidden}
        renderTab={tab => <div data-testid={`body-${tab.id}`} />}
      />,
    );
  }

  it('R5-D2: each mode keeps its own tabs and reopens its last-used tab; bodies never remount', () => {
    const view = render(sheet('term'));
    const term = screen.getByTestId('body-t2');
    const page = screen.getByTestId('body-b1');
    expect(screen.getByTestId('sheet-strip-term')).toBeVisible();
    expect(screen.getByTestId('sheet-strip-browser')).not.toBeVisible();
    expect(screen.getByTestId('workbench-sheet').querySelector('.sheet-group:not([style*="none"])'))
      .toHaveAttribute('data-active-tab-id', 't2');
    // Switch to Browser, then Preview (the Sheet hides), then back to Terminal.
    view.rerender(sheet('browser'));
    expect(screen.getByTestId('sheet-strip-term')).not.toBeVisible();
    view.rerender(sheet(null, true));
    expect(screen.getByTestId('workbench-sheet')).not.toBeVisible();
    view.rerender(sheet('term'));
    expect(screen.getByTestId('body-t2')).toBe(term);
    expect(screen.getByTestId('body-b1')).toBe(page);
    expect(screen.getByTestId('workbench-sheet').querySelector('.sheet-group:not([style*="none"])'))
      .toHaveAttribute('data-active-tab-id', 't2');
  });

  it('the tab bar holds only tabs: no mode switcher in it', () => {
    render(sheet('term'));
    const strip = screen.getByTestId('sheet-strip-term');
    for (const id of ['topbar-mode-browser', 'topbar-mode-terminal', 'topbar-mode-preview', 'rightbar-browser', 'rightbar-terminal']) {
      expect(within(strip).queryByTestId(id)).toBeNull();
    }
    expect(within(strip).queryByRole('group')).toBeNull();
  });
});

describe('sidebar view header', () => {
  it('names the view and carries its actions', () => {
    render(inApp(<SideHead title="Messages"><button type="button">New</button></SideHead>));
    expect(screen.getByRole('heading', { name: 'Messages' })).toHaveClass('side-head-title');
    expect(screen.getByRole('button', { name: 'New' })).toBeInTheDocument();
  });
});

function chat(sessionId: string) {
  return { kind: 'chat' as const, sessionId };
}

function Harness({ initial, dots = {}, onClose, onRender }: {
  initial: WorkbenchState;
  onRender?: () => void;
  dots?: Record<string, TabDescription['dot']>;
  onClose?: (tab: Tab) => void;
}) {
  const [state, setState] = useState(initial);
  return (
    <Workbench
      state={state}
      update={change => setState(previous => change(previous))}
      describe={tab => ({ title: tab.id.replace('chat:', 'Chat '), icon: null, dot: dots[tab.id] ?? null })}
      renderTab={tab => { onRender?.(); return <div data-testid="content">{tab.id}</div>; }}
      renderEmpty={() => <div data-testid="empty">empty</div>}
      tabMenu={tab => [{ id: 'close', label: 'Close', onSelect: () => onClose?.(tab) }]}
      stripMenu={() => [{ id: 'new-chat', label: 'New chat', onSelect: () => {} }]}
      onClose={tab => onClose?.(tab)}
    />
  );
}

describe('panes and folder tabs', () => {
  it('isolates drag frames, cancels with Escape and commits reorder, split and cross-pane drops', () => {
    vi.stubGlobal('PointerEvent', MouseEvent);
    vi.useFakeTimers();
    try {
      let state = openTab(initialWorkbench(), chat('a'));
      state = openTab(state, chat('b'));
      state = openTab(state, chat('c'));
      const renderBody = vi.fn();
      const commits = vi.fn();
      render(inApp(<Profiler id="drag" onRender={commits}><Harness initial={state} onRender={renderBody} /></Profiler>));
      const workbench = screen.getByTestId('workbench');
      const geometry = () => {
        const panes = workbench.querySelectorAll<HTMLElement>('[data-pane-id]');
        const width = 800 / panes.length;
        return Array.from(panes, (pane, i) => {
          const left = i * width;
          const read = vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, 0, width, 500));
          for (const el of pane.querySelectorAll<HTMLElement>('.strip, .tabs')) {
            vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, 0, width, 32));
          }
          pane.querySelectorAll<HTMLElement>('.tab').forEach(tab => {
            Object.defineProperties(tab, {
              offsetWidth: { configurable: true, value: 100 },
              offsetLeft: { configurable: true, get: () => Array.from(pane.querySelectorAll('.tab:not(.drag-src)')).indexOf(tab) * 104 },
            });
          });
          return read;
        });
      };
      const down = (id: string) => fireEvent.pointerDown(screen.getByTestId(`tab-chat:${id}`), { button: 0, clientX: 10, clientY: 10 });
      const move = (clientX: number, clientY: number) => {
        fireEvent.pointerMove(window, { clientX, clientY });
        act(() => vi.advanceTimersToNextFrame());
      };
      const up = (clientX: number, clientY: number) => fireEvent.pointerUp(window, { clientX, clientY });
      const order = () => screen.getAllByRole('tab').map(tab => tab.dataset.tabId);
      const [read] = geometry();
      down('a');
      renderBody.mockClear();
      move(60, 10);
      const ghost = document.querySelector<HTMLElement>('.tab-ghost')!;
      expect(ghost.style.getPropertyValue('--drag-position')).toContain('translate3d');
      const reads = read!.mock.calls.length;
      commits.mockClear();
      for (let x = 61; x <= 90; x++) move(x, 10);
      expect(read).toHaveBeenCalledTimes(reads);
      expect(commits).not.toHaveBeenCalled();
      fireEvent.resize(window);
      move(90, 10);
      expect(read).toHaveBeenCalledTimes(reads + 1);
      expect(commits).not.toHaveBeenCalled();
      expect(ghost.style.getPropertyValue('--drag-position')).toContain('80px');
      move(700, 200);
      expect(screen.getByTestId('tab-drop-zone')).toBeInTheDocument();
      expect(renderBody).not.toHaveBeenCalled();
      fireEvent.keyDown(window, { key: 'Escape' });
      up(700, 200);
      expect(document.querySelector('.tab-ghost')).toBeNull();
      expect(document.body).not.toHaveClass('tab-dragging');
      expect(order()).toEqual(['chat:a', 'chat:b', 'chat:c']);

      down('a');
      move(60, 10);
      up(60, 10);
      expect(order()).toEqual(['chat:b', 'chat:a', 'chat:c']);
      down('b');
      move(700, 200);
      up(700, 200);
      expect(workbench).toHaveAttribute('data-panes', '2');
      geometry();
      down('a');
      renderBody.mockClear();
      move(550, 200);
      move(560, 200);
      expect(renderBody).not.toHaveBeenCalled();
      expect(screen.getByTestId('tab-drop-zone')).toBeInTheDocument();
      up(560, 200);
      expect(order()).toEqual(['chat:c', 'chat:b', 'chat:a']);
      expect(screen.getByTestId('tab-chat:a').closest('.pane')).toBe(screen.getByTestId('tab-chat:b').closest('.pane'));
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('shows the active tab, switches on click and pins on double-click', async () => {
    const user = userEvent.setup();
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'), { preview: true });
    render(inApp(<Harness initial={state} />));
    expect(screen.getByTestId('content')).toHaveTextContent('chat:b');
    expect(screen.getByTestId('tab-chat:b')).toHaveClass('preview');
    await user.click(screen.getByTestId('tab-chat:a'));
    expect(screen.getByTestId('content')).toHaveTextContent('chat:a');
    expect(screen.getByTestId('tab-chat:a')).toHaveAttribute('aria-selected', 'true');
    await user.dblClick(screen.getByTestId('tab-chat:b'));
    expect(screen.getByTestId('tab-chat:b')).not.toHaveClass('preview');
  });

  it('marks running, pending, done-unread and failed tabs with a dot the × replaces on hover', () => {
    let state = openTab(initialWorkbench(), chat('run'));
    for (const id of ['need', 'done', 'fail', 'quiet']) state = openTab(state, chat(id));
    render(inApp(<Harness initial={state} dots={{
      'chat:run': 'running', 'chat:need': 'pending', 'chat:done': 'done', 'chat:fail': 'failed',
    }} />));
    expect(screen.getByTestId('tab-chat:run')).toHaveClass('dotted', 'st-work');
    expect(screen.getByTestId('tab-chat:need')).toHaveClass('dotted', 'st-need');
    expect(screen.getByTestId('tab-chat:done')).toHaveClass('dotted', 'st-done');
    expect(screen.getByTestId('tab-chat:fail')).toHaveClass('dotted', 'st-fail');
    expect(screen.getByTestId('tab-chat:quiet')).not.toHaveClass('dotted');
    // The dot is announced, and the × is still there to close the tab.
    expect(within(screen.getByTestId('tab-chat:run')).getByText('Running')).toHaveClass('visually-hidden');
    expect(within(screen.getByTestId('tab-chat:run')).getByRole('button', { name: /Close/ })).toBeInTheDocument();
  });

  it('closes through the ×, the middle button and the tab menu', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'));
    render(inApp(<Harness initial={state} onClose={onClose} />));
    await user.click(within(screen.getByTestId('tab-chat:a')).getByRole('button', { name: /Close/ }));
    expect(onClose).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'chat:a' }));
    fireEvent(screen.getByTestId('tab-chat:b'), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(onClose).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'chat:b' }));
    fireEvent.contextMenu(screen.getByTestId('tab-chat:a'));
    await user.click(screen.getByRole('menuitem', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('renders two panes and focuses the one pressed', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('w'), { target: 'other' });
    render(inApp(<Harness initial={state} />));
    expect(screen.getByTestId('workbench')).toHaveAttribute('data-panes', '2');
    const left = screen.getByTestId('pane-pane-1');
    expect(left).not.toHaveClass('focused');
    fireEvent.pointerDown(left);
    expect(left).toHaveClass('focused');
  });

  it('shows the empty state in a pane without tabs, and the strip menu on right-click', async () => {
    const user = userEvent.setup();
    render(inApp(<Harness initial={initialWorkbench()} />));
    expect(screen.getByTestId('empty')).toBeInTheDocument();
    fireEvent.contextMenu(document.querySelector('.strip')!);
    expect(screen.getByRole('menuitem', { name: 'New chat' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

function MenuTarget({ onPick }: { onPick: (id: string) => void }) {
  const open = useContextMenu();
  return (
    <div
      data-testid="target"
      onContextMenu={event => open(event, [
        { kind: 'header', id: 'head', label: 'Worker · Codex' },
        { id: 'open', label: 'Open in left pane', shortcut: '⌘\\', onSelect: () => onPick('open') },
        { kind: 'separator', id: 's1' },
        { id: 'stop', label: 'Stop Worker', danger: true, onSelect: () => onPick('stop') },
        { id: 'off', label: 'Unavailable', disabled: true, onSelect: () => onPick('off') },
      ])}
    >
      target
    </div>
  );
}

describe('right-click menus', () => {
  it('open at the pointer, outline what they are about, and run the picked item', async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    render(inApp(<MenuTarget onPick={onPick} />));
    fireEvent.contextMenu(screen.getByTestId('target'), { clientX: 40, clientY: 50 });
    const menu = screen.getByRole('menu');
    expect(menu).toHaveTextContent('Worker · Codex');
    expect(screen.getByTestId('target')).toHaveClass('ctx-on');
    expect(screen.getByRole('menuitem', { name: /Stop Worker/ })).toHaveClass('danger');
    expect(screen.getByRole('menuitem', { name: /Unavailable/ })).toBeDisabled();
    await user.click(screen.getByRole('menuitem', { name: /Open in left pane/ }));
    expect(onPick).toHaveBeenCalledWith('open');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByTestId('target')).not.toHaveClass('ctx-on');
  });

  it('move with the arrows past disabled items, pick with Enter and close with Escape', async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    render(inApp(<MenuTarget onPick={onPick} />));
    fireEvent.contextMenu(screen.getByTestId('target'));
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(onPick).toHaveBeenCalledWith('stop');
    fireEvent.contextMenu(screen.getByTestId('target'));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it('close on a click elsewhere', async () => {
    const user = userEvent.setup();
    render(inApp(<><MenuTarget onPick={vi.fn()} /><button type="button">elsewhere</button></>));
    fireEvent.contextMenu(screen.getByTestId('target'));
    await user.click(screen.getByRole('button', { name: 'elsewhere' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('drop separators at the ends and doubled ones', () => {
    const noop = () => {};
    expect(tidyEntries([
      { kind: 'separator', id: 'a' },
      { id: 'x', label: 'X', onSelect: noop },
      { kind: 'separator', id: 'b' },
      { kind: 'separator', id: 'c' },
      { id: 'y', label: 'Y', onSelect: noop },
      { kind: 'separator', id: 'd' },
    ]).map(entry => entry.id)).toEqual(['x', 'b', 'y']);
  });
});
