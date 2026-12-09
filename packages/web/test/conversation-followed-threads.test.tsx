// Threads on the followed-threads contract (@gian/shared d3c6154;
// OWNERSHIP "Followed Threads handoff · gap 5", UI row): every followed
// thread in the contract order with unread ones marked, threads without
// replies listed, the badge from the page's unreadThreadCount, every
// nextCursor followed (restarting on a new revision), one stable
// idempotency key per follow/unfollow reused on retries, the owner-wide
// change event, and the Host routes behind the HTTP source.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, useSyncExternalStore } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compareFollowedThreads, conversationRoutes } from '@gian/shared';
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { FollowedThreadsView } from '../src/conversations/FollowedThreadsView.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import {
  FollowedThreadsStore, THREADS_UNREAD_ONLY_KEY, loadThreadsUnreadOnly, orderFollowed, saveThreadsUnreadOnly, visibleFollowed,
  type FollowedThread, type FollowedThreadsSource,
} from '../src/conversations/followed-threads.js';
import { fixtureFollowedThreads } from '../src/conversations/followed-threads-fixture.js';
import { httpFollowedThreads, probeFollowedThreads, type FollowedThreadsSocket } from '../src/conversations/followed-threads-http.js';
import { mockFetch } from './setup.js';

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
    await waitFor(() => expect(within(list).getAllByRole('article')).toHaveLength(3));
    expect(within(list).getAllByRole('article').map(row => row.dataset.testid))
      .toEqual(['followed-inbox-dm-update', 'followed-build-question', 'followed-review-dm-later']);
    const dm = screen.getByTestId('followed-inbox-dm-update');
    expect(dm).toHaveAttribute('data-unread', 'true');
    expect(dm).toHaveTextContent('Release notes?');
    expect(dm).toHaveTextContent('3 replies');
    expect(dm).toHaveTextContent('2 new');
    expect(within(dm).getByTestId('followed-inbox-dm-update-latest')).toHaveTextContent('Inbox: Published the notes.');
    const quiet = screen.getByTestId('followed-review-dm-later');
    expect(quiet).not.toHaveAttribute('data-unread');
    expect(quiet).toHaveTextContent('No replies yet');
    expect(screen.getByTestId('entry-count')).toHaveTextContent('2');
    expect(screen.getByTestId('threads-unread')).toHaveTextContent('Unread2');

    // Opening the channel thread reads it: still listed (All), no longer unread.
    await user.click(within(screen.getByTestId('followed-build-question')).getByRole('button', { name: /Open the thread “Check the build” in Build/ }));
    await within(await screen.findByTestId('thread-pane')).findByText('Build passed.');
    await waitFor(() => expect(screen.getByTestId('followed-build-question')).not.toHaveAttribute('data-unread'));
    expect(screen.getByTestId('entry-count')).toHaveTextContent('1');

    await user.click(screen.getByTestId('threads-unread'));
    expect(within(list).getAllByRole('article').map(row => row.dataset.testid)).toEqual(['followed-inbox-dm-update']);

    // A refused unfollow keeps the row with Retry; Retry resends the same key.
    source.failNext(1);
    await user.click(screen.getByTestId('followed-inbox-dm-update-unfollow'));
    expect(await screen.findByTestId('followed-inbox-dm-update-failed')).toHaveTextContent('Couldn’t update');
    await user.click(screen.getByTestId('followed-inbox-dm-update-retry'));
    expect(await screen.findByTestId('threads-empty')).toHaveTextContent('No unread replies in the threads you follow.');
    expect(new Set(source.writes.map(write => write.idempotency_key)).size).toBe(1);
    await user.click(screen.getByTestId('threads-all'));
    expect(within(list).getAllByRole('article').map(row => row.dataset.testid)).toEqual(['followed-build-question', 'followed-review-dm-later']);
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
