/**
 * v0.8.4: a jump to a message far back (a search result, a notification): the
 * timeline or the thread opens at the pages around it, reads on in both
 * directions, keeps its place while messages arrive, and goes back to the
 * latest. What the jump skips stays unread. The Host is the shared fixture
 * with a long history, paged like the real one: a cursor names an entry,
 * `around` centres the page on one.
 */
import { act, configure, fireEvent, getConfig, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { TabInFrontContext } from '../src/workbench/dirty-tabs.js';
import { ConversationStore, type PageQuery } from '../src/conversations/conversation-store.js';
import { ConversationView, type FocusRequest, type ImSurface, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type { ConversationHistory, ConversationReply, ConversationRoot, ConversationThread } from '../src/conversations/shared-types.js';
import { fakeResizeObserver, sized } from './scroller-layout.js';

// Every test draws 50 to 180 whole message rows, which takes seconds on a busy
// machine: longer limits here, and no pointer-events walk for each click.
vi.setConfig({ testTimeout: 20_000 });
const { asyncUtilTimeout } = getConfig();
beforeAll(() => { Element.prototype.scrollIntoView ??= function scrollIntoView() {}; configure({ asyncUtilTimeout: 6000 }); });
afterAll(() => { configure({ asyncUtilTimeout }); });
beforeEach(() => { clearScopeMemory(); localStorage.clear(); });
afterEach(() => { vi.unstubAllGlobals(); });

const POSTS = 400;
const REPLIES = 160;
const ID = { post: (n: number) => `post-${n}`, reply: (n: number) => `reply-${n}` };

/** #Build with POSTS posts, and REPLIES replies in the thread of post-10. The
 *  owner has read up to `read` (a post), and to `replyRead` in the thread: all
 *  of them by default. */
function longHost({ around = true, read = Infinity, replyRead = Infinity } = {}) {
  const base = fixtureConversations();
  const build = base.scenes[0]!;
  const position = { channelId: 'build', epoch: 'epoch-1' };
  const sample = build.history.items.find(item => item.kind === 'post') as unknown as ConversationRoot;
  const reply = build.thread.items[0] as unknown as ConversationReply;
  const bare = { ...sample, deliveries: undefined, decision: undefined };
  const posts: ConversationRoot[] = Array.from({ length: POSTS }, (_, i) => ({ ...bare, id: ID.post(i), seq: i + 1, createdAt: 1_700_000_000_000 + i * 60_000, text: `Post number ${i}`,
    summary: { replyCount: i === 10 ? REPLIES : 0, latestReply: null, hasUnreadReplies: false } }));
  const replies: ConversationReply[] = Array.from({ length: REPLIES }, (_, i) => ({ ...reply, deliveries: undefined, decision: undefined, id: ID.reply(i), rootId: ID.post(10), alsoSend: false,
    seq: POSTS + i + 1, createdAt: 1_700_100_000_000 + i * 60_000, text: `Reply number ${i}` }));
  let revision = 10;
  const reads: Array<PageQuery & { of: 'history' | 'thread' }> = [];
  // The read positions as the Host keeps them: one for the conversation, one for the thread.
  const readTo = { posts: read + 1, replies: POSTS + replyRead + 1 };
  const acks: string[] = [];
  /** Reads around an entry that answer only when they are told to. */
  const held = new Map<string, Promise<void>>();
  function page<M extends { id: string; seq: number }>(all: M[], query: PageQuery, through: number) {
    const limit = query.limit ?? 50;
    const at = (id: string) => {
      const index = all.findIndex(item => item.id === id);
      if (index < 0) throw new Error('/api/pa/channels/build failed (404)');
      return index;
    };
    const centre = around && query.around ? at(query.around) : null;
    const end = centre !== null ? Math.min(all.length, Math.max(limit, centre + limit / 2)) : query.cursor ? at(query.cursor) : all.length;
    const start = Math.max(0, end - limit);
    const seqs = all.slice(start, end).map(item => item.seq);
    return { ...position, revision, readThrough: Math.max(0, ...seqs.filter(seq => seq <= through)), deliveredThrough: Math.max(...seqs), visibleFence: 'fence', nextCursor: start > 0 ? all[start]!.id : null,
      newerCursor: centre !== null && end < all.length ? all[end]!.id : null, items: structuredClone(all.slice(start, end)) };
  }
  const adapter = {
    ...base,
    async history(channelId: string, query: PageQuery, signal?: AbortSignal) {
      if (channelId !== 'build') return base.history(channelId, {}, signal);
      reads.push({ of: 'history', ...query });
      await held.get(query.around ?? '');
      return page(posts, query, readTo.posts) as unknown as ConversationHistory;
    },
    async thread(channelId: string, rootId: string, query: PageQuery, signal?: AbortSignal) {
      reads.push({ of: 'thread', ...query });
      if (channelId !== 'build' || rootId !== ID.post(10)) throw new Error('No such thread');
      signal?.throwIfAborted();
      await held.get(query.around ?? '');
      signal?.throwIfAborted();
      return { ...page(replies, query, readTo.replies), root: structuredClone(posts[10]!) } as unknown as ConversationThread;
    },
    async send(input: Parameters<typeof base.send>[0]) {
      const seq = 100_000 + posts.length + replies.length;
      revision += 1;
      if (input.action === 'reply') replies.push({ ...replies[0]!, id: `sent-${seq}`, seq, text: input.text, author: sample.author });
      else posts.push({ ...bare, id: `sent-${seq}`, seq, createdAt: Date.now(), text: input.text, author: sample.author, summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false } });
      return { ...position, revision, entryId: `sent-${seq}`, rootId: input.action === 'reply' ? ID.post(10) : `sent-${seq}` };
    },
    async ack({ rootId, throughSeq }: Parameters<typeof base.ack>[0]) {
      const last = (rootId ? replies : posts).find(item => item.seq === throughSeq)!.id;
      acks.push(rootId ? `${last} in ${rootId}` : last);
      if (rootId) readTo.replies = Math.max(readTo.replies, throughSeq);
      else readTo.posts = Math.max(readTo.posts, throughSeq);
      changed();
    },
  } as unknown as typeof base;
  const changed = () => { revision += 1; adapter.emit({ ...position, revision, reason: 'messages' }); };
  return {
    adapter, reads, posts, replies, changed, acks,
    /** Holds back the page around this entry ('' for the latest page), until the returned call. */
    hold(entryId: string) {
      let release!: () => void;
      held.set(entryId, new Promise(resolve => { release = () => { held.delete(entryId); resolve(); }; }));
      return () => act(async () => { release(); });
    },
    arrive(text: string, { reply: inThread = false } = {}) {
      const seq = 100_000 + posts.length + replies.length;
      if (inThread) replies.push({ ...replies[0]!, id: `live-reply-${replies.length}`, seq, createdAt: Date.now(), text });
      else posts.push({ ...bare, id: `live-${posts.length}`, seq, createdAt: Date.now(), text, summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false } });
      changed();
    },
  };
}

async function open(host: ReturnType<typeof longHost>, { pane: first = null as RightPane, at = null as string | null, ready = true } = {}) {
  const store = new ConversationStore(host.adapter);
  store.start();
  await act(async () => { await store.loadDirectory(); });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
  let nonce = 0;
  let focusOn!: (entryId: string) => void;
  let setPane!: (pane: RightPane) => void;
  let setShown!: (shown: boolean) => void;
  let setInFront!: (front: boolean) => void;
  const surface = { profileOf: () => null } as unknown as ImSurface;
  function View() {
    const [pane, set] = useState<RightPane>(first);
    const [focus, setFocus] = useState<FocusRequest | null>(() => (at ? { entryId: at, nonce: (nonce += 1) } : null));
    setPane = set;
    focusOn = entryId => setFocus({ entryId, nonce: (nonce += 1) });
    return <ConversationView store={store} channelId="build" bots={new Map()} pane={pane} onPane={set} focus={focus} onOpenWorker={() => undefined} im={surface} />;
  }
  function App() {
    const [shown, show] = useState(true);
    const [inFront, front] = useState(true);
    setShown = show;
    setInFront = front;
    return shown ? <TabInFrontContext.Provider value={inFront}><View /></TabInFrontContext.Provider> : null;
  }
  render(<LocaleProvider><App /></LocaleProvider>);
  if (ready) await screen.findByTestId('timeline');
  return { store, user: userEvent.setup({ pointerEventsCheck: 0 }), jump: (entryId: string) => act(() => { focusOn(entryId); }), pane: (next: RightPane) => act(() => { setPane(next); }), show: (shown: boolean) => act(() => { setShown(shown); }), front: (inFront: boolean) => act(() => { setInFront(inFront); }) };
}

const rows = (root: HTMLElement = screen.getByTestId('timeline')) => [...root.querySelectorAll<HTMLElement>('[data-entry-id]')].map(row => row.dataset.entryId!);
const row = (id: string) => document.querySelector<HTMLElement>(`[data-entry-id="${id}"]`);
/** Time goes by with React working as usual (inside one `act` it would hold its updates back). */
const pass = (ms: number) => { const until = Date.now() + ms; return waitFor(() => { if (Date.now() < until) throw new Error('waiting'); }, { timeout: ms + 5000 }); };
const span = (list: string[]) => `${list[0]}…${list.at(-1)} (${list.length})`;

describe('the timeline at an older message', () => {
  it('opens the page around it in one read, marks it, and says where you are', async () => {
    const host = longHost();
    const { jump } = await open(host);
    await waitFor(() => expect(span(rows())).toBe('post-350…post-399 (50)'));
    expect(screen.queryByTestId('history-older-note')).toBeNull();
    host.reads.length = 0;
    jump('post-60');
    await waitFor(() => expect(row('post-60')).toHaveAttribute('data-flash', 'true'));
    expect(row('post-60')).toHaveFocus();
    expect(span(rows())).toBe('post-35…post-84 (50)');
    expect(host.reads).toEqual([{ of: 'history' }, { of: 'history', around: 'post-60', limit: 50 }]);
    expect(screen.getByTestId('history-older-note')).toHaveTextContent('You’re looking at older messages.');
  });

  it('reads on before and after it without a gap, and joins the latest messages', async () => {
    const host = longHost();
    const { user, jump } = await open(host);
    jump('post-320');
    await waitFor(() => expect(span(rows())).toBe('post-295…post-344 (50)'));
    await user.click(screen.getByTestId('history-earlier'));
    await waitFor(() => expect(span(rows())).toBe('post-245…post-344 (100)'));
    await user.click(screen.getByTestId('history-later'));
    // The next page reaches the latest one: one list again, live as before.
    await waitFor(() => expect(span(rows())).toBe('post-245…post-399 (155)'));
    expect(new Set(rows()).size).toBe(155);
    expect(screen.queryByTestId('history-older-note')).toBeNull();
    expect(screen.queryByTestId('history-later')).toBeNull();
    act(() => { host.arrive('Fresh'); });
    await waitFor(() => expect(rows().at(-1)).toBe('live-400'));
    expect(rows()[0]).toBe('post-245');
  });

  it('does not take somebody at the end of the older messages along to the next ones', async () => {
    const { paint } = fakeResizeObserver();
    const host = longHost();
    const { user, jump } = await open(host);
    jump('post-320');
    await waitFor(() => expect(span(rows())).toBe('post-295…post-344 (50)'));
    const list = screen.getByTestId('timeline').closest<HTMLElement>('.cv-scroll')!;
    const box = sized(list, { view: 300, width: 600, all: 3000 });
    const seen = () => { for (const child of list.children) paint(child); };
    paint(list);
    list.scrollTop = 2700;
    fireEvent.scroll(list);
    box.all = 6000;
    await user.click(screen.getByTestId('history-later'));
    await waitFor(() => expect(rows().at(-1)).toBe('post-399'));
    seen();
    expect(list.scrollTop).toBe(2700);
    act(() => { host.arrive('Fresh'); });
    await waitFor(() => expect(rows().at(-1)).toBe('live-400'));
    expect(list.scrollTop).toBe(2700);
    // At the end of the latest ones, they go along.
    list.scrollTop = 5700;
    fireEvent.scroll(list);
    box.all = 6070;
    act(() => { host.arrive('Fresh again'); });
    await waitFor(() => expect(rows().at(-1)).toBe('live-401'));
    expect(list.scrollTop).toBe(5770);
  });

  it('goes back to the latest messages, and focus goes with it', async () => {
    const { user, jump } = await open(longHost());
    jump('post-60');
    await user.click(await screen.findByTestId('history-latest'));
    await waitFor(() => expect(span(rows())).toBe('post-350…post-399 (50)'));
    expect(row('post-399')).toHaveFocus();
    expect(screen.queryByTestId('history-older-note')).toBeNull();
  });

  it('stays in place while messages arrive, and follows an edit there', async () => {
    const host = longHost();
    const { jump } = await open(host);
    jump('post-60');
    await waitFor(() => expect(row('post-60')).not.toBeNull());
    act(() => { host.arrive('Fresh'); });
    host.posts[60] = { ...host.posts[60]!, text: 'Edited meanwhile' };
    act(() => { host.changed(); });
    await waitFor(() => expect(row('post-60')).toHaveTextContent('Edited meanwhile'));
    expect(span(rows())).toBe('post-35…post-84 (50)');
    expect(screen.getByTestId('history-older-note')).toBeInTheDocument();
    // It settles: the same change isn't read again and again.
    const read = host.reads.length;
    await pass(700);
    expect(host.reads).toHaveLength(read);
  });

  it('does not read the older pages in circles when the Host answers with an older revision', async () => {
    const host = longHost();
    const { jump } = await open(host);
    jump('post-60');
    await waitFor(() => expect(row('post-60')).not.toBeNull());
    const read = host.adapter.history.bind(host.adapter);
    host.adapter.history = async (channelId, query, signal) => {
      const page = await read(channelId, query, signal);
      return query.around ? { ...page, revision: 1 } : page;
    };
    host.reads.length = 0;
    act(() => { host.changed(); });
    await pass(1500);
    expect(host.reads.filter(query => query.around)).toHaveLength(1);
  });

  it('goes back to the latest when you send', async () => {
    const { user, jump } = await open(longHost());
    jump('post-60');
    await screen.findByTestId('history-older-note');
    await user.click(within(screen.getByTestId('main-composer')).getByRole('textbox'));
    await user.paste('On it');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(screen.getByTestId('timeline')).getByText('On it')).toBeInTheDocument());
    expect(screen.queryByTestId('history-older-note')).toBeNull();
    expect(rows()).toContain('post-399');
  });

  it('follows the newest request, wherever it comes from', async () => {
    const { jump } = await open(longHost());
    jump('post-60');
    await waitFor(() => expect(row('post-60')).toHaveAttribute('data-focused', 'true'));
    jump('post-200');
    await waitFor(() => expect(row('post-200')).toHaveAttribute('data-focused', 'true'));
    expect(row('post-60')).toBeNull();
    // Back in the latest page: no older pages are kept for it.
    jump('post-390');
    await waitFor(() => expect(row('post-390')).toHaveAttribute('data-focused', 'true'));
    expect(span(rows())).toBe('post-350…post-399 (50)');
  });

  it('opens a search result, and lets a later request from elsewhere win over it', async () => {
    const { user, jump, pane } = await open(longHost());
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.startsWith('/api/pa/channels/build/search')
      ? new Response(JSON.stringify({ items: ['post-60', 'post-70'].map(entryId => ({ entryId, senderId: 'owner', sender: 'You', timestamp: '2026-01-02T10:00:00.000Z', snippet: 'Post number', rootId: null })) }))
      : new Response('{}', { status: 404 }))));
    pane({ kind: 'search' });
    await user.type(await screen.findByTestId('conversation-search-input'), 'post');
    await user.click(await screen.findByTestId('search-result-post-60'));
    await waitFor(() => expect(row('post-60')).toHaveAttribute('data-flash', 'true'));
    // The panel stays beside the timeline, for the next result.
    await user.click(screen.getByTestId('search-result-post-70'));
    await waitFor(() => expect(row('post-70')).toHaveAttribute('data-flash', 'true'));
    jump('post-200');
    await waitFor(() => expect(row('post-200')).toHaveAttribute('data-flash', 'true'));
    await user.click(screen.getByTestId('search-result-post-60'));
    await waitFor(() => expect(row('post-60')).toHaveAttribute('data-flash', 'true'));
  });

  it('keeps the search of a conversation you leave and come back to, not one you closed', async () => {
    const { user, pane, show } = await open(longHost(), { pane: { kind: 'search' } });
    const input = () => screen.getByTestId('conversation-search-input');
    await user.type(await screen.findByTestId('conversation-search-input'), 'post');
    show(false);
    show(true);
    expect(input()).toHaveValue('post');
    show(false);
    show(true);
    expect(input()).toHaveValue('post');
    pane(null);
    pane({ kind: 'search' });
    expect(input()).toHaveValue('');
  });

  it('closes a search panel that floats over the message it opens', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
    try {
      const { user, pane } = await open(longHost());
      vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.startsWith('/api/pa/channels/build/search')
        ? new Response(JSON.stringify({ items: [{ entryId: 'post-60', senderId: 'owner', sender: 'You', timestamp: '2026-01-02T10:00:00.000Z', snippet: 'Post number', rootId: null }] }))
        : new Response('{}', { status: 404 }))));
      pane({ kind: 'search' });
      await user.type(await screen.findByTestId('conversation-search-input'), 'post');
      await user.click(await screen.findByTestId('search-result-post-60'));
      await waitFor(() => expect(row('post-60')).toHaveAttribute('data-flash', 'true'));
      expect(screen.queryByTestId('conversation-search-input')).toBeNull();
    } finally {
      width.mockRestore();
    }
  });

  it('says so when the message is gone, and stays at the latest', async () => {
    const host = longHost();
    const { jump } = await open(host);
    await screen.findByTestId('timeline');
    jump('no-such-post');
    expect(await screen.findByText('That message isn’t in this conversation any more.')).toBeInTheDocument();
    expect(span(rows())).toBe('post-350…post-399 (50)');
    expect(host.reads.filter(read => read.cursor)).toEqual([]);
  });

  it('on a Host that can’t read around a message, reads back until it turns up', async () => {
    const host = longHost({ around: false });
    const { jump } = await open(host);
    host.reads.length = 0;
    jump('post-160');
    await waitFor(() => expect(row('post-160')).toHaveAttribute('data-flash', 'true'));
    expect(span(rows())).toBe('post-150…post-399 (250)');
    expect(host.reads.filter(read => read.cursor).map(read => read.cursor)).toEqual(['post-350', 'post-250']);
    // Everything in between was read, so nothing is missing below it.
    expect(screen.queryByTestId('history-older-note')).toBeNull();
    act(() => { host.arrive('Fresh'); });
    await waitFor(() => expect(rows().at(-1)).toBe('live-400'));
    expect(rows()[0]).toBe('post-150');
  });
});

describe('a thread at an older reply', () => {
  it('opens around the reply, reads on, and goes back to the latest replies', async () => {
    const host = longHost();
    const { user } = await open(host, { pane: { kind: 'thread', rootId: 'post-10', focusEntryId: 'reply-40' } });
    const pane = await screen.findByTestId('thread-pane');
    const replies = () => rows(pane).filter(id => id.startsWith('reply-') || id.startsWith('sent-'));
    await waitFor(() => expect(row('reply-40')).toHaveAttribute('data-flash', 'true'));
    expect(row('reply-40')).toHaveFocus();
    expect(span(replies())).toBe('reply-15…reply-64 (50)');
    expect(within(pane).getByTestId('thread-older-note')).toHaveTextContent('You’re looking at older replies.');
    await user.click(within(pane).getByTestId('thread-later'));
    await waitFor(() => expect(span(replies())).toBe('reply-15…reply-89 (75)'));
    await user.click(within(pane).getByTestId('thread-earlier'));
    await waitFor(() => expect(span(replies())).toBe('reply-0…reply-89 (90)'));
    expect(within(pane).queryByTestId('thread-earlier')).toBeNull();
    await user.click(within(pane).getByTestId('thread-latest'));
    await waitFor(() => expect(span(replies())).toBe('reply-110…reply-159 (50)'));
    expect(row('reply-159')).toHaveFocus();
    expect(within(pane).queryByTestId('thread-older-note')).toBeNull();
  });

  it('shows a reply you send at the end of the latest ones', async () => {
    const { user } = await open(longHost(), { pane: { kind: 'thread', rootId: 'post-10', focusEntryId: 'reply-40' } });
    const pane = await screen.findByTestId('thread-pane');
    await within(pane).findByTestId('thread-older-note');
    await user.click(within(pane).getByRole('textbox'));
    await user.paste('Late answer');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(pane).getByText('Late answer')).toBeInTheDocument());
    expect(within(pane).queryByTestId('thread-older-note')).toBeNull();
    expect(rows(pane)).toContain('reply-159');
  });

  it('says so when the reply is gone', async () => {
    await open(longHost(), { pane: { kind: 'thread', rootId: 'post-10', focusEntryId: 'no-such-reply' } });
    expect(await screen.findByText('That message isn’t in this conversation any more.')).toBeInTheDocument();
    expect(rows(screen.getByTestId('thread-pane'))).toContain('reply-159');
  });
});

// The Host keeps one position per conversation and one per thread: "read up
// to here". `read: 299` leaves post-300 to post-399 unread.
describe('what a jump skips stays unread', () => {
  it('reads the latest messages on a normal open', async () => {
    const host = longHost({ read: 299 });
    await open(host);
    await waitFor(() => expect(host.acks).toEqual(['post-399']));
  });

  it('reads nothing while it is kept behind another tab, in the timeline and in the thread', async () => {
    const host = longHost({ read: 299, replyRead: 100 });
    const { front } = await open(host, { pane: { kind: 'thread', rootId: 'post-10' } });
    await waitFor(() => expect([...host.acks].sort()).toEqual(['post-399', 'reply-159 in post-10']));
    front(false);
    act(() => { host.arrive('Fresh'); host.arrive('Fresh too', { reply: true }); });
    await waitFor(() => expect(screen.getAllByText(/^Fresh/)).toHaveLength(2));
    await pass(300);
    expect(host.acks).toHaveLength(2);
    front(true);
    await waitFor(() => expect([...host.acks].sort()).toEqual(['live-400', 'live-reply-160 in post-10', 'post-399', 'reply-159 in post-10']));
  });

  it('leaves them unread until you go back to the latest', async () => {
    const host = longHost({ read: 299 });
    const { user } = await open(host, { at: 'post-60' });
    await waitFor(() => expect(row('post-60')).toHaveAttribute('data-flash', 'true'));
    act(() => { host.arrive('Fresh'); });
    await pass(500);
    expect(host.acks).toEqual([]);
    await user.click(screen.getByTestId('history-latest'));
    await waitFor(() => expect(host.acks).toEqual(['live-400']));
  });

  it('claims nothing while the message is looked for', async () => {
    const host = longHost({ read: 299 });
    const release = host.hold('post-60');
    await open(host, { at: 'post-60' });
    await waitFor(() => expect(host.reads).toContainEqual({ of: 'history', around: 'post-60', limit: 50 }));
    // The latest page shows meanwhile.
    expect(span(rows())).toBe('post-350…post-399 (50)');
    await pass(100);
    await release();
    await waitFor(() => expect(span(rows())).toBe('post-35…post-84 (50)'));
    await pass(100);
    expect(host.acks).toEqual([]);
  });

  it('in the middle of the unread ones, leaves the skipped older ones unread too, until the pages join', async () => {
    const host = longHost({ read: 99 });
    const { user } = await open(host, { at: 'post-300' });
    await waitFor(() => expect(span(rows())).toBe('post-275…post-324 (50)'));
    await user.click(screen.getByTestId('history-later'));
    await waitFor(() => expect(span(rows())).toBe('post-275…post-349 (75)'));
    await pass(100);
    expect(host.acks).toEqual([]);
    await user.click(screen.getByTestId('history-later'));
    await waitFor(() => expect(rows().at(-1)).toBe('post-399'));
    await waitFor(() => expect(host.acks).toEqual(['post-399']));
  });

  it.each([['in the latest page', 'post-380'], ['gone', 'no-such-post']])('reads the latest messages when the message is %s', async (_, entryId) => {
    const host = longHost({ read: 299 });
    await open(host, { at: entryId });
    await waitFor(() => expect(host.acks).toEqual(['post-399']));
    expect(span(rows())).toBe('post-350…post-399 (50)');
  });

  it('reads the latest messages when the jump fails', async () => {
    const host = longHost({ read: 299 });
    const history = host.adapter.history;
    host.adapter.history = async (channelId, query, signal) => { if (query.around) throw new Error('Offline'); return history(channelId, query, signal); };
    await open(host, { at: 'post-60' });
    await waitFor(() => expect(host.acks).toEqual(['post-399']));
  });

  it('reads the latest messages when you send while the message is looked for', async () => {
    const host = longHost({ read: 299 });
    const release = host.hold('post-60');
    const { user } = await open(host, { at: 'post-60' });
    await waitFor(() => expect(host.reads).toContainEqual({ of: 'history', around: 'post-60', limit: 50 }));
    await user.click(within(screen.getByTestId('main-composer')).getByRole('textbox'));
    await user.paste('On it');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(screen.getByTestId('timeline')).getByText('On it')).toBeInTheDocument());
    await release();
    await waitFor(() => expect(host.acks.at(-1)).toMatch(/^sent-/));
    expect(screen.queryByTestId('history-older-note')).toBeNull();
  });

  it('forgets a message still looked for once a newer one is found', async () => {
    const host = longHost({ read: 299 });
    const release = host.hold('post-60');
    const { jump } = await open(host, { at: 'post-60' });
    await waitFor(() => expect(host.reads).toContainEqual({ of: 'history', around: 'post-60', limit: 50 }));
    jump('post-380');
    await waitFor(() => expect(row('post-380')).toHaveAttribute('data-focused', 'true'));
    await release();
    await pass(100);
    expect(span(rows())).toBe('post-350…post-399 (50)');
    // And the newer one still counts: what arrives now is on screen.
    act(() => { host.arrive('Fresh'); });
    await waitFor(() => expect(host.acks).toEqual(['post-399', 'live-400']));
  });
});

describe('what a jump into a thread skips stays unread', () => {
  const thread = (focusEntryId?: string) => ({ pane: { kind: 'thread' as const, rootId: 'post-10', ...(focusEntryId ? { focusEntryId } : {}) } });

  it.each([['newer', 99], ['newer and the older', 9]])('leaves the %s replies unread until you go back to the latest', async (_, replyRead) => {
    const host = longHost({ replyRead });
    const { user } = await open(host, thread('reply-40'));
    await waitFor(() => expect(row('reply-40')).toHaveAttribute('data-flash', 'true'));
    await pass(100);
    expect(host.acks).toEqual([]);
    await user.click(screen.getByTestId('thread-latest'));
    await waitFor(() => expect(host.acks).toEqual(['reply-159 in post-10']));
  });

  it('claims nothing while the reply is looked for, the second time as well', async () => {
    const host = longHost({ replyRead: 99 });
    const { user, pane } = await open(host, thread('reply-40'));
    await user.click(await screen.findByTestId('thread-latest'));
    await waitFor(() => expect(host.acks).toEqual(['reply-159 in post-10']));
    pane(null);
    act(() => { host.arrive('Fresh', { reply: true }); });
    const release = host.hold('reply-40');
    host.reads.length = 0;
    pane(thread('reply-40').pane);
    await waitFor(() => expect(host.reads).toContainEqual({ of: 'thread', around: 'reply-40', limit: 50 }));
    // The latest replies show meanwhile, the new one among them.
    expect(rows(screen.getByTestId('thread-pane')).at(-1)).toBe('live-reply-160');
    await pass(100);
    await release();
    await waitFor(() => expect(row('reply-40')).not.toBeNull());
    await pass(100);
    expect(host.acks).toEqual(['reply-159 in post-10']);
  });

  it.each([['without a reply to show', undefined], ['at its first message', 'post-10'], ['at one of the latest replies', 'reply-150'], ['at a reply that is gone', 'no-such-reply']])(
    'reads the latest replies when it opens %s', async (_, focusEntryId) => {
      const host = longHost({ replyRead: 99 });
      await open(host, thread(focusEntryId));
      await waitFor(() => expect(host.acks).toEqual(['reply-159 in post-10']));
      // Only a reply that isn't there has to be looked for.
      expect(host.reads.some(read => read.around)).toBe(focusEntryId === 'no-such-reply');
    });

  it('is where you left it when you open it again, and still leaves the newer replies unread', async () => {
    const host = longHost({ replyRead: 99 });
    const { user, pane } = await open(host, thread('reply-40'));
    await screen.findByTestId('thread-older-note');
    pane(null);
    // From its own link, or with Forward: no reply is asked for.
    pane(thread().pane);
    expect(screen.getByTestId('thread-older-note')).toBeInTheDocument();
    expect(row('reply-40')).not.toBeNull();
    await pass(100);
    expect(host.acks).toEqual([]);
    await user.click(screen.getByTestId('thread-latest'));
    await waitFor(() => expect(host.acks).toEqual(['reply-159 in post-10']));
  });

  it('opens at the reply even when the thread is read again meanwhile', async () => {
    const host = longHost({ replyRead: 99 });
    const release = host.hold('');
    const { store } = await open(host, { ...thread('reply-40'), ready: false });
    await waitFor(() => expect(host.reads.filter(read => read.of === 'thread')).toHaveLength(1));
    // A live change: the store starts over and drops the first read.
    const again = store.loadThread('build', 'post-10');
    await release();
    await act(async () => { await again; });
    await waitFor(() => expect(row('reply-40')).toHaveAttribute('data-flash', 'true'));
    expect(host.acks).toEqual([]);
  });
});
