/**
 * Preview, Browser and Terminal have the window's row of tabs (TabRow.tsx):
 * its keys, middle click, menu and dragging, each with what its own things can
 * do on top.
 */
import { useEffect } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MenuProvider } from '../src/ui/index.js';
import { Sheet, type SheetTab } from '../src/components/Sheet.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { PreviewPanel } from '../src/panels8/PreviewPanel.js';
import { __resetPreviewForTests, getPreview, openPreview, updatePreview, type PreviewRef, type PreviewTab } from '../src/panels8/preview-model.js';
import { setTabDirty } from '../src/workbench/dirty-tabs.js';

// jsdom has no PointerEvent: a MouseEvent carries the coordinates.
if (typeof window.PointerEvent === 'undefined') {
  (window as unknown as { PointerEvent: typeof MouseEvent }).PointerEvent = class extends MouseEvent {} as typeof MouseEvent;
}

const term = (id: string, name: string): SheetTab => ({ id, group: 'term', name, kind: 'term', icoKind: 'term', ico: '$' });
const page = (id: string, name: string): SheetTab => ({ id, group: 'browser', name, kind: 'browser', icoKind: 'browser', ico: '' });

const actions = {
  activateTab: vi.fn(),
  closeTab: vi.fn(),
  pinTab: vi.fn(),
  setTabViewMode: vi.fn(),
  setTabName: vi.fn(),
  reorderTab: vi.fn(),
  reloadTab: vi.fn(),
  duplicateTab: vi.fn(),
  killTab: vi.fn(),
};

function renderGroup(tabs: SheetTab[], group: 'term' | 'browser', onAddTab = vi.fn()) {
  render(
    <LocaleProvider locale="en">
      <MenuProvider>
        <Sheet tabs={tabs} activeByGroup={{ [group]: tabs[0]!.id }} activeGroup={group} actions={actions} onAddTab={onAddTab}
               renderTab={() => <div />} />
      </MenuProvider>
    </LocaleProvider>,
  );
  return onAddTab;
}

/** The menu says the key that does it. */
const CLOSE = expect.stringMatching(/^Close(⌘W|Ctrl.?W)?$/);
const menuLabels = () => within(screen.getByRole('menu')).getAllByRole('menuitem').map(item => item.textContent?.trim());

/** A page with edits nobody has saved. */
function Edited({ tab: edited, dirty }: { tab: string; dirty: boolean }) {
  useEffect(() => {
    if (dirty) setTabDirty(edited, async () => true);
    return () => setTabDirty(edited, null);
  }, [edited, dirty]);
  return null;
}

describe('the tabs of Browser and Terminal', () => {
  beforeEach(() => vi.clearAllMocks());

  it('is the row of the window, with a + behind the tabs', () => {
    const onAddTab = renderGroup([term('a', 'zsh'), term('b', 'zsh #2')], 'term');
    const strip = screen.getByTestId('sheet-strip-term');
    expect(strip).toHaveClass('wtabs');
    expect(within(strip).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['zsh', 'zsh #2']);
    expect(within(strip).getAllByRole('tab')[0]).toHaveClass('wtab', 'on');
    const add = within(strip).getByTestId('sheet-add-term');
    fireEvent.click(add);
    expect(onAddTab).toHaveBeenCalledWith('term');
  });

  it('offers Rename, Kill process and the close items on a terminal tab; Rename edits the title in place', () => {
    renderGroup([term('a', 'zsh'), term('b', 'zsh #2')], 'term');
    fireEvent.contextMenu(screen.getAllByRole('tab')[1]!);
    expect(menuLabels()).toEqual(['Rename…', 'Kill process', CLOSE, 'Close others', 'Close all']);
    fireEvent.click(screen.getByRole('menuitem', { name: /Kill process/ }));
    expect(actions.killTab).toHaveBeenCalledWith('b');

    fireEvent.contextMenu(screen.getAllByRole('tab')[1]!);
    fireEvent.click(screen.getByRole('menuitem', { name: /Rename/ }));
    const input = screen.getByRole('textbox', { name: 'Rename' });
    expect(input).toHaveFocus();
    expect(input).toHaveValue('zsh #2');
    fireEvent.change(input, { target: { value: 'server' } });
    // Enter that only picks a word of an input method ends nothing.
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(actions.setTabName).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(actions.setTabName).toHaveBeenCalledWith('b', 'server');

    fireEvent.contextMenu(screen.getAllByRole('tab')[0]!);
    fireEvent.click(screen.getByRole('menuitem', { name: /Close others/ }));
    expect(actions.closeTab).toHaveBeenCalledWith('b');
    expect(actions.closeTab).not.toHaveBeenCalledWith('a');
  });

  it('offers Reload and Duplicate on a browser tab', () => {
    renderGroup([page('p', 'Docs')], 'browser');
    fireEvent.contextMenu(screen.getByRole('tab'));
    expect(menuLabels()).toEqual(['Reload', 'Duplicate', CLOSE, 'Close others', 'Close all']);
    fireEvent.click(screen.getByRole('menuitem', { name: /Reload/ }));
    expect(actions.reloadTab).toHaveBeenCalledWith('p');
    fireEvent.contextMenu(screen.getByRole('tab'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Duplicate/ }));
    expect(actions.duplicateTab).toHaveBeenCalledWith('p');
  });

  it('drags a tab to another place in the row', () => {
    renderGroup([term('a', 'zsh'), term('b', 'zsh #2')], 'term');
    const first = screen.getAllByRole('tab')[0]!;
    fireEvent.pointerDown(first, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 12 });
    fireEvent.pointerUp(window, { clientX: 80, clientY: 12 });
    expect(actions.reorderTab).toHaveBeenCalledWith('a', 1);
    // A drag is no click.
    expect(actions.activateTab).not.toHaveBeenCalled();
  });
});

describe('the tabs of Preview', () => {
  const file = (path: string): PreviewRef => ({ kind: 'file', workingTreeId: 'wt', path });
  const id = (path: string) => `file:wt:${path}`;
  const order = () => getPreview().tabs.map(tab => tab.ref.kind === 'file' ? tab.ref.path : tab.id);
  const tab = (path: string) => screen.getByTestId(`preview-tab-${id(path)}`);
  const menuOf = (path: string) => { fireEvent.contextMenu(tab(path)); return menuLabels(); };
  const pick = (name: RegExp) => fireEvent.click(screen.getByRole('menuitem', { name }));

  function show(props: Partial<React.ComponentProps<typeof PreviewPanel>> = {}, passing = false) {
    for (const path of ['a.ts', 'b.ts', 'c.ts']) updatePreview(state => openPreview(state, file(path), { pin: !passing || path !== 'c.ts' }));
    render(
      <LocaleProvider locale="en">
        <MenuProvider>
          <PreviewPanel face={({ ref }) => ({ title: ref.kind === 'file' ? ref.path : ref.kind, icon: null })} render={shown => <p>{shown.id}</p>} {...props} />
        </MenuProvider>
      </LocaleProvider>,
    );
  }
  beforeEach(() => __resetPreviewForTests());

  it('is the row of the window: arrow keys go along it, Enter shows, Delete and a middle click close', async () => {
    show();
    expect(screen.getByTestId('preview-tabs')).toHaveClass('wtabs');
    expect(tab('c.ts')).toHaveAttribute('aria-selected', 'true');
    act(() => tab('c.ts').focus());
    fireEvent.keyDown(tab('c.ts'), { key: 'ArrowRight' });
    expect(tab('a.ts')).toHaveFocus();
    fireEvent.keyDown(tab('a.ts'), { key: 'Enter' });
    expect(tab('a.ts')).toHaveAttribute('aria-selected', 'true');
    expect(document.getElementById(tab('a.ts').getAttribute('aria-controls')!)).toHaveTextContent('file:wt:a.ts');
    fireEvent.keyDown(tab('a.ts'), { key: 'Delete' });
    await waitFor(() => expect(order()).toEqual(['b.ts', 'c.ts']));
    fireEvent(tab('c.ts'), new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    await waitFor(() => expect(order()).toEqual(['b.ts']));
  });

  it('drags a tab to another place', () => {
    show();
    fireEvent.pointerDown(tab('a.ts'), { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 12 });
    fireEvent.pointerUp(window, { clientX: 80, clientY: 12 });
    expect(order()).toEqual(['b.ts', 'c.ts', 'a.ts']);
    expect(getPreview().activeId).toBe(id('c.ts'));
  });

  it('has a menu: Keep open for the one in italics, closing, and what the App adds', async () => {
    const own = vi.fn();
    show({ menu: shown => [{ id: 'own', label: `Show ${shown.id}`, onSelect: own }] }, true);
    expect(tab('c.ts')).toHaveClass('passing');
    expect(menuOf('c.ts')).toEqual(['Keep open', CLOSE, 'Close others', 'Close all', `Show ${id('c.ts')}`]);
    pick(/^Show/);
    expect(own).toHaveBeenCalled();
    menuOf('c.ts');
    pick(/Keep open/);
    expect(tab('c.ts')).not.toHaveClass('passing');
    expect(menuOf('c.ts')).toEqual([CLOSE, 'Close others', 'Close all', `Show ${id('c.ts')}`]);
    pick(/Close others/);
    await waitFor(() => expect(order()).toEqual(['c.ts']));
  });

  it('Close all asks once with all of them, and keeps what may not go', async () => {
    const onClose = vi.fn((tabs: PreviewTab[]) => tabs.filter(shown => shown.id !== id('b.ts')));
    const onEmptied = vi.fn();
    show({ onClose, onEmptied });
    menuOf('a.ts');
    pick(/Close all/);
    await waitFor(() => expect(order()).toEqual(['b.ts']));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(getPreview().activeId).toBe(id('b.ts'));
    expect(onEmptied).not.toHaveBeenCalled();
  });

  it('says that a file isn’t saved, in the place of the ×', async () => {
    show({ render: shown => <Edited tab={`preview:${shown.id}`} dirty={shown.id === id('c.ts')} /> });
    await waitFor(() => expect(within(tab('c.ts')).getByRole('img', { name: 'Unsaved changes' })).toBeInTheDocument());
    expect(within(tab('a.ts')).queryByRole('img', { name: 'Unsaved changes' })).toBeNull();
  });
});
