import { useRef, useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations, fixtureRooms } from '../src/conversations/fixture-conversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { ChannelContext } from '../src/bots/channel/channel-context.js';
import { fixtureChannelAdapter } from '../src/bots/channel/fixture-adapter.js';
import { useBotChannel } from '../src/bots/channel/use-bot-channel.js';
import { BotChannel } from '../src/bots/channel/BotChannel.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
  globalThis.CSS ??= { escape: (value: string) => value } as typeof CSS;
  globalThis.requestAnimationFrame ??= ((callback: FrameRequestCallback) => setTimeout(() => callback(0), 0)) as typeof requestAnimationFrame;
});

function stubEmptyTranslationFetch() {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (/^\/api\/im\/[^/]+\/translation\/state$/.test(url)) {
      return new Response(JSON.stringify({
        enabled: false,
        revision: 1,
        configRevision: 1,
        preferences: { sending_language: 'en', reading_language: 'zh-CN', agent_id: 'codex', model: 'gpt-5' },
        results: [],
        automatic: {},
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  }));
}

function mockClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
}

async function mountRoom(roomIndex: 0 | 1, initialPane: RightPane = null, mutateRooms?: (rooms: ReturnType<typeof fixtureRooms>) => void) {
  const rooms = fixtureRooms();
  mutateRooms?.(rooms);
  const room = rooms[roomIndex]!;
  const channelId = room.directory.items[0]!.channelId;
  const adapter = fixtureConversations(rooms);
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  function Harness() {
    const [pane, setPane] = useState<RightPane>(initialPane);
    return (
      <ConversationView
        store={store}
        channelId={channelId}
        bots={new Map()}
        pane={pane}
        onPane={setPane}
        onOpenWorker={() => undefined}
      />
    );
  }
  const rendered = render(<LocaleProvider><Harness /></LocaleProvider>);
  await screen.findByTestId('timeline');
  return { ...rendered, room, channelId, adapter, store };
}

describe('IM message Copy button (Bot DM, Group Channel, Thread, and BotChannel)', () => {
  const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

  beforeEach(() => {
    clearScopeMemory();
    stubEmptyTranslationFetch();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
    } else {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    }
    clearScopeMemory();
  });

  it('Bot DM: renders Copy on both incoming bot and owner messages, writes exact text, shows Copied state, and resets after 1.2s', async () => {
    const writeText = vi.fn(async () => undefined);
    mockClipboard(writeText);

    const { room } = await mountRoom(1, null, rooms => {
      const dm = rooms[1]!;
      if (!dm.history.items.some(item => item.author.kind === 'owner' && item.text.trim().length > 0)) {
        const owner = dm.directory.items[0]!.members.find(member => member.kind === 'owner')!;
        const sample = dm.history.items[0]!;
        dm.history.items.push({
          ...structuredClone(sample),
          id: 'dm-owner-msg',
          seq: sample.seq + 100,
          author: owner,
          text: 'Owner DM message to copy',
        });
      }
    });
    const botMsg = room.history.items.find(item => item.author.kind === 'bot' && item.text.trim().length > 0)!;
    const ownerMsg = room.history.items.find(item => item.author.kind === 'owner' && item.text.trim().length > 0)!;
    expect(botMsg).toBeTruthy();
    expect(ownerMsg).toBeTruthy();

    const botCopyBtn = screen.getByTestId(`copy-${botMsg.id}`);
    const ownerCopyBtn = screen.getByTestId(`copy-${ownerMsg.id}`);
    expect(botCopyBtn).toHaveAttribute('title', 'Copy');
    expect(botCopyBtn).toHaveAttribute('aria-label', 'Copy');
    expect(ownerCopyBtn).toHaveAttribute('title', 'Copy');

    vi.useFakeTimers();

    fireEvent.click(botCopyBtn);
    await act(async () => { await Promise.resolve(); });

    expect(writeText).toHaveBeenCalledWith(botMsg.text);
    expect(botCopyBtn).toHaveAttribute('data-copied', 'true');
    expect(botCopyBtn).toHaveAttribute('title', 'Copied');
    expect(botCopyBtn).toHaveAttribute('aria-label', 'Copied');
    expect(botCopyBtn).toHaveClass('copied');

    // Resets back to idle Copy state after 1200ms.
    await act(async () => { vi.advanceTimersByTime(1200); });
    expect(botCopyBtn).not.toHaveAttribute('data-copied');
    expect(botCopyBtn).toHaveAttribute('title', 'Copy');
    expect(botCopyBtn).not.toHaveClass('copied');

    // Also works on owner-sent messages.
    fireEvent.click(ownerCopyBtn);
    await act(async () => { await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledWith(ownerMsg.text);
    expect(ownerCopyBtn).toHaveAttribute('data-copied', 'true');
    expect(ownerCopyBtn).toHaveAttribute('aria-label', 'Copied');
  });

  it('Group Channel & Thread: renders Copy on incoming and owner messages in both timeline and thread pane alongside other actions', async () => {
    const writeText = vi.fn(async () => undefined);
    mockClipboard(writeText);

    const rooms = fixtureRooms();
    const groupRoom = rooms[0]!;
    const rootId = groupRoom.thread.root.id;
    const { room } = await mountRoom(0, { kind: 'thread', rootId }, allRooms => {
      const group = allRooms[0]!;
      if (!group.thread.items.some(item => item.author.kind === 'owner' && item.text.trim().length > 0)) {
        const owner = group.directory.items[0]!.members.find(member => member.kind === 'owner')!;
        const sample = group.thread.items[0]!;
        group.thread.items.push({
          ...structuredClone(sample),
          id: 'thread-owner-reply',
          seq: sample.seq + 100,
          author: owner,
          text: 'Owner thread reply to copy',
        });
      }
    });

    const timeline = screen.getByTestId('timeline');
    const threadPane = await screen.findByTestId('thread-pane');

    // Group timeline: both bot and owner messages have Copy buttons.
    const groupBotMsg = room.history.items.find(item => item.author.kind === 'bot' && item.text.trim().length > 0)!;
    const groupOwnerMsg = room.history.items.find(item => item.author.kind === 'owner' && item.text.trim().length > 0)!;
    expect(groupBotMsg).toBeTruthy();
    expect(groupOwnerMsg).toBeTruthy();

    const groupBotCopy = within(timeline).getByTestId(`copy-${groupBotMsg.id}`);
    const groupOwnerCopy = within(timeline).getByTestId(`copy-${groupOwnerMsg.id}`);

    fireEvent.click(groupBotCopy);
    await waitFor(() => expect(groupBotCopy).toHaveAttribute('data-copied', 'true'));
    expect(writeText).toHaveBeenCalledWith(groupBotMsg.text);

    fireEvent.click(groupOwnerCopy);
    await waitFor(() => expect(groupOwnerCopy).toHaveAttribute('data-copied', 'true'));
    expect(writeText).toHaveBeenCalledWith(groupOwnerMsg.text);

    // Thread pane: root + incoming and owner replies have Copy buttons.
    const threadRootCopy = within(threadPane).getByTestId(`copy-${room.thread.root.id}`);
    fireEvent.click(threadRootCopy);
    await waitFor(() => expect(threadRootCopy).toHaveAttribute('data-copied', 'true'));
    expect(writeText).toHaveBeenCalledWith(room.thread.root.text);

    const threadBotReply = room.thread.items.find(item => item.author.kind === 'bot' && item.text.trim().length > 0)!;
    const threadOwnerReply = room.thread.items.find(item => item.author.kind === 'owner' && item.text.trim().length > 0)!;
    expect(threadBotReply).toBeTruthy();
    expect(threadOwnerReply).toBeTruthy();

    const botReplyCopy = within(threadPane).getByTestId(`copy-${threadBotReply.id}`);
    fireEvent.click(botReplyCopy);
    await waitFor(() => expect(botReplyCopy).toHaveAttribute('data-copied', 'true'));
    expect(writeText).toHaveBeenCalledWith(threadBotReply.text);

    const ownerReplyCopy = within(threadPane).getByTestId(`copy-${threadOwnerReply.id}`);
    fireEvent.click(ownerReplyCopy);
    await waitFor(() => expect(ownerReplyCopy).toHaveAttribute('data-copied', 'true'));
    expect(writeText).toHaveBeenCalledWith(threadOwnerReply.text);
  });

  it('omits Copy button when a message has empty or whitespace-only text', async () => {
    const { room } = await mountRoom(1, null, rooms => {
      const dm = rooms[1]!;
      const first = dm.history.items[0];
      if (first) first.text = '   ';
    });
    const blankMsg = room.history.items[0]!;
    expect(screen.queryByTestId(`copy-${blankMsg.id}`)).toBeNull();
  });

  it('falls back gracefully to document.execCommand("copy") when navigator.clipboard is unavailable', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    let capturedSelection = '';
    const originalExecCommand = document.execCommand;
    document.execCommand = vi.fn((command: string) => {
      if (command === 'copy') {
        const active = document.querySelector('textarea[readonly]') as HTMLTextAreaElement | null;
        capturedSelection = active?.value ?? '';
        return true;
      }
      return false;
    });

    try {
      const { room } = await mountRoom(1);
      const botMsg = room.history.items.find(item => item.author.kind === 'bot' && item.text.trim().length > 0)!;
      const copyBtn = screen.getByTestId(`copy-${botMsg.id}`);
      fireEvent.click(copyBtn);

      await waitFor(() => expect(copyBtn).toHaveAttribute('data-copied', 'true'));
      expect(document.execCommand).toHaveBeenCalledWith('copy');
      expect(capturedSelection).toBe(botMsg.text);
      expect(document.querySelector('textarea[readonly]')).toBeNull();
    } finally {
      document.execCommand = originalExecCommand;
    }
  });

  it('legacy BotChannel: Copy button copies message text and shows Copied feedback on both bot and owner rows', async () => {
    const copiedTexts: string[] = [];
    const NOW = Date.UTC(2026, 11, 8, 9, 40);
    const bot = { id: 'release-captain', name: 'Release captain', icon: 'rocket', color: 'plum' };

    function LegacyHarness() {
      const scrollRef = useRef<HTMLDivElement>(null);
      const [adapter] = useState(() => fixtureChannelAdapter());
      const statusPanel = {
        shown: false, mode: 'side' as const,
        show: () => undefined, toggle: () => undefined, dismiss: () => undefined,
      };
      const ctl = useBotChannel({
        adapter,
        bot,
        statusPanel,
        scrollRef,
        copy: text => { copiedTexts.push(text); },
        now: NOW,
      });
      return (
        <LocaleProvider>
          <ChannelContext.Provider value={ctl.env}>
            <div ref={scrollRef}>
              {ctl.env && <BotChannel channel={ctl.channel} scrollRef={scrollRef} now={NOW} flashId={ctl.flashId} />}
            </div>
          </ChannelContext.Provider>
        </LocaleProvider>
      );
    }

    render(<LegacyHarness />);
    await screen.findByTestId('bot-channel');

    const botRowCopy = within(screen.getByTestId('row-morning')).getByTestId('copy-morning');
    const ownerRowCopy = within(screen.getByTestId('row-request')).getByTestId('copy-request');

    fireEvent.click(botRowCopy);
    await waitFor(() => expect(botRowCopy).toHaveAttribute('data-copied', 'true'));
    expect(botRowCopy).toHaveAttribute('aria-label', 'Copied');

    fireEvent.click(ownerRowCopy);
    await waitFor(() => expect(ownerRowCopy).toHaveAttribute('data-copied', 'true'));
    expect(ownerRowCopy).toHaveAttribute('aria-label', 'Copied');
    expect(copiedTexts).toHaveLength(2);
    expect(copiedTexts[0]!.length).toBeGreaterThan(0);
    expect(copiedTexts[1]!.length).toBeGreaterThan(0);
  });
});
