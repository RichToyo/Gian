/**
 * The search (v0.8.5) lies on its field in the top bar, starts with what was
 * looked for last, and keeps the keyboard. What it finds:
 * pal-001-command-palette.test.tsx and palette-messages.test.tsx.
 */
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '../src/components/CommandPalette.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { lastSearches, rememberSearch } from '../src/search/last-searches.js';
import { mockFetch } from './setup.js';

const CONTEXT = { hasActiveSession: true, workbenchActive: true, canGoBack: true, canGoForward: false, inspectorAvailable: true, browserAvailable: true };
const conversations = [{ id: 'build', title: 'Build', icon: '#' }];

function App({ query, field = true, spies = {} }: { query?: string; field?: boolean; spies?: { onClose?: () => void; onOpenConversation?: () => void; onCommand?: () => void } }) {
  const [open, setOpen] = useState(false);
  return (
    <LocaleProvider locale="en">
      <button type="button" {...(field && { 'data-testid': 'topbar-search' })} onClick={() => setOpen(true)}>Open it</button>
      <CommandPalette open={open} onClose={() => { spies.onClose?.(); setOpen(false); }} sessions={[]} workspaces={[]} context={CONTEXT} onNavigate={() => {}} onOpenSetting={() => {}}
                      onCommand={() => spies.onCommand?.()} conversations={conversations} onOpenConversation={() => spies.onOpenConversation?.()} onOpenMessage={() => {}} initialQuery={query} />
    </LocaleProvider>
  );
}
const input = () => screen.getByRole('combobox', { name: /Search/ });
const open = async (user: ReturnType<typeof userEvent.setup>) => { await user.click(screen.getByRole('button', { name: 'Open it' })); await waitFor(() => expect(input()).toHaveFocus()); };
const now = () => document.querySelector('.pal-row.is-now')?.textContent;

beforeEach(() => { mockFetch(async () => Response.json({ results: [], next_cursor: null, index_revision: 'r', coverage: { state: 'ready', complete: true, indexed: 1, pending: 0 } })); });
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

describe('its place', () => {
  it('is measured from the field in the top bar, and follows it', async () => {
    let box = { left: 398, width: 640 };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return { ...box, top: 0, bottom: 0, right: 0, height: 0, x: 0, y: 0, toJSON: () => null } as DOMRect; });
    render(<App />);
    await open(userEvent.setup());
    const panel = screen.getByRole('dialog', { name: 'Search' });
    expect([panel.style.getPropertyValue('--field-x'), panel.style.getPropertyValue('--field-w')]).toEqual(['398px', '640px']);
    box = { left: 210, width: 300 };
    fireEvent(window, new Event('resize'));
    await waitFor(() => expect(panel.style.getPropertyValue('--field-w')).toBe('300px'));
    // It is no child of the page's layout: nothing there moves for it.
    expect(panel.parentElement).toBe(document.body);
  });

  it('is in the middle where there is no such field', async () => {
    render(<App field={false} />);
    await open(userEvent.setup());
    expect(screen.getByRole('dialog', { name: 'Search' }).style.getPropertyValue('--field-x')).toBe('');
  });
});

describe('the last searches', () => {
  it('stand first, before a word is typed, and put their words back into the field', async () => {
    rememberSearch({ words: 'release notes' });
    rememberSearch({ words: 'rotate the key', im: true });
    const user = userEvent.setup();
    render(<App />);
    await open(user);
    const groups = [...document.querySelectorAll('.pal-section-head')].map(head => head.firstChild?.textContent);
    expect(groups[0]).toBe('Last searches');
    expect(now()).toBe('rotate the key in messages');
    await user.keyboard('{Enter}');
    expect(input()).toHaveValue('rotate the key');
    expect(input()).toHaveFocus();
    // One for messages only looks for messages only again.
    expect(screen.getByTestId('pal-filter-im')).toHaveAttribute('aria-pressed', 'true');
  });

  it('are what led to a choice, and what was typed when it closed; not a letter, and no command', async () => {
    const user = userEvent.setup();
    const spies = { onOpenConversation: vi.fn(), onCommand: vi.fn() };
    render(<App spies={spies} />);
    for (const [words, leave] of [['buil', '{Enter}'], ['x', '{Escape}'], ['no such thing', '{Escape}'], ['  ', '{Escape}']] as const) {
      await open(user);
      await user.type(input(), words);
      await user.keyboard(leave);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
    expect(spies.onOpenConversation).toHaveBeenCalledTimes(1);
    expect(lastSearches()).toEqual([{ words: 'no such thing' }, { words: 'buil' }]);
    await open(user);
    await user.type(input(), 'new session');
    await user.click(await screen.findByRole('option', { name: /New session/ }));
    expect(spies.onCommand).toHaveBeenCalledTimes(1);
    expect(lastSearches()).toHaveLength(2);
  });

  it('are kept however it closes: also when the app closes it (⌘K again, another page)', async () => {
    const user = userEvent.setup();
    const palette = (open: boolean) => <LocaleProvider locale="en">{open && <CommandPalette open onClose={() => {}} sessions={[]} workspaces={[]} context={CONTEXT} onNavigate={() => {}} onOpenSetting={() => {}} onCommand={() => {}} />}</LocaleProvider>;
    const view = render(palette(true));
    await user.type(input(), 'half a thought');
    view.rerender(palette(false));
    expect(lastSearches()).toEqual([{ words: 'half a thought' }]);
  });

  it('are five at most, each once, and one or all can be taken away', async () => {
    for (const words of ['one', 'two', 'three', 'four', 'five', 'six', 'Three']) rememberSearch({ words });
    expect(lastSearches().map(search => search.words)).toEqual(['Three', 'six', 'five', 'four', 'two']);
    const user = userEvent.setup();
    render(<App />);
    await open(user);
    await user.click(screen.getByRole('button', { name: /Remove.*six/ }));
    expect(lastSearches().map(search => search.words)).toEqual(['Three', 'five', 'four', 'two']);
    expect(screen.queryByText('six')).toBeNull();
    await user.click(screen.getByTestId('pal-last-clear'));
    expect(lastSearches()).toEqual([]);
    expect(screen.queryByText('Last searches')).toBeNull();
    expect(input()).toHaveFocus();
  });

  it('a store that holds something else breaks nothing', () => {
    for (const kept of ['{', '{"a":1}', '[null, 3, {"words": ""}, {"words": "ok", "im": "yes"}]']) {
      localStorage.setItem('gian.search.last', kept);
      expect(lastSearches()).toEqual(kept.startsWith('[') ? [{ words: 'ok' }] : []);
    }
  });
});

describe('the keyboard', () => {
  it('the arrows and Enter are the list’s; Enter of an input method and a key held down choose nothing', async () => {
    const user = userEvent.setup();
    const onOpenConversation = vi.fn();
    render(<App spies={{ onOpenConversation }} />);
    await open(user);
    await user.type(input(), 'build');
    expect(input()).toHaveAttribute('aria-activedescendant', document.querySelector('.pal-row.is-now')!.id);
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(input(), { key: 'Enter', repeat: true });
    expect(onOpenConversation).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(onOpenConversation).toHaveBeenCalledTimes(1);
  });

  it('Tab stays in the panel; Escape closes it from any button there, and the focus goes back', async () => {
    const user = userEvent.setup();
    render(<App />);
    await open(user);
    const panel = screen.getByRole('dialog', { name: 'Search' });
    for (let step = 0; step < 30; step++) { await user.tab(); expect(panel).toContainElement(document.activeElement as HTMLElement); }
    screen.getByTestId('pal-filter-im').focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open it' })).toHaveFocus());
  });

  it('a click beside it closes it and does nothing else', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<App spies={{ onClose }} />);
    await open(user);
    await user.click(document.querySelector('.pal-overlay')!);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(within(document.body).queryByRole('dialog')).toBeNull();
  });
});
