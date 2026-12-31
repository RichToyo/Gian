// The production web seam for the 0.7.4 conversations (conversations-http.ts,
// host-conversations.ts): every route and verb from `conversationRoutes`,
// path IDs kept out of the query and body, strict request and answer
// checks, tasks gathered from the channel's bots by origin, the socket
// envelopes, the readiness probe — exercised by the real ConversationStore
// against a fake Host that answers from the frozen contract fixtures.
import { describe, expect, it } from 'vitest';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { httpConversations, probeConversations } from '../src/conversations/conversations-http.js';
import { fixtureConversations } from '../harness/fixtures/fixture-conversations.js';
import { connectHostConversations } from '../src/conversations/host-conversations.js';
import type { ConversationHistory, ConversationThread } from '../src/conversations/shared-types.js';
import { fixtureHost } from './fixtures/conversation-host.js';
import { mockFetch } from './setup.js';

/** The adapter reads through api.ts and writes through registered
 *  operations; both reach the Host with the page's fetch. */
function serve<T extends { fn: typeof fetch }>(host: T): T {
  mockFetch(host.fn as never);
  return host;
}

function fakeSocket() {
  const sent: unknown[] = [];
  const listeners = new Set<(raw: unknown) => void>();
  return {
    sent,
    send(message: unknown) { sent.push(message); },
    onMessage(listener: (raw: unknown) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    deliver(raw: unknown) { for (const listener of listeners) listener(raw); },
  };
}

describe('HTTP conversation adapter', () => {
  it('reads the same pages through the Host routes as the fixture adapter', async () => {
    const host = serve(fixtureHost());
    const overHttp = new ConversationStore(httpConversations());
    const direct = new ConversationStore(fixtureConversations());
    for (const store of [overHttp, direct]) {
      await store.loadDirectory();
      await store.loadHistory('build');
      await store.loadThread('build', 'question');
    }
    expect(overHttp.getSnapshot().directory).toEqual(direct.getSnapshot().directory);
    expect(overHttp.channel('build').history).toEqual(direct.channel('build').history);
    expect(overHttp.channel('build').threads.get('question')).toEqual(direct.channel('build').threads.get('question'));
    expect(host.calls.map(call => `${call.method} ${call.url}`)).toEqual([
      'GET /api/pa/channels?notifications=1',
      'GET /api/pa/channels/build/history',
      'GET /api/pa/channels/build/threads/question',
    ]);
  });

  it('shows every channel of an owner with more than one page of them', async () => {
    const [one] = (await fixtureConversations().directory() as { items: Array<Record<string, unknown>> }).items;
    const page = (from: number, count: number, nextCursor: string | null) => ({ nextCursor, items: Array.from({ length: count }, (_, at) => ({ ...one, channelId: `c-${from + at}` })) });
    const calls: string[] = [];
    mockFetch(async url => { calls.push(String(url)); return Response.json(calls.length === 1 ? page(0, 100, 'b') : calls.length === 2 ? page(100, 100, 'c') : page(200, 30, null)); });
    const store = new ConversationStore(httpConversations());
    await store.loadDirectory();
    expect(calls).toEqual(['/api/pa/channels?notifications=1', '/api/pa/channels?cursor=b&notifications=1', '/api/pa/channels?cursor=c&notifications=1']);
    expect(store.getSnapshot().directory).toHaveLength(230);
    expect(store.getSnapshot().directory.at(-1)!.channelId).toBe('c-229');
  });

  // The page schemas end at 100: what is put together from pages has no such end.
  it('shows a conversation and a thread of more than one page, and a channel of more than 100 members', async () => {
    const source = fixtureConversations();
    const history = await source.history('build', {}) as ConversationHistory;
    const thread = await source.thread('build', 'question', {}) as ConversationThread;
    const [entry] = (await source.directory() as { items: Array<{ members: Array<Record<string, unknown>> }> }).items;
    const size = 250;
    /** Newest first, 100 at a time: `cursor` is where the next page ends. */
    const page = <T extends { items: readonly { id: string }[] }>(of: T, url: string) => {
      const end = Number(new URL(url, 'http://example.test').searchParams.get('cursor') ?? size);
      const from = Math.max(0, end - 100);
      return { ...of, newerCursor: null, nextCursor: from > 0 ? String(from) : null, items: Array.from({ length: end - from }, (_, at) => ({ ...of.items.at(-1)!, id: `m-${from + at}`, seq: from + at + 1 })) };
    };
    mockFetch(async input => {
      const url = String(input);
      if (url.includes('/history')) return Response.json(page(history, url));
      if (url.includes('/threads/')) return Response.json(page(thread, url));
      return Response.json({ nextCursor: null, items: [{ ...entry, members: [...entry!.members, ...Array.from({ length: 150 }, (_, at) => ({ kind: 'bot', id: `b-${at}`, name: `Bot ${at}` }))] }] });
    });
    const store = new ConversationStore(httpConversations());
    await store.loadDirectory();
    expect(store.getSnapshot().directory[0]!.members.length).toBeGreaterThan(150);
    await store.loadHistory('build');
    await store.loadThread('build', 'question');
    for (let more = 0; more < 5; more += 1) {
      const { history: read, threads } = store.channel('build');
      if (read!.nextCursor) await store.loadHistory('build', { cursor: read!.nextCursor });
      const replies = threads.get('question')!;
      if (replies.nextCursor) await store.loadThread('build', 'question', { cursor: replies.nextCursor });
    }
    const all = Array.from({ length: size }, (_, at) => `m-${at}`);
    expect(store.channel('build').history!.items.map(item => item.id)).toEqual(all);
    expect(store.channel('build').threads.get('question')!.items.map(item => item.id)).toEqual(all);
    expect(store.channel('build').error).toBeNull();
  });

  it('keeps path IDs out of the query and body, and encodes them', async () => {
    const host = serve(fixtureHost());
    const adapter = httpConversations();
    await adapter.history('build', { cursor: 'c1', limit: 20 });
    await adapter.thread('build', 'question', { around: 'public' });
    await expect(adapter.history('a/b', {})).rejects.toThrow();
    expect(host.calls.map(call => call.url)).toEqual([
      '/api/pa/channels/build/history?cursor=c1&limit=20',
      '/api/pa/channels/build/threads/question?around=public',
      '/api/pa/channels/a%2Fb/history',
    ]);
    // A request the contract refuses never leaves.
    await expect(adapter.history('build', { cursor: 'c', around: 'x' })).rejects.toThrow();
    expect(host.calls).toHaveLength(3);
  });

  it('posts a reply and acknowledges a visible read with the contract bodies', async () => {
    const host = serve(fixtureHost());
    const store = new ConversationStore(httpConversations());
    const receipt = await store.send({ channelId: 'build', epoch: 'epoch-1', action: 'reply', rootId: 'question', clientKey: 'k1',
      text: 'On it', mentionedBotIds: [], alsoSend: false });
    expect(receipt).toMatchObject({ channelId: 'build', rootId: 'question' });
    const post = host.calls.find(call => call.method === 'POST')!;
    expect(post.url).toBe('/api/pa/channels/build/messages');
    expect(post.body).toEqual({ epoch: 'epoch-1', action: 'reply', rootId: 'question', clientKey: 'k1', text: 'On it', mentionedBotIds: [], alsoSend: false });
    expect(host.fixture.writes[0]).toMatchObject({ op: 'send', input: { channelId: 'build', text: 'On it' } });
    const adapter = httpConversations();
    await adapter.ack({ channelId: 'build', epoch: 'epoch-1', rootId: null, visibleFence: 'fence', throughSeq: 3 });
    const put = host.calls.find(call => call.method === 'PUT')!;
    expect(put.url).toBe('/api/pa/channels/build/reads');
    expect(put.body).toEqual({ epoch: 'epoch-1', rootId: null, visibleFence: 'fence', throughSeq: 3 });
  });

  it('gathers a channel’s tasks from its bots by origin; a DM keeps its bot’s tasks without one', async () => {
    const host = serve(fixtureHost());
    const adapter = httpConversations();
    expect((await adapter.tasks('build')).map(task => task.taskId)).toEqual(['task']);
    expect((await adapter.tasks('inbox-dm')).map(task => task.taskId)).toEqual(['dm-task', 'legacy']);
    expect(await adapter.tasks('missing')).toEqual([]);
    expect(host.calls.filter(call => call.url.startsWith('/api/pa/bots/')).map(call => call.url)).toContain('/api/pa/bots/inbox/tasks');
    expect((await adapter.task('inbox', 'dm-task')).origin?.channelId).toBe('inbox-dm');
    expect(host.calls.at(-1)!.url).toBe('/api/pa/bots/inbox/tasks/dm-task/projection');
  });

  it('does not request tasks for soft-deleted bots retained in channel membership', async () => {
    const host = serve(fixtureHost({ deletedBots: ['review'] }));
    const adapter = httpConversations();
    await adapter.directory();
    await adapter.tasks('build');
    const calls = host.calls.map(call => call.url);
    expect(calls).toContain('/api/pa/bots/inbox/tasks');
    expect(calls).not.toContain('/api/pa/bots/review/tasks');
    expect(calls.filter(url => url === '/api/pa/bots')).toHaveLength(1);
  });

  it('rejects a malformed answer, another channel’s page and a Host error', async () => {
    serve(fixtureHost({ tamper: (_, body) => ({ ...(body as object), extra: true }) }));
    await expect(httpConversations().history('build', {})).rejects.toThrow();
    serve(fixtureHost({ tamper: (url, body) => (url.endsWith('/history') ? { ...(body as object), channelId: 'elsewhere' } : body) }));
    await expect(httpConversations().history('build', {})).rejects.toThrow('Unexpected channel');
    mockFetch((async () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })) as never);
    const missing = httpConversations();
    await expect(missing.directory()).rejects.toThrow('(404)');
    expect(await probeConversations(missing)).toBe(false);
    // A refused write surfaces the Host's reason.
    mockFetch((async () => new Response(JSON.stringify({ error: 'Out of epoch' }), { status: 409 })) as never);
    await expect(missing.send({ channelId: 'build', epoch: 'epoch-1', action: 'reply', rootId: 'question', clientKey: 'k9', text: 'x', mentionedBotIds: [], alsoSend: false }))
      .rejects.toThrow('Out of epoch');
  });

  it('hears channels.changed on the socket and subscribes a scope with channels.subscribe', async () => {
    const socket = fakeSocket();
    serve(fixtureHost());
    const adapter = httpConversations({ socket });
    const events: unknown[] = [];
    const stop = adapter.subscribe(event => events.push(event));
    const stamp = { channelId: 'build', epoch: 'epoch-1', revision: 5, reason: 'messages' as const };
    socket.deliver({ type: 'channels.changed', version: 1, ...stamp });
    socket.deliver({ type: 'threads.followed.changed', version: 1, revision: 9 });
    socket.deliver({ type: 'channels.changed', version: 1, ...stamp, extra: 1 });
    expect(events).toEqual([stamp]);
    adapter.watch({ channelId: 'build', epoch: 'epoch-1', rootId: 'question' }, 5);
    expect(socket.sent).toEqual([{ type: 'channels.subscribe', version: 1, channelId: 'build', epoch: 'epoch-1', rootId: 'question', lastRevision: 5 }]);
    expect(() => adapter.watch({ channelId: '', epoch: 'epoch-1', rootId: null }, 0)).toThrow();
    stop();
    socket.deliver({ type: 'channels.changed', version: 1, ...stamp });
    expect(events).toHaveLength(1);
  });
});

describe('connectHostConversations', () => {
  it('offers nothing on a Host without the routes, so today’s app is unchanged', async () => {
    const none = (async () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })) as typeof fetch;
    mockFetch(none as never);
    expect(await connectHostConversations()).toEqual({ conversations: null, followed: null });
  });

  it('offers each surface the Host answers', async () => {
    serve(fixtureHost());
    const channelsOnly = await connectHostConversations();
    expect(channelsOnly.conversations).not.toBeNull();
    expect(channelsOnly.followed).toBeNull();
    serve(fixtureHost({ followed: true }));
    const both = await connectHostConversations();
    expect(both.followed).not.toBeNull();
    expect((await both.conversations!.directory() as { items: unknown[] }).items).toHaveLength(2);
  });
});
