/**
 * 0.8 Panels (M9 as superseded by Rev 3–5, mock 8): Panel 2 › Preview tabs,
 * and Panel 2 Fullscreen / Collapse. What stands beside a session is in
 * side-views.test.tsx.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MenuProvider } from '../src/ui/index.js';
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
import { IdeShell } from '../src/workbench/IdeShell.js';
import { tabKey, type TabRef } from '../src/workbench/model.js';
import { useIdeLayout } from '../src/workbench/use-ide-layout.js';

function inApp(node: ReactNode) {
  return <LocaleProvider locale="en"><MenuProvider>{node}</MenuProvider></LocaleProvider>;
}

const empty: PreviewState = { tabs: [], activeId: null };
const fileA: PreviewRef = { kind: 'file', workingTreeId: 'wt', path: 'src/a.ts' };
const fileB: PreviewRef = { kind: 'file', workingTreeId: 'wt', path: 'src/b.ts' };
const fileC: PreviewRef = { kind: 'file', workingTreeId: 'wt', path: 'src/c.ts' };
const side: PreviewRef = { kind: 'sidechat', sideChatId: 'sc1', parentSessionId: 's1' };

beforeEach(() => {
  localStorage.clear();
  __resetPreviewForTests();
});
afterEach(() => {
  __resetPreviewForTests();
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

  it('restores a split tab with what the window can bring back itself: a session, a bot; a document by its path', () => {
    const split = (tab: TabRef) => ({ kind: 'split' as const, key: tabKey(tab), name: '', tab });
    const all: TabRef[] = [{ kind: 'chat', sessionId: 's1' }, { kind: 'bot', botId: 'b1' }, { kind: 'doc', docId: 'd2', path: '/tmp/notes.md' }, { kind: 'doc', docId: 'd3' }];
    updatePreview(state => all.reduce((next, tab) => openPreview(next, split(tab)), state));
    updatePreview(state => ({ ...state, activeId: 'split:bot:b1' }));
    __resetPreviewForTests({ keepStorage: true });
    expect(getPreview().tabs.map(tab => [tab.id, (tab.ref as { tab: TabRef }).tab, tab.ephemeral])).toEqual([
      ['split:chat:s1', all[0], false], ['split:bot:b1', all[1], false], ['split:file::/tmp/notes.md', { kind: 'file', workingTreeId: null, path: '/tmp/notes.md' }, false],
    ]);
    expect(getPreview().activeId).toBe('split:bot:b1');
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
  const face = (tab: PreviewTab) => ({ title: tab.ref.kind === 'file' ? tab.ref.path.split('/').at(-1)! : tab.ref.kind, icon: null });

  it('shows the empty state, then its own tab row with italics for the ephemeral tab', async () => {
    render(inApp(<PreviewPanel face={face} render={tab => <p>body {tab.id}</p>} />));
    expect(screen.getByTestId('panel2-preview-empty')).toBeInTheDocument();
    act(() => { updatePreview(state => openPreview(state, fileA, { pin: true })); });
    act(() => { updatePreview(state => openPreview(state, fileB)); });
    const ephemeral = screen.getByTestId('preview-tab-file:wt:src/b.ts');
    expect(ephemeral).toHaveClass('passing');
    expect(screen.getByTestId('preview-body')).toHaveTextContent('body file:wt:src/b.ts');
    fireEvent.doubleClick(ephemeral);
    expect(screen.getByTestId('preview-tab-file:wt:src/b.ts')).not.toHaveClass('passing');
    await userEvent.setup().click(screen.getByTestId('preview-tab-file:wt:src/a.ts'));
    expect(screen.getByTestId('preview-body')).toHaveTextContent('body file:wt:src/a.ts');
  });

  it('asks before closing a tab and keeps it when declined', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn<(tabs: PreviewTab[]) => Promise<PreviewTab[]>>()
      .mockResolvedValueOnce([])
      .mockImplementationOnce(async tabs => tabs);
    updatePreview(state => openPreview(state, side));
    render(inApp(<PreviewPanel face={face} render={() => null} onClose={onClose} />));
    await user.click(screen.getByTestId('preview-close-sidechat:sc1'));
    expect(screen.getByTestId('preview-tab-sidechat:sc1')).toBeInTheDocument();
    await user.click(screen.getByTestId('preview-close-sidechat:sc1'));
    await waitFor(() => expect(screen.getByTestId('panel2-preview-empty')).toBeInTheDocument());
    expect(onClose).toHaveBeenCalledTimes(2);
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
