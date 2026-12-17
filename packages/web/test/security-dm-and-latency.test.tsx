import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Hash, Shield } from 'lucide-react';
import { ConversationStore, type ConversationAdapter } from '../src/conversations/conversation-store.js';
import { createRuntime, describeHostTab } from '../src/conversations/HostConversations.js';
import { buildImSidebar, GIAN_SECURITY_ACTOR_ID } from '../src/conversations/im-sidebar-model.js';
import { createMockCompanyImApi } from '../src/company-im/index.js';
import {
  CompanyImProvider,
  invalidateCompanyIm,
  invalidateCompanyImDirectory,
  useImMembers,
} from '../src/company-im/provider.js';
import type { ReactNode } from 'react';

function makeAdapter(overrides: Partial<ConversationAdapter> = {}): ConversationAdapter {
  let listener: ((event: unknown) => void) | null = null;
  return {
    directory: vi.fn(async () => ({
      nextCursor: null,
      items: [
        {
          channelId: 'conv_sec',
          epoch: '1',
          revision: 1,
          title: 'Gian Security',
          kind: 'dm',
          members: [
            { kind: 'owner', id: 'owner', name: 'Toyo' },
            { kind: 'human', id: GIAN_SECURITY_ACTOR_ID, name: 'Gian Security' },
          ],
          busy: false,
          unread: 0,
          needsYou: 0,
        },
        {
          channelId: 'conv_peer',
          epoch: '1',
          revision: 1,
          title: 'Alice',
          kind: 'dm',
          members: [
            { kind: 'owner', id: 'owner', name: 'Toyo' },
            { kind: 'human', id: 'mem_alice', name: 'Alice' },
          ],
          busy: false,
          unread: 0,
          needsYou: 0,
        },
        {
          channelId: 'conv_group',
          epoch: '1',
          revision: 1,
          title: 'general',
          kind: 'group',
          members: [{ kind: 'owner', id: 'owner', name: 'Toyo' }],
          busy: false,
          unread: 0,
          needsYou: 0,
        },
      ],
    })),
    history: vi.fn(async (channelId: string) => ({
      channelId,
      epoch: '1',
      revision: 1,
      readThrough: 0,
      deliveredThrough: 0,
      visibleFence: null,
      nextCursor: null,
      newerCursor: null,
      items: [],
    })),
    thread: vi.fn(async () => ({})),
    tasks: vi.fn(async () => []),
    send: vi.fn(async () => ({})),
    ack: vi.fn(async () => undefined),
    subscribe: fn => {
      listener = fn;
      return () => { if (listener === fn) listener = null; };
    },
    ...overrides,
  };
}

describe('Gian Security DM display', () => {
  it('marks security DM in sidebar and gives it Shield icon in tab bar (never Hash)', async () => {
    const adapter = makeAdapter();
    const store = new ConversationStore(adapter);
    await store.loadDirectory();
    const runtime = createRuntime(store, null);

    const secTab = describeHostTab(runtime, { kind: 'conversation', channelId: 'conv_sec' }, [], k => k);
    expect(secTab.title).toBe('Gian Security');
    expect(secTab.icon.type).toBe(Shield);

    const peerTab = describeHostTab(runtime, { kind: 'conversation', channelId: 'conv_peer' }, [], k => k);
    expect(peerTab.title).toBe('Alice');
    expect(peerTab.icon.type).not.toBe(Hash);

    const groupTab = describeHostTab(runtime, { kind: 'conversation', channelId: 'conv_group' }, [], k => k);
    expect(groupTab.title).toBe('general');
    expect(groupTab.icon.type).toBe(Hash);

    const sidebar = buildImSidebar({ directory: store.getSnapshot().directory, bots: [] });
    const secRow = sidebar.dms.find(row => row.channelId === 'conv_sec');
    expect(secRow?.title).toBe('Gian Security');
    expect(secRow?.security).toBe(true);
    const peerRow = sidebar.dms.find(row => row.channelId === 'conv_peer');
    expect(peerRow?.security).toBeUndefined();
  });
});

describe('ConversationStore.ensureHistoryRevision', () => {
  it('reuses an in-flight history reload covering the requested revision instead of aborting it', async () => {
    let resolveHistory!: (value: unknown) => void;
    let aborted = false;
    let calls = 0;
    const adapter = makeAdapter({
      history: vi.fn((channelId, _query, signal) => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve({
            channelId, epoch: '1', revision: 1, readThrough: 0, deliveredThrough: 0,
            visibleFence: null, nextCursor: null, newerCursor: null, items: [],
          });
        }
        signal?.addEventListener('abort', () => { aborted = true; });
        return new Promise(resolve => { resolveHistory = resolve; });
      }),
    });

    const store = new ConversationStore(adapter);
    await store.loadHistory('conv_peer');
    expect(calls).toBe(1);

    // WS channels.changed kicks off a reload for revision 2.
    const eventReload = store.handleEvent({ channelId: 'conv_peer', epoch: '1', revision: 2, reason: 'messages' });
    expect(calls).toBe(2);

    // ConversationView calls ensureHistoryRevision after POST returns revision 2.
    const ensureReload = store.ensureHistoryRevision('conv_peer', 2, 'msg_2');
    expect(calls).toBe(2);
    expect(aborted).toBe(false);

    resolveHistory({
      channelId: 'conv_peer', epoch: '1', revision: 2, readThrough: 0, deliveredThrough: 1,
      visibleFence: 'im:conv_peer:1', nextCursor: null, newerCursor: null,
      items: [{
        kind: 'post', id: 'msg_2', seq: 1, createdAt: 100,
        author: { kind: 'owner', id: 'owner', name: 'Toyo' },
        text: 'hi', mentionedBotIds: [], attachments: [],
        summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
      }],
    });
    await Promise.all([eventReload, ensureReload]);

    // Subsequent ensureHistoryRevision for the already-loaded revision & entry does not refetch.
    await store.ensureHistoryRevision('conv_peer', 2, 'msg_2');
    expect(calls).toBe(2);
  });
});

describe('useImMembers directory-only invalidation', () => {
  it('does not refetch on chat invalidations, only on directory invalidations', async () => {
    const mock = createMockCompanyImApi();
    const membersSpy = vi.spyOn(mock, 'members');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <CompanyImProvider api={mock}>{children}</CompanyImProvider>
    );

    renderHook(() => useImMembers(true), { wrapper });
    await act(async () => { await Promise.resolve(); });
    expect(membersSpy).toHaveBeenCalledTimes(1);

    // Chat traffic invalidations must not refetch /api/im/members.
    act(() => {
      invalidateCompanyIm();
      invalidateCompanyIm();
    });
    await act(async () => { await Promise.resolve(); });
    expect(membersSpy).toHaveBeenCalledTimes(1);

    // Directory invalidation must refetch /api/im/members.
    act(() => {
      invalidateCompanyImDirectory();
    });
    await act(async () => { await Promise.resolve(); });
    expect(membersSpy).toHaveBeenCalledTimes(2);
  });
});
