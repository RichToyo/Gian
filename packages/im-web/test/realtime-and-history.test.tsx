import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { vi } from 'vitest';
import type { ConversationSummary, Member, Message, SessionResponse, WebEvent } from '../src/api/contract';
import { AppShell } from '../src/app/AppShell';
import { RouterProvider } from '../src/app/router';
import { ConversationView } from '../src/features/conversation/ConversationView';
import { ThreadPanel } from '../src/features/thread/ThreadPanel';
import { connectRealtime } from '../src/realtime/connection';
import { SessionProvider } from '../src/stores/session';
import sessionFixture from '../src/mocks/fixtures/session.json';

const alice: Member = {
  id: 'mem_alice',
  kind: 'human',
  handle: 'alice',
  display_name: 'Alice',
  avatar_url: null,
  status: 'active',
  presence: 'online',
};

const bob: Member = {
  id: 'mem_bob',
  kind: 'human',
  handle: 'bob',
  display_name: 'Bob',
  avatar_url: null,
  status: 'active',
  presence: 'online',
};

const session: SessionResponse = {
  ...(sessionFixture.session as SessionResponse),
  session_id: 'sess_1',
  member: alice,
  csrf_token: 'csrf-token',
  latest_seq: 10,
};

function makeMessage(overrides: Partial<Message> & { id: string; body: string }): Message {
  return {
    conversation_id: 'conv_1',
    sender_member_id: bob.id,
    client_msg_id: `client-${overrides.id}`,
    kind: 'text',
    root_id: null,
    mentions: [],
    reply_count: 0,
    last_reply_at: null,
    also_send: false,
    created_at: '2026-12-17T10:00:00.000Z',
    edited_at: null,
    reactions: [],
    attachments: [],
    ...overrides,
  };
}

function makeConversation(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 'conv_1',
    kind: 'channel',
    name: 'general',
    topic: null,
    discoverable: true,
    archived_at: null,
    members: [alice, bob],
    last_message: null,
    read_cursor: null,
    unread_count: 0,
    mention_count: 0,
    thread_unread_count: 0,
    pending_ask_count: 0,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  close() {
    this.closed = true;
  }

  emitOpen() {
    this.onopen?.();
  }

  emitWake() {
    this.onmessage?.({ data: JSON.stringify({ type: 'wake', server_time: '2026-12-17T10:00:01Z' }) });
  }
}

describe('realtime updates, thread history, pagination, scroll, and mark-read', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
  });

  it('delivers batched message.created + read.updated events in AppShell without dropping the message update', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);
    history.replaceState({}, '', '/im/c/conv_1');
    const conv = makeConversation();
    const initial = [makeMessage({ id: 'msg_1', body: 'Hello first', created_at: '2026-12-17T10:00:00.000Z' })];
    const updated = [
      ...initial,
      makeMessage({ id: 'msg_2', body: 'Arrived via realtime', created_at: '2026-12-17T10:01:00.000Z' }),
    ];
    let currentMessages = initial;
    let eventBatch: WebEvent[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/web/session')) return jsonResponse(session);
      if (url.endsWith('/v1/web/members')) return jsonResponse({ members: [alice, bob] });
      if (url.endsWith('/v1/web/conversations')) return jsonResponse({ conversations: [conv] });
      if (url.endsWith('/v1/web/conversations/conv_1/messages')) {
        return jsonResponse({ messages: currentMessages, has_more: false });
      }
      if (url.includes('/v1/web/events')) {
        const batch = eventBatch;
        eventBatch = [];
        return jsonResponse({ events: batch, next_seq: batch.at(-1)?.seq ?? 10, latest_seq: batch.at(-1)?.seq ?? 10, has_more: false });
      }
      if (url.endsWith('/v1/web/conversations/conv_1/read')) {
        return jsonResponse({ read_cursor: { conversation_id: 'conv_1', member_id: alice.id, last_read_message_id: currentMessages.at(-1)?.id ?? null, updated_at: '2026-12-17T10:01:00.000Z' } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <RouterProvider>
        <SessionProvider>
          <AppShell />
        </SessionProvider>
      </RouterProvider>,
    );

    expect(await screen.findByText('Hello first')).toBeInTheDocument();
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1));
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toContain('/v1/web/ws?after_seq=10');

    await act(async () => { ws.emitOpen(); });

    currentMessages = updated;
    eventBatch = [
      { seq: 11, type: 'message.created', conversation_id: 'conv_1', message_id: 'msg_2', data: {}, created_at: '2026-12-17T10:01:00.000Z' },
      { seq: 12, type: 'read.updated', conversation_id: 'conv_1', message_id: null, data: {}, created_at: '2026-12-17T10:01:00.100Z' },
    ];

    await act(async () => { ws.emitWake(); });

    expect(await screen.findByText('Arrived via realtime')).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('preserves pending optimistic messages and loaded older pages across realtime refreshes', async () => {
    const conv = makeConversation();
    const older = makeMessage({ id: 'msg_0', body: 'Older history', created_at: '2026-12-17T09:00:00.000Z' });
    const msg1 = makeMessage({ id: 'msg_1', body: 'Initial latest', created_at: '2026-12-17T10:00:00.000Z' });
    const msg2 = makeMessage({ id: 'msg_2', body: 'Incoming peer message', created_at: '2026-12-17T10:01:00.000Z' });
    let latestPage = [msg1];
    let resolveSend: ((value: Response) => void) | null = null;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (url.endsWith('/v1/web/session')) return jsonResponse(session);
      if (url.endsWith('/v1/web/conversations/conv_1/messages') && method === 'GET') {
        return jsonResponse({ messages: latestPage, has_more: true });
      }
      if (url.endsWith('/v1/web/conversations/conv_1/messages?before_id=msg_1')) {
        return jsonResponse({ messages: [older, msg1], has_more: false });
      }
      if (url.endsWith('/v1/web/conversations/conv_1/messages') && method === 'POST') {
        return new Promise<Response>(resolve => { resolveSend = resolve; });
      }
      if (url.endsWith('/v1/web/conversations/conv_1/read')) {
        return jsonResponse({ read_cursor: { conversation_id: 'conv_1', member_id: alice.id, last_read_message_id: 'msg_1', updated_at: '2026-12-17T10:00:00.000Z' } });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const { rerender } = render(
      <RouterProvider>
        <SessionProvider>
          <ConversationView conversation={conv} onInfo={() => undefined} realtimeTick={0} />
        </SessionProvider>
      </RouterProvider>,
    );

    expect(await screen.findByText('Initial latest')).toBeInTheDocument();

    // Load older page (includes duplicate msg_1 to verify deduplication)
    const loadOlderBtn = screen.getByRole('button', { name: 'Load older messages' });
    fireEvent.click(loadOlderBtn);
    expect(await screen.findByText('Older history')).toBeInTheDocument();
    expect(screen.getAllByText('Initial latest')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Load older messages' })).toBeNull();

    // Send an optimistic message whose POST stays in-flight
    const textarea = screen.getByPlaceholderText('Message #general');
    fireEvent.change(textarea, { target: { value: 'My pending reply' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText('My pending reply')).toBeInTheDocument();
    await waitFor(() => expect(resolveSend).not.toBeNull());

    // Trigger realtime refresh containing only latest messages (no msg_0, no pending msg)
    latestPage = [msg1, msg2];
    rerender(
      <RouterProvider>
        <SessionProvider>
          <ConversationView conversation={conv} onInfo={() => undefined} realtimeTick={1} />
        </SessionProvider>
      </RouterProvider>,
    );

    expect(await screen.findByText('Incoming peer message')).toBeInTheDocument();
    expect(screen.getByText('Older history')).toBeInTheDocument();
    expect(screen.getByText('My pending reply')).toBeInTheDocument();
    // Refresh should NOT re-enable "Load older messages" after older pages were exhausted
    expect(screen.queryByRole('button', { name: 'Load older messages' })).toBeNull();

    // Resolve pending send
    resolveSend!(jsonResponse({ message: makeMessage({ id: 'msg_3', sender_member_id: alice.id, body: 'My pending reply', created_at: '2026-12-17T10:02:00.000Z' }) }, 201));
  });

  it('fetches ThreadPanel history via ?root_id, supports pagination, marks thread read, and isolates non-also_send replies', async () => {
    const conv = makeConversation();
    const root = makeMessage({ id: 'msg_root', body: 'Thread starter', reply_count: 2, created_at: '2026-12-17T10:00:00.000Z' });
    const olderReply = makeMessage({ id: 'rep_1', root_id: 'msg_root', body: 'Older thread reply', created_at: '2026-12-17T10:01:00.000Z' });
    const latestReply = makeMessage({ id: 'rep_2', root_id: 'msg_root', body: 'Latest thread reply', created_at: '2026-12-17T10:02:00.000Z' });
    const threadReadCalls: unknown[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (url.endsWith('/v1/web/session')) return jsonResponse(session);
      if (url.endsWith('/v1/web/conversations/conv_1/messages') && method === 'GET') {
        return jsonResponse({ messages: [root], has_more: false });
      }
      if (url.endsWith('/v1/web/conversations/conv_1/messages?root_id=msg_root')) {
        return jsonResponse({ messages: [latestReply], has_more: true });
      }
      if (url.endsWith('/v1/web/conversations/conv_1/messages?root_id=msg_root&before_id=rep_2')) {
        return jsonResponse({ messages: [olderReply], has_more: false });
      }
      if (url.endsWith('/v1/web/conversations/conv_1/threads/msg_root/read') && method === 'POST') {
        threadReadCalls.push(JSON.parse(String(init?.body)));
        return jsonResponse({ read_cursor: { conversation_id: 'conv_1', member_id: alice.id, last_read_message_id: 'rep_2', updated_at: '2026-12-17T10:02:00.000Z' } });
      }
      if (url.endsWith('/v1/web/conversations/conv_1/read')) {
        return jsonResponse({ read_cursor: { conversation_id: 'conv_1', member_id: alice.id, last_read_message_id: 'msg_root', updated_at: '2026-12-17T10:00:00.000Z' } });
      }
      if (url.endsWith('/v1/web/conversations/conv_1/messages') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { client_msg_id: string; body: string; root_id: string | null; also_send: boolean };
        return jsonResponse({
          message: makeMessage({
            id: 'rep_3',
            sender_member_id: alice.id,
            client_msg_id: body.client_msg_id,
            root_id: body.root_id,
            body: body.body,
            also_send: body.also_send,
            created_at: '2026-12-17T10:03:00.000Z',
          }),
        }, 201);
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const { container } = render(
      <RouterProvider>
        <SessionProvider>
          <ConversationView conversation={conv} onInfo={() => undefined} />
        </SessionProvider>
      </RouterProvider>,
    );

    expect(await screen.findByText('Thread starter')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reply in thread' }));

    const panel = container.querySelector('.thread-panel') as HTMLElement;
    expect(await within(panel).findByText('Latest thread reply')).toBeInTheDocument();
    await waitFor(() => expect(threadReadCalls).toEqual([{ last_read_message_id: 'rep_2' }]));

    fireEvent.click(within(panel).getByRole('button', { name: 'Load older replies' }));
    expect(await within(panel).findByText('Older thread reply')).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Load older replies' })).toBeNull();
    // Loading older reply must NOT mark read backwards
    expect(threadReadCalls).toEqual([{ last_read_message_id: 'rep_2' }]);

    // Send reply without also_send: appears in thread panel, NOT in main .message-list
    const replyBox = within(panel).getByPlaceholderText('Reply...');
    fireEvent.change(replyBox, { target: { value: 'Thread-only reply' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Send message' }));

    await waitFor(() => expect(threadReadCalls).toEqual([
      { last_read_message_id: 'rep_2' },
      { last_read_message_id: 'rep_3' },
    ]));
    expect(within(panel).getByText('Thread-only reply')).toBeInTheDocument();
    const mainList = container.querySelector('.message-list') as HTMLElement;
    expect(within(mainList).queryByText('Thread-only reply')).toBeNull();
    expect(within(panel).getByText('3 replies')).toBeInTheDocument();
  });

  it('calls POST /conversations/{id}/read with last_read_message_id once per latest persisted message and skips when scrolled up', async () => {
    const conv = makeConversation();
    const msg1 = makeMessage({ id: 'msg_1', body: 'First', created_at: '2026-12-17T10:00:00.000Z' });
    const msg2 = makeMessage({ id: 'msg_2', body: 'Second', created_at: '2026-12-17T10:01:00.000Z' });
    let page = [msg1];
    const readCalls: unknown[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/web/session')) return jsonResponse(session);
      if (url.endsWith('/v1/web/conversations/conv_1/messages')) return jsonResponse({ messages: page, has_more: false });
      if (url.endsWith('/v1/web/conversations/conv_1/read')) {
        readCalls.push(JSON.parse(String(init?.body)));
        return jsonResponse({ read_cursor: { conversation_id: 'conv_1', member_id: alice.id, last_read_message_id: page.at(-1)?.id ?? null, updated_at: '2026-12-17T10:01:00.000Z' } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const { container, rerender } = render(
      <RouterProvider>
        <SessionProvider>
          <ConversationView conversation={conv} onInfo={() => undefined} realtimeTick={0} />
        </SessionProvider>
      </RouterProvider>,
    );

    expect(await screen.findByText('First')).toBeInTheDocument();
    await waitFor(() => expect(readCalls).toEqual([{ last_read_message_id: 'msg_1' }]));
    // Near bottom by default -> "Jump to latest" hidden
    expect(screen.queryByRole('button', { name: 'Jump to latest' })).toBeNull();

    // Simulate user scrolling far up
    const list = container.querySelector('.message-list') as HTMLDivElement;
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 300 });
    list.scrollTop = 100;
    fireEvent.scroll(list);

    expect(screen.getByRole('button', { name: 'Jump to latest' })).toBeInTheDocument();

    // New message arrives while scrolled up -> should NOT mark read or jump scrollTop
    page = [msg1, msg2];
    rerender(
      <RouterProvider>
        <SessionProvider>
          <ConversationView conversation={conv} onInfo={() => undefined} realtimeTick={1} />
        </SessionProvider>
      </RouterProvider>,
    );

    expect(await screen.findByText('Second')).toBeInTheDocument();
    expect(list.scrollTop).toBe(100);
    expect(readCalls).toEqual([{ last_read_message_id: 'msg_1' }]);

    // Scroll back near bottom -> hides pill and marks msg_2 read once
    list.scrollTop = 650;
    fireEvent.scroll(list);
    expect(screen.queryByRole('button', { name: 'Jump to latest' })).toBeNull();
    await waitFor(() => expect(readCalls).toEqual([
      { last_read_message_id: 'msg_1' },
      { last_read_message_id: 'msg_2' },
    ]));
  });

  it('connectRealtime clamps stale im.lastSeq, advances next_seq on empty pages, and queues wakes during in-flight catch-up', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);
    localStorage.setItem('im.lastSeq', '9999');
    const seen: WebEvent[] = [];
    const requestedAfter: string[] = [];
    let releaseFirst: ((value: Response) => void) | null = null;
    let callCount = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedAfter.push(new URL(url, 'http://localhost').searchParams.get('after_seq') ?? '');
      callCount += 1;
      if (callCount === 1) {
        return new Promise<Response>(resolve => { releaseFirst = resolve; });
      }
      return jsonResponse({
        events: [{ seq: 16, type: 'message.created', conversation_id: 'conv_1', message_id: 'm16', data: {}, created_at: '2026-12-17T10:00:00Z' }],
        next_seq: 16,
        latest_seq: 16,
        has_more: false,
      });
    });

    const stop = connectRealtime(12, event => seen.push(event), () => undefined, () => undefined);
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toContain('after_seq=12');

    ws.emitOpen();
    await waitFor(() => expect(releaseFirst).not.toBeNull());
    // Wake arrives while first catchUp is still in flight
    ws.emitWake();

    releaseFirst!(jsonResponse({ events: [], next_seq: 15, latest_seq: 15, has_more: false }));
    await waitFor(() => expect(seen.map(e => e.seq)).toEqual([16]));
    expect(requestedAfter).toEqual(['12', '15']);
    expect(localStorage.getItem('im.lastSeq')).toBe('16');

    stop();
    vi.unstubAllGlobals();
  });

  it('ThreadPanel standalone renders root and fetched historical replies', async () => {
    const conv = makeConversation();
    const root = makeMessage({ id: 'msg_r', body: 'Root', reply_count: 1 });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/web/session')) return jsonResponse(session);
      if (url.endsWith('/v1/web/conversations/conv_1/messages?root_id=msg_r')) {
        return jsonResponse({ messages: [makeMessage({ id: 'rep_x', root_id: 'msg_r', body: 'Historical reply' })], has_more: false });
      }
      if (url.endsWith('/v1/web/conversations/conv_1/threads/msg_r/read')) {
        return jsonResponse({ read_cursor: { conversation_id: 'conv_1', member_id: alice.id, last_read_message_id: 'rep_x', updated_at: '2026-12-17T10:00:00Z' } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <RouterProvider>
        <SessionProvider>
          <ThreadPanel conversation={conv} root={root} messages={[root]} onClose={() => undefined} onSend={() => undefined} />
        </SessionProvider>
      </RouterProvider>,
    );

    expect(await screen.findByText('Historical reply')).toBeInTheDocument();
  });
});
