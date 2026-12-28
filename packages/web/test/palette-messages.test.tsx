/**
 * v0.8.4: Cmd+K finds the messages of every channel and direct message (GET
 * /api/im/search), next to what it always found. The Host is
 * harness/acceptance/history-seed.ts behind a stubbed fetch.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SearchResult } from '@gian/shared';
import { historyReply, type SeedHost, type SeedMessage } from '../harness/acceptance/history-seed.js';
import { CommandPalette } from '../src/components/CommandPalette.js';
import { SEARCH_MAX_QUERY } from '../src/conversations/history-client.js';
import type { SearchHit } from '../src/conversations/search-client.js';
import { BUILDING_POLL_MS } from '../src/conversations/use-global-search.js';
import { choose, optionsOf } from './select.js';

const at = (day: number) => new Date(2025, 2, day, 10).getTime();
const MESSAGES: SeedMessage[] = [
  { id: 'm1', conv: 'build', from: 'bot_inbox', at: at(20), text: 'The harbour build passed' },
  { id: 'm2', conv: 'build', from: 'bot_review', at: at(18), text: 'Notes on the harbour are in the thread', root: 'm9' },
  { id: 'm3', conv: 'inbox-dm', from: 'bot_inbox', at: at(17), text: 'Which harbour do you mean?' },
  { id: 'm4', conv: 'inbox-dm', from: 'mem_local_owner', at: at(16), text: 'Tell me about the harbour' },
  // Not among the conversations the page has.
  { id: 'm5', conv: 'old', from: 'mem_local_owner', at: at(5), text: 'Harbour plan from last year' },
  { id: 'm6', conv: 'build', from: 'bot_review', at: at(4), text: 'A harbour for the tests' },
];
const lots = (n: number): SeedMessage[] => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, conv: 'build', from: 'bot_inbox', at: at(20) - i * 60_000, text: `harbour ${i}` }));
interface Host extends SeedHost { messages: SeedMessage[]; im: URL[]; sessions: URL[]; aborted: string[]; status: number | null; building: boolean; hold: null | ((url: URL) => Promise<void>) }

const session = (title: string, kind: SearchResult['kind'] = 'session'): SearchResult => ({
  id: `doc-${title}`, kind, title, ranges: [], target: { type: 'session', session_id: 's-1', archived: false }, updated_at: '2026-10-12T01:00:00.000Z', archived: false,
});
function fakeHost(over: Partial<Host> = {}): Host {
  const host: Host = {
    rooms: { build: { kind: 'channel', title: 'Build' }, 'inbox-dm': { kind: 'dm', title: 'Inbox' }, old: { kind: 'channel', title: 'Old plans' } },
    names: { mem_local_owner: 'Owner', bot_inbox: 'Inbox', bot_review: 'Review' }, messages: MESSAGES, im: [], sessions: [], aborted: [], status: null, building: false, hold: null, ...over,
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'https://gian.example.test');
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.pathname === '/api/search') {
      host.sessions.push(url);
      return answer({ results: [session('Harbour session')], next_cursor: null, index_revision: 'r', coverage: { state: 'ready', complete: true, indexed: 1, pending: 0 } });
    }
    if (url.pathname !== '/api/im/search') return answer({}, 404);
    host.im.push(url);
    init.signal?.addEventListener('abort', () => host.aborted.push(url.searchParams.get('q')!));
    if (host.hold) await host.hold(url);
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (host.status) return answer({ code: 'X' }, host.status);
    const body = historyReply(host, `${url.pathname}${url.search}`)!.body as Record<string, unknown>;
    return answer({ ...body, ...(host.building ? { coverage: { state: 'building', complete: false, indexed: 1, pending: 5 } } : {}) });
  }));
  return host;
}

const CONTEXT = { hasActiveSession: true, workbenchActive: true, canGoBack: true, canGoForward: false, inspectorAvailable: true, browserAvailable: true, channelCreateAvailable: true };
const CONVERSATIONS = [{ id: 'build', title: 'build', icon: '#' }, { id: 'inbox-dm', title: 'Inbox', icon: '@' }];
function open({ words, first = true, strict = false, messages = true }: { words?: string; first?: boolean; strict?: boolean; messages?: boolean } = {}) {
  const opened: SearchHit[] = [];
  const onClose = vi.fn();
  let show!: (open: boolean) => void;
  function Shell() {
    const [open, setOpen] = useState(true);
    show = setOpen;
    return <><button type="button" data-testid="before">Before</button>{open && (
      <CommandPalette open onClose={() => { onClose(); setOpen(false); }} sessions={[]} workspaces={[{ id: 'ws-1', name: 'My repo' } as never]} context={CONTEXT}
        onNavigate={vi.fn()} onOpenSetting={vi.fn()} onCommand={vi.fn()} conversations={CONVERSATIONS} conversationsFirst={first} onOpenConversation={vi.fn()}
        {...(words !== undefined ? { initialQuery: words, initialKind: 'im' as const } : {})} {...(messages ? { onOpenMessage: (hit: SearchHit) => { opened.push(hit); } } : {})} />
    )}</>;
  }
  render(strict ? <StrictMode><Shell /></StrictMode> : <Shell />);
  return { user: userEvent.setup(), opened, onClose, show: (next: boolean) => act(() => { show(next); }) };
}
const field = () => screen.getByPlaceholderText(/Search sessions, messages/);
const rows = () => [...document.querySelectorAll<HTMLElement>('.pal-row-im')].map(row => row.dataset.testid!.replace('pal-im-', ''));
const groups = () => [...document.querySelectorAll('.pal-section-head')].map(head => head.textContent);
const chosen = () => document.querySelector<HTMLElement>('.pal-row.is-now');
const params = (url: URL) => Object.fromEntries(url.searchParams);
/** The search for these words has answered. The first letters find the same rows, but an old row can't be picked. */
const answered = (host: { im: URL[] }, words: string) => waitFor(() => {
  expect(host.im.at(-1)?.searchParams.get('q')).toBe(words);
  expect(rows().length).toBeGreaterThan(0);
  expect(document.querySelector('.pal-row.is-stale')).toBeNull();
});

afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('messages in Cmd+K', () => {
  it.each([false, true])('are found with everything else, five of them, with place, sender and time (StrictMode: %s)', async strict => {
    const host = fakeHost();
    const { user } = open({ strict });
    await user.type(field(), 'harbour');
    await answered(host, 'harbour');
    expect(rows()).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    await screen.findByText('Harbour session');
    expect(params(host.im.at(-1)!)).toEqual({ q: 'harbour', limit: '25' });
    expect(groups().slice(0, 2)).toEqual(['Messages', 'Sessions']);
    const reply = screen.getByTestId('pal-im-m2');
    expect(reply).toHaveTextContent('buildReviewIn a threadNotes on the harbour are in the threadMar 18, 2025');
    expect(within(reply).getByTestId('search-hit')).toHaveTextContent('harbour');
    // The owner is "You"; a conversation the page doesn't list has the Host's name.
    expect(screen.getByTestId('pal-im-m4')).toHaveTextContent('InboxYou');
    expect(screen.getByTestId('pal-im-m5')).toHaveTextContent('Old plansYou');
    // The Host's other search is asked for what is shown, not for the messages again.
    expect(host.sessions.at(-1)!.searchParams.get('types')).toBe('session,message,workspace,worktree,agent,schedule,inbox');
  });

  it('come after the sessions outside IM, and not at all where there are no conversations', async () => {
    fakeHost();
    const { user } = open({ first: false });
    await user.type(field(), 'harbour');
    await waitFor(() => expect(groups()).toEqual(['Sessions', 'Messages']));
    expect([...document.querySelectorAll('.pal-chip')].slice(0, 4).map(chip => chip.textContent)).toEqual(['All', 'Messages', 'Sessions', 'In sessions']);
  });

  it('are not asked for without conversations', async () => {
    const host = fakeHost();
    const { user } = open({ messages: false });
    await user.type(field(), 'harbour');
    await screen.findByText('Harbour session');
    expect(host.im).toEqual([]);
    expect(screen.queryByTestId('pal-filter-im')).toBeNull();
  });

  it('open where they are, by mouse and by Enter', async () => {
    const host = fakeHost();
    const first = open();
    await first.user.type(field(), 'harbour');
    await answered(host, 'harbour');
    fireEvent.click(screen.getByTestId('pal-im-m2'));
    expect(first.opened[0]).toMatchObject({ channelId: 'build', entryId: 'm2', rootId: 'm9' });
    expect(first.onClose).toHaveBeenCalledTimes(1);
    await first.show(true);
    await first.user.type(field(), 'tell');
    await answered(host, 'tell');
    expect(rows()).toEqual(['m4']);
    await first.user.keyboard('{Enter}');
    expect(first.opened[1]).toMatchObject({ channelId: 'inbox-dm', entryId: 'm4', rootId: null });
  });

  it('are all there under Messages, one page after the other', async () => {
    const host = fakeHost({ messages: lots(60) });
    const { user, onClose } = open();
    await user.type(field(), 'harbour');
    await answered(host, 'harbour');
    expect(screen.getByTestId('pal-im-all')).toHaveTextContent('Show all 60 messages');
    fireEvent.click(screen.getByTestId('pal-im-all'));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('pal-filter-im')).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(rows()).toHaveLength(25));
    expect(field()).toHaveFocus();
    // Nothing else is asked while only messages show.
    const before = host.sessions.length;
    await user.click(screen.getByTestId('pal-im-load-more'));
    await waitFor(() => expect(rows()).toHaveLength(50));
    act(() => field().focus());
    for (let i = 0; i < 48; i += 1) fireEvent.keyDown(field(), { key: 'ArrowDown' });
    await waitFor(() => expect(rows()).toHaveLength(60));
    expect(new Set(rows()).size).toBe(60);
    expect(chosen()).toHaveAttribute('data-testid', 'pal-im-p48');
    expect(screen.queryByTestId('pal-im-load-more')).toBeNull();
    expect(host.sessions.length).toBe(before);
  });

  it('can be narrowed by where, who and which conversation, and all of it cleared', async () => {
    const host = fakeHost();
    const { user } = open({ words: 'harbour' });
    await waitFor(() => expect(rows()).toHaveLength(6));
    choose(screen.getByTestId('pal-im-kind'), 'thread');
    await waitFor(() => expect(rows()).toEqual(['m2']));
    choose(screen.getByTestId('pal-im-kind'), '');
    await waitFor(() => expect(rows()).toHaveLength(6));
    expect(optionsOf(screen.getByTestId('pal-im-from')).map(option => option.label)).toEqual(['From: Anyone', 'Inbox (2)', 'Review (2)', 'You (2)']);
    choose(screen.getByTestId('pal-im-from'), 'mem_local_owner');
    await waitFor(() => expect(rows()).toEqual(['m4', 'm5']));
    choose(screen.getByTestId('pal-im-in'), 'old');
    await waitFor(() => expect(rows()).toEqual(['m5']));
    expect(params(host.im.at(-1)!)).toEqual({ q: 'harbour', limit: '25', sender_id: 'mem_local_owner', conversation_id: 'old' });
    await user.type(field(), ' tests');
    await waitFor(() => expect(screen.getByTestId('pal-empty')).toHaveTextContent('No matching messages with these filters.'));
    // What is chosen still says its name.
    expect(screen.getByTestId('pal-im-in')).toHaveTextContent('#Old plans');
    await user.click(screen.getByTestId('pal-im-clear'));
    await waitFor(() => expect(rows()).toEqual(['m6']));
  });

  it('are left out while a repo is chosen, which no message belongs to', async () => {
    const host = fakeHost();
    const { user } = open();
    await user.type(field(), 'harbour');
    await waitFor(() => expect(rows()).toHaveLength(5));
    choose(screen.getByRole('combobox', { name: 'All repos' }), 'ws-1');
    await waitFor(() => expect(rows()).toEqual([]));
    const asked = host.im.length;
    await user.type(field(), 's');
    await waitFor(() => expect(host.sessions.at(-1)!.searchParams.get('q')).toBe('harbours'));
    expect(host.im.length).toBe(asked);
  });

  it('never opens a row that answers older words', async () => {
    const host = fakeHost();
    const { user, opened } = open({ words: 'harbour' });
    await waitFor(() => expect(rows()).toHaveLength(6));
    let release = () => {};
    host.hold = () => new Promise(resolve => { release = resolve; });
    await user.type(field(), ' tests');
    await waitFor(() => expect(params(host.im.at(-1)!).q).toBe('harbour tests'));
    expect(screen.getByTestId('pal-im-m1')).toHaveClass('is-stale');
    await user.keyboard('{Enter}');
    fireEvent.click(screen.getByTestId('pal-im-m1'));
    expect(opened).toEqual([]);
    await act(async () => { release(); });
    await waitFor(() => expect(rows()).toEqual(['m6']));
    expect(screen.getByTestId('pal-im-m6')).not.toHaveClass('is-stale');
    await user.keyboard('{Enter}');
    expect(opened.map(hit => hit.entryId)).toEqual(['m6']);
  });

  it('keep the chosen row when others arrive above it', async () => {
    const host = fakeHost();
    let release = () => {};
    host.hold = () => new Promise(resolve => { release = resolve; });
    const { user } = open();
    await user.type(field(), 'harbour');
    await screen.findByText('Harbour session');
    await user.keyboard('{ArrowDown}{ArrowUp}');
    const before = chosen()!.textContent;
    await act(async () => { release(); });
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(groups()[0]).toBe('Messages');
    expect(chosen()!.textContent).toBe(before);
  });
});

describe('Search everywhere', () => {
  it('opens on the messages with the words it was given, asked at once', async () => {
    const host = fakeHost();
    open({ words: 'harbour' });
    expect(field()).toHaveValue('harbour');
    expect(screen.getByTestId('pal-filter-im')).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(rows()).toHaveLength(6));
    expect(host.im.map(url => url.searchParams.get('q'))).toEqual(['harbour']);
    expect(host.sessions).toEqual([]);
  });

  it('gives the focus back when nothing was chosen', async () => {
    fakeHost();
    const { user, show } = open();
    await user.keyboard('{Escape}');
    screen.getByTestId('before').focus();
    await show(true);
    await waitFor(() => expect(field()).toHaveFocus());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByTestId('before')).toHaveFocus());
  });
});

describe('what it says', () => {
  it('that older messages are still being indexed, and fills in the results as they are', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const host = fakeHost({ building: true, messages: MESSAGES.slice(0, 2) });
    open({ words: 'harbour' });
    await waitFor(() => expect(rows()).toEqual(['m1', 'm2']));
    expect(screen.getByTestId('pal-im-note')).toHaveTextContent('Still indexing your older messages.');
    host.messages = MESSAGES;
    host.building = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(BUILDING_POLL_MS + 100); });
    await waitFor(() => expect(rows()).toHaveLength(6));
    expect(screen.queryByTestId('pal-im-note')).toBeNull();
  });

  it('that it failed, for the messages alone, and tries again', async () => {
    const host = fakeHost({ status: 500 });
    const { user } = open();
    await user.type(field(), 'harbour');
    expect(await screen.findByTestId('pal-im-error')).toHaveTextContent('Couldn’t search messages.');
    expect(await screen.findByText('Harbour session')).toBeInTheDocument();
    host.status = null;
    await user.click(within(screen.getByTestId('pal-im-error')).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(screen.queryByTestId('pal-im-error')).toBeNull();
  });

  it('what can be typed, what is too long, and what an older Host can not do', async () => {
    const host = fakeHost();
    const first = open();
    await first.user.click(screen.getByTestId('pal-filter-im'));
    expect(screen.getByTestId('pal-im-hint')).toHaveTextContent('Type to find messages in every channel and direct message.');
    await first.user.click(field());
    await first.user.paste('x'.repeat(SEARCH_MAX_QUERY + 1));
    expect(screen.getByTestId('pal-im-hint')).toHaveTextContent('That search is too long. Use up to 256 characters.');
    expect(host.im).toEqual([]);
    await first.user.clear(field());
    host.status = 404;
    await first.user.type(field(), 'harbour');
    await waitFor(() => expect(screen.getByTestId('pal-im-hint')).toHaveTextContent('needs a newer Gian Host'));
    await first.user.click(screen.getByTestId('pal-filter-all'));
    await screen.findByText('Harbour session');
    expect(groups()).toEqual(['Sessions']);
  });

  it('that nothing was found, only once both searches are back', async () => {
    const host = fakeHost({ messages: [] });
    let release = () => {};
    host.hold = () => new Promise(resolve => { release = resolve; });
    open({ words: 'harbour' });
    await waitFor(() => expect(host.im).toHaveLength(1));
    expect(screen.queryByTestId('pal-empty')).toBeNull();
    await act(async () => { release(); });
    await waitFor(() => expect(screen.getByTestId('pal-empty')).toHaveTextContent('No results for "harbour"'));
  });

  it('says a message in its own words, without Markdown marks, and marks what was found', async () => {
    fakeHost({ messages: [
      { id: 'k1', conv: 'build', from: 'bot_inbox', at: at(1), text: 'The [harbour plan](https://docs.example.test/plan) is **ready**' },
      { id: 'k2', conv: 'build', from: 'bot_inbox', at: at(2), text: 'See [the plan](https://docs.example.test/harbour)' }] });
    open({ words: 'harbour' });
    const said = async (id: string) => (await screen.findByTestId(`pal-im-${id}`)).querySelector('.pal-snippet')!;
    expect(await said('k1')).toHaveTextContent('The harbour plan is ready');
    expect((await said('k1')).querySelector('mark')).toHaveTextContent('harbour');
    // Found in the address: then the address stays.
    expect(await said('k2')).toHaveTextContent('See [the plan](https://docs.example.test/harbour)');
    expect((await said('k2')).querySelector('mark')).toHaveTextContent('harbour');
  });
});
