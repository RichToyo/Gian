/**
 * 0.8 Panels (M9 as superseded by Rev 3–5, mock 8): Panel 2 › Preview tabs,
 * a Session's own File · Git sidebar, and Panel 2 Fullscreen / Collapse.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import type { TabDescription } from '../src/components/shell/Workbench.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { PreviewPanel } from '../src/panels8/PreviewPanel.js';
import {
  __resetPreviewForTests,
  closePreview,
  getPreview,
  openPreview,
  pinPreview,
  prunePreview,
  updatePreview,
  type PreviewRef,
  type PreviewState,
  type PreviewTab,
} from '../src/panels8/preview-model.js';
import {
  __resetSessionSidesForTests,
  SessionFrame,
  SessionHeadToolsContext,
  SessionSideTabs,
  sessionSide,
  useSessionHeadTools,
} from '../src/panels8/SessionSide.js';
import { IdeShell } from '../src/workbench/IdeShell.js';
import { useIdeLayout } from '../src/workbench/use-ide-layout.js';

function inApp(node: ReactNode) {
  return <LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider>;
}

const empty: PreviewState = { tabs: [], activeId: null };
const fileA: PreviewRef = { kind: 'file', workingTreeId: 'wt', path: 'src/a.ts' };
const fileB: PreviewRef = { kind: 'file', workingTreeId: 'wt', path: 'src/b.ts' };
const fileC: PreviewRef = { kind: 'file', workingTreeId: 'wt', path: 'src/c.ts' };
const side: PreviewRef = { kind: 'sidechat', sideChatId: 'sc1', parentSessionId: 's1' };

beforeEach(() => {
  localStorage.clear();
  __resetPreviewForTests();
  __resetSessionSidesForTests();
});
afterEach(() => {
  __resetPreviewForTests();
  __resetSessionSidesForTests();
});

describe('Preview model', () => {
  it('replaces the ephemeral tab in place, pins on a second open, and always pins a Side Chat', () => {
    let state = openPreview(empty, fileA);
    expect(state.tabs.map(tab => [tab.id, tab.ephemeral])).toEqual([['file:wt:src/a.ts', true]]);
    state = openPreview(state, fileB);
    expect(state.tabs.map(tab => tab.id)).toEqual(['file:wt:src/b.ts']);
    state = openPreview(state, fileB, { pin: true });
    expect(state.tabs[0]!.ephemeral).toBe(false);
    state = openPreview(state, side);
    expect(state.tabs.map(tab => [tab.id, tab.ephemeral])).toEqual([['file:wt:src/b.ts', false], ['sidechat:sc1', false]]);
    state = openPreview(state, fileC);
    expect(state.activeId).toBe('file:wt:src/c.ts');
    expect(state.tabs).toHaveLength(3);
  });

  it('closes to the right neighbour, else the left, and prunes tabs whose subject is gone', () => {
    let state = openPreview(empty, fileA, { pin: true });
    state = openPreview(state, fileB, { pin: true });
    state = openPreview(state, side);
    state = { ...state, activeId: 'file:wt:src/b.ts' };
    state = closePreview(state, 'file:wt:src/b.ts');
    expect(state.activeId).toBe('sidechat:sc1');
    state = closePreview(state, 'sidechat:sc1');
    expect(state.activeId).toBe('file:wt:src/a.ts');
    state = openPreview(state, side);
    state = prunePreview(state, tab => tab.ref.kind !== 'sidechat');
    expect(state.tabs.map(tab => tab.id)).toEqual(['file:wt:src/a.ts']);
    expect(pinPreview(openPreview(empty, fileC), 'file:wt:src/c.ts').tabs[0]!.ephemeral).toBe(false);
  });

  it('restores file and Side Chat tabs after a reload, not documents', () => {
    updatePreview(state => openPreview(openPreview(openPreview(state, fileA, { pin: true }), side), { kind: 'doc', docId: 'd1', name: 'Diff: a.ts' }));
    expect(getPreview().tabs).toHaveLength(3);
    __resetPreviewForTests({ keepStorage: true });
    expect(getPreview().tabs.map(tab => tab.id)).toEqual(['file:wt:src/a.ts', 'sidechat:sc1']);
  });

  it('drops a stored tab that shows Settings, Automations or Connectors', () => {
    const page = (kind: string) => ({ id: `split:${kind}:`, ref: { kind: 'split', key: `${kind}:`, name: kind, tab: { kind } }, ephemeral: false });
    localStorage.setItem('gian.v08.preview', JSON.stringify({
      tabs: [page('settings'), { id: 'file:wt:src/a.ts', ref: fileA, ephemeral: false }, page('automations'), page('connectors')],
      activeId: 'split:settings:',
    }));
    __resetPreviewForTests({ keepStorage: true });
    expect(getPreview()).toEqual({ tabs: [{ id: 'file:wt:src/a.ts', ref: fileA, ephemeral: false }], activeId: 'file:wt:src/a.ts' });
  });
});

describe('PreviewPanel', () => {
  const title = (tab: PreviewTab) => (tab.ref.kind === 'file' ? tab.ref.path.split('/').at(-1)! : tab.ref.kind);

  it('shows the empty state, then its own tab row with italics for the ephemeral tab', async () => {
    render(inApp(<PreviewPanel title={title} render={tab => <p>body {tab.id}</p>} />));
    expect(screen.getByTestId('panel2-preview-empty')).toBeInTheDocument();
    act(() => { updatePreview(state => openPreview(state, fileA, { pin: true })); });
    act(() => { updatePreview(state => openPreview(state, fileB)); });
    const ephemeral = screen.getByTestId('preview-tab-file:wt:src/b.ts');
    expect(ephemeral).toHaveClass('ephemeral');
    expect(screen.getByTestId('preview-body')).toHaveTextContent('body file:wt:src/b.ts');
    fireEvent.doubleClick(ephemeral.querySelector('[role="tab"]')!);
    expect(screen.getByTestId('preview-tab-file:wt:src/b.ts')).not.toHaveClass('ephemeral');
    await userEvent.setup().click(screen.getByTestId('preview-tab-file:wt:src/a.ts').querySelector('[role="tab"]')!);
    expect(screen.getByTestId('preview-body')).toHaveTextContent('body file:wt:src/a.ts');
  });

  it('asks before closing a tab and keeps it when declined', async () => {
    const user = userEvent.setup();
    const onCloseTab = vi.fn<(tab: PreviewTab) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    updatePreview(state => openPreview(state, side));
    render(inApp(<PreviewPanel title={title} render={() => null} onCloseTab={onCloseTab} />));
    await user.click(screen.getByTestId('preview-close-sidechat:sc1'));
    expect(screen.getByTestId('preview-tab-sidechat:sc1')).toBeInTheDocument();
    await user.click(screen.getByTestId('preview-close-sidechat:sc1'));
    await waitFor(() => expect(screen.getByTestId('panel2-preview-empty')).toBeInTheDocument());
    expect(onCloseTab).toHaveBeenCalledTimes(2);
  });
});

describe('Session File · Git sidebar', () => {
  function Head({ sessionId }: { sessionId: string }) {
    return <div data-testid="head">{useSessionHeadTools(sessionId)}</div>;
  }
  function Session({ git }: { git: boolean }) {
    return (
      <SessionHeadToolsContext.Provider value={id => (id === 's1' ? <SessionSideTabs sessionId="s1" gitAvailable={git} /> : null)}>
        <SessionFrame
          sessionId="s1"
          root="/Users/owner/Code/gian"
          branchLine="feat/panels"
          gitAvailable={git}
          renderFiles={() => <p>tree</p>}
          renderGit={() => <p>changes</p>}
        >
          <Head sessionId="s1" />
          <Head sessionId="other" />
        </SessionFrame>
      </SessionHeadToolsContext.Provider>
    );
  }

  it('opens from the head Status | Files | Git tabs and never duplicates them inside the sidebar', async () => {
    const user = userEvent.setup();
    render(inApp(<Session git />));
    // The chat head carries the sidebar tabs (top right); no standalone
    // sidebar toggle icon is left.
    expect(screen.getAllByTestId('session-side-tabs')).toHaveLength(1);
    expect(screen.queryByTestId('session-side-toggle')).toBeNull();
    const tabs = screen.getByTestId('session-side-tabs');
    expect(within(screen.getAllByTestId('head')[0]!).getByTestId('session-side-tabs')).toBe(tabs);
    expect(within(tabs).getAllByRole('button').map(tab => tab.getAttribute('aria-label'))).toEqual(['Status', 'Files', 'Git']);
    expect(within(tabs).getAllByRole('button').map(tab => tab.getAttribute('data-tooltip'))).toEqual(['Status', 'Files', 'Git']);
    expect(screen.getByTestId('session-side-tab-file')).toHaveAttribute('aria-pressed', 'false');

    await user.click(screen.getByTestId('session-side-tab-file'));
    expect(screen.getByTestId('session-side-tab-file')).toHaveAttribute('aria-pressed', 'true');
    const filePanel = screen.getByTestId('session-side-file-panel');
    expect(filePanel).toHaveTextContent('tree');
    // Docked: the card's own head names the panel and closes it; the tab
    // strip is never repeated inside the card.
    expect(within(filePanel).getByTestId('session-side-title')).toHaveTextContent('Files');
    expect(within(filePanel).queryByTestId('session-side-tabs')).toBeNull();
    expect(within(filePanel).queryAllByRole('button', { name: 'Status' })).toHaveLength(0);
    expect(screen.getByTestId('session-side-root')).toHaveTextContent('~/Code/gian');
    expect(filePanel).toHaveTextContent('feat/panels');

    await user.click(screen.getByTestId('session-side-tab-git'));
    expect(screen.queryByTestId('session-side-file-panel')).toBeNull();
    expect(screen.getByTestId('session-side-git-panel')).toHaveTextContent('changes');
    expect(screen.getByTestId('session-side-title')).toHaveTextContent('Git');

    // Clicking the active tab closes the sidebar.
    await user.click(screen.getByTestId('session-side-tab-git'));
    expect(sessionSide('s1')).toBeNull();
    expect(screen.getByTestId('session-frame')).not.toHaveClass('has-side');

    // The card's close button closes it too.
    await user.click(screen.getByTestId('session-side-tab-status'));
    expect(screen.getByTestId('session-side-title')).toHaveTextContent('Status');
    await user.click(screen.getByTestId('session-side-close'));
    expect(sessionSide('s1')).toBeNull();
    expect(screen.getByTestId('session-side-tab-status')).toHaveAttribute('aria-pressed', 'false');
  });

  it('disables Git for a folder that is not a repository', async () => {
    const user = userEvent.setup();
    render(inApp(<Session git={false} />));
    expect(screen.getByTestId('session-side-tab-git')).toBeDisabled();
    expect(screen.getByTestId('session-side-tab-git')).toHaveAttribute('title', 'Not a Git repository');
    await user.click(screen.getByTestId('session-side-tab-status'));
    expect(screen.getByTestId('session-side-status-panel')).toBeInTheDocument();
  });
});

describe('Panel 2 Fullscreen and Collapse', () => {
  function Shell() {
    const ide = useIdeLayout();
    return (
      <>
        <button type="button" data-testid="open-p2" onClick={() => ide.setRightView('preview')}>p2</button>
        <IdeShell
          ide={ide}
          sidebar={<div data-testid="sidebar-body" />}
          onSelectView={vi.fn()}
          workbench={{ describe: () => ({ title: 'tab' }) as TabDescription, renderTab: () => null, renderEmpty: () => null, tabMenu: () => [], stripMenu: () => [], onClose: vi.fn() }}
          rightPanel={<div data-testid="p2-body" />}
        />
      </>
    );
  }

  it('fills the window, restores on Esc, and collapses Panel 2', async () => {
    const user = userEvent.setup();
    const { container } = render(inApp(<Shell />));
    await user.click(screen.getByTestId('open-p2'));
    const win = container.querySelector('.win')!;
    await user.click(screen.getByTestId('panel2-fullscreen'));
    expect(win).toHaveClass('p2-full');
    expect(screen.getByTestId('panel2-fullscreen')).toHaveAttribute('aria-pressed', 'true');
    await user.keyboard('{Escape}');
    expect(win).not.toHaveClass('p2-full');
    await user.click(screen.getByTestId('panel2-fullscreen'));
    await user.click(screen.getByTestId('panel2-collapse'));
    expect(screen.getByTestId('right-panel')).toHaveAttribute('hidden');
    expect(win).not.toHaveClass('p2-full');
    await user.click(screen.getByTestId('open-p2'));
    expect(win).not.toHaveClass('p2-full');
  });
});
