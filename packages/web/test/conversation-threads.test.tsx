// Threads everywhere, DMs included (SPEC §A, amendment 5): a reply stays in
// its thread unless "Also send to #channel" / "Also send to <DM peer>" is checked;
// the root shows its reply count, latest reply and unread replies; thread
// attention follows the owner's participation; reads are acknowledged only
// for the visible scope.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { clearThreadDrafts } from '../src/conversations/ConversationThreadPane.js';
import { fixtureConversations, fixtureRooms, type FixtureConversations } from '../src/conversations/fixture-conversations.js';
import {
  alsoSendLabelKey, ownerReply, replyAttention, rootSummary, threadItems, timelineItems, visibleInTimeline, visibleReadAck,
} from '../src/conversations/thread-model.js';
import type { ConversationReply, ConversationRoot } from '../src/conversations/shared-types.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
afterEach(() => clearThreadDrafts());

const scene = conversationScene();
const root = scene.thread.root as ConversationRoot;
const [privateReply, sharedReply] = scene.thread.items as unknown as ConversationReply[];

describe('thread model', () => {
  it('shows posts and also-sent replies in the timeline; every other reply stays in its thread', () => {
    const ids = timelineItems(scene.history).flatMap(item => (item.type === 'post' || item.type === 'also-sent' ? [item.message.id] : []));
    expect(ids).toEqual(['question', 'public']);
    // Even if a page carried an ordinary thread reply, the timeline drops it.
    const leaky = { ...scene.history, items: [...scene.history.items, privateReply] } as unknown as typeof scene.history;
    expect(timelineItems(leaky).some(item => item.type !== 'day' && item.type !== 'new' && item.message.id === 'private-thread')).toBe(false);
    expect(visibleInTimeline({ kind: 'reply', alsoSend: false })).toBe(false);
    expect(visibleInTimeline({ kind: 'job' })).toBe(false);
    // The thread holds both replies, the also-sent one with its same entry ID.
    expect(threadItems(scene.thread).flatMap(item => (item.type === 'reply' ? [item.message.id] : []))).toEqual(['private-thread', 'public']);
  });

  it('reads the root summary: reply count, latest reply and unread replies', () => {
    expect(rootSummary(root)).toEqual({ replyCount: 2, latest: { id: 'public', at: 3000, author: { id: 'review', kind: 'bot', name: 'Review' } }, unread: true });
    expect(rootSummary({ ...root, summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false } })).toBeNull();
  });

  it('applies amendment 5 attention: participation or also-send raises conversation attention', () => {
    // The owner started this thread: an incoming bot reply is unread on the
    // root and counts for the conversation.
    expect(replyAttention(privateReply, root, [])).toEqual({ rootUnread: true, conversationAttention: true });
    const botRoot = { ...root, author: { id: 'inbox', kind: 'bot', name: 'Inbox' } } as ConversationRoot;
    // A bot-started thread the owner never joined stays quiet…
    expect(replyAttention(privateReply, botRoot, [])).toEqual({ rootUnread: false, conversationAttention: false });
    // …unless the reply was also sent, or the owner replied earlier.
    expect(replyAttention({ ...privateReply, alsoSend: true }, botRoot, [])).toEqual({ rootUnread: false, conversationAttention: true });
    const ownerEarlier = { ...privateReply, id: 'o', seq: 1, author: { id: 'owner', kind: 'owner', name: 'Owner' } } as ConversationReply;
    expect(replyAttention(privateReply, botRoot, [ownerEarlier])).toEqual({ rootUnread: true, conversationAttention: true });
    // Owner replies never raise attention.
    expect(replyAttention(ownerEarlier, root, [])).toEqual({ rootUnread: false, conversationAttention: false });
  });

  it('sends a reply into the thread only, unless also-send is chosen', () => {
    const base = { channelId: 'build', epoch: 'epoch-1', rootId: 'question', text: 'ok', clientKey: 'k' };
    expect(ownerReply(base)).toMatchObject({ action: 'reply', alsoSend: false, mentionedBotIds: [] });
    expect(ownerReply({ ...base, alsoSend: true })).toMatchObject({ alsoSend: true });
    expect(alsoSendLabelKey('dm')).toBe('conversations.thread.alsoDm');
    expect(alsoSendLabelKey('group')).toBe('conversations.thread.alsoChannel');
  });

  it('acknowledges only what is visible, with the issued fence of the right epoch', () => {
    expect(visibleReadAck(scene.history, { rootId: null, epoch: 'epoch-1' }, [1, 3])).toEqual({
      channelId: 'build', epoch: 'epoch-1', rootId: null, visibleFence: 'issued', throughSeq: 3,
    });
    // Nothing newer than readThrough, another epoch, or no fence: no ack.
    expect(visibleReadAck(scene.history, { rootId: null, epoch: 'epoch-1' }, [1])).toBeNull();
    expect(visibleReadAck(scene.history, { rootId: null, epoch: 'epoch-2' }, [3])).toBeNull();
    expect(visibleReadAck({ ...scene.history, visibleFence: null }, { rootId: null, epoch: 'epoch-1' }, [3])).toBeNull();
    // Beyond the delivered fence is never acknowledged.
    expect(visibleReadAck({ ...scene.history, deliveredThrough: 2 }, { rootId: null, epoch: 'epoch-1' }, [3])).toBeNull();
  });
});

function View({ store, channelId, initial = null, actions = false }: { store: ConversationStore; channelId: string; initial?: RightPane; actions?: boolean }) {
  const [pane, setPane] = useState<RightPane>(initial);
  return (
    <LocaleProvider>
      <ConversationView store={store} channelId={channelId} bots={new Map()} pane={pane} onPane={setPane} onOpenWorker={() => undefined}
                        im={actions ? { profileOf: () => null } : null} />
    </LocaleProvider>
  );
}

async function setup(channelId: string, initial: RightPane = null, actions = false) {
  const adapter = fixtureConversations();
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  render(<View store={store} channelId={channelId} initial={initial} actions={actions} />);
  await screen.findByTestId('timeline');
  return { adapter, store, user: userEvent.setup() };
}

const sends = (adapter: FixtureConversations) => adapter.writes.filter(write => write.op === 'send').map(write => write.input);
const acks = (adapter: FixtureConversations) => adapter.writes.filter(write => write.op === 'ack').map(write => write.input);

describe('ConversationView threads', () => {
  it('keeps the private reply in the thread and shows the root summary in the channel', async () => {
    const { user } = await setup('build');
    const timeline = screen.getByTestId('timeline');
    expect(within(timeline).queryByText('Build passed.')).toBeNull();
    expect(within(timeline).getByTestId('also-sent-public')).toHaveTextContent('Reviewed.');
    const link = within(timeline).getByTestId('thread-link-question');
    expect(link).toHaveTextContent('2 replies');
    expect(link).toHaveTextContent('latest from Review');
    expect(link).toHaveAttribute('data-unread', 'true');
    await user.click(link);
    const pane = await screen.findByTestId('thread-pane');
    await within(pane).findByText('Build passed.');
    expect(within(pane).getByText('Reviewed.')).toBeInTheDocument();
  });

  it('renders a broadcast cue and routes every thread action to the parent root', async () => {
    const { user } = await setup('build', null, true);
    const timeline = screen.getByTestId('timeline');
    const cue = within(timeline).getByTestId('broadcast-public');
    expect(cue).toHaveTextContent('replied to a thread:Check the build');
    expect(within(cue).getByText('Check the build')).toHaveClass('cv-broadcast-excerpt');
    expect(within(timeline).queryByTestId('broadcast-question')).toBeNull();
    expect(within(timeline).getByTestId('view-thread-public')).toHaveTextContent('View thread · 2 replies');

    await user.click(cue);
    let pane = await screen.findByTestId('thread-pane');
    expect(within(pane).getByTestId('thread-root-question')).toBeInTheDocument();
    expect(within(pane).queryByTestId('broadcast-public')).toBeNull();
    expect(within(pane).queryByTestId('view-thread-public')).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });

    await user.click(within(timeline).getByTestId('view-thread-public'));
    pane = await screen.findByTestId('thread-pane');
    expect(within(pane).getByTestId('thread-root-question')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    await user.click(within(timeline).getByTestId('act-reply-public'));
    pane = await screen.findByTestId('thread-pane');
    expect(within(pane).getByTestId('thread-root-question')).toBeInTheDocument();
    expect(within(pane).queryByTestId('thread-root-public')).toBeNull();
  });

  it('sends a thread reply to the thread only by default, and to the channel when checked', async () => {
    const { adapter, user } = await setup('build', { kind: 'thread', rootId: 'question' });
    const pane = await screen.findByTestId('thread-pane');
    await within(pane).findByText('Build passed.');
    const also = within(pane).getByRole('checkbox', { name: 'Also send to #Build' });
    expect(also).not.toBeChecked();
    await user.type(within(pane).getByRole('textbox'), 'Thanks, thread only');
    await user.click(within(pane).getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]).toMatchObject({ action: 'reply', rootId: 'question', alsoSend: false, text: 'Thanks, thread only' });
    await within(pane).findByText('Thanks, thread only');
    expect(within(screen.getByTestId('timeline')).queryByText('Thanks, thread only')).toBeNull();
    expect(within(screen.getByTestId('timeline')).getByTestId('thread-link-question')).toHaveTextContent('3 replies');
    expect(within(screen.getByTestId('timeline')).getByTestId('view-thread-public')).toHaveTextContent('View thread · 3 replies');

    await user.type(within(pane).getByRole('textbox'), 'Shipping it');
    await user.click(within(pane).getByRole('checkbox', { name: 'Also send to #Build' }));
    await user.click(within(pane).getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(2));
    expect(sends(adapter)[1]).toMatchObject({ alsoSend: true, text: 'Shipping it' });
    await within(screen.getByTestId('timeline')).findByText('Shipping it');
    // The box starts unchecked again for the next reply.
    expect(within(pane).getByRole('checkbox', { name: 'Also send to #Build' })).not.toBeChecked();
  });

  it('shows the parent reply count on broadcast view-thread links and prefers the live root', async () => {
    const rooms = fixtureRooms();
    const build = rooms[0]!;
    const base = { ...sharedReply, alsoSend: true as const };
    const items = build.history.items as unknown as Array<ConversationRoot | ConversationReply>;
    items.push(
      { ...base, id: 'offpage-one', seq: 10, createdAt: 1010, rootId: 'missing-1', rootReplyCount: 1,
        rootExcerpt: '# **iOS APNs**\n> - __Push__  *test* _now_ ~~old~~ [docs](url) `code`\n```js\nsend_it_now\n```' },
      { ...base, id: 'offpage-five', seq: 11, createdAt: 1011, rootId: 'missing-5', rootExcerpt: 'Many', rootReplyCount: 5 },
      { ...base, id: 'offpage-zero', seq: 12, createdAt: 1012, rootId: 'missing-0', rootExcerpt: 'Zero', rootReplyCount: 0 },
      { ...base, id: 'offpage-unknown', seq: 13, createdAt: 1013, rootId: 'missing-u', rootExcerpt: 'Unknown' },
      { ...base, id: 'live-override', seq: 14, createdAt: 1014, rootId: 'question', rootReplyCount: 1 },
    );
    const liveRoot = items.find((item): item is ConversationRoot => item.kind === 'post' && item.id === 'question')!;
    liveRoot.summary = { ...liveRoot.summary, replyCount: 5 };
    const adapter = fixtureConversations(rooms);
    const store = new ConversationStore(adapter);
    await act(async () => { await store.loadDirectory(); });
    render(<View store={store} channelId="build" />);
    const timeline = await screen.findByTestId('timeline');
    const pill = within(timeline).getByTestId('view-thread-offpage-one');
    expect(pill).toHaveClass('cv-threadlink');
    expect(pill.querySelector('b')).toHaveTextContent('View thread · 1 reply');
    const cue = within(timeline).getByTestId('broadcast-offpage-one');
    const plain = 'iOS APNs Push test now old docs code send_it_now';
    expect(cue).toHaveAttribute('data-tip', plain);
    expect(cue.querySelector('.cv-broadcast-excerpt')).toHaveTextContent(plain);
    expect(within(timeline).getByTestId('view-thread-offpage-one')).toHaveTextContent(/^View thread · 1 reply$/);
    expect(within(timeline).getByTestId('view-thread-offpage-five')).toHaveTextContent(/^View thread · 5 replies$/);
    expect(within(timeline).getByTestId('view-thread-offpage-zero')).toHaveTextContent(/^View thread$/);
    expect(within(timeline).getByTestId('view-thread-offpage-unknown')).toHaveTextContent(/^View thread$/);
    expect(within(timeline).getByTestId('view-thread-live-override')).toHaveTextContent(/^View thread · 5 replies$/);
  });

  it('offers "Also send to <peer>" in a DM thread', async () => {
    await setup('inbox-dm', { kind: 'thread', rootId: 'update' });
    const pane = await screen.findByTestId('thread-pane');
    expect(within(pane).getByRole('checkbox', { name: 'Also send to Inbox' })).not.toBeChecked();
    expect(within(pane).queryByRole('checkbox', { name: /Also send to #/ })).toBeNull();
  });

  it('posts from the main composer as a new root', async () => {
    const { adapter, user } = await setup('build');
    await user.type(screen.getByRole('textbox', { name: 'Message #Build' }), 'New topic{Enter}');
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]).toMatchObject({ action: 'post', channelId: 'build', text: 'New topic' });
    await within(screen.getByTestId('timeline')).findByTestId(/^post-sent-/);
  });

  it('acknowledges the top level while the timeline shows and the thread only once it is open', async () => {
    const { adapter, user } = await setup('build');
    await waitFor(() => expect(acks(adapter)).toHaveLength(1));
    expect(acks(adapter)[0]).toMatchObject({ rootId: null, throughSeq: 3, visibleFence: 'issued' });
    await user.click(screen.getByTestId('thread-link-question'));
    await waitFor(() => expect(acks(adapter)).toHaveLength(2));
    expect(acks(adapter)[1]).toMatchObject({ rootId: 'question', throughSeq: 3 });
  });

  it('closes the thread with Esc', async () => {
    await setup('build', { kind: 'thread', rootId: 'question' });
    await screen.findByTestId('thread-pane');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('thread-pane')).toBeNull());
  });
});

describe('conversation store', () => {
  it('drops a revoked channel, its cached pages and a late answer at once', async () => {
    const adapter = fixtureConversations();
    const store = new ConversationStore(adapter);
    store.start();
    await store.loadDirectory();
    await store.loadHistory('build');
    expect(store.channel('build').history).not.toBeNull();
    const gate = adapter.hold();
    const late = store.loadThread('build', 'question');
    adapter.emit(adapter.scenes[0]!.revoked);
    await waitFor(() => expect(store.channel('build').revoked).toBe(true));
    gate.release();
    await expect(late).rejects.toThrow();
    expect(store.channel('build').history).toBeNull();
    expect(store.channel('build').threads.size).toBe(0);
    expect(store.getSnapshot().directory.map(entry => entry.channelId)).toEqual(['inbox-dm']);
    // A fresh directory read cannot bring a revoked channel back.
    await store.loadDirectory();
    expect(store.getSnapshot().directory.map(entry => entry.channelId)).toEqual(['inbox-dm']);
    // No acknowledgment for a revoked channel.
    expect(await store.ack({ channelId: 'build', epoch: 'epoch-1', rootId: null, visibleFence: 'issued', throughSeq: 3 })).toBe(false);
    store.stop();
  });

  it('drops cached pages on an epoch change and refetches', async () => {
    const adapter = fixtureConversations();
    const store = new ConversationStore(adapter);
    await store.loadDirectory();
    await store.loadHistory('build');
    await store.loadThread('build', 'question');
    const scene = adapter.scenes[0]! as unknown as { history: { epoch: string; revision: number }; thread: { epoch: string } };
    scene.history.epoch = 'epoch-2';
    scene.history.revision = 9;
    scene.thread.epoch = 'epoch-2';
    await store.handleEvent({ channelId: 'build', epoch: 'epoch-2', revision: 9, reason: 'messages' });
    expect(store.channel('build').epoch).toBe('epoch-2');
    expect(store.channel('build').history?.epoch).toBe('epoch-2');
    expect(store.channel('build').threads.size).toBe(0);
  });

  it('ignores an older load that finishes after a newer one', async () => {
    const adapter = fixtureConversations();
    const store = new ConversationStore(adapter);
    await store.loadDirectory();
    const gate = adapter.hold();
    const first = store.loadHistory('build');
    gate.release();
    const second = store.loadHistory('build');
    await expect(first).rejects.toThrow();
    await expect(second).resolves.not.toBeNull();
  });

  it('rejects a page that does not match the strict contract', async () => {
    const adapter = fixtureConversations();
    const store = new ConversationStore({ ...adapter, history: async () => ({ ...scene.history, items: [privateReply] }) });
    await expect(store.loadHistory('build')).rejects.toThrow();
    expect(store.channel('build').history).toBeNull();
    expect(vi.isMockFunction(adapter.history)).toBe(false);
  });
});
