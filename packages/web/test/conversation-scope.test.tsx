// Per-scope conversation state (SPEC B3 local web: "Scope drafts/scroll/focus
// to channel and root … narrow-pane return/scroll restoration"; D UI:
// "drafts, thread focus/scroll"; regression list: failed delivery recovery,
// paging older history): main and thread drafts per channel/root, a retry
// that reuses the unconfirmed send's client key, "Show earlier messages" /
// "Show earlier replies", a thread opened at one reply, focus back on the
// thread link, scroll restored per scope and the floating pane in a narrow
// tab.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore, type PageQuery } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations, type FixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, FLOAT_BELOW_PX, HostConversationTab } from '../src/conversations/HostConversations.js';
import { clearScopeMemory, readDraft, scopeKey, writeScroll } from '../src/conversations/scope-memory.js';
import type { ConversationHistory, ConversationOwnerSend, ConversationThread } from '../src/conversations/shared-types.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
afterEach(() => clearScopeMemory());

const sends = (adapter: FixtureConversations) =>
  adapter.writes.filter(write => write.op === 'send').map(write => write.input as ConversationOwnerSend);

/** The fixture adapter whose next `failures` sends fail before reaching it. */
function flaky(adapter: FixtureConversations, failures: { count: number }) {
  const send = adapter.send.bind(adapter);
  const attempts: ConversationOwnerSend[] = [];
  adapter.send = async input => {
    attempts.push(input);
    if (failures.count > 0) { failures.count -= 1; throw new Error('offline'); }
    return send(input);
  };
  return attempts;
}

function View({ store, initialChannel, initialPane = null }: { store: ConversationStore; initialChannel: string; initialPane?: RightPane }) {
  const [channelId, setChannelId] = useState(initialChannel);
  const [pane, setPane] = useState<RightPane>(initialPane);
  return (
    <LocaleProvider>
      <button type="button" onClick={() => { setPane(null); setChannelId(channelId === 'build' ? 'inbox-dm' : 'build'); }}>switch</button>
      <ConversationView store={store} channelId={channelId} bots={new Map()} pane={pane} onPane={setPane} onOpenWorker={() => undefined} />
    </LocaleProvider>
  );
}

async function setup(adapter: FixtureConversations = fixtureConversations(), initialChannel = 'build', initialPane: RightPane = null) {
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  const view = render(<View store={store} initialChannel={initialChannel} initialPane={initialPane} />);
  await screen.findByTestId('timeline');
  return { adapter, store, view, user: userEvent.setup() };
}

describe('drafts per channel and root', () => {
  it('keeps the main composer draft per channel, apart from each thread’s', async () => {
    const { user } = await setup();
    await user.type(screen.getByRole('textbox', { name: 'Message #Build' }), 'Half a thought');
    await user.click(screen.getByRole('button', { name: 'switch' }));
    const dm = await screen.findByRole('textbox', { name: 'Message Inbox' });
    expect(dm).toHaveValue('');
    await user.type(dm, 'For Inbox');
    await user.click(screen.getByRole('button', { name: 'switch' }));
    expect(await screen.findByRole('textbox', { name: 'Message #Build' })).toHaveValue('Half a thought');
    await user.click(screen.getByTestId('thread-link-question'));
    const pane = await screen.findByTestId('thread-pane');
    expect(within(pane).getByRole('textbox')).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'switch' }));
    expect(await screen.findByRole('textbox', { name: 'Message Inbox' })).toHaveValue('For Inbox');
    expect(readDraft(scopeKey('build', null)).text).toBe('Half a thought');
  });
});

describe('failed delivery', () => {
  it('retries the same send with the same client key, and only once the Host takes it is the draft cleared', async () => {
    const adapter = fixtureConversations();
    const failures = { count: 2 };
    const attempts = flaky(adapter, failures);
    const { user } = await setup(adapter);
    const box = screen.getByRole('textbox', { name: 'Message #Build' });
    await user.type(box, 'Ship it{Enter}');
    const failed = await screen.findByRole('alert');
    expect(failed).toHaveTextContent('Not delivered.');
    expect(box).toHaveValue('Ship it');
    await user.click(screen.getByTestId('main-retry'));
    await waitFor(() => expect(attempts).toHaveLength(2));
    expect(await screen.findByTestId('main-retry')).toBeInTheDocument();
    await user.click(screen.getByTestId('main-retry'));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(new Set(attempts.map(attempt => attempt.clientKey)).size).toBe(1);
    expect(sends(adapter)[0]).toMatchObject({ action: 'post', text: 'Ship it', clientKey: attempts[0]!.clientKey });
    await waitFor(() => expect(box).toHaveValue(''));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(readDraft(scopeKey('build', null))).toEqual({ text: '', also: false, key: null, parts: { uploads: [], pastes: [], paths: [] }, mentionedBotIds: [] });
  });

  it('an edited draft is a new send with a new key', async () => {
    const adapter = fixtureConversations();
    const attempts = flaky(adapter, { count: 1 });
    const { user } = await setup(adapter);
    const box = screen.getByRole('textbox', { name: 'Message #Build' });
    await user.type(box, 'Ship it{Enter}');
    await screen.findByRole('alert');
    await user.type(box, ' now{Enter}');
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(attempts.map(attempt => attempt.text)).toEqual(['Ship it', 'Ship it now']);
    expect(attempts[1]!.clientKey).not.toBe(attempts[0]!.clientKey);
  });

  it('retries a thread reply with its key and keeps the Also send choice', async () => {
    const adapter = fixtureConversations();
    const attempts = flaky(adapter, { count: 1 });
    const { user } = await setup(adapter, 'build', { kind: 'thread', rootId: 'question' });
    const pane = await screen.findByTestId('thread-pane');
    await within(pane).findByText('Build passed.');
    await user.type(within(pane).getByRole('textbox'), 'On it');
    await user.click(within(pane).getByRole('checkbox', { name: 'Also send to channel' }));
    await user.click(within(pane).getByRole('button', { name: 'Send reply' }));
    await within(pane).findByRole('alert');
    expect(within(pane).getByRole('checkbox', { name: 'Also send to channel' })).toBeChecked();
    await user.click(within(pane).getByTestId('thread-retry'));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]).toMatchObject({ action: 'reply', rootId: 'question', alsoSend: true, clientKey: attempts[0]!.clientKey });
    await waitFor(() => expect(within(pane).getByRole('textbox')).toHaveValue(''));
  });
});

/** History and thread in two pages: the newest first, then one older row. */
function paged(): FixtureConversations {
  const adapter = fixtureConversations();
  const history = adapter.history.bind(adapter);
  const thread = adapter.thread.bind(adapter);
  adapter.history = async (channelId: string, query: PageQuery, signal?: AbortSignal) => {
    const page = await history(channelId, {}, signal) as ConversationHistory;
    if (channelId !== 'build') return page;
    if (!query.cursor) return { ...page, nextCursor: 'older' };
    const oldest = { ...page.items[0]!, kind: 'post' as const, id: 'oldest', seq: 1, createdAt: 500, text: 'Where it started',
      summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false } };
    return { ...page, items: [oldest], nextCursor: null };
  };
  adapter.thread = async (channelId: string, rootId: string, query: PageQuery, signal?: AbortSignal) => {
    const page = await thread(channelId, rootId, {}, signal) as ConversationThread;
    if (channelId !== 'build' || rootId !== 'question') return page;
    if (!query.cursor) return { ...page, items: page.items.slice(1), nextCursor: 'older' };
    return { ...page, items: page.items.slice(0, 1), nextCursor: null };
  };
  return adapter;
}

describe('earlier messages', () => {
  it('pages back with “Show earlier messages” and keeps what is shown', async () => {
    const { user } = await setup(paged());
    const timeline = screen.getByTestId('timeline');
    expect(within(timeline).queryByText('Where it started')).toBeNull();
    await user.click(screen.getByTestId('history-earlier'));
    await within(screen.getByTestId('timeline')).findByText('Where it started');
    const rows = [...screen.getByTestId('timeline').querySelectorAll('[data-entry-id]')].map(row => row.getAttribute('data-entry-id'));
    expect(rows.indexOf('oldest')).toBeLessThan(rows.indexOf('question'));
    expect(screen.queryByTestId('history-earlier')).toBeNull();
  });

  it('says so when the older page fails, and tries again', async () => {
    const adapter = paged();
    const history = adapter.history.bind(adapter);
    let fail = true;
    adapter.history = async (channelId, query, signal) => {
      if (query.cursor && fail) { fail = false; throw new Error('offline'); }
      return history(channelId, query, signal);
    };
    const { user } = await setup(adapter);
    await user.click(screen.getByTestId('history-earlier'));
    expect(await screen.findByText('Couldn’t load earlier messages.')).toBeInTheDocument();
    await user.click(screen.getByTestId('history-earlier'));
    await within(screen.getByTestId('timeline')).findByText('Where it started');
  });

  it('pages a thread back with “Show earlier replies”', async () => {
    const { user } = await setup(paged(), 'build', { kind: 'thread', rootId: 'question' });
    const pane = await screen.findByTestId('thread-pane');
    await within(pane).findByText('Reviewed.');
    expect(within(pane).queryByText('Build passed.')).toBeNull();
    await user.click(within(pane).getByTestId('thread-earlier'));
    await within(pane).findByText('Build passed.');
    expect(within(pane).getByText('Reviewed.')).toBeInTheDocument();
    expect(within(pane).queryByTestId('thread-earlier')).toBeNull();
  });
});

describe('thread focus and return', () => {
  it('opens a thread at the reply an also-sent row came from, and focuses it', async () => {
    const { user } = await setup();
    const shared = within(screen.getByTestId('timeline')).getByTestId('also-sent-public');
    await user.click(shared.querySelector<HTMLButtonElement>('.cv-broadcast')!);
    const pane = await screen.findByTestId('thread-pane');
    const row = await waitFor(() => {
      const found = pane.querySelector<HTMLElement>('[data-entry-id="public"]');
      expect(found).toHaveAttribute('data-focused', 'true');
      return found!;
    });
    expect(document.activeElement).toBe(row);
    expect(pane.querySelector('[data-entry-id="private-thread"]')).not.toHaveAttribute('data-focused');
  });

  it('returns focus to the thread link when the pane closes', async () => {
    const { user } = await setup();
    const link = screen.getByTestId('thread-link-question');
    await user.click(link);
    await screen.findByTestId('thread-pane');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('thread-pane')).toBeNull());
    expect(document.activeElement).toBe(screen.getByTestId('thread-link-question'));
  });

  it('restores the timeline where it was left in that channel', async () => {
    writeScroll(scopeKey('build', null), 120);
    writeScroll(scopeKey('inbox-dm', null), 40);
    const { user } = await setup();
    const scroller = () => screen.getByTestId('timeline').closest<HTMLElement>('.cv-scroll')!;
    expect(scroller().scrollTop).toBe(120);
    scroller().scrollTop = 200;
    fireEvent.scroll(scroller());
    await user.click(screen.getByRole('button', { name: 'switch' }));
    await screen.findByRole('textbox', { name: 'Message Inbox' });
    expect(scroller().scrollTop).toBe(40);
    await user.click(screen.getByRole('button', { name: 'switch' }));
    await screen.findByRole('textbox', { name: 'Message #Build' });
    expect(scroller().scrollTop).toBe(200);
  });
});

describe('attachments', () => {
  it('shows a message’s attachments as chips: an image tile from the entry route and a file card', async () => {
    const adapter = fixtureConversations();
    const history = adapter.scenes[0]!.history as unknown as { items: Array<{ id: string; attachments: unknown[] }> };
    history.items.find(item => item.id === 'question')!.attachments = [
      { ref: 'log', name: 'build.log', kind: 'file' }, { ref: 'shot', name: 'failure.png', kind: 'image' },
    ];
    await setup(adapter);
    const files = within(screen.getByTestId('timeline')).getByTestId('attachments-question');
    expect(within(files).getByTestId('sent-file-log')).toHaveTextContent('build.log');
    const tile = within(files).getByTestId('sent-image-shot');
    expect(tile).toHaveTextContent('failure.png');
    // The picture comes from the entry's attachment route (it survives a reload).
    expect(tile.querySelector('img')).toHaveAttribute('src', '/api/pa/channels/build/entries/question/attachments/shot');
    const download = within(files).getByTestId('sent-file-log-download');
    expect(download).toHaveAttribute('href', '/api/pa/channels/build/entries/question/attachments/log');
    expect(download).toHaveAttribute('download', 'build.log');
    expect(within(screen.getByTestId('timeline')).queryByTestId(`attachments-${'public'}`)).toBeNull();
  });
});

describe('narrow tab', () => {
  it('floats the thread pane over the conversation below the width, and docks it beside when wider', async () => {
    const observers: Array<() => void> = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: () => void) { observers.push(() => this.callback()); }
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    let width = FLOAT_BELOW_PX - 160;
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return width; } });
    try {
      const store = new ConversationStore(fixtureConversations());
      await act(async () => { await store.loadDirectory(); });
      const runtime = createRuntime(store, null);
      runtime.requestThread('build', 'question');
      render(<LocaleProvider><HostConversationTab runtime={runtime} channelId="build" bots={[]} agentOf={() => null} onOpenWorker={() => undefined} /></LocaleProvider>);
      const pane = await screen.findByTestId('thread-pane');
      expect(pane).toHaveAttribute('data-mode', 'overlay');
      expect(screen.getByTestId('conversation-build')).toHaveAttribute('data-pane', 'float');
      width = FLOAT_BELOW_PX + 200;
      act(() => { for (const notify of observers) notify(); });
      expect(screen.getByTestId('thread-pane')).toHaveAttribute('data-mode', 'docked');
    } finally {
      globalThis.ResizeObserver = original;
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'clientWidth', descriptor);
    }
  });
});
