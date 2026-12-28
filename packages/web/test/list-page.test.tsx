/**
 * A page with a list and one entry of it (ui/ListPage.tsx): Agents, Automations
 * and Connectors, opened from the rail and in Settings (v0.8.5).
 */
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ContentHead, ListPage, MenuProvider, PageBody, SideRow, SideSection, useListPage } from '../src/ui/index.js';
import { PageSlotsContext } from '../src/workbench/page-slots.js';
import { tipOf } from './ui.js';

let widths: ((width: number) => void)[] = [];
beforeEach(() => {
  widths = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(seen: ResizeObserverCallback) { widths.push(width => seen([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver)); }
    observe() {} unobserve() {} disconnect() {}
  });
});
afterEach(() => vi.unstubAllGlobals());
const wide = (width: number) => act(() => { for (const tell of widths) tell(width); });

const add = vi.fn();
const NAMES = ['Nightly', 'Weekly', 'Sweep'];
function Demo() {
  const [picked, pick] = useState<string | null>(null);
  const frame = useListPage(picked !== null, () => pick(null));
  const open = picked ?? (frame.narrow ? null : NAMES[0]!);
  return (
    <ListPage frame={frame} testId="demo" title="Automations" listLabel="All automations" add={{ name: 'New automation', testId: 'add', onClick: add }} head={<button type="button">Filter</button>}
              list={<SideSection id="s" label="Active">{NAMES.map(name => <SideRow key={name} name={name} current={open === name} onClick={() => pick(name)} />)}</SideSection>}>
      {open && <div className="page-entry"><ContentHead back={frame.back} title={open} /><PageBody label={open}>About {open}</PageBody></div>}
    </ListPage>
  );
}
const inApp = (node: ReactNode) => render(<LocaleProvider locale="en"><MenuProvider>{node}</MenuProvider></LocaleProvider>);
const row = (name: string) => screen.getByRole('button', { name });

describe('from the rail', () => {
  it('its list, "+" and filter are in the sidebar, and only the entry on the page', async () => {
    const [actions, head, list] = ['actions', 'head', 'list'].map(id => Object.assign(document.body.appendChild(document.createElement('div')), { id })) as [HTMLElement, HTMLElement, HTMLElement];
    inApp(<PageSlotsContext.Provider value={{ actions, head, list }}><Demo /></PageSlotsContext.Provider>);
    const button = within(actions).getByRole('button', { name: 'New automation' });
    expect([button.textContent, tipOf(button)]).toEqual(['', 'New automation']);
    await userEvent.click(button);
    expect(add).toHaveBeenCalledTimes(1);
    expect(head).toHaveTextContent('Filter');
    expect(within(list).getByRole('navigation', { name: 'All automations' })).toHaveAttribute('data-tip-side', 'right');
    expect(screen.getByRole('region', { name: 'Nightly' }).closest('.page-detail')).toBeInTheDocument();
    // The sidebar has the page's title; and however narrow the page is, its list is beside it.
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    wide(200);
    expect(screen.queryByTestId('page-list-back')).toBeNull();
    expect(screen.getByRole('region', { name: 'Nightly' })).toBeVisible();
    for (const node of [actions, head, list]) node.remove();
  });
});

describe('in Settings', () => {
  it('its list stands beside the entry, under the page’s title', () => {
    inApp(<Demo />);
    wide(900);
    const list = screen.getByRole('navigation', { name: 'All automations' });
    const title = screen.getByRole('heading', { level: 1, name: 'Automations' });
    expect(title.compareDocumentPosition(list)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(row('Nightly')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('region', { name: 'Nightly' })).toBeVisible();
    expect(screen.queryByTestId('page-list-back')).toBeNull();
  });

  it('where there is no room for both there is the list, then the entry with the way back', async () => {
    inApp(<Demo />);
    wide(599);
    expect(screen.getByTestId('demo')).toHaveAttribute('data-shows', 'list');
    expect(screen.queryByRole('region', { name: 'Nightly' })).toBeNull();
    await userEvent.click(row('Weekly'));
    expect(screen.getByTestId('demo')).toHaveAttribute('data-shows', 'entry');
    expect(screen.getByRole('region', { name: 'Weekly' })).toBeVisible();
    expect(screen.queryByRole('navigation', { name: 'All automations' })).toBeNull();
    // Room again: both, and what was picked stays.
    wide(600);
    expect(row('Weekly')).toHaveAttribute('aria-current', 'page');
    wide(599);
    await userEvent.click(screen.getByRole('button', { name: 'Back to the list' }));
    expect(row('Weekly')).toBeVisible();
    expect(screen.getByTestId('demo')).toHaveAttribute('data-shows', 'list');
  });

  it('the arrow keys, Home and End go through the list and open what they come to', async () => {
    inApp(<Demo />);
    wide(900);
    row('Nightly').focus();
    for (const [key, name] of [['{ArrowDown}', 'Weekly'], ['{End}', 'Sweep'], ['{ArrowDown}', 'Sweep'], ['{ArrowUp}', 'Weekly'], ['{Home}', 'Nightly']] as const) {
      await userEvent.keyboard(key);
      expect(row(name)).toHaveFocus();
      expect(screen.getByRole('region', { name })).toBeVisible();
    }
  });
});
