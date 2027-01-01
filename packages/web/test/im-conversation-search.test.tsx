/**
 * v0.8.4: the Search panel is about one conversation. Its tabs show what was
 * written and shared there (GET /api/im/conversations/{id}/search with `kind`),
 * and nothing the Host answers can bring in a row of another conversation. The
 * Host is harness/acceptance/history-seed.ts behind a stubbed fetch.
 */
import { readFileSync } from 'node:fs';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode, useState } from 'react';
import { LinkBehaviorContext } from '@gian/chat-ui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { historyReply, type SeedHost, type SeedMessage } from '../harness/acceptance/history-seed.js';
import { MenuProvider } from '../src/ui/index.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { closeKeptSearch, OLDER_SEARCH_LIMIT, SEARCH_MAX_QUERY, type HistoryItem } from '../src/conversations/history-client.js';
import { gridStep, linkTitles, searchTime, sharedFiles, sharedLinks } from '../src/conversations/HistoryRows.js';
import { notifyImLiveRefresh } from '../src/conversations/im-live-refresh.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { SearchPanel } from '../src/conversations/SearchPanel.js';
import type { ConversationDirectoryEntry } from '../src/conversations/shared-types.js';
import { REFRESH_MS } from '../src/conversations/use-history.js';
import { PreviewRouteContext, type PreviewRoute } from '../src/panels8/preview-routing.js';

const on = (year: number, month: number, day: number) => new Date(year, month - 1, day, 10).getTime();
const NAMES = { mem_local_owner: 'Owner', bot_inbox: 'Inbox', bot_review: 'Review' };
const ROOMS = { build: { kind: 'channel', title: 'Build' }, 'inbox-dm': { kind: 'dm', title: 'Inbox' } } as const;
const PLAN = 'https://docs.example.test/release/plan';
const file = (id: string, name: string, type = 'application/pdf', size = 2048) => ({ id, name, type, size });
const image = (id: string, name: string) => ({ id, name, type: 'image/png', size: 900, image: true as const });
const MESSAGES: SeedMessage[] = [
  { id: 'm1', conv: 'build', from: 'bot_inbox', at: on(2025, 3, 20), text: 'The harbour build passed' },
  { id: 'm2', conv: 'build', from: 'bot_review', at: on(2025, 3, 18), text: `Harbour notes: [the **plan**](${PLAN}) is ready`, root: 'm9' },
  // Shared from Slack without a word.
  { id: 'm3', conv: 'build', from: 'bot_review', at: on(2025, 3, 15), text: '', files: [file('f1', 'Harbour report.pdf'), image('i1', 'crane.png')] },
  { id: 'm4', conv: 'build', from: 'mem_local_owner', at: on(2025, 2, 10), text: `Read ${PLAN} before the review`, files: [file('f2', 'notes.md', 'text/plain', 512)] },
  { id: 'm5', conv: 'build', from: 'bot_inbox', at: on(2025, 2, 3), text: 'Two photos of the harbour', files: [image('i2', 'quay.png'), image('i3', 'gate.png')] },
  { id: 'x1', conv: 'inbox-dm', from: 'bot_inbox', at: on(2025, 3, 21), text: `Which harbour do you mean? https://elsewhere.example.test/`, files: [file('fx', 'Harbour elsewhere.pdf'), image('ix', 'elsewhere.png')] },
];

interface Host extends SeedHost {
  messages: SeedMessage[];
  urls: URL[];
  aborted: string[];
  fail: number;
  /** Answers every tab request with this status. */
  status: number | null;
  /** The Host only has the older search. */
  old: boolean;
  /** Wrong rows of the other conversation in every answer. */
  mixes: boolean;
  gone: string[];
  hold: null | ((url: URL) => Promise<void>);
  /** An answer that was on its way already when the request was given up. */
  deaf: boolean;
  /** Changes an answer of a tab. */
  tamper: null | ((body: { items: Array<Record<string, unknown>> }, url: URL) => void);
}
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
function fakeHost(over: Partial<Host> = {}): Host {
  const host: Host = { rooms: ROOMS, names: NAMES, messages: MESSAGES, urls: [], aborted: [], fail: 0, status: null, old: false, mixes: false, gone: [], hold: null, deaf: false, tamper: null, ...over };
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'https://gian.example.test');
    host.urls.push(url);
    if (url.pathname.includes('/attachments/')) return new Response(null, { status: host.gone.some(id => url.pathname.endsWith(`/${id}`)) ? 404 : 200 });
    const tab = url.searchParams.has('kind');
    if (tab) init.signal?.addEventListener('abort', () => host.aborted.push(`${url.searchParams.get('kind')}:${url.searchParams.get('q') ?? ''}`));
    if (tab && host.hold) await host.hold(url);
    if (init.signal?.aborted && !host.deaf) throw new DOMException('Aborted', 'AbortError');
    if (url.pathname.endsWith('/search') && (!tab || host.old)) {
      const conv = url.pathname.split('/')[4]!, text = (url.searchParams.get('q') ?? '').toLowerCase();
      if (!text) return answer({ error: 'q is required' }, 400);
      const items = host.messages.filter(message => (host.mixes || message.conv === conv) && message.text.toLowerCase().includes(text)).slice(0, Number(url.searchParams.get('limit')))
        .map(message => ({ ...(host.mixes ? { conversation_id: message.conv } : {}), entryId: message.id, rootId: message.root ?? null, senderId: message.from, sender: 'Somebody', timestamp: new Date(message.at).toISOString(), snippet: message.text }));
      return answer({ items });
    }
    if (tab && host.status) return answer({ code: 'IM_NOT_FOUND' }, host.status);
    if (tab && host.fail > 0) { host.fail -= 1; return answer({}, 500); }
    const reply = historyReply(host, `${url.pathname}${url.search}`);
    if (!reply) return answer({}, 404);
    if (host.mixes && tab) {
      const other = historyReply(host, `/api/im/conversations/inbox-dm/search${url.search}`)!.body as { items: unknown[] };
      (reply.body as { items: unknown[] }).items.unshift(...other.items);
    }
    if (tab) host.tamper?.(reply.body as never, url);
    return answer(reply.body, reply.status);
  }));
  return host;
}

const entry = (channelId: string, title: string, kind: 'group' | 'dm') => ({
  channelId, epoch: '1', revision: 1, title, kind, busy: false, unread: 0, needsYou: 0,
  members: [{ kind: 'owner', id: 'owner', name: 'You' }, { kind: 'bot', id: 'inbox', name: 'Inbox' }, { kind: 'bot', id: 'review', name: 'Review' }],
}) as unknown as ConversationDirectoryEntry;
const ENTRIES: Record<string, ConversationDirectoryEntry> = { build: entry('build', 'Build', 'group'), 'inbox-dm': entry('inbox-dm', 'Inbox', 'dm') };
const searches = (host: Host) => host.urls.filter(url => url.pathname.endsWith('/search'));
const last = (host: Host) => Object.fromEntries(searches(host).at(-1)!.searchParams);
const ids = (kind: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid^="${kind}"]`)].map(row => row.dataset.testid!.slice(kind.length));
const results = () => ids('search-result-');
const box = () => screen.getByTestId('conversation-search-input');
const list = () => screen.getByTestId('search-results');
const status = () => screen.getByTestId('search-status').textContent;

async function open(host: Host, { type = '', tab = 'all', strict = false, channelId = 'build', everywhere = vi.fn() as (words: string) => void } = {}) {
  const shown: Array<{ item: HistoryItem }> = [];
  const user = userEvent.setup();
  const route: PreviewRoute = { openPath: vi.fn(), openAttachment: vi.fn(), openUrl: vi.fn(() => true) };
  const openWebUrl = vi.fn();
  let go!: (channelId: string | null) => void;
  function Shell() {
    const [at, setAt] = useState<string | null>(channelId);
    go = setAt;
    return at ? <SearchPanel key={at} channelId={at} entry={ENTRIES[at]!} bots={new Map()} onOpen={item => { shown.push({ item }); }} onEverywhere={everywhere} /> : null;
  }
  const app = (
    <LocaleProvider><MenuProvider><PreviewRouteContext.Provider value={route}><LinkBehaviorContext.Provider value={{ openWebUrl }}><Shell /></LinkBehaviorContext.Provider></PreviewRouteContext.Provider></MenuProvider></LocaleProvider>
  );
  render(strict ? <StrictMode>{app}</StrictMode> : app);
  await waitFor(() => expect(searches(host).length).toBeGreaterThan(0));
  if (tab !== 'all') await user.click(screen.getByTestId(`search-tab-${tab}`));
  if (type) await user.type(box(), type);
  if (type) await waitFor(() => expect(searches(host).at(-1)?.searchParams.get('q')).toBe(type));
  return { user, shown, route, openWebUrl, everywhere, go: (next: string | null) => act(() => { go(next); }) };
}
const settled = () => waitFor(() => expect(list()).toHaveAttribute('aria-busy', 'false'));
/** All the words at once. Letters that come one by one are a search each when they are more than SEARCH_DEBOUNCE_MS apart. */
async function enter(user: ReturnType<typeof userEvent.setup>, words: string) {
  await user.click(box());
  await user.paste(words);
}
/** What an open list looks like to the panel; jsdom lays nothing out. */
function size(element: HTMLElement, { height, content, top }: { height: number; content: number; top: number }) {
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: height });
  Object.defineProperty(element, 'scrollHeight', { configurable: true, value: content });
  element.scrollTop = top;
}
const lots = (n: number, over: (i: number) => Partial<SeedMessage> = () => ({})): SeedMessage[] =>
  Array.from({ length: n }, (_, i) => ({ id: `p${i}`, conv: 'build', from: 'bot_inbox', at: on(2025, 3, 1) - i * 60_000, text: `harbour ${i}`, ...over(i) }));

beforeEach(() => { clearScopeMemory(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('one conversation, always', () => {
  it.each([false, true])('finds what was written there, and only there (StrictMode: %s)', async strict => {
    const host = fakeHost();
    await open(host, { type: 'harbour', strict });
    await waitFor(() => expect(results()).toEqual(['m1', 'm2', 'm3', 'm5']));
    expect(last(host)).toEqual({ kind: 'all', limit: '50', q: 'harbour' });
    expect(status()).toBe('4 results');
    // No request of the panel can answer for another conversation.
    expect(host.urls.filter(url => !url.pathname.startsWith('/api/im/conversations/build/'))).toEqual([]);
    expect(screen.queryByRole('button', { name: 'All conversations' })).toBeNull();
  });

  it('shows no row of another conversation, whatever the Host answers, in every tab', async () => {
    const host = fakeHost({ mixes: true });
    const { user } = await open(host, { type: 'harbour' });
    await waitFor(() => expect(results()).toEqual(['m1', 'm2', 'm3', 'm5']));
    await user.click(screen.getByTestId('search-tab-messages'));
    await waitFor(() => expect(results()).toEqual(['m1', 'm2', 'm5']));
    await user.clear(box());
    await user.click(screen.getByTestId('search-tab-files'));
    await waitFor(() => expect(ids('history-file-')).toEqual(['m3:f1', 'm4:f2']));
    await user.click(screen.getByTestId('search-tab-links'));
    await waitFor(() => expect(ids('history-link-')).toEqual([PLAN]));
    await user.click(screen.getByTestId('search-tab-images'));
    await waitFor(() => expect(ids('history-image-')).toEqual(['m3:i1', 'm5:i2', 'm5:i3']));
    expect(document.body.textContent).not.toContain('elsewhere');
  });

  it('shows none on a further page and after a change either', async () => {
    const host = fakeHost({ messages: [...lots(60), ...MESSAGES.filter(message => message.conv === 'inbox-dm')] });
    const { user } = await open(host, { type: 'harbour' });
    await waitFor(() => expect(results()).toHaveLength(50));
    host.mixes = true;
    size(list(), { height: 400, content: 4000, top: 3500 });
    fireEvent.scroll(list());
    await waitFor(() => expect(results()).toHaveLength(60));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    act(() => { notifyImLiveRefresh({ type: 'im:changed', conversationId: 'build', scope: 'message' }); });
    const before = searches(host).length;
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_MS + 50); });
    expect(searches(host).length).toBe(before + 1);
    expect(results()).toHaveLength(60);
    expect(results()).not.toContain('x1');
    expect(user).toBeTruthy();
  });

  it('shows none after a quick change of conversation, however late the answer is', async () => {
    const waiting: Array<{ conv: string; release: () => void }> = [];
    const host = fakeHost();
    const { user, go } = await open(host, { type: 'harbour' });
    await waitFor(() => expect(results()).toEqual(['m1', 'm2', 'm3', 'm5']));
    host.hold = url => new Promise(resolve => { waiting.push({ conv: url.pathname.split('/')[4]!, release: resolve }); });
    await user.click(screen.getByTestId('search-tab-messages'));
    await waitFor(() => expect(waiting).toHaveLength(1));
    await go('inbox-dm');
    // At once: nothing of #Build is left.
    expect(results()).toEqual([]);
    await go('build');
    await go('inbox-dm');
    await act(async () => { for (const { conv, release } of waiting) if (conv === 'build') release(); await new Promise(resolve => setTimeout(resolve, 30)); });
    expect(results()).toEqual([]);
    host.hold = null;
    await act(async () => { for (const { release } of waiting) release(); });
    await user.type(box(), 'harbour');
    await waitFor(() => expect(results()).toEqual(['x1']));
  });

  it('takes no answer that was on its way when the words changed', async () => {
    const waiting: Array<() => void> = [];
    const host = fakeHost({ deaf: true, hold: url => (url.searchParams.get('q') === 'harbour' ? new Promise(resolve => { waiting.push(resolve); }) : Promise.resolve()) });
    const { user } = await open(host, { type: 'harbour' });
    await waitFor(() => expect(waiting).toHaveLength(1));
    await user.type(box(), ' notes');
    await waitFor(() => expect(results()).toEqual(['m2']));
    await act(async () => { waiting[0]!(); await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(results()).toEqual(['m2']);
    expect(status()).toBe('1 result');
  });

  it('shows only files of this Host and links to the web', async () => {
    const host = fakeHost({ tamper: body => { for (const item of body.items) {
      (item.attachments as Array<Record<string, unknown>>).push({ id: 'out', kind: 'image', name: 'out.png', raw_url: 'https://elsewhere.example.test/out.png' }, { id: 'out', kind: 'file', name: 'out.pdf', raw_url: '//elsewhere.example.test/out.pdf' });
      (item.links as string[]).push('javascript:alert(1)', 'file:///etc/hosts');
    } } });
    const { user } = await open(host, { tab: 'files' });
    await waitFor(() => expect(ids('history-file-')).toEqual(['m3:f1', 'm4:f2']));
    await user.click(screen.getByTestId('search-tab-images'));
    await waitFor(() => expect(ids('history-image-')).toEqual(['m3:i1', 'm5:i2', 'm5:i3']));
    await user.click(screen.getByTestId('search-tab-links'));
    await waitFor(() => expect(ids('history-link-')).toEqual([PLAN]));
  });

  it('says that a reply is in a thread, and opens the message there', async () => {
    const { user, shown } = await open(fakeHost(), { type: 'harbour' });
    const reply = await screen.findByTestId('search-result-m2');
    expect(within(reply).getByTestId('search-thread-m2')).toHaveTextContent('In a thread');
    expect(screen.queryByTestId('search-thread-m1')).toBeNull();
    expect(reply).toHaveAccessibleName('Show reply from Review in a thread, Mar 18, 2025');
    await user.click(reply);
    expect(shown).toEqual([{ item: expect.objectContaining({ entryId: 'm2', rootId: 'm9' }) }]);
  });

  it('shows what was shared without a word by its file, sender and time', async () => {
    await open(fakeHost(), { type: 'report' });
    const row = await screen.findByTestId('search-result-m3');
    expect(row).toHaveTextContent('Review');
    expect(row).toHaveTextContent('Harbour report.pdf');
    expect(row).toHaveTextContent('Mar 15, 2025');
    expect(within(row).getByTestId('search-hit')).toHaveTextContent('report');
    expect(row).toHaveAccessibleDescription(/report.*crane\.png/);
  });

  it('leads to all conversations with the same words, from every tab', async () => {
    const { user, everywhere } = await open(fakeHost());
    expect(screen.queryByTestId('search-everywhere')).toBeNull();
    await user.type(box(), '  harbour ');
    expect(screen.getByTestId('search-everywhere')).toHaveTextContent('Search everywhere for “harbour”⌘K');
    await user.click(screen.getByTestId('search-tab-files'));
    await user.click(screen.getByTestId('search-everywhere'));
    expect(everywhere).toHaveBeenCalledWith('harbour');
  });
});

describe('the tabs', () => {
  it('keep the words and the sender, and say what can be typed where nothing is typed', async () => {
    const host = fakeHost();
    const { user } = await open(host);
    expect(screen.getAllByRole('tab').map(tab => tab.textContent!.replace(/\d+$/, ''))).toEqual(['All', 'Messages', 'Files', 'Links', 'Images']);
    expect(screen.getByTestId('search-nothing')).toHaveTextContent('Type to find messages and file names in this conversation.');
    await user.click(screen.getByTestId('search-tab-messages'));
    expect(screen.getByTestId('search-nothing')).toHaveTextContent('replies in threads included');
    await user.type(box(), 'harbour');
    await waitFor(() => expect(results()).toEqual(['m1', 'm2', 'm5']));
    await user.click(screen.getByTestId('search-tab-images'));
    await waitFor(() => expect(ids('history-image-')).toEqual(['m5:i2', 'm5:i3']));
    expect(box()).toHaveValue('harbour');
    expect(last(host)).toEqual({ kind: 'images', limit: '50', q: 'harbour' });
  });

  it('show the numbers of the Host, and none where it has none to give', async () => {
    const host = fakeHost();
    const { user } = await open(host);
    const number = (tab: string) => screen.getByTestId(`search-tab-${tab}`).querySelector('.cv-sp-n')?.textContent ?? null;
    await waitFor(() => expect(number('files')).toBe('2'));
    // Without words the Host counts 0 here on purpose.
    expect([number('all'), number('messages'), number('links'), number('images')]).toEqual([null, null, '2', '2']);
    expect(screen.getByTestId('search-tab-files')).toHaveAccessibleName('Files: 2 messages');
    await user.type(box(), 'harbour');
    await waitFor(() => expect([number('all'), number('messages'), number('files'), number('links'), number('images')]).toEqual(['4', '3', '1', '1', '1']));
    // The first letters find the same: the search for the whole word must have gone out, or it is the one that fails.
    await waitFor(() => expect(last(host).q).toBe('harbour'));
    host.fail = 1;
    await user.type(box(), ' x');
    await screen.findByTestId('search-retry');
    expect(number('all')).toBeNull();
  });

  it('say what the numbers count while there is more to read', async () => {
    const host = fakeHost({ messages: lots(60, i => ({ files: [file(`a${i}`, `a${i}.pdf`), file(`b${i}`, `b${i}.pdf`)] })) });
    await open(host, { tab: 'files' });
    await waitFor(() => expect(ids('history-file-')).toHaveLength(100));
    expect(status()).toBe('60 messages with files');
    size(list(), { height: 400, content: 4000, top: 3700 });
    fireEvent.scroll(list());
    await waitFor(() => expect(ids('history-file-')).toHaveLength(120));
    // Two files in each message, and the number on the tab is the messages'.
    expect(status()).toBe('120 files in 60 messages');
  });

  it('say both numbers only where they differ', async () => {
    const { user } = await open(fakeHost(), { tab: 'files' });
    await waitFor(() => expect(status()).toBe('2 files'));
    await user.click(screen.getByTestId('search-tab-images'));
    await waitFor(() => expect(status()).toBe('3 images in 2 messages'));
    await user.click(screen.getByTestId('search-tab-links'));
    await waitFor(() => expect(status()).toBe('1 link in 2 messages'));
  });

  it('show the face of somebody who left as the timeline does, and no Markdown marks', async () => {
    const host = fakeHost({ names: { ...NAMES, p_lee: 'Lee' }, messages: [
      { id: 'b1', conv: 'build', from: 'bot_gone', at: on(2025, 3, 2), text: `harbour in [the **plan**](${PLAN})` },
      { id: 'b2', conv: 'build', from: 'p_lee', at: on(2025, 3, 1), text: 'harbour, `quay` and **gate**' }] });
    await open(host, { type: 'harbour' });
    await waitFor(() => expect(results()).toEqual(['b1', 'b2']));
    expect(document.querySelector('.cv-sp-noface')).toBeNull();
    expect([...document.querySelectorAll('.cv-sp-snippet')].map(said => said.textContent)).toEqual(['harbour in the plan', 'harbour, quay and gate']);
  });

  it('each keep their place, until the words change', async () => {
    const host = fakeHost({ messages: lots(40, i => ({ files: [file(`f${i}`, `f${i}.pdf`)] })) });
    const { user } = await open(host, { tab: 'files' });
    await waitFor(() => expect(ids('history-file-')).toHaveLength(40));
    list().scrollTop = 700;
    await user.click(screen.getByTestId('search-tab-links'));
    expect(list().scrollTop).toBe(0);
    const before = searches(host).length;
    await user.click(screen.getByTestId('search-tab-files'));
    // What it had, at once and where it was; nothing is read again.
    expect(ids('history-file-')).toHaveLength(40);
    expect(list().scrollTop).toBe(700);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    expect(searches(host).length).toBe(before);
    await user.type(box(), 'f1');
    await waitFor(() => expect(ids('history-file-')).toHaveLength(11));
    expect(list().scrollTop).toBe(0);
  });

  it('go from one to the next with the arrow keys, and down into the results', async () => {
    const { user } = await open(fakeHost(), { type: 'harbour' });
    await waitFor(() => expect(results()).toHaveLength(4));
    act(() => screen.getByTestId('search-tab-all').focus());
    await user.keyboard('{ArrowRight}');
    expect(screen.getByTestId('search-tab-messages')).toHaveFocus();
    expect(screen.getByTestId('search-tab-messages')).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(results()).toHaveLength(3));
    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId('search-result-m1')).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(box()).toHaveFocus();
    act(() => screen.getByTestId('search-tab-messages').focus());
    await user.keyboard('{End}');
    expect(screen.getByTestId('search-tab-images')).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByTestId('search-tab-all')).toHaveFocus();
  });
});

describe('typing', () => {
  it('asks once for a word typed quickly, cancels what is out of date, and never shows a late answer', async () => {
    const releases = new Map<string, () => void>();
    const host = fakeHost();
    const { user } = await open(host);
    await settled();
    host.hold = url => new Promise(resolve => { releases.set(url.searchParams.get('q')!, resolve); });
    host.urls.length = 0;
    await user.type(box(), 'harbour');
    await waitFor(() => expect(releases.has('harbour')).toBe(true));
    expect(searches(host).map(url => url.searchParams.get('q'))).toEqual(['harbour']);
    await user.type(box(), ' build');
    await waitFor(() => expect(releases.has('harbour build')).toBe(true));
    expect(host.aborted).toContain('all:harbour');
    await act(async () => { releases.get('harbour build')!(); });
    await waitFor(() => expect(results()).toEqual(['m1']));
    await act(async () => { releases.get('harbour')!(); await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(results()).toEqual(['m1']);
  });

  it('keeps the results, and their words marked, until the next ones are here', async () => {
    const host = fakeHost();
    const { user } = await open(host, { type: 'harbour' });
    await waitFor(() => expect(results()).toHaveLength(4));
    let release = () => {};
    host.hold = () => new Promise(resolve => { release = resolve; });
    await user.type(box(), ' build');
    await waitFor(() => expect(last(host).q).toBe('harbour build'));
    expect(status()).toBe('Searching…');
    expect(list()).toHaveAttribute('aria-busy', 'true');
    expect(results()).toHaveLength(4);
    expect(within(screen.getByTestId('search-result-m1')).getAllByTestId('search-hit').map(mark => mark.textContent)).toEqual(['harbour']);
    await act(async () => { release(); });
    await waitFor(() => expect(results()).toEqual(['m1']));
    expect(within(screen.getByTestId('search-result-m1')).getAllByTestId('search-hit').map(mark => mark.textContent)).toEqual(['harbour', 'build']);
  });

  it('says in words that it loads, that nothing is there, and that it failed, and tries again', async () => {
    const host = fakeHost({ messages: [] });
    let release = () => {};
    host.hold = () => new Promise(resolve => { release = resolve; });
    const { user } = await open(host);
    await user.click(screen.getByTestId('search-tab-files'));
    expect(status()).toBe('Loading…');
    await waitFor(() => expect(last(host).kind).toBe('files'));
    host.hold = null;
    await act(async () => { release(); });
    await waitFor(() => expect(screen.getByTestId('search-nothing')).toHaveTextContent('No files have been shared here yet.'));
    // Read out from the one status line.
    expect(status()).toBe('No files have been shared here yet.');
    await user.type(box(), 'x');
    await waitFor(() => expect(screen.getByTestId('search-nothing')).toHaveTextContent('No file matches.'));
    host.fail = 1;
    await user.type(box(), 'y');
    expect(await screen.findByRole('alert')).toHaveTextContent('Search failed.');
    expect(screen.queryByTestId('search-nothing')).toBeNull();
    await user.click(screen.getByTestId('search-retry'));
    await waitFor(() => expect(screen.getByTestId('search-nothing')).toHaveTextContent('No file matches.'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('more of the list', () => {
  it('comes near its end, by scrolling and by keyboard, without repeating a message', async () => {
    const host = fakeHost({ messages: lots(120) });
    await open(host, { type: 'harbour' });
    await waitFor(() => expect(results()).toHaveLength(50));
    size(list(), { height: 400, content: 4000, top: 2000 });
    fireEvent.scroll(list());
    expect(searches(host).at(-1)!.searchParams.has('cursor')).toBe(false);
    // One arrives meanwhile: nothing moves into the next page twice.
    host.messages = [{ id: 'new', conv: 'build', from: 'bot_inbox', at: on(2025, 3, 2), text: 'harbour new' }, ...host.messages];
    size(list(), { height: 400, content: 4000, top: 3400 });
    fireEvent.scroll(list());
    await waitFor(() => expect(results()).toHaveLength(100));
    size(list(), { height: 400, content: 8000, top: 0 });
    act(() => screen.getByTestId('search-result-p97').focus());
    await waitFor(() => expect(results()).toHaveLength(120));
    expect(new Set(results()).size).toBe(120);
  });

  it('shows a message once, also when the next page begins with it', async () => {
    const host = fakeHost({ messages: lots(60), tamper: (body, url) => { if (url.searchParams.has('cursor')) body.items.unshift({ ...body.items[0], entryId: 'p49' }); } });
    await open(host, { type: 'harbour' });
    await waitFor(() => expect(results()).toHaveLength(50));
    size(list(), { height: 400, content: 4000, top: 3700 });
    fireEvent.scroll(list());
    await waitFor(() => expect(results()).toHaveLength(60));
    expect(new Set(results()).size).toBe(60);
  });

  it('leaves the rows alone that are there when more come', () => {
    const item = (id: string): HistoryItem => ({ entryId: id, senderId: 'bot_inbox', sender: 'Inbox', timestamp: '2025-03-01T10:00:00Z', snippet: '', rootId: null, links: [],
      files: [{ id: 'f', kind: 'file', name: 'a.pdf', type: '', size: 1, url: '/api/a' }, { id: 'i', kind: 'image', name: 'a.png', type: '', size: 1, url: '/api/b' }] });
    const first = [item('a'), item('b')];
    const before = sharedFiles(first, 'file');
    const after = sharedFiles([...first, item('c')], 'file');
    expect(after.map(row => row.key)).toEqual(['a:f', 'b:f', 'c:f']);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(sharedFiles(first, 'image').map(row => row.key)).toEqual(['a:i', 'b:i']);
  });

  it('says when it could not be read, and tries again', async () => {
    const host = fakeHost({ messages: lots(60) });
    const { user } = await open(host, { type: 'harbour' });
    await waitFor(() => expect(results()).toHaveLength(50));
    host.fail = 1;
    size(list(), { height: 400, content: 4000, top: 3700 });
    fireEvent.scroll(list());
    await waitFor(() => expect(screen.getByTestId('search-more')).toHaveTextContent('Couldn’t load more results.'));
    await user.click(screen.getByTestId('search-more-retry'));
    await waitFor(() => expect(results()).toHaveLength(60));
    expect(screen.queryByTestId('search-more')).toBeNull();
  });

  it('reads on after a visit to another tab in the middle of it', async () => {
    const host = fakeHost({ messages: lots(60) });
    const { user } = await open(host, { type: 'harbour' });
    await waitFor(() => expect(results()).toHaveLength(50));
    host.hold = url => (url.searchParams.has('cursor') ? new Promise(() => undefined) : Promise.resolve());
    size(list(), { height: 400, content: 4000, top: 3700 });
    fireEvent.scroll(list());
    await waitFor(() => expect(screen.getByTestId('search-more')).toHaveTextContent('Loading more results…'));
    await user.click(screen.getByTestId('search-tab-files'));
    host.hold = null;
    await user.click(screen.getByTestId('search-tab-all'));
    await waitFor(() => expect(results()).toHaveLength(60));
  });
});

describe('a change in the conversation', () => {
  it('shows up in the open tab, keeps what was read, and lets a deleted message go', async () => {
    const host = fakeHost({ messages: lots(60, i => ({ files: [file(`f${i}`, `f${i}.pdf`)] })) });
    await open(host, { tab: 'files' });
    await waitFor(() => expect(ids('history-file-')).toHaveLength(50));
    size(list(), { height: 400, content: 4000, top: 3700 });
    fireEvent.scroll(list());
    await waitFor(() => expect(ids('history-file-')).toHaveLength(60));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    host.messages = [{ id: 'new', conv: 'build', from: 'bot_review', at: on(2025, 3, 2), text: '', files: [file('n', 'new.pdf')] }, ...host.messages.filter(message => message.id !== 'p3')];
    act(() => {
      notifyImLiveRefresh({ type: 'im:changed', conversationId: 'inbox-dm', scope: 'message' });
    });
    const before = searches(host).length;
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_MS + 50); });
    expect(searches(host).length).toBe(before);
    act(() => {
      notifyImLiveRefresh({ type: 'im:changed', conversationId: 'build', scope: 'message' });
      notifyImLiveRefresh({ type: 'im:message_updated', conversationId: 'build' });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_MS + 50); });
    expect(searches(host).length).toBe(before + 1);
    expect(ids('history-file-')[0]).toBe('new:n');
    expect(ids('history-file-')).toHaveLength(60);
    expect(ids('history-file-')).not.toContain('p3:f3');
    expect(ids('history-file-').at(-1)).toBe('p59:f59');
  });
});

describe('who sent it', () => {
  it('is one control with everybody in it, on the Host, for every tab', async () => {
    const host = fakeHost();
    const { user } = await open(host, { tab: 'files' });
    await waitFor(() => expect(ids('history-file-')).toHaveLength(2));
    expect(screen.getByTestId('search-from')).toHaveTextContent('From: Anyone');
    await user.click(screen.getByTestId('search-from'));
    const menu = await screen.findByRole('menu', { name: 'From' });
    expect(within(menu).getAllByRole('menuitemcheckbox').map(item => item.querySelector('.ui-menu-label')!.textContent)).toEqual(['Anyone', 'You', 'Inbox', 'Review']);
    await user.click(within(menu).getByRole('menuitemcheckbox', { name: /Review/ }));
    await waitFor(() => expect(ids('history-file-')).toEqual(['m3:f1']));
    expect(last(host)).toEqual({ kind: 'files', limit: '50', sender_id: 'bot_review' });
    expect(screen.getByTestId('search-from')).toHaveTextContent('From: Review');
    await user.click(screen.getByTestId('search-tab-links'));
    await waitFor(() => expect(last(host)).toEqual({ kind: 'links', limit: '50', sender_id: 'bot_review' }));
    await user.type(box(), 'zzz');
    await waitFor(() => expect(screen.getByTestId('search-nothing')).toHaveTextContent('Nothing from Review matches.'));
    await user.click(screen.getByTestId('search-clear-filters'));
    await waitFor(() => expect(last(host)).toEqual({ kind: 'links', limit: '50', q: 'zzz' }));
    expect(screen.getByTestId('search-from')).toHaveTextContent('From: Anyone');
  });
});

describe('files', () => {
  it('are listed by month with name, size, sender and time, and open in Preview', async () => {
    const { user, route } = await open(fakeHost(), { tab: 'files' });
    const row = await screen.findByTestId('history-file-m3:f1');
    expect(screen.getAllByRole('heading').map(heading => heading.textContent)).toEqual(['March 2025', 'February 2025']);
    expect(row).toHaveTextContent('Harbour report.pdf2.0 KBReviewMar 15, 2025');
    expect(status()).toBe('2 files');
    await user.click(row);
    expect(route.openAttachment).toHaveBeenLastCalledWith({ key: 'm3:f1', name: 'Harbour report.pdf', url: '/api/pa/channels/build/attachments/f1', type: 'application/pdf' }, { pin: false });
    fireEvent.doubleClick(row);
    expect(route.openAttachment).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'm3:f1' }), { pin: true });
    fireEvent.click(row, { metaKey: true });
    expect(route.openAttachment).toHaveBeenLastCalledWith(expect.anything(), { pin: true });
  });

  it('say which words of the message they were found by', async () => {
    await open(fakeHost(), { tab: 'files', type: 'review' });
    // The file is on the list before the words are looked for too, in a row of its own.
    await waitFor(() => expect(screen.getByTestId('history-file-m4:f2')).toHaveTextContent('before the review'));
    expect(within(screen.getByTestId('history-file-m4:f2')).getByTestId('search-hit')).toHaveTextContent('review');
  });

  it('have a menu: show in the conversation, a tab of its own, download', async () => {
    const { user, route, shown } = await open(fakeHost(), { tab: 'files' });
    const row = await screen.findByTestId('history-file-m3:f1');
    fireEvent.contextMenu(row);
    expect(within(await screen.findByRole('menu')).getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Show in conversation', 'Open in new tab', 'Download']);
    await user.click(screen.getByRole('menuitem', { name: 'Show in conversation' }));
    expect(shown.at(-1)!.item.entryId).toBe('m3');
    await user.click(screen.getByRole('button', { name: 'More actions for Harbour report.pdf' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Open in new tab' }));
    expect(route.openAttachment).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'm3:f1' }), { pin: true });
  });

  it('say so when they are gone, and are never saved as an error page', async () => {
    const host = fakeHost({ gone: ['f1'] });
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { user } = await open(host, { tab: 'files' });
    const row = await screen.findByTestId('history-file-m3:f1');
    expect(within(row).queryByTestId('file-gone')).toBeNull();
    fireEvent.contextMenu(row);
    await user.click(await screen.findByRole('menuitem', { name: 'Download' }));
    await waitFor(() => expect(within(row).getByTestId('file-gone')).toHaveTextContent('This file isn’t there any more'));
    expect(clicked).not.toHaveBeenCalled();
    fireEvent.contextMenu(screen.getByTestId('history-file-m4:f2'));
    await user.click(await screen.findByRole('menuitem', { name: 'Download' }));
    await waitFor(() => expect(clicked).toHaveBeenCalledTimes(1));
    expect((clicked.mock.contexts[0] as HTMLAnchorElement).getAttribute('href')).toBe('/api/pa/channels/build/attachments/f2?download=1');
    clicked.mockRestore();
  });
});

describe('links', () => {
  it('are each there once, with a title where one is known, and say how often', async () => {
    const { user, openWebUrl, shown } = await open(fakeHost(), { tab: 'links' });
    const row = await screen.findByTestId(`history-link-${PLAN}`);
    expect(row).toHaveTextContent('the plandocs.example.testReview2 timesMar 18, 2025');
    expect(row).toHaveAttribute('href', PLAN);
    // The text around it.
    expect(row).toHaveAttribute('data-tip', expect.stringContaining('Harbour notes'));
    fireEvent.click(row, { metaKey: true });
    expect(openWebUrl).toHaveBeenLastCalledWith(PLAN, true);
    fireEvent.contextMenu(row);
    expect(within(await screen.findByRole('menu')).getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Show in conversation', 'Open', 'Copy link']);
    await user.click(screen.getByRole('menuitem', { name: /Show in conversation/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'You, Feb 10, 2025' }));
    expect(shown.at(-1)!.item.entryId).toBe('m4');
  });

  it('count a link once per message, by address, and read titles from Markdown', () => {
    const item = (entryId: string, snippet: string, links: string[]): HistoryItem => ({ entryId, senderId: 'a', sender: 'A', timestamp: '', snippet, rootId: null, links, files: [] });
    const rows = sharedLinks([
      item('1', 'https://Example.test and https://example.test/', ['https://Example.test', 'https://example.test/']),
      item('2', '[Start `here`](https://example.test/) or [https://example.test/x](https://example.test/x)', ['https://example.test/', 'https://example.test/x']),
    ]);
    expect(rows.map(row => [row.key, row.title, row.places.length])).toEqual([['https://example.test/', 'Start here', 2], ['https://example.test/x', null, 1]]);
    expect(linkTitles('see [a (b)](https://example.test/w_(x)) and [c](mailto:x)')).toEqual(new Map([['https://example.test/w_(x)', 'a (b)']]));
  });

  it('say "or more" while there is more to read', async () => {
    const host = fakeHost({ messages: lots(60, () => ({ text: `harbour ${PLAN}` })) });
    await open(host, { tab: 'links' });
    expect(await screen.findByTestId('link-times')).toHaveTextContent('50+ times');
    size(list(), { height: 400, content: 600, top: 0 });
    fireEvent.scroll(list());
    await waitFor(() => expect(screen.getByTestId('link-times')).toHaveTextContent('60 times'));
  });
});

describe('images', () => {
  it('are a grid that loads what is seen, one stop for the Tab key', async () => {
    await open(fakeHost(), { tab: 'images' });
    const tile = await screen.findByTestId('history-image-m3:i1');
    expect(tile).toHaveAccessibleName('crane.png, from Review, Mar 15, 2025');
    expect(tile.querySelector('img')).toHaveAttribute('loading', 'lazy');
    const tiles = [...document.querySelectorAll('.cv-sh-image')];
    expect(tiles.map(item => item.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
    act(() => (tiles[2] as HTMLElement).focus());
    expect(tiles.map(item => item.getAttribute('tabindex'))).toEqual(['-1', '-1', '0']);
    expect(status()).toBe('3 images in 2 messages');
  });

  it('move with the arrow keys in both directions, over the months', () => {
    // Three in a row, then two of the next month, then three.
    const box = (left: number, top: number) => ({ left, right: left + 90, top, bottom: top + 90 });
    const tiles = [box(0, 0), box(100, 0), box(200, 0), box(0, 130), box(100, 130), box(0, 260), box(100, 260), box(200, 260)];
    const from = (at: number, key: string) => gridStep(tiles, at, key);
    expect([from(0, 'ArrowRight'), from(0, 'ArrowLeft'), from(7, 'ArrowRight')]).toEqual([1, 0, 7]);
    expect([from(0, 'ArrowDown'), from(2, 'ArrowDown'), from(4, 'ArrowDown'), from(7, 'ArrowDown')]).toEqual([3, 4, 6, 7]);
    expect([from(7, 'ArrowUp'), from(4, 'ArrowUp'), from(1, 'ArrowUp')]).toEqual([4, 1, -1]);
    expect([from(4, 'Home'), from(4, 'End'), from(4, 'a')]).toEqual([0, 7, null]);
  });

  it('open large, one after the other, and give the focus back to the one shown last', async () => {
    const { user, shown } = await open(fakeHost(), { tab: 'images' });
    await user.click(await screen.findByTestId('history-image-m3:i1'));
    const viewer = screen.getByRole('dialog', { name: 'crane.png' });
    expect(viewer).toHaveFocus();
    expect(viewer).toHaveTextContent('Review, Mar 15, 2025');
    expect(viewer).toHaveTextContent('1 of 3');
    expect(within(viewer).getByRole('button', { name: 'Previous image' })).toBeDisabled();
    await user.keyboard('{ArrowRight}');
    expect(within(viewer).getByRole('img')).toHaveAttribute('src', '/api/pa/channels/build/attachments/i2');
    await user.click(within(viewer).getByRole('button', { name: 'Next image' }));
    expect(viewer).toHaveTextContent('3 of 3');
    expect(within(viewer).getByRole('button', { name: 'Next image' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('history-image-m5:i3')).toHaveFocus();
    // The panel is still there.
    expect(box()).toBeInTheDocument();
    await user.keyboard('{Enter}');
    await user.click(screen.getByTestId('lightbox-show'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(shown.at(-1)!.item.entryId).toBe('m5');
  });

  it('read on while somebody looks at them one by one', async () => {
    const host = fakeHost({ messages: lots(60, i => ({ files: [image(`i${i}`, `i${i}.png`)] })) });
    const { user } = await open(host, { tab: 'images' });
    await waitFor(() => expect(ids('history-image-')).toHaveLength(50));
    await user.click(screen.getByTestId('history-image-p44:i44'));
    expect(screen.getByRole('dialog')).toHaveTextContent('45');
    expect(searches(host).at(-1)!.searchParams.has('cursor')).toBe(false);
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(ids('history-image-')).toHaveLength(60));
    expect(screen.getByRole('dialog')).toHaveTextContent('46 of 60');
  });

  it('say so when one is gone', async () => {
    const host = fakeHost({ gone: ['i1'] });
    await open(host, { tab: 'images' });
    const tile = await screen.findByTestId('history-image-m3:i1');
    fireEvent.error(tile.querySelector('img')!);
    await waitFor(() => expect(tile).toHaveTextContent('Not there any more'));
    expect(tile).toHaveAccessibleName(/isn’t there any more/);
    const other = screen.getByTestId('history-image-m5:i2');
    fireEvent.error(other.querySelector('img')!);
    // Not shown for another reason: its name, and no claim that it is gone.
    expect(other).toHaveTextContent('quay.png');
  });
});

describe('where the Host has no tabs', () => {
  it.each([['an older Host', { old: true }], ['a conversation outside its history', { status: 404 }], ['one that is only on a server', { status: 503 }]] as const)(
    'finds messages with the older search, of this conversation alone, and says what it can not list (%s)', async (_name, how) => {
      const host = fakeHost({ ...how, mixes: true });
      const { user } = await open(host);
      await enter(user, 'harbour');
      await waitFor(() => expect(results()).toEqual(['m1', 'm2', 'm5']));
      const older = searches(host).filter(url => !url.searchParams.has('kind'));
      expect(older.map(url => `${url.pathname}${url.search}`)).toEqual([`/api/pa/channels/build/search?q=harbour&limit=${OLDER_SEARCH_LIMIT}`]);
      expect(screen.getByTestId('search-tab-files').querySelector('.cv-sp-n')).toBeNull();
      await user.click(screen.getByTestId('search-tab-files'));
      await waitFor(() => expect(screen.getByTestId('search-nothing')).toHaveTextContent('What was shared can’t be listed for this conversation.'));
    });

  it('says when it shows only the newest', async () => {
    const host = fakeHost({ old: true, messages: lots(OLDER_SEARCH_LIMIT + 5) });
    const { user } = await open(host);
    await enter(user, 'harbour');
    await waitFor(() => expect(results()).toHaveLength(OLDER_SEARCH_LIMIT));
    expect(screen.getByTestId('search-newest-note')).toHaveTextContent('Showing only the 100 newest matches.');
  });

  it('is not an older Host when the search fails', async () => {
    const host = fakeHost();
    const { user } = await open(host);
    await settled();
    host.fail = 1;
    await enter(user, 'harbour');
    expect(await screen.findByRole('alert')).toHaveTextContent('Search failed.');
    expect(searches(host).every(url => url.searchParams.has('kind'))).toBe(true);
  });

  it('looks for a pasted text that is too long for the tabs with the older search', async () => {
    const long = `harbour ${'x'.repeat(SEARCH_MAX_QUERY)}`;
    const host = fakeHost({ messages: [{ id: 'long', conv: 'build', from: 'bot_inbox', at: 1, text: long }] });
    const { user } = await open(host);
    await settled();
    await enter(user, long);
    await waitFor(() => expect(results()).toEqual(['long']));
    expect(searches(host).at(-1)!.pathname).toBe('/api/pa/channels/build/search');
    expect(screen.queryByTestId('search-everywhere')).toBeNull();
    await user.click(screen.getByTestId('search-tab-links'));
    expect(screen.getByTestId('search-nothing')).toHaveTextContent('That search is too long. Use up to 256 characters.');
    await user.clear(box());
    await waitFor(() => expect(last(host)).toEqual({ kind: 'links', limit: '50' }));
  });
});

describe('coming back to it', () => {
  it('carries on with the words, the tab and the sender after another conversation, and is empty after it was closed', async () => {
    const host = fakeHost();
    const { user, go } = await open(host, { tab: 'files', type: 'harbour' });
    await waitFor(() => expect(ids('history-file-')).toEqual(['m3:f1']));
    await user.click(screen.getByTestId('search-from'));
    await user.click(await screen.findByRole('menuitemcheckbox', { name: /Review/ }));
    await go('inbox-dm');
    expect(box()).toHaveValue('');
    await go('build');
    expect(box()).toHaveValue('harbour');
    expect(screen.getByTestId('search-tab-files')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('search-from')).toHaveTextContent('From: Review');
    await waitFor(() => expect(ids('history-file-')).toEqual(['m3:f1']));
    await go(null);
    closeKeptSearch('build');
    await go('build');
    expect(box()).toHaveValue('');
    expect(screen.getByTestId('search-tab-all')).toHaveAttribute('aria-selected', 'true');
  });

  it('carries on after one of its results was opened, once', async () => {
    const { user, go } = await open(fakeHost(), { type: 'harbour' });
    await user.click(await screen.findByTestId('search-result-m1'));
    await go(null);
    closeKeptSearch('build');
    await go('build');
    expect(box()).toHaveValue('harbour');
    expect((box() as HTMLInputElement).selectionEnd).toBe('harbour'.length);
    await go(null);
    closeKeptSearch('build');
    await go('build');
    expect(box()).toHaveValue('');
  });
});

describe('the parts of a result', () => {
  it('dates a result that is not from today', () => {
    const now = new Date(2026, 5, 10, 12, 0);
    expect(searchTime(new Date(2026, 5, 10, 9, 5).toISOString(), now)).toBe('09:05');
    expect(searchTime(new Date(2026, 5, 9, 9, 5).toISOString(), now)).toBe('Jun 9');
    expect(searchTime(new Date(2025, 5, 10, 9, 5).toISOString(), now)).toBe('Jun 10, 2025');
    expect(searchTime('soon', now)).toBe('soon');
  });

  it('sets the message words, and only them, in the chat font and size', () => {
    const css = readFileSync('src/conversations/im-panels.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, , body]) => /--chat-/.test(body!));
    expect(rules.map(([, selector]) => selector!.trim())).toEqual(['.cv-sp-snippet']);
    expect(rules[0]![2]).toMatch(/font-family: var\(--chat-font-family, var\(--font-sans\)\);\s*font-size: calc\(14px \* var\(--chat-zone-scale, 1\)\)/);
  });
});
