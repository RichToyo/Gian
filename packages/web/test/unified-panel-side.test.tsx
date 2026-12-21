/**
 * Unified 0.8 Panel Inner Sidebar (`PanelSideDrawer`), Session Status/Files/Git
 * (Diff + History), Bot unified sidebar, IM Thread 0.8 drawer, Preview Cmd+W,
 * and Panel 2 maximize preserving the left sidebar.
 */
import { useRef } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaBotActivityView, Session } from '@gian/shared';
import type { BotDetail, BotView } from '../src/bots/bots-client.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import {
  PANEL_MAIN_MIN_WIDTH,
  PANEL_SIDE_DEFAULT_WIDTH,
  PANEL_SIDE_MAX_WIDTH,
  PANEL_SIDE_MIN_WIDTH,
  PanelSideDrawer,
  resolvePanelSideMode,
} from '../src/components/PanelSideDrawer.js';
import { paneWidthKey } from '../src/components/pane-resize.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { PreviewPanel } from '../src/panels8/PreviewPanel.js';
import { __resetPreviewForTests, openPreview, updatePreview } from '../src/panels8/preview-model.js';
import {
  __resetSessionSidesForTests,
  SessionFrame,
  SessionSideTabs,
  lastSessionSideTab,
  setSessionSide,
} from '../src/panels8/SessionSide.js';
import { IdeShell } from '../src/workbench/IdeShell.js';
import { useIdeLayout } from '../src/workbench/use-ide-layout.js';
import type { TabDescription } from '../src/components/shell/Workbench.js';

const pointer = (target: EventTarget, type: string, clientX: number) =>
  act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 })); });

function inApp(node: React.ReactNode) {
  return <LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider>;
}

beforeEach(() => {
  localStorage.clear();
  __resetSessionSidesForTests();
  __resetPreviewForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PanelSideDrawer (unified 0.8 panel inner sidebar)', () => {
  function Harness({ hostWidth, onClose = vi.fn() }: { hostWidth: number; onClose?: () => void }) {
    const ref = useRef<HTMLDivElement>(null);
    return inApp(
      <div ref={ref} data-testid="host" data-host-width={hostWidth}>
        <PanelSideDrawer
          hostRef={ref}
          storageId="test-drawer"
          scope="test-drawer"
          ariaLabel="Test drawer"
          testId="test-drawer"
          title="Files"
          onClose={onClose}
        >
          <div data-testid="drawer-body">Body</div>
        </PanelSideDrawer>
      </div>,
    );
  }

  function mockHostWidth(px: number) {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
      return this.getAttribute('data-testid') === 'host' ? px : 0;
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const w = this.getAttribute('data-testid') === 'host' ? px : 0;
      return { width: w, height: 800, top: 0, left: 0, right: w, bottom: 800, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
  }

  it('resolves docked vs floating overlay purely from Panel 1 container width', () => {
    expect(resolvePanelSideMode(1000, 320)).toBe('docked');
    expect(resolvePanelSideMode(PANEL_MAIN_MIN_WIDTH + 320, 320)).toBe('docked');
    expect(resolvePanelSideMode(PANEL_MAIN_MIN_WIDTH + 320 - 1, 320)).toBe('overlay');
    expect(resolvePanelSideMode(640, 320)).toBe('overlay');
  });

  it('renders docked with drag-resize (260-720px) persisted in localStorage when Panel 1 is wide', () => {
    mockHostWidth(1400);
    render(<Harness hostWidth={1400} />);
    const drawer = screen.getByTestId('test-drawer');
    expect(drawer).toHaveAttribute('data-chrome', 'v08');
    expect(drawer).toHaveAttribute('data-mode', 'docked');
    expect(screen.queryByTestId('panel-side-backdrop')).toBeNull();
    // Docked: the card's own head reads the panel title with a close button
    // (level with the main title row); no tab strip inside the card.
    expect(drawer).toHaveAttribute('data-head', 'title');
    expect(within(drawer).getByTestId('test-drawer-title')).toHaveTextContent('Files');
    expect(within(drawer).getByTestId('test-drawer-close')).toHaveAccessibleName('Close');
    expect(within(drawer).queryByRole('group')).toBeNull();

    const grip = screen.getByTestId('pane-resize-test-drawer');
    expect(grip).toHaveAttribute('aria-valuenow', String(PANEL_SIDE_DEFAULT_WIDTH));
    expect(grip).toHaveAttribute('aria-valuemin', String(PANEL_SIDE_MIN_WIDTH));
    expect(grip).toHaveAttribute('aria-valuemax', String(PANEL_SIDE_MAX_WIDTH));

    pointer(grip, 'pointerdown', 1000);
    pointer(window, 'pointermove', 900); // drag left by 100px -> 420px
    pointer(window, 'pointerup', 900);

    expect(grip).toHaveAttribute('aria-valuenow', '420');
    expect(localStorage.getItem(paneWidthKey('test-drawer'))).toBe('420');
    expect(screen.getByTestId('host').style.getPropertyValue('--psd-width')).toBe('420px');
  });

  it('preserves the main pane minimum when a narrow host limits the drawer', () => {
    mockHostWidth(1100);
    render(<Harness hostWidth={1100} />);
    act(() => { window.dispatchEvent(new Event('resize')); });
    const grip = screen.getByTestId('pane-resize-test-drawer');
    expect(grip).toHaveAttribute('aria-valuemax', '640');
    fireEvent.keyDown(grip, { key: 'End' });
    expect(grip).toHaveAttribute('aria-valuenow', '640');
  });

  it('switches to floating overlay with dismiss backdrop and Escape close when Panel 1 narrows', async () => {
    mockHostWidth(700);
    const onClose = vi.fn();
    render(<Harness hostWidth={700} onClose={onClose} />);
    const drawer = screen.getByTestId('test-drawer');
    expect(drawer).toHaveAttribute('data-mode', 'overlay');
    // Floating: the card starts below the main title row and omits its own
    // title row (the exposed active tab above names and closes it).
    expect(drawer).toHaveAttribute('data-head', 'none');
    expect(within(drawer).queryByTestId('test-drawer-title')).toBeNull();
    expect(within(drawer).queryByTestId('test-drawer-close')).toBeNull();
    expect(screen.getByTestId('drawer-body')).toBeInTheDocument();
    const backdrop = screen.getByTestId('panel-side-backdrop');
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('closes from the docked title row close button', async () => {
    mockHostWidth(1100);
    const onClose = vi.fn();
    render(<Harness hostWidth={1100} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('test-drawer-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('moves from docked (title row) to floating (no title row) when Panel 1 narrows, without closing', () => {
    let width = 1100;
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
      return this.getAttribute('data-testid') === 'host' ? width : 0;
    });
    const onClose = vi.fn();
    render(<Harness hostWidth={width} onClose={onClose} />);
    expect(screen.getByTestId('test-drawer')).toHaveAttribute('data-mode', 'docked');
    expect(screen.getByTestId('test-drawer-title')).toBeInTheDocument();
    // Panel 2 opens: Panel 1 narrows below main min + sidebar.
    width = 640;
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(screen.getByTestId('test-drawer')).toHaveAttribute('data-mode', 'overlay');
    expect(screen.queryByTestId('test-drawer-title')).toBeNull();
    expect(screen.getByTestId('host').dataset.panelSideMode).toBe('overlay');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('Session unified 0.8 sidebar (Status | Files | Git with Diff / History)', () => {
  function SessionHarness({ id = 's1', git = true }: { id?: string; git?: boolean }) {
    return inApp(
      <>
        <div data-testid="main-head"><SessionSideTabs sessionId={id} filesAvailable gitAvailable={git} /></div>
        <SessionFrame
          sessionId={id}
          root="/repo/app"
          branchLine="main"
          filesAvailable
          gitAvailable={git}
          renderStatus={() => <div data-testid="status-content">Plan &amp; Subagents</div>}
          renderFiles={() => <div data-testid="files-content">Workspace tree</div>}
          renderGitDiff={() => <div data-testid="git-diff-content">Changed files</div>}
          renderGitHistory={() => <div data-testid="git-history-content">Commit log</div>}
        >
          <div data-testid="session-chat">Chat</div>
        </SessionFrame>
      </>,
    );
  }

  it('opens, switches and closes from the main head tabs; the card shows the panel title, never the tabs', async () => {
    const user = userEvent.setup();
    render(<SessionHarness />);

    // Initially closed; the tabs are in the main head, none pressed.
    expect(screen.queryByTestId('session-side-status-panel')).toBeNull();
    const tabs = screen.getByTestId('session-side-tabs');
    expect(within(screen.getByTestId('main-head')).getByTestId('session-side-tabs')).toBe(tabs);
    expect(screen.queryByTestId('session-side-toggle')).toBeNull();

    // Open Status
    await user.click(screen.getByTestId('session-side-tab-status'));
    expect(screen.getByTestId('session-side-tab-status')).toHaveAttribute('aria-pressed', 'true');
    const status = screen.getByTestId('session-side-status-panel');
    expect(status).toHaveAttribute('data-chrome', 'v08');
    expect(within(status).getByTestId('session-side-title')).toHaveTextContent('Status');
    expect(within(status).queryByTestId('session-side-tabs')).toBeNull();
    expect(screen.getByTestId('status-content')).toBeInTheDocument();
    expect(lastSessionSideTab()).toBe('status');

    // Switch to Files
    await user.click(screen.getByTestId('session-side-tab-file'));
    expect(screen.getByTestId('files-content')).toBeInTheDocument();
    expect(screen.getByTestId('session-side-title')).toHaveTextContent('Files');
    expect(lastSessionSideTab()).toBe('file');

    // Switch to Git -> Diff by default, then History sub-tab (inside Git only)
    await user.click(screen.getByTestId('session-side-tab-git'));
    expect(screen.getByTestId('git-diff-content')).toBeInTheDocument();
    expect(screen.queryByTestId('git-history-content')).toBeNull();
    expect(within(screen.getByTestId('session-side-git-panel')).getByTestId('session-git-subtabs')).toBeInTheDocument();
    expect(lastSessionSideTab()).toBe('git');

    await user.click(screen.getByTestId('session-git-tab-history'));
    expect(screen.getByTestId('git-history-content')).toBeInTheDocument();
    expect(screen.queryByTestId('git-diff-content')).toBeNull();

    // Clicking the active tab collapses the sidebar...
    await user.click(screen.getByTestId('session-side-tab-git'));
    expect(screen.queryByTestId('session-side-git-panel')).toBeNull();
    expect(screen.getByTestId('session-side-tab-git')).toHaveAttribute('aria-pressed', 'false');

    // ...and reopening Git keeps its History sub-tab.
    await user.click(screen.getByTestId('session-side-tab-git'));
    expect(screen.getByTestId('session-side-git-panel')).toBeInTheDocument();
    expect(screen.getByTestId('git-history-content')).toBeInTheDocument();
  });

  it('disables the tabs that are unavailable for this Session, with a tooltip', async () => {
    const user = userEvent.setup();
    render(<SessionHarness id="s3" git={false} />);
    expect(screen.getByTestId('session-side-tab-git')).toBeDisabled();
    expect(screen.getByTestId('session-side-tab-git')).toHaveAttribute('title', 'Not a Git repository');
    await user.click(screen.getByTestId('session-side-tab-status'));
    expect(screen.getByTestId('session-side-status-panel')).toBeInTheDocument();
  });

  it('re-uses existing sidebar state without auto-closing when setSessionSide switches tabs', () => {
    setSessionSide('s2', 'file');
    expect(lastSessionSideTab()).toBe('file');
    setSessionSide('s2', 'status');
    expect(lastSessionSideTab()).toBe('status');
  });
});

describe('PreviewPanel Cmd+W closes active preview tab and collapses when last closes', () => {
  it('closes the active preview tab on Meta+W and calls onEmptied on the final tab', async () => {
    const onEmptied = vi.fn();
    updatePreview(s => openPreview(s, { kind: 'file', workingTreeId: 'wt:1', path: 'a.ts' }, { pin: true }));
    updatePreview(s => openPreview(s, { kind: 'file', workingTreeId: 'wt:1', path: 'b.ts' }, { pin: true }));

    render(inApp(
      <PreviewPanel
        title={tab => (tab.ref.kind === 'file' ? tab.ref.path : tab.id)}
        render={tab => <div data-testid={`body-${tab.id}`}>{tab.id}</div>}
        onEmptied={onEmptied}
      />,
    ));

    const panel = screen.getByTestId('panel2-preview');
    expect(screen.getByTestId('preview-tab-file:wt:1:b.ts')).toBeInTheDocument();
    expect(screen.getByTestId('preview-tab-file:wt:1:a.ts')).toBeInTheDocument();

    // First Cmd+W closes active tab (b.ts); a.ts remains and onEmptied is not called.
    fireEvent.keyDown(panel, { key: 'w', metaKey: true });
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('preview-tab-file:wt:1:b.ts')).toBeNull();
    expect(screen.getByTestId('preview-tab-file:wt:1:a.ts')).toBeInTheDocument();
    expect(onEmptied).not.toHaveBeenCalled();

    // Second Cmd+W closes final tab (a.ts) and calls onEmptied.
    fireEvent.keyDown(panel, { key: 'w', metaKey: true });
    await act(async () => { await Promise.resolve(); });
    expect(onEmptied).toHaveBeenCalledTimes(1);
  });
});

describe('Panel 2 maximize hides only Panel 1 and preserves Left Sidebar', () => {
  function ShellHarness() {
    const ide = useIdeLayout();
    return inApp(
      <>
        <button type="button" data-testid="open-preview" onClick={() => ide.setRightView('preview')}>open</button>
        <button type="button" data-testid="toggle-left" onClick={() => ide.setSidebarCollapsed(!ide.layout.sidebar.collapsed)}>toggle</button>
        <IdeShell
          ide={ide}
          sidebar={<div data-testid="left-nav">Nav</div>}
          workbench={{
            describe: () => ({ title: 'Chat' }) as TabDescription,
            renderTab: () => null,
            renderEmpty: () => <div data-testid="panel1-empty">Panel 1</div>,
            tabMenu: () => [],
            stripMenu: () => [],
            onClose: vi.fn(),
          }}
          rightPanel={<div data-testid="panel2-body">Preview</div>}
        />
      </>,
    );
  }

  it('keeps the left sidebar open and independent when Panel 2 is maximized', async () => {
    const user = userEvent.setup();
    render(<ShellHarness />);
    await user.click(screen.getByTestId('open-preview'));
    const shell = screen.getByTestId('ide-shell');
    expect(screen.getByTestId('ide-sidebar')).toBeInTheDocument();
    expect(shell).not.toHaveClass('p2-full');

    await user.click(screen.getByTestId('panel2-fullscreen'));
    expect(shell).toHaveClass('p2-full');
    expect(shell).not.toHaveClass('side-closed');
    expect(screen.getByTestId('ide-sidebar')).toBeInTheDocument();

    // Toggling sidebar closed while maximized switches to full-width without exiting maximize
    await user.click(screen.getByTestId('toggle-left'));
    expect(shell).toHaveClass('p2-full');
    expect(shell).toHaveClass('side-closed');
    expect(screen.queryByTestId('ide-sidebar')).toBeNull();

    // Restoring Panel 2 leaves sidebar state untouched (still collapsed)
    await user.click(screen.getByTestId('panel2-fullscreen'));
    expect(shell).not.toHaveClass('p2-full');
    expect(shell).toHaveClass('side-closed');
  });
});

describe('BotPage unified sidebar (4 tabs, Connectors and Automations in Plugin, zero bottom-split)', () => {
  it('mounts BotPane in PanelSideDrawer with drag handle and no legacy main tabs', async () => {
    const { BotPage } = await import('../src/botsv8/BotPage.js');
    const botsStore = await import('../src/bots/bots-store.js');
    vi.spyOn(botsStore, 'useBotActivity').mockReturnValue({
      botId: 'b1',
      activity: 'idle',
      counts: { working: 0, needsYou: 0, watching: 2 },
      needsYou: [],
      working: [],
      watching: [
        { kind: 'automation', id: 'a1', title: 'Daily Digest', detail: 'Every day at 09:00', status: 'active', lastFiredAt: null, nextRunAt: null },
        { kind: 'connector', id: 'c1', title: 'GitHub Webhook', detail: 'Record only', status: 'active', lastFiredAt: null, nextRunAt: null },
      ],
      done: [],
      memoryUpdatedAt: null,
      context: null,
    } as unknown as PaBotActivityView);
    const bot = {
      id: 'b1', name: 'Ops Bot', instructions: '', agentId: 'cc', modelId: null, effort: null, createdAt: 1,
      sessionId: 's1', workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null,
      pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
    } as unknown as BotView;
    const detail = { bot, workItems: [], workers: [], followups: [], asks: [], interactions: [], events: [], automations: [], history: [] } as unknown as BotDetail;

    const user = userEvent.setup();
    render(inApp(
      <BotPage
        bot={bot}
        detail={detail}
        workspaceName={null}
        activity={<div data-testid="bot-chat">Bot conversation</div>}
        renderSession={() => null}
        actions={{
          openDm: vi.fn(),
          openMemory: vi.fn(),
          openSession: vi.fn(),
          editInstructions: vi.fn(),
          pause: vi.fn(),
          delete: vi.fn(),
        }}
      />,
    ));

    expect(screen.getByTestId('bot-chat')).toBeInTheDocument();
    expect(screen.queryByTestId('bot-tab-activity-button')).toBeNull();
    const side = screen.getByTestId('bot-side');
    expect(side).toHaveAttribute('data-chrome', 'v08');
    expect(screen.getByTestId('pane-resize-bot-inspector')).toBeInTheDocument();

    // The tabs (and the Bot settings entry) sit in the bot's main title row.
    const tabs = screen.getByTestId('bot-side-tabs');
    expect(tabs.closest('.bot8-head')).not.toBeNull();
    expect(within(tabs).getAllByRole('button').map(tab => tab.getAttribute('aria-label')))
      .toEqual(['Task', 'Plugin', 'Memory', 'Settings']);
    // G-05: labelled when wide; the CSS hides the label and shows the
    // data-tooltip when the head is narrow.
    for (const tab of within(tabs).getAllByRole('button')) {
      const label = tab.getAttribute('aria-label') ?? '';
      expect(tab).toHaveAttribute('data-tooltip', label);
      expect(tab.querySelector('.b8-htab-label')).toHaveTextContent(label);
      expect(tab.querySelector('svg')).not.toBeNull();
    }
    expect(within(side).queryByTestId('bot-side-tabs')).toBeNull();
    expect(within(side).queryAllByRole('tab')).toHaveLength(0);
    expect(within(side).getByTestId('bot-side-title')).toHaveTextContent('Task');

    const pane = screen.getByTestId('botpane');
    expect(within(pane).queryByTestId('botpane-connectors')).toBeNull();
    await user.click(screen.getByTestId('bot-side-tab-plugin'));
    expect(within(pane).getByTestId('botpane-connectors')).toHaveTextContent('GitHub Webhook');
    expect(within(screen.getByTestId('botpane')).getByTestId('botpane-automations')).toHaveTextContent('Daily Digest');

    // Bot settings opens in the SAME drawer card, switchable with the views.
    await user.click(screen.getByTestId('bot-side-tab-settings'));
    expect(screen.getByTestId('bot-side')).toContainElement(screen.getByTestId('gear-sheet'));
    expect(screen.getByTestId('bot-side-title')).toHaveTextContent('Settings');
    expect(screen.queryByTestId('botpane')).toBeNull();
    expect(screen.getAllByTestId('pane-resize-bot-inspector')).toHaveLength(1);
    await user.click(screen.getByTestId('bot-side-tab-memory'));
    expect(screen.queryByTestId('gear-sheet')).toBeNull();
    expect(screen.getByTestId('bot-side-title')).toHaveTextContent('Memory');
    // Clicking the active tab closes the sidebar.
    await user.click(screen.getByTestId('bot-side-tab-memory'));
    expect(screen.queryByTestId('bot-side')).toBeNull();
  });
});

// Keep Session type referenced for TS cleanliness
export type _SessionRef = Session;
