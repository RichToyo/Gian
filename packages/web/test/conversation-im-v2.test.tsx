/**
 * Gian-IM V2 Track 3 (Live Conversations UI) unit tests:
 * 1. Shared Zod schemas accept V1 payloads (without optional fields) AND V2
 *    payloads (editedAt, deletedAt, deliveryState, deliveryError, clientMsgId,
 *    canSendOffline) while preserving strictObject safety.
 * 2. Delete action + tombstone rendering preserves thread root reply pill/count
 *    and hides edit/delete/react actions on deleted entries.
 * 3. Live refresh for edits (`im:message_updated` / `editedAt`) updates text
 *    and `(edited)` badge immediately without reload.
 * 4. Offline `pending` / `failed` delivery badges + Retry UI re-sends cleanly.
 * 5. Dynamic A+ offline read-only composer gating (`canSendOffline === false`
 *    when enrolled & offline vs `true` vs standalone local mode).
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  conversationDirectorySchema,
  conversationHistorySchema,
  conversationReplySchema,
  conversationRootSchema,
  conversationThreadSchema,
} from '@gian/shared';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanyImProvider, createMockCompanyImApi, ok, type CompanyImApi, type ImStatus } from '../src/company-im/index.js';
import { ConversationStore, type ConversationAdapter } from '../src/conversations/conversation-store.js';
import { ConversationView, type ImSurface, type RightPane } from '../src/conversations/ConversationView.js';
import type { BotLook } from '../src/conversations/ConversationMessages.js';
import { notifyImLiveRefresh } from '../src/conversations/im-live-refresh.js';
import { LocalImExtrasContext } from '../src/conversations/local-im-extras.js';
import { createMockLocalImExtras, type MockLocalImExtras } from '../src/conversations/local-im-extras-mock.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type {
  ConversationDirectory,
  ConversationHistory,
  ConversationOwnerSend,
  ConversationReply,
  ConversationRoot,
  ConversationThread,
} from '../src/conversations/shared-types.js';
import { LocaleProvider } from '../src/i18n/index.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
beforeEach(() => localStorage.clear());
afterEach(() => {
  clearScopeMemory();
  vi.restoreAllMocks();
});

const bots = new Map<string, BotLook>([
  ['inbox', { id: 'inbox', name: 'Inbox' }],
]);

const imSurface: ImSurface = {
  profileOf: () => null,
};

function makeRoot(overrides: Partial<ConversationRoot> & { id: string; seq: number; text: string }): ConversationRoot {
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

function makeReply(overrides: Partial<ConversationReply> & { id: string; seq: number; rootId: string; text: string }): ConversationReply {
  return {
    kind: 'reply',
    createdAt: 1_700_000_000_000 + overrides.seq * 1000,
    author: { kind: 'bot', id: 'inbox', name: 'Inbox' },
    attachments: [],
    mentionedBotIds: [],
    reactions: [],
    alsoSend: false,
    ...overrides,
  };
}

function makeStatusApi(status: ImStatus): CompanyImApi {
  const base = createMockCompanyImApi({ scenario: 'enrolled', connectionState: 'connected' });
  return {
    ...base,
    subscribe: undefined,
    status: vi.fn(async () => ok(status)),
  };
}

function makeHarness(options: {
  channelId?: string;
  kind?: 'dm' | 'group';
  canSendOffline?: boolean;
  items?: ConversationRoot[];
  repliesByRoot?: Record<string, ConversationReply[]>;
} = {}) {
  const channelId = options.channelId ?? 'ch-v2';
  const kind = options.kind ?? 'group';
  let revision = 1;
  let seq = 10;
  let items: ConversationRoot[] = options.items ? [...options.items] : [];
  const repliesByRoot = new Map<string, ConversationReply[]>(
    Object.entries(options.repliesByRoot ?? {}).map(([rootId, list]) => [rootId, [...list]]),
  );
  const sends: ConversationOwnerSend[] = [];
  let historyCalls = 0;

  const adapter: ConversationAdapter = {
    directory: async (): Promise<ConversationDirectory> => ({
      nextCursor: null,
      items: [{
        channelId,
        epoch: 'ep-1',
        revision,
        title: kind === 'group' ? 'Release' : 'Inbox',
        kind,
        members: [
          { kind: 'owner', id: 'owner-local', name: 'You' },
          { kind: 'bot', id: 'inbox', name: 'Inbox' },
        ],
        busy: false,
        unread: 0,
        needsYou: 0,
        ...(options.canSendOffline !== undefined ? { canSendOffline: options.canSendOffline } : {}),
      }],
    }),
    history: async (): Promise<ConversationHistory> => {
      historyCalls += 1;
      return {
        channelId,
        epoch: 'ep-1',
        revision,
        readThrough: seq,
        deliveredThrough: seq,
        visibleFence: null,
        nextCursor: null,
        newerCursor: null,
        ...(options.canSendOffline !== undefined ? { canSendOffline: options.canSendOffline } : {}),
        items: items.map(item => ({ ...item })),
      };
    },
    thread: async (_ch, rootId): Promise<ConversationThread> => {
      const root = items.find(item => item.id === rootId) ?? makeRoot({ id: rootId, seq: 1, text: 'Root' });
      const replies = repliesByRoot.get(rootId) ?? [];
      return {
        channelId,
        epoch: 'ep-1',
        revision,
        readThrough: seq,
        deliveredThrough: seq,
        visibleFence: null,
        nextCursor: null,
        newerCursor: null,
        ...(options.canSendOffline !== undefined ? { canSendOffline: options.canSendOffline } : {}),
        root: { ...root },
        items: replies.map(reply => ({ ...reply })),
      };
    },
    tasks: async () => [],
    send: async input => {
      sends.push(input);
      seq += 1;
      revision += 1;
      // Clear failed status on any matching clientMsgId entry when retried.
      items = items.map(item => (
        item.clientMsgId && item.clientMsgId === input.clientKey
          ? { ...item, deliveryState: 'sent', deliveryError: null }
          : item
      ));
      return {
        channelId,
        epoch: 'ep-1',
        revision,
        entryId: `sent-${seq}`,
        rootId: input.action === 'reply' ? input.rootId : `sent-${seq}`,
      };
    },
    ack: async () => {},
    subscribe: () => () => {},
  };

  return {
    channelId,
    adapter,
    sends,
    getHistoryCalls: () => historyCalls,
    setItems(next: ConversationRoot[]) {
      items = next;
      revision += 1;
    },
  };
}

async function mountView(options: {
  harness: ReturnType<typeof makeHarness>;
  extras?: MockLocalImExtras;
  status?: ImStatus;
  pane?: RightPane;
  onPane?: (pane: RightPane) => void;
}) {
  const store = new ConversationStore(options.harness.adapter);
  await act(async () => {
    await store.loadDirectory();
  });
  const extras = options.extras ?? createMockLocalImExtras();
  const onPane = options.onPane ?? vi.fn();
  const api = options.status ? makeStatusApi(options.status) : null;
  const content = (
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={extras}>
        <ConversationView
          store={store}
          channelId={options.harness.channelId}
          bots={bots}
          pane={options.pane ?? null}
          onPane={onPane}
          onOpenWorker={() => {}}
          im={imSurface}
        />
      </LocalImExtrasContext.Provider>
    </LocaleProvider>
  );
  const rendered = render(api ? <CompanyImProvider api={api}>{content}</CompanyImProvider> : content);
  const root = await screen.findByTestId(`conversation-${options.harness.channelId}`);
  return { root, store, extras, onPane, rendered, user: userEvent.setup() };
}

describe('Shared Zod schemas (V1 + V2 compatibility)', () => {
  const owner = { kind: 'owner' as const, id: 'owner-local', name: 'You' };
  const baseRoot = {
    kind: 'post' as const,
    id: 'm1',
    seq: 1,
    createdAt: 1700000000000,
    author: owner,
    text: 'Hello',
    mentionedBotIds: [],
    attachments: [],
    summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
  };
  const baseReply = {
    kind: 'reply' as const,
    id: 'r1',
    seq: 2,
    createdAt: 1700000001000,
    author: owner,
    text: 'Reply',
    mentionedBotIds: [],
    attachments: [],
    rootId: 'm1',
    alsoSend: false,
  };

  it('accepts V1 payloads without V2 optional fields', () => {
    expect(conversationRootSchema.parse(baseRoot)).toEqual(baseRoot);
    expect(conversationReplySchema.parse(baseReply)).toEqual(baseReply);
    expect(conversationDirectorySchema.parse({
      nextCursor: null,
      items: [{ channelId: 'c1', epoch: 'e1', revision: 1, title: 'General', kind: 'group', members: [owner], busy: false, unread: 0, needsYou: 0 }],
    }).items[0]?.canSendOffline).toBeUndefined();
  });

  it('accepts V2 payloads with editedAt, deletedAt, deliveryState, deliveryError, clientMsgId, and canSendOffline', () => {
    const v2Root = {
      ...baseRoot,
      editedAt: 1700000002000,
      deletedAt: 1700000003000,
      deliveryState: 'failed' as const,
      deliveryError: 'Server offline',
      clientMsgId: 'client-123',
    };
    const v2Reply = {
      ...baseReply,
      editedAt: 1700000004000,
      deletedAt: null,
      deliveryState: 'pending' as const,
      deliveryError: null,
      clientMsgId: 'client-456',
    };
    expect(conversationRootSchema.parse(v2Root)).toEqual(v2Root);
    expect(conversationReplySchema.parse(v2Reply)).toEqual(v2Reply);
    expect(conversationHistorySchema.parse({
      channelId: 'c1',
      epoch: 'e1',
      revision: 2,
      readThrough: 1,
      deliveredThrough: 1,
      visibleFence: null,
      nextCursor: null,
      newerCursor: null,
      canSendOffline: false,
      items: [v2Root],
    }).canSendOffline).toBe(false);
    expect(conversationThreadSchema.parse({
      channelId: 'c1',
      epoch: 'e1',
      revision: 2,
      readThrough: 1,
      deliveredThrough: 2,
      visibleFence: null,
      nextCursor: null,
      newerCursor: null,
      canSendOffline: true,
      root: v2Root,
      items: [v2Reply],
    }).canSendOffline).toBe(true);
    expect(conversationDirectorySchema.parse({
      nextCursor: null,
      items: [{ channelId: 'c1', epoch: 'e1', revision: 1, title: 'DM', kind: 'dm', members: [owner], busy: false, unread: 0, needsYou: 0, canSendOffline: true }],
    }).items[0]?.canSendOffline).toBe(true);
  });

  it('preserves strictObject rejection for unknown keys and invalid deliveryState', () => {
    expect(() => conversationRootSchema.parse({ ...baseRoot, extraKey: 1 })).toThrow();
    expect(() => conversationRootSchema.parse({ ...baseRoot, deliveryState: 'retrying' })).toThrow();
  });
});

describe('Delete action and tombstone rendering', () => {
  it('renders a tombstone for deleted entries, hides edit/delete/react actions, and preserves thread root reply pill', async () => {
    const reply = makeReply({ id: 'rep-1', seq: 2, rootId: 'root-del', text: 'Reply still readable' });
    const deletedWithReplies = makeRoot({
      id: 'root-del',
      seq: 1,
      text: 'Secret text that should not show',
      editedAt: 1_700_000_000_500,
      deletedAt: 1_700_000_005_000,
      summary: {
        replyCount: 1,
        latestReply: { id: reply.id, author: reply.author, at: reply.createdAt },
        hasUnreadReplies: false,
      },
    });
    const deletedNoReplies = makeRoot({
      id: 'root-del-empty',
      seq: 3,
      text: 'Empty deleted post',
      deletedAt: 1_700_000_006_000,
    });
    const botMsg = makeRoot({
      id: 'bot-msg',
      seq: 4,
      author: { kind: 'bot', id: 'inbox', name: 'Inbox' },
      text: 'Bot response',
    });

    const onPane = vi.fn();
    const harness = makeHarness({
      items: [deletedWithReplies, deletedNoReplies, botMsg],
      repliesByRoot: { 'root-del': [reply] },
    });
    const { root, user } = await mountView({ harness, onPane });

    // Deleted root with replies shows tombstone, hides original text, (edited), and all hover actions.
    const row = await within(root).findByTestId('post-root-del');
    expect(within(row).getByTestId('tombstone-root-del')).toHaveTextContent('This message was deleted');
    expect(row).not.toHaveTextContent('Secret text that should not show');
    expect(within(row).queryByTestId('edited-root-del')).toBeNull();
    expect(within(row).queryByTestId('acts-root-del')).toBeNull();
    expect(within(row).queryByTestId('act-edit-root-del')).toBeNull();
    expect(within(row).queryByTestId('act-delete-root-del')).toBeNull();

    // Thread reply pill/count is preserved and clickable!
    const threadLink = within(row).getByTestId('thread-link-root-del');
    expect(threadLink).toHaveTextContent('1 reply');
    await user.click(threadLink);
    expect(onPane).toHaveBeenCalledWith({ kind: 'thread', rootId: 'root-del' });

    // Deleted root with 0 replies hides the empty "Reply in thread" button too.
    const emptyRow = within(root).getByTestId('post-root-del-empty');
    expect(within(emptyRow).getByTestId('tombstone-root-del-empty')).toHaveTextContent('This message was deleted');
    expect(within(emptyRow).queryByTestId('reply-in-thread-root-del-empty')).toBeNull();

    // Bot message does not show Delete action.
    expect(within(root).queryByTestId('act-delete-bot-msg')).toBeNull();
  });

  it('lets the owner delete their own message via confirmation and immediately renders a tombstone', async () => {
    const reply = makeReply({ id: 'rep-2', seq: 2, rootId: 'own-msg', text: 'Keep me accessible' });
    const ownMsg = makeRoot({
      id: 'own-msg',
      seq: 1,
      text: 'Mistake post',
      summary: {
        replyCount: 1,
        latestReply: { id: reply.id, author: reply.author, at: reply.createdAt },
        hasUnreadReplies: false,
      },
    });
    const extras = createMockLocalImExtras();
    const harness = makeHarness({ items: [ownMsg], repliesByRoot: { 'own-msg': [reply] } });
    const { root, user } = await mountView({ harness, extras });

    const row = await within(root).findByTestId('post-own-msg');
    await user.click(within(row).getByTestId('act-more-own-msg'));
    await user.click(within(row).getByTestId('act-delete-own-msg'));
    expect(within(row).getByTestId('delete-confirm-own-msg')).toHaveTextContent('Delete this message?');

    await user.click(within(row).getByTestId('confirm-delete-own-msg'));
    await waitFor(() => expect(extras.calls).toContain('delete:ch-v2:own-msg'));
    expect(await within(row).findByTestId('tombstone-own-msg')).toHaveTextContent('This message was deleted');
    expect(within(row).queryByTestId('acts-own-msg')).toBeNull();
    expect(within(row).getByTestId('thread-link-own-msg')).toHaveTextContent('1 reply');
  });
});

describe('Live refresh for edits (im:message_updated & editedAt)', () => {
  it('displays (edited) from server editedAt and updates live on im:message_updated without remount', async () => {
    const post1 = makeRoot({ id: 'm-edited', seq: 1, text: 'Already edited', editedAt: 1_700_000_005_000 });
    const post2 = makeRoot({ id: 'm-live', seq: 2, text: 'Original body' });
    const harness = makeHarness({ items: [post1, post2] });
    const { root } = await mountView({ harness });

    const row1 = await within(root).findByTestId('post-m-edited');
    expect(within(row1).getByTestId('edited-m-edited')).toHaveTextContent('(edited)');

    const row2 = within(root).getByTestId('post-m-live');
    expect(row2).toHaveTextContent('Original body');
    expect(within(row2).queryByTestId('edited-m-live')).toBeNull();

    const callsBefore = harness.getHistoryCalls();
    harness.setItems([
      post1,
      { ...post2, text: 'Updated live text', editedAt: 1_700_000_010_000 },
    ]);

    act(() => {
      notifyImLiveRefresh({
        type: 'im:message_updated',
        conversationId: harness.channelId,
        message: { id: 'm-live', body: 'Updated live text', edited_at: '2026-01-01T00:10:00.000Z' },
      });
    });

    await waitFor(() => expect(within(root).getByTestId('post-m-live')).toHaveTextContent('Updated live text'));
    expect(within(root).getByTestId('edited-m-live')).toHaveTextContent('(edited)');
    await waitFor(() => expect(harness.getHistoryCalls()).toBeGreaterThan(callsBefore));
  });
});

describe('Offline pending / failed delivery badges and Retry UI', () => {
  it('renders pending sync indicator, failed error + Retry button, and re-sends cleanly on Retry', async () => {
    const pendingPost = makeRoot({
      id: 'm-pending',
      seq: 1,
      text: 'Queued while offline',
      deliveryState: 'pending',
      clientMsgId: 'cmsg-pending',
    });
    const failedPost = makeRoot({
      id: 'm-failed',
      seq: 2,
      text: 'Needs retry',
      deliveryState: 'failed',
      deliveryError: 'Server timed out',
      clientMsgId: 'cmsg-retry-1',
    });
    const harness = makeHarness({ items: [pendingPost, failedPost] });
    const { root, user } = await mountView({ harness });

    const pendingRow = await within(root).findByTestId('post-m-pending');
    expect(within(pendingRow).getByTestId('msg-delivery-pending-m-pending')).toHaveTextContent('Sending offline…');

    const failedRow = within(root).getByTestId('post-m-failed');
    const failBadge = within(failedRow).getByTestId('msg-delivery-failed-m-failed');
    expect(failBadge).toHaveAttribute('role', 'alert');
    expect(failBadge).toHaveTextContent('Failed to send');
    expect(within(failedRow).getByTestId('msg-delivery-error-m-failed')).toHaveTextContent('Server timed out');

    await user.click(within(failedRow).getByTestId('msg-delivery-retry-m-failed'));
    await waitFor(() => expect(harness.sends).toHaveLength(1));
    expect(harness.sends[0]).toMatchObject({
      action: 'post',
      channelId: harness.channelId,
      text: 'Needs retry',
      clientKey: 'cmsg-retry-1',
    });
    await waitFor(() => expect(within(failedRow).queryByTestId('msg-delivery-failed-m-failed')).toBeNull());
  });

  it('updates message status live when im:message_failed arrives over the socket', async () => {
    const post = makeRoot({ id: 'm-ws-fail', seq: 1, text: 'Sending now', deliveryState: 'pending' });
    const harness = makeHarness({ items: [post] });
    const { root } = await mountView({ harness });

    await within(root).findByTestId('msg-delivery-pending-m-ws-fail');

    harness.setItems([{ ...post, deliveryState: 'failed', deliveryError: 'Relay rejected' }]);
    act(() => {
      notifyImLiveRefresh({
        type: 'im:message_failed',
        conversationId: harness.channelId,
        messageId: 'm-ws-fail',
        error: 'Relay rejected',
      });
    });

    await waitFor(() => expect(within(root).getByTestId('msg-delivery-failed-m-ws-fail')).toHaveTextContent('Failed to send'));
    expect(within(root).getByTestId('msg-delivery-error-m-ws-fail')).toHaveTextContent('Relay rejected');
  });
});

describe('Dynamic A+ offline read-only composer gating', () => {
  const enrolledOffline: ImStatus = {
    state: 'enrolled',
    server_url: 'https://im.acme.example',
    connectionState: 'disconnected',
    device_id: 'dev-1',
    device_label: 'MacBook Pro',
    member: { id: 'mem-1', handle: 'owner', display_name: 'Owner' },
  };
  const enrolledConnected: ImStatus = {
    ...enrolledOffline,
    connectionState: 'connected',
  };

  it('disables main and thread composers and shows read-only banner when enrolled, offline, and canSendOffline === false', async () => {
    const post = makeRoot({ id: 'm1', seq: 1, text: 'Hello remote channel' });
    const harness = makeHarness({ items: [post], canSendOffline: false });
    const { root } = await mountView({ harness, status: enrolledOffline, pane: { kind: 'thread', rootId: 'm1' } });

    const banner = await within(root).findByTestId('offline-readonly-banner');
    expect(banner).toHaveTextContent('Offline — conversations with remote members are read-only until reconnected.');
    expect(within(root).queryByTestId('offline-sync-pill')).toBeNull();

    const composerForm = within(root).getByTestId('main-composer');
    expect(within(composerForm).getByTestId('main-composer-input')).toHaveAttribute('contenteditable', 'false');
    expect(within(composerForm).getByRole('button', { name: 'Send' })).toBeDisabled();

    const threadBanner = await within(root).findByTestId('thread-offline-readonly-banner');
    expect(threadBanner).toHaveTextContent('Offline — conversations with remote members are read-only until reconnected.');
    const threadComposer = within(root).getByTestId('thread-composer');
    expect(within(threadComposer).getByTestId('thread-composer-input')).toHaveAttribute('contenteditable', 'false');
  });

  it('keeps composer enabled and shows sync pill when enrolled, offline, and canSendOffline === true', async () => {
    const post = makeRoot({ id: 'm1', seq: 1, text: 'Local bot DM' });
    const harness = makeHarness({ kind: 'dm', items: [post], canSendOffline: true });
    const { root } = await mountView({ harness, status: enrolledOffline });

    const pill = await within(root).findByTestId('offline-sync-pill');
    expect(pill).toHaveTextContent('Offline — messages will sync when reconnected');
    expect(within(root).queryByTestId('offline-readonly-banner')).toBeNull();

    const composerForm = within(root).getByTestId('main-composer');
    expect(within(composerForm).getByTestId('main-composer-input')).toHaveAttribute('contenteditable', 'true');
  });

  it('does not lock composer when enrolled and connected, even if canSendOffline === false', async () => {
    const post = makeRoot({ id: 'm1', seq: 1, text: 'Connected channel' });
    const harness = makeHarness({ items: [post], canSendOffline: false });
    const { root } = await mountView({ harness, status: enrolledConnected });

    await within(root).findByTestId('post-m1');
    expect(within(root).queryByTestId('offline-readonly-banner')).toBeNull();
    expect(within(root).queryByTestId('offline-sync-pill')).toBeNull();
    const composerForm = within(root).getByTestId('main-composer');
    expect(within(composerForm).getByTestId('main-composer-input')).toHaveAttribute('contenteditable', 'true');
  });

  it('never locks pure standalone local mode (unenrolled / disabled) even when canSendOffline === false', async () => {
    for (const standaloneStatus of [{ state: 'unenrolled' }, { state: 'disabled' }] as const) {
      const post = makeRoot({ id: `m-${standaloneStatus.state}`, seq: 1, text: 'Local mode' });
      const harness = makeHarness({ channelId: `ch-${standaloneStatus.state}`, items: [post], canSendOffline: false });
      const { root, rendered } = await mountView({ harness, status: standaloneStatus });

      await within(root).findByTestId(`post-m-${standaloneStatus.state}`);
      expect(within(root).queryByTestId('offline-readonly-banner')).toBeNull();
      expect(within(root).queryByTestId('offline-sync-pill')).toBeNull();
      const composerForm = within(root).getByTestId('main-composer');
      expect(within(composerForm).getByTestId('main-composer-input')).toHaveAttribute('contenteditable', 'true');
      rendered.unmount();
    }
  });
});
