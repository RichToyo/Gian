/**
 * The right panel's Browser and Terminal tabs use the main panes' folder
 * tabs: right-click menus (Close, Close others, Close all, plus Reload /
 * Duplicate for the browser, Rename / Kill for a terminal), drag to
 * reorder, and "+" as a quiet icon at the strip's right end.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { Sheet, type SheetTab } from '../src/components/Sheet.js';
import { LocaleProvider } from '../src/i18n/index.js';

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
      <ContextMenuProvider>
        <Sheet tabs={tabs} activeByGroup={{ [group]: tabs[0]!.id }} activeGroup={group} actions={actions} onAddTab={onAddTab}
               renderTab={() => <div />} />
      </ContextMenuProvider>
    </LocaleProvider>,
  );
  return onAddTab;
}

const menuLabels = () => within(screen.getByRole('menu')).getAllByRole('menuitem').map(item => item.textContent?.trim());

describe('right panel tab strip', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders Terminal tabs as folder tabs with "+" at the right end', () => {
    const onAddTab = renderGroup([term('a', 'zsh'), term('b', 'zsh #2')], 'term');
    const strip = screen.getByTestId('sheet-strip-term');
    expect(strip).toHaveClass('strip');
    expect(within(strip).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['zsh', 'zsh #2']);
    expect(within(strip).getAllByRole('tab')[0]).toHaveClass('tab', 'on');
    const add = within(strip).getByTestId('sheet-add-term');
    expect(add.closest('.strip-acts')).not.toBeNull();
    fireEvent.click(add);
    expect(onAddTab).toHaveBeenCalledWith('term');
  });

  it('offers Rename, Kill process and the close items on a terminal tab; Rename edits the title in place', () => {
    renderGroup([term('a', 'zsh'), term('b', 'zsh #2')], 'term');
    fireEvent.contextMenu(screen.getAllByRole('tab')[1]!);
    expect(menuLabels()).toEqual(['Rename…', 'Kill process', 'Close', 'Close others', 'Close all']);
    fireEvent.click(screen.getByRole('menuitem', { name: /Kill process/ }));
    expect(actions.killTab).toHaveBeenCalledWith('b');

    fireEvent.contextMenu(screen.getAllByRole('tab')[1]!);
    fireEvent.click(screen.getByRole('menuitem', { name: /Rename/ }));
    const input = screen.getByRole('textbox', { name: 'zsh #2' });
    fireEvent.change(input, { target: { value: 'server' } });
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
    expect(menuLabels()).toEqual(['Reload', 'Duplicate', 'Close', 'Close others', 'Close all']);
    fireEvent.click(screen.getByRole('menuitem', { name: /Reload/ }));
    expect(actions.reloadTab).toHaveBeenCalledWith('p');
    fireEvent.contextMenu(screen.getByRole('tab'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Duplicate/ }));
    expect(actions.duplicateTab).toHaveBeenCalledWith('p');
  });

  it('drags a tab to reorder it within the strip', () => {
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
