// Threads on the followed-threads contract (@gian/shared d3c6154;
// OWNERSHIP "Followed Threads handoff · gap 5", UI row): every followed
// thread in the contract order with unread ones marked, threads without
// replies listed, the badge from the page's unreadThreadCount, every
// nextCursor followed (restarting on a new revision), one stable
// idempotency key per follow/unfollow reused on retries, the owner-wide
// change event, and the Host routes behind the HTTP source.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFollowed } from '../src/conversations/thread-reads.js';
import userEvent from '@testing-library/user-event';
import { useState, useSyncExternalStore } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compareFollowedThreads, conversationRoutes } from '@gian/shared';
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { FollowedThreadsView, sendFollowedReply } from '../src/conversations/FollowedThreadsView.js';
import { clearThreadDrafts, type ThreadSend } from '../src/conversations/ConversationThreadPane.js';
import type { AnswerActions } from '../src/conversations/AnswerHere.js';
import { DecisionAnswers } from '../src/conversations/decision-answers.js';
import type { ConversationThread } from '../src/conversations/shared-types.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import {
  FollowedThreadsStore, THREADS_UNREAD_ONLY_KEY, loadThreadsUnreadOnly, orderFollowed, saveThreadsUnreadOnly, visibleFollowed,
  type FollowedThread, type FollowedThreadsSource,
} from '../src/conversations/followed-threads.js';
import { fixtureFollowedThreads } from '../src/conversations/followed-threads-fixture.js';
import { httpFollowedThreads, probeFollowedThreads, type FollowedThreadsSocket } from '../src/conversations/followed-threads-http.js';
import { mockFetch } from './setup.js';
import { press, sendInline, typeInlineComposer } from './inline-composer-test-utils.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
beforeEach(() => { localStorage.clear(); });

const scene = conversationScene();
const withGroups = scene.followedThreadsWithGroups.items as readonly FollowedThread[];
const ids = (rows: readonly FollowedThread[]) => rows.map(row => `${row.channelId}/${row.root.id}`);
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

describe('followed threads model', () => {
  it('keeps the contract order and lists a thread without replies', () => {
    const shuffled = [withGroups[2]!, withGroups[0]!, withGroups[1]!, withGroups[0]!];
    expect(ids(orderFollowed(shuffled))).toEqual(['inbox-dm/update', 'build/question', 'review-dm/later']);
    expect(ids(orderFollowed(shuffled))).toEqual(ids([...withGroups].sort(compareFollowedThreads)));
    expect(ids(visibleFollowed(withGroups, true))).toEqual(['inbox-dm/update', 'build/question']);
    expect(ids(visibleFollowed(withGroups, false))).toContain('review-dm/later');
    const rows = withGroups.map(row => !row.root.summary.hasUnreadReplies ? { ...row, lastActivityAt: 99000 } : row);
    expect(ids(visibleFollowed(rows, false)).at(-1)).toBe('review-dm/later');
  });

  it('defaults to all followed threads and remembers the Unread toggle', () => {
    expect(loadThreadsUnreadOnly()).toBe(false);
    saveThreadsUnreadOnly(true);
    expect(localStorage.getItem(THREADS_UNREAD_ONLY_KEY)).toBe('1');
    expect(loadThreadsUnreadOnly()).toBe(true);
  });
});

describe('FollowedThreadsStore', () => {
  it('shows the badge from the first page, then follows every nextCursor', async () => {
    const source = fixtureFollowedThreads({ groups: true });
    const gate: Array<() => void> = [];
    const slow: FollowedThreadsSource = {
      ...source,
      async list(query, signal) {
        const page = await source.list(query, signal);
        if (query.cursor) await new Promise<void>(resolve => gate.push(resolve));
        return page;
      },
    };
    const store = new FollowedThreadsStore(slow, { pageSize: 1 });
    const loading = store.load();
    await waitFor(() => expect(store.getSnapshot().loaded).toBe(true));
    // One row loaded, but the badge already counts the whole set.
    expect(ids(store.getSnapshot().threads)).toEqual(['inbox-dm/update']);
    expect(store.getSnapshot().unreadThreadCount).toBe(2);
    expect(store.getSnapshot().complete).toBe(false);
    while (!store.getSnapshot().complete) {
      await waitFor(() => expect(gate.length).toBeGreaterThan(0));
      gate.shift()!();
      await flush();
    }
    await loading;
    expect(ids(store.getSnapshot().threads)).toEqual(['inbox-dm/update', 'build/question', 'review-dm/later']);
    expect(source.lists.map(query => Boolean(query.cursor))).toEqual([false, true, true]);
    // Reading the list acknowledges and writes nothing.
    expect(source.writes).toEqual([]);
  });

  it('starts over when the list changes between pages', async () => {
    const source = fixtureFollowedThreads({ groups: true });
    let bumped = false;
    const racing: FollowedThreadsSource = {
      ...source,
      async list(query, signal) {
        if (query.cursor && !bumped) { bumped = true; source.bump(); }
        return source.list(query, signal);
      },
    };
    const store = new FollowedThreadsStore(racing, { pageSize: 2 });
    await store.load();
    expect(store.getSnapshot()).toMatchObject({ complete: true, revision: source.revision(), error: null });
    expect(ids(store.getSnapshot().threads)).toHaveLength(3);
    expect(source.lists.filter(query => !query.cursor)).toHaveLength(2);
  });

  it('drops a late answer from an older load', async () => {
    let calls = 0;
    const gates: Array<() => void> = [];
    const page = scene.followedThreads;
    const source: FollowedThreadsSource = {
      async list() {
        calls += 1;
        const mine = calls;
        await new Promise<void>(resolve => gates.push(resolve));
        return { ...page, revision: page.revision + mine };
      },
      async setFollowing() { return {}; },
      subscribe: () => () => {},
    };
    const store = new FollowedThreadsStore(source);
    const first = store.load();
    const second = store.load();
    gates[1]!();
    await second;
    gates[0]!();
    await first;
    expect(store.getSnapshot().revision).toBe(page.revision + 2);
  });

  it('rejects a page outside the contract', async () => {
    const source: FollowedThreadsSource = {
      list: async () => ({ ...scene.followedThreads, unreadThreadCount: 0 }),
      setFollowing: async () => ({}),
      subscribe: () => () => {},
    };
    const store = new FollowedThreadsStore(source);
    await store.load();
    expect(store.getSnapshot().error).toBeTruthy();
    expect(store.getSnapshot().threads).toEqual([]);
  });

  it('sends one stable key per mutation, reused on retries, and a new key for the next mutation', async () => {
    const source = fixtureFollowedThreads({ groups: true });
    const store = new FollowedThreadsStore(source);
    await store.load();
    const dm = store.getSnapshot().threads.find(row => row.channelId === 'inbox-dm')!;

    source.failNext(2);
    await store.unfollow(dm);
    // Refused: the row is back, marked failed, with its key kept.
    expect(ids(store.getSnapshot().threads)).toContain('inbox-dm/update');
    const pending = store.getSnapshot().pending.get('inbox-dm\u0000update')!;
    expect(pending.error).toBe('Host unavailable');
    await store.retry(dm);
    await store.unfollow(dm);
    expect(source.writes.map(write => write.idempotency_key)).toEqual([pending.key, pending.key, pending.key]);
    expect(source.writes[0]).toEqual({ idempotency_key: pending.key,
      params: { channelId: 'inbox-dm', epoch: 'dm-epoch', rootId: 'update', following: false } });
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(ids(store.getSnapshot().threads)).toEqual(['build/question', 'review-dm/later']);
    expect(store.getSnapshot().unreadThreadCount).toBe(1);

    // Following it again is a new mutation: a new key, and the Host records it as manual.
    await store.follow(dm);
    const keys = new Set(source.writes.map(write => write.idempotency_key));
    expect(keys.size).toBe(2);
    expect(store.getSnapshot().threads.find(row => row.channelId === 'inbox-dm')?.root.id).toBe('update');
  });

  it('reloads on a newer owner-wide change and resubscribes from the shown revision after a reconnect', async () => {
    const source = fixtureFollowedThreads({ groups: true });
    const subscribe = vi.spyOn(source, 'subscribe');
    const store = new FollowedThreadsStore(source);
    store.start();
    await store.load();
    expect(subscribe).toHaveBeenLastCalledWith(expect.any(Function), 0);
    source.markRead('build', 'question');
    await waitFor(() => expect(store.getSnapshot().unreadThreadCount).toBe(1));
    expect(store.getSnapshot().threads.find(row => row.channelId === 'build')?.root.summary.hasUnreadReplies).toBe(false);
    const revision = store.getSnapshot().revision;
    await store.reconnect();
    expect(subscribe).toHaveBeenLastCalledWith(expect.any(Function), revision);
    store.stop();
  });
});

describe('fixture Host behaviour', () => {
  it('returns the original receipt for a retried key and refuses the key with other params', async () => {
    const source = fixtureFollowedThreads();
    const params = { channelId: 'review-dm', epoch: 'review-epoch', rootId: 'later', following: false };
    const first = await source.setFollowing({ idempotency_key: 'k1', params });
    expect(await source.setFollowing({ idempotency_key: 'k1', params })).toEqual(first);
    await expect(source.setFollowing({ idempotency_key: 'k1', params: { ...params, following: true } })).rejects.toThrow('reused');
  });
});

describe('HTTP source (Host seam)', () => {
  const page = scene.followedThreads;
  function fakeFetch(responses: Array<{ status?: number; body: unknown }>) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fn = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const next = responses.shift()!;
      return new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: { 'Content-Type': 'application/json' } });
    });
    // The source reads through api.ts and writes through the registered
    // operation; both reach the Host with the page's fetch.
    mockFetch(fn as never);
    return { calls };
  }

  it('reads and writes the contract routes with validated payloads', async () => {
    expect(conversationRoutes.followedThreads).toBe('GET /api/pa/followed-threads');
    expect(conversationRoutes.setFollowing).toBe('PUT /api/pa/followed-threads');
    const receipt = { channelId: 'review-dm', epoch: 'review-epoch', rootId: 'later', following: false, revision: 4 };
    const { calls } = fakeFetch([{ body: page }, { body: receipt }]);
    const source = httpFollowedThreads();
    expect(await source.list({ cursor: 'next', limit: 20 })).toEqual(page);
    expect(calls[0]!.url).toBe('/api/pa/followed-threads?cursor=next&limit=20');
    const envelope = { idempotency_key: 'k', params: { channelId: 'review-dm', epoch: 'review-epoch', rootId: 'later', following: false } };
    expect(await source.setFollowing(envelope)).toEqual(receipt);
    expect(calls[1]!.init).toMatchObject({ method: 'PUT', body: JSON.stringify(envelope) });
  });

  it('refuses a malformed page, surfaces Host errors and probes as unavailable before Core lands the route', async () => {
    fakeFetch([{ body: { ...page, extra: 1 } }]);
    await expect(httpFollowedThreads().list({})).rejects.toThrow();
    fakeFetch([{ status: 404, body: { error: 'Not found' } }]);
    expect(await probeFollowedThreads(httpFollowedThreads())).toBe(false);
    fakeFetch([{ status: 409, body: { error: 'Thread unavailable' } }]);
    await expect(httpFollowedThreads().setFollowing({ idempotency_key: 'k', params: { channelId: 'c', epoch: 'e', rootId: 'r', following: true } }))
      .rejects.toThrow('Thread unavailable');
    fakeFetch([{ body: page }]);
    expect(await probeFollowedThreads(httpFollowedThreads())).toBe(true);
  });

  it('subscribes over the socket from a revision and passes only valid change events', () => {
    const sent: unknown[] = [];
    let hear: (raw: unknown) => void = () => {};
    const socket: FollowedThreadsSocket = { send: message => { sent.push(message); }, onMessage: listener => { hear = listener; return () => {}; } };
    const events: unknown[] = [];
    httpFollowedThreads({ socket }).subscribe(event => events.push(event), 7);
    expect(sent).toEqual([{ type: 'threads.followed.subscribe', version: 1, lastRevision: 7 }]);
    hear({ type: 'threads.followed.changed', version: 1, revision: 8 });
    hear({ type: 'threads.followed.changed', version: 2, revision: 9 });
    hear({ type: 'channels.changed' });
    expect(events).toEqual([{ type: 'threads.followed.changed', version: 1, revision: 8 }]);
  });
});

function ThreadsApp({ source, adapter }: { source: ReturnType<typeof fixtureFollowedThreads>; adapter: ReturnType<typeof fixtureConversations> }) {
  const [conversations] = useState(() => new ConversationStore(adapter));
  const [followed] = useState(() => new FollowedThreadsStore(source));
  const snapshot = useSyncExternalStore(followed.subscribe, followed.getSnapshot);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [open, setOpen] = useState<FollowedThread | null>(null);
  const [pane, setPane] = useState<RightPane>(null);
  useState(() => {
    conversations.start();
    followed.start();
    // The Host clears a followed thread's unread replies once it is read.
    adapter.subscribe(raw => {
      const event = raw as { reason?: string; channelId: string; rootId?: string };
      if (event.reason === 'attention' && event.rootId) source.markRead(event.channelId, event.rootId);
    });
    void conversations.loadDirectory();
    void followed.load();
    return null;
  });
  return (
    <LocaleProvider>
      <p data-testid="entry-count">{snapshot.unreadThreadCount}</p>
      <FollowedThreadsView threads={snapshot.threads} loaded={snapshot.loaded} error={snapshot.error} unreadOnly={unreadOnly}
                           onUnreadOnly={setUnreadOnly} unreadThreadCount={snapshot.unreadThreadCount} pending={snapshot.pending}
                           bots={new Map()}
                           onOpen={thread => { setOpen(thread); setPane({ kind: 'thread', rootId: thread.root.id }); }}
                           onUnfollow={thread => { void followed.unfollow(thread); }}
                           onRetry={thread => { void followed.retry(thread); }} />
      {open && (
        <ConversationView key={open.channelId} store={conversations} channelId={open.channelId} bots={new Map()} pane={pane} onPane={setPane}
                          onOpenWorker={() => undefined} agentOf={() => null} />
      )}
    </LocaleProvider>
  );
}

describe('Threads view', () => {
  it('lists every followed thread with unread ones marked, narrows to Unread, retries a failed unfollow and clears unread once read', async () => {
    const source = fixtureFollowedThreads({ groups: true });
    const adapter = fixtureConversations();
    const user = userEvent.setup();
    render(<ThreadsApp source={source} adapter={adapter} />);
    const list = await screen.findByTestId('threads-list');
    await waitFor(() => expect(cards(list)).toHaveLength(3));
    expect(cards(list).map(row => row.dataset.testid))
      .toEqual(['followed-inbox-dm-update', 'followed-build-question', 'followed-review-dm-later']);
    const dm = screen.getByTestId('followed-inbox-dm-update');
    expect(dm).toHaveAttribute('data-unread', 'true');
    expect(dm).toHaveTextContent('Release notes?');
    expect(dm).toHaveTextContent('3 replies');
    expect(dm).toHaveTextContent('2 new');
    expect(within(dm).getAllByText('2 new').map(word => word.getAttribute('data-state'))).toEqual(within(dm).getAllByText('2 new').map(() => 'unread'));
    expect(within(dm).getByTestId('followed-inbox-dm-update-latest')).toHaveTextContent('Inbox: Published the notes.');
    const quiet = screen.getByTestId('followed-review-dm-later');
    expect(quiet).not.toHaveAttribute('data-unread');
    expect(quiet).toHaveTextContent('No replies yet');
    expect(screen.getByTestId('entry-count')).toHaveTextContent('2');
    expect(screen.getByTestId('threads-unread')).toHaveTextContent(/^Unread$/);

    // Opening the channel thread reads it: still listed (All), no longer unread.
    await user.click(within(screen.getByTestId('followed-build-question')).getByRole('button', { name: /Open the thread “Check the build” in Build/ }));
    await within(await screen.findByTestId('thread-pane')).findByText('Build passed.');
    await waitFor(() => expect(screen.getByTestId('followed-build-question')).not.toHaveAttribute('data-unread'));
    expect(screen.getByTestId('entry-count')).toHaveTextContent('1');

    await user.click(screen.getByTestId('threads-unread'));
    expect(cards(list).map(row => row.dataset.testid)).toEqual(['followed-inbox-dm-update']);

    // A refused unfollow keeps the row with Retry; Retry resends the same key.
    source.failNext(1);
    await user.click(screen.getByTestId('followed-inbox-dm-update-unfollow'));
    expect(await screen.findByTestId('followed-inbox-dm-update-failed')).toHaveTextContent('Couldn’t update');
    await user.click(screen.getByTestId('followed-inbox-dm-update-retry'));
    expect(await screen.findByTestId('threads-empty')).toHaveTextContent('No unread replies in the threads you follow.');
    expect(new Set(source.writes.map(write => write.idempotency_key)).size).toBe(1);
    await user.click(screen.getByTestId('threads-all'));
    expect(cards(list).map(row => row.dataset.testid)).toEqual(['followed-build-question', 'followed-review-dm-later']);
  });

  it('says so when nothing is followed', async () => {
    render(
      <LocaleProvider>
        <FollowedThreadsView threads={[]} loaded error={null} unreadOnly={false} onUnreadOnly={() => undefined} unreadThreadCount={0}
                             bots={new Map()} onOpen={() => undefined} onUnfollow={() => undefined} />
      </LocaleProvider>,
    );
    expect(screen.getByTestId('threads-empty')).toHaveTextContent('Threads you start or reply in show up here.');
    await act(async () => {});
  });
});

/** The build thread with `extra` more replies (seq after the fixture's own). */
function adapterWithReplies(extra: number, preview?: string) {
  const adapter = fixtureConversations();
  const room = adapter.scenes.find(scene => scene.directory.items[0]!.channelId === 'build')!;
  const thread = room.thread as unknown as ConversationThread;
  const base = thread.items[0]!;
  for (let index = 1; index <= extra; index += 1) {
    thread.items.push({ ...base, id: `more-${index}`, seq: base.seq + index * 10, createdAt: base.createdAt + index, text: preview ?? `Follow-up ${index}`, decision: undefined });
  }
  thread.root.summary = { ...thread.root.summary, replyCount: thread.items.length };
  return { adapter, total: thread.items.length };
}

function InlineApp({ adapter, onOpen = () => undefined, onUnfollow = () => undefined, onSendReply, threads = withGroups, answers = null, answer = null }: {
  answers?: DecisionAnswers | null;
  answer?: AnswerActions | null;
  adapter: ReturnType<typeof fixtureConversations>;
  onOpen?: (thread: FollowedThread) => void;
  onUnfollow?: (thread: FollowedThread) => void;
  onSendReply?: (thread: FollowedThread, input: ThreadSend) => Promise<unknown>;
  threads?: readonly FollowedThread[];
}) {
  const [store] = useState(() => new ConversationStore(adapter));
  const [runtime] = useState(() => ({ store, answers }));
  const [unreadOnly, setUnreadOnly] = useState(false);
  return (
    <LocaleProvider>
      <FollowedThreadsView threads={threads} loaded error={null} unreadOnly={unreadOnly} onUnreadOnly={setUnreadOnly}
                           unreadThreadCount={2} bots={new Map()} runtime={runtime} answer={answer}
                           onOpen={onOpen} onUnfollow={onUnfollow}
                           onSendReply={onSendReply ?? ((thread, input) => sendFollowedReply(store, thread, input))} />
    </LocaleProvider>
  );
}

const cards = (list: HTMLElement) => [...list.querySelectorAll<HTMLElement>(':scope > .cv-list-content > .cv-followed')];

describe('Threads view: inline replies', () => {
  beforeEach(() => {
    clearThreadDrafts();
    // Every card is on screen (the setup's observer never reports).
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) { queueMicrotask(() => this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as never)); }
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('marks unread rows by button or scoped shortcut, but not from editable controls', async () => {
    for (const shortcut of [false, true]) {
      const adapter = fixtureConversations();
      const view = render(<InlineApp adapter={adapter} />);
      const button = screen.getByRole('button', { name: 'Mark all read' });
      const input = document.createElement('textarea');
      screen.getByTestId('threads-view').append(input);
      fireEvent.keyDown(input, { key: 'Escape', shiftKey: true });
      expect(adapter.writes).toHaveLength(0);
      if (shortcut) fireEvent.keyDown(button, { key: 'Escape', shiftKey: true });
      else fireEvent.click(button);
      await waitFor(() => expect(adapter.writes.filter(w => w.op === 'ack')).toHaveLength(2));
      view.unmount();
    }
  });

  it('allows a failed acknowledgement to be retried without caching background pages', async () => {
    const adapter = fixtureConversations();
    const ack = vi.spyOn(adapter, 'ack').mockRejectedValueOnce(new Error('Offline'));
    const store = new ConversationStore(adapter);
    const row = withGroups.find(item => item.channelId === 'build')!;
    await expect(readFollowed(store, row)).rejects.toThrow('Offline');
    await readFollowed(store, row);
    expect(ack).toHaveBeenCalledTimes(2);
    expect(store.channel('build').threads.size).toBe(0);
  });

  it('acknowledges only cards that dwell in view', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        const visible = target.getAttribute('data-testid') === 'followed-build-question';
        this.callback([{ target, isIntersecting: visible, intersectionRatio: Number(visible) } as IntersectionObserverEntry], this as never);
      }
      disconnect() {}
    });
    const adapter = fixtureConversations();
    render(<InlineApp adapter={adapter} />);
    await screen.findByTestId('reply-public');
    expect(adapter.writes).toHaveLength(0);
    await waitFor(() => expect(adapter.writes).toEqual([expect.objectContaining({
      op: 'ack', input: expect.objectContaining({ rootId: 'question', throughSeq: 3 }),
    })]), { timeout: 2000 });
  });

  it('reads the followed thread when its channel mirror dwells in view', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        if (target.hasAttribute('data-mirror-id')) this.callback([
          { target, isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry,
        ], this as never);
      }
      disconnect() {}
      unobserve() {}
    });
    const adapter = fixtureConversations();
    const store = new ConversationStore(adapter);
    await store.loadDirectory();
    await store.loadHistory('build');
    render(<LocaleProvider><ConversationView store={store} channelId="build" bots={new Map()} pane={null}
      onPane={() => undefined} followedThreads={withGroups} /></LocaleProvider>);
    await waitFor(() => expect(adapter.writes).toContainEqual(expect.objectContaining({
      op: 'ack', input: expect.objectContaining({ rootId: 'question', throughSeq: 3 }),
    })), { timeout: 2000 });
  });

  it('bounds a distinct mirror ID by timestamp, leaving a newer reply unread', async () => {
    const adapter = fixtureConversations();
    await readFollowed(new ConversationStore(adapter), withGroups.find(row => row.channelId === 'build')!,
      { id: 'mirror', createdAt: 2001 });
    expect(adapter.writes).toEqual([expect.objectContaining({ op: 'ack', input: expect.objectContaining({ rootId: 'question', throughSeq: 2 }) })]);
  });

  it('keeps list markers, inline code and trailing paragraphs in compact Markdown replies', async () => {
    const { adapter } = adapterWithReplies(1, 'Steps:\n\n1. Run `build`\n2. Verify\n\n- Publish\n\nFinal note');
    render(<InlineApp adapter={adapter} threads={withGroups.filter(row => row.channelId === 'build')} />);
    const card = screen.getByTestId('followed-build-question');
    const body = (await within(card).findByText('Final note')).closest('.cv-bd')!;
    expect(card).toHaveAttribute('data-compact');
    expect(body.querySelectorAll('ol > li')).toHaveLength(2);
    expect(body.querySelector('li code')).toHaveTextContent('build');
    expect(body.querySelector('ul > li')).toHaveTextContent('Publish');
    expect(body).not.toHaveAttribute('data-overflow');
  });

  it('shows the latest two replies under the root, with View N more replies that expands and folds again', async () => {
    const { adapter, total } = adapterWithReplies(4);
    const user = userEvent.setup();
    render(<InlineApp adapter={adapter} threads={withGroups.filter(row => row.channelId === 'build')} />);
    const card = screen.getByTestId('followed-build-question');
    const more = await within(card).findByTestId('followed-build-question-more');
    // The two last ones, and the older one that waits for an answer.
    expect(more).toHaveTextContent(`View ${total - 3} more replies`);
    expect(within(card).getByTestId('followed-build-question-root')).toHaveTextContent('Check the build');
    expect(within(card).getAllByTestId(/^reply-/).map(row => row.textContent)).toEqual([
      expect.stringContaining('Decision for you'), expect.stringContaining('Follow-up 3'), expect.stringContaining('Follow-up 4'),
    ]);
    expect(card).toHaveTextContent(`${total} replies`);

    await user.click(more);
    expect(within(card).getAllByTestId(/^reply-/)).toHaveLength(total);
    expect(within(card).queryByTestId('followed-build-question-more')).toBeNull();
    await user.click(within(card).getByTestId('followed-build-question-fewer'));
    expect(within(card).getAllByTestId(/^reply-/)).toHaveLength(3);
    // One read per card, not one per render.
    expect(adapter.writes.filter(write => write.op === 'send')).toEqual([]);
  });

  describe('a question that waits', () => {
    const build = withGroups.filter(row => row.channelId === 'build');
    /** A Host that takes the answer: the thread's next page has no question any more. */
    const host = (adapter: ReturnType<typeof fixtureConversations>) => {
      const thread = adapter.scenes.find(scene => scene.directory.items[0]!.channelId === 'build')!.thread as unknown as ConversationThread;
      return {
        thread,
        answers: new DecisionAnswers(async envelope => {
          const receipt = await adapter.answerDecision(envelope);
          thread.items = thread.items.map(item => ({ ...item, decision: undefined }));
          return receipt;
        }),
        sent: () => adapter.writes.flatMap(write => (write.op === 'answer' ? [write.input] : [])),
      };
    };

    it('has its buttons, also under newer replies; the answer goes to its own place, and the page stays', async () => {
      const { adapter } = adapterWithReplies(4);
      const { answers, sent } = host(adapter);
      const onOpen = vi.fn(), onOpenWorker = vi.fn();
      const user = userEvent.setup();
      render(<InlineApp adapter={adapter} threads={build} answers={answers} answer={{ onOpenWorker }} onOpen={onOpen} />);
      const card = screen.getByTestId('followed-build-question');
      const question = await within(card).findByTestId('decision-occurrence');
      await user.click(within(question).getByRole('button', { name: 'Allow once' }));
      await waitFor(() => expect(within(card).queryByTestId('decision-occurrence')).toBeNull());
      expect(sent().map(({ params }) => params)).toEqual([{ occurrenceId: 'occurrence', optionId: 'once', inputs: {}, target: expect.objectContaining({ kind: 'channel_entry', channelId: 'build', rootId: 'question', entryId: 'private-thread' }) }]);
      // Now only the two last ones, as in every thread.
      expect(within(card).getAllByTestId(/^reply-/)).toHaveLength(2);
      expect([onOpen.mock.calls.length, onOpenWorker.mock.calls.length]).toEqual([0, 0]);
      expect(screen.getByTestId('threads-view')).toBeInTheDocument();
    });

    it('an answer the Host refuses says why, and Retry sends the same one again', async () => {
      const { adapter } = adapterWithReplies(0);
      const { answers, sent } = host(adapter);
      adapter.failAnswers(1, 'The bot is offline');
      const user = userEvent.setup();
      render(<InlineApp adapter={adapter} threads={build} answers={answers} answer={{ onOpenWorker: () => undefined }} />);
      const card = screen.getByTestId('followed-build-question');
      await user.click(await within(card).findByRole('button', { name: 'Allow once' }));
      expect(await within(card).findByRole('alert')).toHaveTextContent('The bot is offline');
      await user.click(within(card).getByTestId('decision-retry-occurrence'));
      await waitFor(() => expect(within(card).queryByTestId('decision-occurrence')).toBeNull());
      expect(sent()).toHaveLength(2);
      expect(sent()[1]).toEqual(sent()[0]);
    });

    it('that starts a thread has them too', async () => {
      const { adapter } = adapterWithReplies(0);
      const { answers, thread } = host(adapter);
      thread.root = { ...thread.root, decision: { ...thread.items[0]!.decision!, occurrenceId: 'first' } };
      thread.items = [];
      thread.root.summary = { replyCount: 0, latestReply: null, hasUnreadReplies: false };
      const quiet = build.map(row => ({ ...row, root: { ...row.root, summary: { ...thread.root.summary, unreadReplyCount: 0 } } })) as unknown as FollowedThread[];
      render(<InlineApp adapter={adapter} threads={quiet} answers={answers} answer={{ onOpenWorker: () => undefined }} />);
      const root = screen.getByTestId('followed-build-question-root');
      expect(await within(root).findByRole('button', { name: 'Allow once' })).toBeEnabled();
    });

    it('without a way to answer its choices are words, and without the Host’s question there is none', async () => {
      const { adapter } = adapterWithReplies(0);
      const { unmount } = render(<InlineApp adapter={adapter} threads={build} />);
      const question = await screen.findByTestId('decision-occurrence');
      expect(within(question).queryByRole('button')).toBeNull();
      expect(question).toHaveTextContent('Allow once');
      unmount();
      const older = adapterWithReplies(0).adapter;
      const { answers, thread } = host(older);
      thread.items = thread.items.map(item => ({ ...item, decision: undefined }));
      render(<InlineApp adapter={older} threads={build} answers={answers} answer={{ onOpenWorker: () => undefined }} />);
      await waitFor(() => expect(screen.getAllByTestId(/^reply-/)).toHaveLength(2));
      expect(document.querySelector('.cv-decision')).toBeNull();
    });
  });

  it('shows both replies for a short thread, and a quiet line plus the reply box when there are none', async () => {
    const { adapter, total } = adapterWithReplies(0);
    expect(total).toBe(2);
    render(<InlineApp adapter={adapter} threads={withGroups.filter(row => row.channelId === 'build')} />);
    const card = screen.getByTestId('followed-build-question');
    await waitFor(() => expect(within(card).getAllByTestId(/^reply-/)).toHaveLength(2));
    expect(within(card).queryByTestId('followed-build-question-more')).toBeNull();

    const quiet = withGroups.find(row => row.root.summary.replyCount === 0)!;
    const { unmount } = render(
      <LocaleProvider>
        <FollowedThreadsView threads={[quiet]} loaded error={null} unreadOnly={false} onUnreadOnly={() => undefined} unreadThreadCount={0}
                             bots={new Map()} onOpen={() => undefined} onUnfollow={() => undefined} onSendReply={async () => undefined} />
      </LocaleProvider>,
    );
    const empty = screen.getByTestId(`followed-${quiet.channelId}-${quiet.root.id}`);
    expect(empty).toHaveTextContent('No replies yet');
    expect(within(empty).getByTestId(`followed-${quiet.channelId}-${quiet.root.id}-reply`)).toHaveTextContent('Reply…');
    unmount();
  });

  it('sends a reply inline through the thread reply handler without leaving Threads, and marks the thread read', async () => {
    const { adapter } = adapterWithReplies(0);
    const onOpen = vi.fn();
    const user = userEvent.setup();
    render(<InlineApp adapter={adapter} onOpen={onOpen} threads={withGroups.filter(row => row.channelId === 'build')} />);
    const card = screen.getByTestId('followed-build-question');
    await within(card).findByText('Build passed.');
    await user.click(within(card).getByTestId('followed-build-question-reply'));
    const box = within(card).getByTestId('followed-build-question-composer').querySelector<HTMLElement>('[role="textbox"]')!;
    await waitFor(() => expect(box).toHaveFocus());
    sendInline(box, 'Thanks, merging now');
    await within(card).findByText('Thanks, merging now');
    const sent = adapter.writes.filter(write => write.op === 'send').map(write => write.input);
    expect(sent).toEqual([expect.objectContaining({ action: 'reply', channelId: 'build', rootId: 'question', text: 'Thanks, merging now', alsoSend: false })]);
    expect(adapter.writes.some(write => write.op === 'ack' && write.input.rootId === 'question')).toBe(true);
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.getByTestId('threads-view')).toBeInTheDocument();
    expect(box.textContent).toBe('');
  });

  it('passes Shift+Enter as a new line and Also send to the reply handler', async () => {
    const { adapter } = adapterWithReplies(0);
    const onSendReply = vi.fn(async () => undefined);
    const user = userEvent.setup();
    render(<InlineApp adapter={adapter} onSendReply={onSendReply} threads={withGroups.filter(row => row.channelId === 'build')} />);
    const card = screen.getByTestId('followed-build-question');
    await user.click(within(card).getByTestId('followed-build-question-reply'));
    const box = within(card).getByTestId('followed-build-question-composer').querySelector<HTMLElement>('[role="textbox"]')!;
    typeInlineComposer(box, 'one');
    act(() => press(box, 'Enter', { shiftKey: true }));
    typeInlineComposer(box, 'two');
    await user.click(within(card).getByTestId('followed-build-question-also'));
    await user.click(within(card).getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(onSendReply).toHaveBeenCalledTimes(1));
    expect(onSendReply).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'build' }),
      expect.objectContaining({ text: 'one\ntwo', alsoSend: true }));
  });

  it('opens the conversation from the channel link and View in channel, and keeps Unfollow, Retry and the toggle', async () => {
    const { adapter } = adapterWithReplies(0);
    const onOpen = vi.fn();
    const onUnfollow = vi.fn();
    const user = userEvent.setup();
    render(<InlineApp adapter={adapter} onOpen={onOpen} onUnfollow={onUnfollow} />);
    const list = screen.getByTestId('threads-list');
    expect(cards(list)).toHaveLength(3);
    const card = screen.getByTestId('followed-build-question');
    await user.click(within(card).getByRole('button', { name: /Open the thread “Check the build” in Build/ }));
    await user.click(within(card).getByTestId('followed-build-question-open'));
    expect(within(card).getByTestId('followed-build-question-open')).toHaveTextContent('View in channel');
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ channelId: 'build' }));
    await user.click(within(card).getByTestId('followed-build-question-unfollow'));
    expect(onUnfollow).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'build' }));
    await user.click(screen.getByTestId('threads-unread'));
    expect(cards(list).map(row => row.dataset.testid)).toEqual(['followed-inbox-dm-update', 'followed-build-question']);
    await user.click(screen.getByTestId('threads-all'));
    expect(cards(list)).toHaveLength(3);
  });

  it('says so when the replies cannot be read, and reads them again on Retry', async () => {
    const { adapter } = adapterWithReplies(0);
    const real = adapter.thread.bind(adapter);
    let fail = true;
    adapter.thread = async (...args) => { if (fail) { fail = false; throw new Error('Host unavailable'); } return real(...args); };
    const user = userEvent.setup();
    render(<InlineApp adapter={adapter} threads={withGroups.filter(row => row.channelId === 'build')} />);
    const card = screen.getByTestId('followed-build-question');
    expect(await within(card).findByTestId('followed-build-question-replies-failed')).toHaveTextContent('Couldn’t load the replies.');
    await user.click(within(card).getByTestId('followed-build-question-replies-retry'));
    await within(card).findByText('Build passed.');
    expect(within(card).queryByTestId('followed-build-question-replies-failed')).toBeNull();
  });
});
