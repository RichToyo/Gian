import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore, type ConversationAdapter } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import type { BotLook } from '../src/conversations/ConversationMessages.js';
import { deriveScopePendingStatus } from '../src/conversations/delivery-status.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type {
  ConversationDirectory,
  ConversationHistory,
  ConversationMessage,
  ConversationRoot,
  ConversationThread,
} from '../src/conversations/shared-types.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  clearScopeMemory();
  vi.restoreAllMocks();
});

const bots = new Map<string, BotLook>([
  ['inbox', { id: 'inbox', name: 'Inbox' }],
  ['review', { id: 'review', name: 'Review' }],
]);

function makePost(overrides: Partial<ConversationRoot> & { id: string; seq: number; text: string }): ConversationRoot {
  return {
    kind: 'post',
    createdAt: 1_700_000_000_000 + overrides.seq * 1000,
    author: { kind: 'owner', id: 'owner-local', name: 'You' },
    attachments: [],
    mentionedBotIds: [],
    reactions: [],
    summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
    ...overrides,
  };
}

function makeDmHarness() {
  let revision = 1;
  let seq = 1;
  let items: ConversationRoot[] = [];
  const threads = new Map<string, ConversationMessage[]>();
  const listeners = new Set<(event: unknown) => void>();

  const emit = () => {
    revision += 1;
    for (const listener of listeners) {
      listener({ channelId: 'dm-inbox', epoch: 'dm-epoch-1', revision, reason: 'messages' });
    }
  };

  const directory = (): ConversationDirectory => ({
    items: [
      {
        channelId: 'dm-inbox',
        epoch: 'dm-epoch-1',
        revision,
        kind: 'dm',
        title: 'Inbox',
        members: [
          { kind: 'owner', id: 'owner-local', name: 'You' },
          { kind: 'bot', id: 'inbox', name: 'Inbox' },
        ],
        busy: items.some(item => item.deliveries?.some(d => d.state === 'working')),
        unread: 0,
        needsYou: 0,
      },
    ],
    nextCursor: null,
  });

  const adapter: ConversationAdapter = {
    directory: async () => directory(),
    history: async () => ({
      channelId: 'dm-inbox',
      epoch: 'dm-epoch-1',
      revision,
      items: items.map(item => ({ ...item, deliveries: item.deliveries ? [...item.deliveries] : undefined })),
      nextCursor: null,
      newerCursor: null,
      visibleFence: null,
      deliveredThrough: seq,
      readThrough: seq,
    } satisfies ConversationHistory),
    thread: async (_channelId, rootId) => {
      const root = items.find(item => item.id === rootId) ?? makePost({ id: rootId, seq: 1, text: 'Root' });
      const replies = (threads.get(rootId) ?? []).filter(item => item.kind === 'reply');
      return {
        channelId: 'dm-inbox',
        epoch: 'dm-epoch-1',
        revision,
        root: {
          ...root,
          summary: {
            replyCount: replies.length,
            latestReply: replies.length
              ? { id: replies.at(-1)!.id, at: replies.at(-1)!.createdAt, author: replies.at(-1)!.author }
              : null,
            hasUnreadReplies: false,
          },
        },
        items: replies,
        nextCursor: null,
        newerCursor: null,
        visibleFence: null,
        deliveredThrough: seq,
        readThrough: seq,
      } satisfies ConversationThread;
    },
    tasks: async () => [],
    send: async input => {
      seq += 1;
      revision += 1;
      const entryId = `entry-${seq}`;
      if (input.action === 'post') {
        items = [
          ...items,
          makePost({
            id: entryId,
            seq,
            text: input.text,
            deliveries: [{ botId: 'inbox', dispatchId: entryId, state: 'queued' }],
          }),
        ];
        return { channelId: input.channelId, epoch: input.epoch, entryId, rootId: entryId, revision };
      }
      const reply: ConversationMessage = {
        kind: 'reply',
        id: entryId,
        rootId: input.rootId,
        alsoSend: input.alsoSend,
        seq,
        createdAt: 1_700_000_000_000 + seq * 1000,
        author: { kind: 'owner', id: 'owner-local', name: 'You' },
        text: input.text,
        attachments: [],
        mentionedBotIds: [],
        reactions: [],
        deliveries: [{ botId: 'inbox', dispatchId: entryId, state: 'queued' }],
      };
      threads.set(input.rootId, [...(threads.get(input.rootId) ?? []), reply]);
      return { channelId: input.channelId, epoch: input.epoch, entryId, rootId: input.rootId, revision };
    },
    ack: async () => {},
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  return {
    adapter,
    setItems(next: ConversationRoot[]) {
      items = next;
    },
    setThreadReplies(rootId: string, replies: ConversationMessage[]) {
      threads.set(rootId, replies);
    },
    emit,
  };
}

describe('deriveScopePendingStatus', () => {
  it('returns null when all messages are done, failed, or offline (no ghost status)', () => {
    const settled = [
      makePost({ id: 'p1', seq: 1, text: 'done' }),
      makePost({ id: 'p2', seq: 2, text: 'failed', deliveries: [{ botId: 'inbox', dispatchId: 'p2', state: 'failed', error: 'TIMEOUT' }] }),
      makePost({ id: 'p3', seq: 3, text: 'offline', deliveries: [{ botId: 'review', dispatchId: 'p3', state: 'offline' }] }),
    ];
    expect(deriveScopePendingStatus(settled, bots)).toBeNull();
  });

  it('distinguishes queued, working, and paused and prioritizes working over queued', () => {
    const queued = [
      makePost({ id: 'p1', seq: 1, text: 'q1', deliveries: [{ botId: 'inbox', dispatchId: 'p1', state: 'queued', queuePosition: 2 }] }),
    ];
    expect(deriveScopePendingStatus(queued, bots)).toEqual({
      state: 'queued',
      bots: [{ id: 'inbox', name: 'Inbox', state: 'queued', queuePosition: 2 }],
      count: 1,
    });

    const mixed = [
      makePost({ id: 'p1', seq: 1, text: 'q1', deliveries: [{ botId: 'inbox', dispatchId: 'p1', state: 'queued' }] }),
      makePost({ id: 'p2', seq: 2, text: 'w1', deliveries: [{ botId: 'review', dispatchId: 'p2', state: 'working' }] }),
    ];
    expect(deriveScopePendingStatus(mixed, bots)).toEqual({
      state: 'working',
      bots: [{ id: 'review', name: 'Review', state: 'working' }],
      count: 2,
    });

    const paused = [
      makePost({ id: 'p1', seq: 1, text: 'paused', deliveries: [{ botId: 'inbox', dispatchId: 'p1', state: 'paused' }] }),
    ];
    expect(deriveScopePendingStatus(paused, bots)).toEqual({
      state: 'paused',
      bots: [{ id: 'inbox', name: 'Inbox', state: 'paused' }],
      count: 1,
    });
  });
});

describe('IM instant feedback (Plan A)', () => {
  it('shows queued -> working -> disappears on done in DM timeline, and restores cleanly across reload', async () => {
    const user = userEvent.setup();
    const harness = makeDmHarness();
    const store = new ConversationStore(harness.adapter);
    store.start();
    await act(async () => {
      await store.loadDirectory();
    });

    const view = render(
      <LocaleProvider>
        <ConversationView
          store={store}
          channelId="dm-inbox"
          bots={bots}
          pane={null}
          onPane={() => {}}
          onOpenWorker={() => {}}
        />
      </LocaleProvider>,
    );

    const composer = await screen.findByTestId('main-composer');
    const textarea = within(composer).getByRole('textbox');
    await user.type(textarea, 'Run the tests{Enter}');

    // Immediately after send: queued live indicator appears at bottom.
    const live = await screen.findByTestId('timeline-live-status');
    expect(live).toHaveAttribute('data-state', 'queued');
    expect(live).toHaveTextContent('Queued — waiting for Inbox…');

    // Host marks message picked_up -> working.
    harness.setItems([
      makePost({
        id: 'entry-2',
        seq: 2,
        text: 'Run the tests',
        deliveries: [{ botId: 'inbox', dispatchId: 'entry-2', state: 'working' }],
      }),
    ]);
    await act(async () => {
      harness.emit();
    });
    await waitFor(() => {
      expect(screen.getByTestId('timeline-live-status')).toHaveAttribute('data-state', 'working');
      expect(screen.getByTestId('timeline-live-status')).toHaveTextContent('Inbox is working…');
    });

    // Simulate reload while still working -> fresh ConversationStore restores live working state.
    view.unmount();
    const reloadedStore = new ConversationStore(harness.adapter);
    reloadedStore.start();
    await act(async () => {
      await reloadedStore.loadDirectory();
    });
    const reloaded = render(
      <LocaleProvider>
        <ConversationView
          store={reloadedStore}
          channelId="dm-inbox"
          bots={bots}
          pane={null}
          onPane={() => {}}
          onOpenWorker={() => {}}
        />
      </LocaleProvider>,
    );
    expect(await screen.findByTestId('timeline-live-status')).toHaveTextContent('Inbox is working…');

    // Bot reply arrives and message settles -> live indicator disappears with zero ghost state.
    harness.setItems([
      makePost({ id: 'entry-2', seq: 2, text: 'Run the tests' }),
      makePost({
        id: 'entry-3',
        seq: 3,
        text: 'All green!',
        author: { kind: 'bot', id: 'inbox', name: 'Inbox' },
      }),
    ]);
    await act(async () => {
      harness.emit();
    });
    await waitFor(() => {
      expect(screen.queryByTestId('timeline-live-status')).toBeNull();
    });
    reloaded.unmount();
  });

  it('shows live queued/working feedback at the bottom of an open DM thread pane', async () => {
    const user = userEvent.setup();
    const harness = makeDmHarness();
    harness.setItems([makePost({ id: 'root-1', seq: 1, text: 'Release checklist' })]);
    const store = new ConversationStore(harness.adapter);
    store.start();
    await act(async () => {
      await store.loadDirectory();
    });

    const pane: RightPane = { kind: 'thread', rootId: 'root-1' };
    render(
      <LocaleProvider>
        <ConversationView
          store={store}
          channelId="dm-inbox"
          bots={bots}
          pane={pane}
          onPane={() => {}}
          onOpenWorker={() => {}}
        />
      </LocaleProvider>,
    );

    const threadComposer = await screen.findByTestId('thread-composer');
    await user.type(within(threadComposer).getByRole('textbox'), 'Please check CI{Enter}');

    const threadLive = await screen.findByTestId('thread-live-status');
    expect(threadLive).toHaveAttribute('data-state', 'queued');
    expect(threadLive).toHaveTextContent('Queued — waiting for Inbox…');

    // Once reply completes, thread live status disappears.
    harness.setThreadReplies('root-1', [
      {
        kind: 'reply',
        id: 'entry-2',
        rootId: 'root-1',
        alsoSend: false,
        seq: 2,
        createdAt: 1_700_000_002_000,
        author: { kind: 'owner', id: 'owner-local', name: 'You' },
        text: 'Please check CI',
        attachments: [],
        mentionedBotIds: [],
        reactions: [],
      },
    ]);
    await act(async () => {
      harness.emit();
    });
    await waitFor(() => {
      expect(screen.queryByTestId('thread-live-status')).toBeNull();
    });
  });

  it('renders failed DM error reason visibly and retries via DM channel retry endpoint', async () => {
    const user = userEvent.setup();
    const harness = makeDmHarness();
    const errorDetail = '[TIMEOUT] proxy timed out waiting for session.create within 30000ms';
    harness.setItems([
      makePost({
        id: 'entry-fail',
        seq: 2,
        text: 'Check staging',
        deliveries: [{ botId: 'inbox', dispatchId: 'entry-fail', state: 'failed', error: errorDetail }],
      }),
    ]);

    const retryCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/pa/channels/dm-inbox/messages/entry-fail/retry' && init?.method === 'POST') {
        retryCalls.push({ url, body: JSON.parse(String(init.body ?? '{}')) });
        harness.setItems([
          makePost({
            id: 'entry-fail',
            seq: 2,
            text: 'Check staging',
            deliveries: [{ botId: 'inbox', dispatchId: 'entry-fail', state: 'queued' }],
          }),
        ]);
        return new Response(
          JSON.stringify({ version: 1, channelId: 'dm-inbox', epoch: 'dm-epoch-1', entryId: 'entry-fail', deliveryId: 'att-1' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected fetch' }), { status: 404 });
    });

    const store = new ConversationStore(harness.adapter);
    store.start();
    await act(async () => {
      await store.loadDirectory();
    });

    render(
      <LocaleProvider>
        <ConversationView
          store={store}
          channelId="dm-inbox"
          bots={bots}
          pane={null}
          onPane={() => {}}
          onOpenWorker={() => {}}
        />
      </LocaleProvider>,
    );

    // Failure callout is visible with full error text; bottom live processing row is NOT shown.
    const alert = await screen.findByTestId('delivery-fail-entry-fail-inbox');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('delivery-error-entry-fail-inbox')).toHaveTextContent(errorDetail);
    expect(screen.queryByTestId('timeline-live-status')).toBeNull();

    // Clicking Retry posts to DM retry endpoint and moves message back to queued.
    await user.click(screen.getByTestId('delivery-retry-entry-fail-inbox'));
    await waitFor(() => expect(retryCalls).toHaveLength(1));
    expect(typeof retryCalls[0]!.body.clientKey).toBe('string');
    await waitFor(() => {
      expect(screen.queryByTestId('delivery-fail-entry-fail-inbox')).toBeNull();
      expect(screen.getByTestId('timeline-live-status')).toHaveTextContent('Queued — waiting for Inbox…');
    });
  });

  it('surfaces inline error when DM retry request itself fails', async () => {
    const user = userEvent.setup();
    const harness = makeDmHarness();
    harness.setItems([
      makePost({
        id: 'entry-fail-2',
        seq: 2,
        text: 'Deploy',
        deliveries: [{ botId: 'inbox', dispatchId: 'entry-fail-2', state: 'failed', error: 'CONFLICT: Session id reused' }],
      }),
    ]);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/pa/channels/dm-inbox/messages/entry-fail-2/retry' && init?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'Only failed messages can be retried' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    });

    const store = new ConversationStore(harness.adapter);
    store.start();
    await act(async () => {
      await store.loadDirectory();
    });

    render(
      <LocaleProvider>
        <ConversationView
          store={store}
          channelId="dm-inbox"
          bots={bots}
          pane={null}
          onPane={() => {}}
          onOpenWorker={() => {}}
        />
      </LocaleProvider>,
    );

    await user.click(await screen.findByTestId('delivery-retry-entry-fail-2-inbox'));
    expect(await screen.findByTestId('delivery-retry-error-entry-fail-2-inbox')).toHaveTextContent(
      'Retry failed: Only failed messages can be retried',
    );
  });
});
