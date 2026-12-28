/**
 * v0.8.5: a file in a message. Its whole card opens it in Preview, with the
 * same clicks, the same tab and the same menu as in "Files"; nothing is saved
 * without being asked for.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dismissToast, getSnapshot } from '../src/feedback.js';
import { MessageSelectionContext, RootRow, type MessageSelection } from '../src/conversations/ConversationMessages.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { sharedFiles } from '../src/conversations/HistoryRows.js';
import type { HistoryItem } from '../src/conversations/history-client.js';
import type { ConversationRoot } from '../src/conversations/shared-types.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SentAttachments, type RowAttachment } from '../src/im-composer/SentAttachments.js';
import { clearSent, rememberSent } from '../src/im-composer/sent.js';
import { PreviewRouteContext, type PreviewRoute } from '../src/panels8/preview-routing.js';
import { markFileGone } from '../src/panels8/shared-file.js';
import { MenuProvider } from '../src/ui/index.js';

const file = (ref: string, name: string): RowAttachment => ({ ref, name, kind: 'file' });
const address = (ref: string) => `/api/pa/channels/build/entries/e1/attachments/${ref}`;
type Props = Partial<Parameters<typeof SentAttachments>[0]>;
let route: PreviewRoute;
let asked: string[];
let saved: Array<{ href: string; name: string }>;

const page = (props: Props) => (
  <LocaleProvider><MenuProvider>
    <PreviewRouteContext.Provider value={route}>
      <SentAttachments entryId="e1" testId="sent" attachmentUrl={address} attachments={[]} {...props} />
    </PreviewRouteContext.Provider>
  </MenuProvider></LocaleProvider>
);
const card = (ref: string) => screen.getByTestId(`sent-file-${ref}`);
const toasts = () => getSnapshot().toasts.map(toast => toast.message);

beforeEach(() => {
  route = { openPath: vi.fn(), openAttachment: vi.fn(), openUrl: vi.fn(() => true) };
  asked = [];
  saved = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    asked.push(`${init.method ?? 'GET'} ${url}`);
    return new Response(null, { status: url.includes('/gone') ? 404 : 200 });
  }));
  // jsdom goes nowhere; what a download would take is written down.
  document.addEventListener('click', event => {
    const link = (event.target as Element).closest('a[download]');
    if (!link) return;
    event.preventDefault();
    saved.push({ href: link.getAttribute('href')!, name: link.getAttribute('download')! });
  }, { capture: true, signal: (stop = new AbortController()).signal });
});
let stop: AbortController;
afterEach(() => {
  stop.abort();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearSent();
  act(() => { for (const toast of getSnapshot().toasts) dismissToast(toast.id); });
});

describe('the card of a sent file', () => {
  it('is one button with the file’s name, and a click opens it as a passing tab', async () => {
    const user = userEvent.setup();
    render(page({ attachments: [file('f-1', 'the "final" plan (2).md')] }));
    const open = within(card('f-1')).getByRole('button', { name: 'the "final" plan (2).md' });
    // The whole name on hover; no arrow, nothing that saves.
    expect(open).toHaveAttribute('data-tip', 'the "final" plan (2).md');
    expect(card('f-1').querySelector('a')).toBeNull();
    expect(within(card('f-1')).getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['the "final" plan (2).md', 'More actions for the "final" plan (2).md']);
    await user.click(open);
    expect(route.openAttachment).toHaveBeenCalledTimes(1);
    expect(route.openAttachment).toHaveBeenLastCalledWith({ key: 'e1:f-1', name: 'the "final" plan (2).md', url: address('f-1') }, { pin: false });
    expect([asked, saved]).toEqual([[], []]);
  });

  it('stays open with Cmd, with a double click, and opens with Enter', async () => {
    const user = userEvent.setup();
    render(page({ attachments: [file('f-1', 'plan.md')] }));
    const open = screen.getByRole('button', { name: 'plan.md' });
    fireEvent.click(open, { metaKey: true });
    expect(route.openAttachment).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'e1:f-1' }), { pin: true });
    await user.dblClick(open);
    expect(route.openAttachment).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'e1:f-1' }), { pin: true });
    act(() => open.focus());
    await user.keyboard('{Enter}');
    expect(route.openAttachment).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'e1:f-1' }), { pin: false });
    expect(saved).toEqual([]);
  });

  it('keeps a frame and Preview’s edge from taking the second click, until it is there or can’t come any more', () => {
    expect(readFileSync('src/styles/panels-v08.css', 'utf8')).toContain('body.second-click :is(iframe, [role="separator"]) { pointer-events: none; }');
    vi.useFakeTimers();
    try {
      render(page({ attachments: [file('f-1', 'plan.pdf')] }));
      const open = screen.getByRole('button', { name: 'plan.pdf' });
      const press = () => { fireEvent.mouseDown(open, { detail: 1 }); fireEvent.click(open, { detail: 1 }); };
      press();
      expect(document.body).toHaveClass('second-click');
      fireEvent.mouseDown(document.body, { detail: 2 });
      expect(document.body).not.toHaveClass('second-click');
      expect(route.openAttachment).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'e1:f-1' }), { pin: true });
      press();
      vi.advanceTimersByTime(500);
      // Another click waits for its own second one.
      press();
      vi.advanceTimersByTime(500);
      expect(document.body).toHaveClass('second-click');
      vi.advanceTimersByTime(200);
      expect(document.body).not.toHaveClass('second-click');
    } finally { vi.useRealTimers(); }
  });

  it('keeps the file of a double click, though the page moves under the pointer', () => {
    const other = vi.fn();
    render(<>{page({ attachments: [file('f-1', 'plan.md'), file('f-2', 'log.txt')] })}<button type="button" onMouseDown={other} onClick={other} onDoubleClick={other}>Other</button></>);
    const open = screen.getByRole('button', { name: 'plan.md' });
    // Preview opens and takes its room: the second click lands on something else.
    for (const under of [screen.getByRole('button', { name: 'log.txt' }), screen.getByRole('button', { name: 'Other' })]) {
      vi.mocked(route.openAttachment).mockClear();
      fireEvent.mouseDown(open, { detail: 1 });
      fireEvent.click(open, { detail: 1 });
      fireEvent.mouseDown(under, { detail: 2 });
      fireEvent.click(under, { detail: 2 });
      fireEvent.doubleClick(under, { detail: 2 });
      expect(vi.mocked(route.openAttachment).mock.calls.map(([to, how]) => [to.key, how?.pin])).toEqual([['e1:f-1', false], ['e1:f-1', true]]);
    }
    expect(other).not.toHaveBeenCalled();
    // A key is nobody's second click, and the next click is its own.
    fireEvent.click(screen.getByRole('button', { name: 'Other' }), { detail: 0 });
    expect(other).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(open, { detail: 1 });
    fireEvent.click(open, { detail: 1 });
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Other' }), { detail: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Other' }), { detail: 1 });
    expect(other).toHaveBeenCalledTimes(3);
    expect(route.openAttachment).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'e1:f-1' }), { pin: false });
  });

  it('has the tab that "Files" has for the same file', () => {
    const item = { entryId: 'e1', files: [{ id: 'f-1', kind: 'file', name: 'plan.md', type: '', size: 1, url: '/api/pa/channels/build/attachments/f-1' }] } as unknown as HistoryItem;
    render(page({ attachments: [file('f-1', 'plan.md')] }));
    fireEvent.click(screen.getByRole('button', { name: 'plan.md' }));
    expect(vi.mocked(route.openAttachment).mock.calls[0]![0].key).toBe(sharedFiles([item], 'file')[0]!.key);
  });

  it.each([
    ['the "…"', (open: HTMLElement) => fireEvent.click(within(open.parentElement!).getByRole('button', { name: 'More actions for plan.md' }))],
    ['a right click', (open: HTMLElement) => fireEvent.contextMenu(open)],
    ['a right click on the "…"', (open: HTMLElement) => fireEvent.contextMenu(within(open.parentElement!).getByRole('button', { name: 'More actions for plan.md' }))],
    ['Shift+F10', (open: HTMLElement) => fireEvent.keyDown(open, { key: 'F10', shiftKey: true })],
  ])('has its menu with %s: a tab that stays, and a download that asks first and comes once', async (_how, menuOf) => {
    const user = userEvent.setup();
    const message = vi.fn();
    render(<div onContextMenu={message}>{page({ attachments: [file('f-1', 'plan.md')] })}</div>);
    const open = screen.getByRole('button', { name: 'plan.md' });
    menuOf(open);
    expect(within(await screen.findByRole('menu')).getAllByRole('menuitem').map(entry => entry.textContent)).toEqual(['Open in new tab', 'Download']);
    // The message's own menu stays away.
    expect(message).not.toHaveBeenCalled();
    await user.click(screen.getByRole('menuitem', { name: 'Open in new tab' }));
    expect(route.openAttachment).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'e1:f-1' }), { pin: true });
    menuOf(open);
    await user.click(await screen.findByRole('menuitem', { name: 'Download' }));
    await waitFor(() => expect(saved).toEqual([{ href: `${address('f-1')}?download=1`, name: 'plan.md' }]));
    expect(asked).toEqual([`HEAD ${address('f-1')}`]);
    expect(route.openAttachment).toHaveBeenCalledTimes(1);
  });

  it('says that the file is gone, whoever found out, and saves no error page', async () => {
    const user = userEvent.setup();
    render(page({ attachments: [file('gone-1', 'old.zip'), file('gone-2', 'older.zip')] }));
    // "Files" knows it by the address of the conversation.
    act(() => markFileGone('/api/pa/channels/build/attachments/gone-1'));
    expect(within(card('gone-1')).getByTestId('file-gone')).toHaveTextContent('This file isn’t there any more');
    expect(within(card('gone-1')).getByRole('button', { name: 'old.zip. This file isn’t there any more' })).toBeInTheDocument();
    expect(within(card('gone-2')).queryByTestId('file-gone')).toBeNull();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'older.zip' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Download' }));
    expect(await within(card('gone-2')).findByTestId('file-gone')).toBeInTheDocument();
    expect(saved).toEqual([]);
    expect(toasts()).toEqual(['older.zip isn’t there any more.']);
  });

  it('opens a long paste that went as a file, after a restart too', () => {
    render(page({ attachments: [file('p-1', 'pasted-text-1798445903406.txt')] }));
    fireEvent.click(within(screen.getByTestId('sent-paste-p-1')).getByRole('button', { name: 'Pasted text' }));
    expect(route.openAttachment).toHaveBeenLastCalledWith({ key: 'e1:p-1', name: 'pasted-text-1798445903406.txt', url: address('p-1') }, { pin: false });
    expect(within(screen.getByTestId('sent-paste-p-1')).getByRole('button', { name: 'More actions for Pasted text' })).toBeInTheDocument();
  });

  it('picks the message while messages are being picked', () => {
    render(page({ attachments: [file('f-1', 'plan.md'), file('p-1', 'pasted-text-1.txt')], context: [{ type: 'file', id: 'c1', path: '/Users/me/notes.md', name: 'notes.md' }], picking: true }));
    expect(screen.getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['Copy the path of notes.md']);
  });

  it('is told so by its row: a click on it picks the message and opens nothing', () => {
    const toggle = vi.fn();
    const adapter = fixtureConversations();
    const history = adapter.scenes[0]!.history as unknown as { items: ConversationRoot[] };
    const message = { ...history.items.find(item => item.id === 'question')!, attachments: [{ ref: 'f-1', name: 'plan.md', kind: 'file' }] } as unknown as ConversationRoot;
    const row = (selection: MessageSelection | null) => (
      <LocaleProvider><MenuProvider><PreviewRouteContext.Provider value={route}><MessageSelectionContext.Provider value={selection}>
        <RootRow root={message} bots={new Map()} channelId="build" />
      </MessageSelectionContext.Provider></PreviewRouteContext.Provider></MenuProvider></LocaleProvider>
    );
    const { rerender } = render(row({ selected: new Set(), toggle }));
    fireEvent.click(screen.getByText('plan.md'));
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(route.openAttachment).not.toHaveBeenCalled();
    rerender(row(null));
    fireEvent.click(screen.getByText('plan.md'));
    expect(route.openAttachment).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveBeenCalledTimes(1);
  });
});

describe('a path on this Mac', () => {
  it('opens a file and still copies its path; a folder does what it did', async () => {
    render(page({ context: [{ type: 'file', id: 'c1', path: '/Users/me/acme/notes.md', name: 'notes.md' }, { type: 'folder', id: 'c2', path: '/Users/me/acme', name: 'acme' }] }));
    const open = screen.getByRole('button', { name: 'notes.md' });
    expect(open).toHaveAttribute('data-tip', '/Users/me/acme/notes.md');
    fireEvent.click(open);
    expect(route.openPath).toHaveBeenLastCalledWith('/Users/me/acme/notes.md', { pin: false });
    fireEvent.doubleClick(open);
    expect(route.openPath).toHaveBeenLastCalledWith('/Users/me/acme/notes.md', { pin: true });
    expect(screen.getByRole('button', { name: 'Copy the path of notes.md' })).toBeInTheDocument();
    expect(within(screen.getByTestId('sent-path-c2')).getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['Copy the path of acme']);
  });

  it('is one card with the file that the Host took along', () => {
    rememberSent('e1', { uploads: [], pastes: [], paths: [{ type: 'file', id: 'c1', path: '/Users/me/acme/notes.md', name: 'notes.md' }] });
    render(page({ attachments: [file('f-1', 'notes.md')] }));
    expect(screen.queryByTestId('sent-path-c1')).toBeNull();
    fireEvent.click(within(card('f-1')).getByRole('button', { name: 'notes.md' }));
    expect(route.openAttachment).toHaveBeenLastCalledWith({ key: 'e1:f-1', name: 'notes.md', url: address('f-1') }, { pin: false });
    expect(within(card('f-1')).getByRole('button', { name: 'Copy the path of notes.md' })).toBeInTheDocument();
  });
});

describe('a file that has no address yet', () => {
  const upload = (id: string, name: string) => ({ id, kind: 'file' as const, source: 'pick' as const, name, mime: '', size: 3, previewUrl: null, state: 'ready' as const, path: null, error: null });

  it('waits with the click, and opens as soon as the message is back with it', () => {
    rememberSent('e1', { uploads: [upload('u-1', 'plan.md'), upload('u-2', 'log.txt')], pastes: [], paths: [] });
    const { rerender } = render(page({}));
    fireEvent.click(screen.getByRole('button', { name: 'log.txt' }), { metaKey: true });
    expect(screen.getByRole('button', { name: 'log.txt' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'plan.md' })).not.toHaveAttribute('aria-busy');
    expect(route.openAttachment).not.toHaveBeenCalled();
    rerender(page({ attachments: [file('f-1', 'plan.md'), file('f-2', 'log.txt')] }));
    expect(route.openAttachment).toHaveBeenCalledTimes(1);
    expect(route.openAttachment).toHaveBeenCalledWith({ key: 'e1:f-2', name: 'log.txt', url: address('f-2') }, { pin: true });
    expect(screen.getByRole('button', { name: 'log.txt' })).not.toHaveAttribute('aria-busy');
  });

  it('says so when it takes too long, and doesn’t open later on its own', () => {
    vi.useFakeTimers();
    rememberSent('e1', { uploads: [upload('u-1', 'plan.md')], pastes: [], paths: [] });
    const { rerender } = render(page({}));
    fireEvent.click(screen.getByRole('button', { name: 'plan.md' }));
    act(() => { vi.advanceTimersByTime(15_000); });
    expect(toasts()).toEqual(['plan.md isn’t here yet. Try again in a moment.']);
    rerender(page({ attachments: [file('f-1', 'plan.md')] }));
    expect(route.openAttachment).not.toHaveBeenCalled();
  });
});
