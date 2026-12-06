/**
 * The IDE shell chrome (0.7.0 Track A): the top bar (the focused pane's path,
 * status chips only when needed, search on the right), the activity bar, the
 * right icon bar (Browser and Terminal only), the panes' folder tabs with
 * status dots, and right-click menus.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { ActivityBar } from '../src/components/shell/ActivityBar.js';
import { RightBar } from '../src/components/shell/RightBar.js';
import { HostStatusChip } from '../src/components/shell/StatusChips.js';
import { SideHead } from '../src/components/shell/SideHead.js';
import { Workbench, type TabDescription } from '../src/components/shell/Workbench.js';
import { ContextMenuProvider, tidyEntries, useContextMenu } from '../src/components/ContextMenu.js';
import { Topbar } from '../src/components/Topbar.js';
import { LocaleProvider } from '../src/i18n/index.js';
import {
  initialWorkbench,
  openTab,
  type Tab,
  type WorkbenchState,
} from '../src/workbench/model.js';

function inApp(node: ReactNode) {
  return <LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider>;
}

describe('top bar', () => {
  it('shows where the focused pane is, the search, then the right-panel toggle in the corner; no back/forward', async () => {
    const user = userEvent.setup();
    const onOpenSearch = vi.fn();
    const onToggleRight = vi.fn();
    const where = [
      { id: 'machine', label: 'This Mac' },
      { id: 'repo', label: 'gian-app', path: '/Users/demo/gian-app' },
      { id: 'conversation', label: 'Fix login' },
    ];
    const { rerender } = render(inApp(
      <Topbar where={where} onOpenSearch={onOpenSearch} rightOpen={false} onToggleRight={onToggleRight} />,
    ));
    const path = screen.getByTestId('topbar-where');
    expect(within(path).getAllByText(/This Mac|gian-app|Fix login/).map(node => node.textContent))
      .toEqual(['This Mac', 'gian-app', 'Fix login']);
    expect(screen.getByTestId('where-conversation')).toHaveClass('w-last');
    for (const id of ['topbar-back', 'topbar-forward', 'topbar-toggle-sidebar', 'topbar-toggle-p3']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    // The search box, then the corner holding the right panel's toggle (owner 2026-12-05).
    const bar = screen.getByTestId('topbar');
    const toggle = screen.getByTestId('topbar-toggle-right');
    expect(bar.lastElementChild).toBe(toggle.parentElement);
    expect(toggle.parentElement?.previousElementSibling).toBe(screen.getByTestId('topbar-search'));
    expect(screen.getByTestId('topbar-search')).toHaveTextContent('Search chats, files, commands');
    expect(toggle).toHaveAttribute('aria-label', 'Show the right panel');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await user.click(screen.getByTestId('topbar-search'));
    expect(onOpenSearch).toHaveBeenCalledTimes(1);
    await user.click(toggle);
    expect(onToggleRight).toHaveBeenCalledTimes(1);
    rerender(inApp(
      <Topbar where={where} onOpenSearch={onOpenSearch} rightOpen onToggleRight={onToggleRight} />,
    ));
    expect(screen.getByTestId('topbar-toggle-right')).toHaveAttribute('aria-label', 'Hide the right panel');
    expect(screen.getByTestId('topbar-toggle-right')).toHaveAttribute('aria-pressed', 'true');
  });

  it('is read-only: no segment opens a menu or switches anything; right-click offers Copy path only', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(inApp(
      <Topbar
        where={[
          { id: 'machine', label: 'This Mac' },
          { id: 'repo', label: 'gian-app', path: '/Users/demo/gian-app' },
          { id: 'branch', label: 'fix-login', path: '/Users/demo/gian-app/.worktrees/fix-login' },
          { id: 'conversation', label: 'Fix login' },
        ]}
        onOpenSearch={vi.fn()}
      />,
    ));
    const where = screen.getByTestId('topbar-where');
    expect(within(where).queryAllByRole('button')).toHaveLength(0);
    expect(where.querySelector('[aria-haspopup]')).toBeNull();
    for (const id of ['machine', 'repo', 'branch', 'conversation']) {
      await user.click(screen.getByTestId(`where-${id}`));
      expect(screen.queryByRole('menu')).toBeNull();
    }
    // Segments without a place on disk keep no menu at all.
    fireEvent.contextMenu(screen.getByTestId('where-conversation'));
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.contextMenu(screen.getByTestId('where-branch'));
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Copy path']);
    await user.click(screen.getByRole('menuitem', { name: 'Copy path' }));
    expect(writeText).toHaveBeenCalledWith('/Users/demo/gian-app/.worktrees/fix-login');
  });

  it('shows status chips left of the search only when given', () => {
    const { rerender } = render(inApp(<Topbar where={[]} onOpenSearch={vi.fn()} />));
    expect(document.querySelector('.tb-status')).toBeNull();
    rerender(inApp(<Topbar where={[]} chips={<span data-testid="chip">x</span>} onOpenSearch={vi.fn()} />));
    const status = document.querySelector('.tb-status')!;
    expect(status.nextElementSibling).toBe(screen.getByTestId('topbar-search'));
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

describe('activity bar', () => {
  it('lists Messages, Automations, Connectors, a divider, Files, Changes, History, and Settings at the bottom', () => {
    render(inApp(
      <ActivityBar view="messages" collapsed={false} badges={{ messages: 2 }} settingsOpen={false}
                   onSelect={vi.fn()} onOpenSettings={vi.fn()} />,
    ));
    const bar = screen.getByTestId('activity-bar');
    const ids = Array.from(bar.children).map(node => (node as HTMLElement).dataset.testid ?? node.className);
    expect(ids).toEqual([
      'activity-messages', 'activity-automations', 'activity-connectors', 'asep', 'activity-files',
      'activity-changes', 'activity-history', 'ab-spacer', 'activity-settings',
    ]);
    expect(screen.getByTestId('activity-messages')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('activity-messages')).toHaveAccessibleName('Messages (2)');
    expect(screen.getByTestId('activity-changes')).toHaveAccessibleName('Changes');
    expect(screen.getByTestId('activity-changes')).toHaveAttribute('title', 'Changes');
    expect(screen.getByTestId('activity-history')).toHaveAccessibleName('History');
  });

  it('reports the view clicked; a folded sidebar shows no active view', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onOpenSettings = vi.fn();
    render(inApp(
      <ActivityBar view="files" collapsed settingsOpen onSelect={onSelect} onOpenSettings={onOpenSettings} />,
    ));
    expect(screen.getByTestId('activity-files')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('activity-settings')).toHaveClass('tabbed');
    await user.click(screen.getByTestId('activity-files'));
    expect(onSelect).toHaveBeenLastCalledWith('files');
    await user.click(screen.getByTestId('activity-changes'));
    expect(onSelect).toHaveBeenLastCalledWith('changes');
    await user.click(screen.getByTestId('activity-history'));
    expect(onSelect).toHaveBeenLastCalledWith('history');
    await user.click(screen.getByTestId('activity-settings'));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});

describe('right icon bar', () => {
  it('holds Browser and Terminal only', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(inApp(<RightBar view="terminal" browserAvailable onToggle={onToggle} />));
    expect(Array.from(screen.getByTestId('right-bar').children).map(node => (node as HTMLElement).dataset.testid))
      .toEqual(['rightbar-browser', 'rightbar-terminal']);
    expect(screen.getByTestId('rightbar-terminal')).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByTestId('rightbar-browser'));
    expect(onToggle).toHaveBeenLastCalledWith('browser');
  });

  it('greys the Browser off the desktop app', () => {
    render(inApp(<RightBar view={null} browserAvailable={false} onToggle={vi.fn()} />));
    expect(screen.getByTestId('rightbar-browser')).toBeDisabled();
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

function Harness({ initial, dots = {}, onClose }: {
  initial: WorkbenchState;
  dots?: Record<string, TabDescription['dot']>;
  onClose?: (tab: Tab) => void;
}) {
  const [state, setState] = useState(initial);
  return (
    <Workbench
      state={state}
      update={change => setState(previous => change(previous))}
      describe={tab => ({ title: tab.id.replace('chat:', 'Chat '), icon: null, dot: dots[tab.id] ?? null })}
      renderTab={tab => <div data-testid="content">{tab.id}</div>}
      renderEmpty={() => <div data-testid="empty">empty</div>}
      tabMenu={tab => [{ id: 'close', label: 'Close', onSelect: () => onClose?.(tab) }]}
      stripMenu={() => [{ id: 'new-chat', label: 'New chat', onSelect: () => {} }]}
      onClose={tab => onClose?.(tab)}
    />
  );
}

describe('panes and folder tabs', () => {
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
