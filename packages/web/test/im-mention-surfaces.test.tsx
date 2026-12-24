/**
 * v0.8.4 WS-B2: @mention pills everywhere a message's words show, with #92's
 * mention module (MentionText / mentions.ts): Followed threads (the summary
 * card and the loaded replies), Saved, forwarded quotes and the "replied to
 * a thread" excerpt, and Home (round 2). A mention inside code stays code. Also: a remote or
 * bridged author's `avatarUrl` in the timeline, else the letter.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView } from '../src/conversations/ConversationView.js';
import { FollowedThreadsView } from '../src/conversations/FollowedThreadsView.js';
import { LaterView } from '../src/conversations/SavedViews.js';
import { ForwardedCardBody } from '../src/conversations/ForwardedCard.js';
import { AuthorAvatar } from '../src/conversations/ConversationMessages.js';
import { MentionTargetsContext } from '../src/conversations/MentionText.js';
import { mentionTargets } from '../src/conversations/mentions.js';
import { fixtureConversations, fixtureRooms } from '../src/conversations/fixture-conversations.js';
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import { createMockLocalImExtras, fixtureMentions } from '../src/conversations/local-im-extras-mock.js';
import { createRuntime, HostHomeTab } from '../src/conversations/HostConversations.js';
import { LocalImExtrasContext } from '../src/conversations/local-im-extras.js';
import type { BotView } from '../src/bots/bots-client.js';
import { laterState } from '../src/conversations/later-model.js';
import type { FollowedThread } from '../src/conversations/followed-threads.js';
import type { LaterItem, ForwardCard } from '../src/conversations/local-im-extras.js';

const BOTS = new Map([['inbox', { id: 'inbox', name: 'Inbox' }], ['review', { id: 'review', name: 'Review' }]]);
afterEach(() => { vi.unstubAllGlobals(); });
const pills = (element: Element) => [...element.querySelectorAll('[data-testid="mention-pill"]')].map(pill => pill.textContent);

describe('Followed threads', () => {
  it('draws pills in the summary card: the root and the latest reply', () => {
    const rows = conversationScene().followedThreadsWithGroups.items.map(row => structuredClone(row)) as unknown as FollowedThread[];
    const group = rows.find(row => row.channelKind === 'group')!;
    group.root.text = '@Review can you check the build? `@Review` in code stays code';
    group.root.summary.latestReply = { ...group.root.summary.latestReply!, excerpt: '@You it passed, @inbox has the notes' };
    render(<LocaleProvider><FollowedThreadsView threads={[group]} loaded error={null} unreadOnly={false} onUnreadOnly={() => undefined}
                                                unreadThreadCount={1} bots={BOTS} onOpen={() => undefined} onUnfollow={() => undefined} /></LocaleProvider>);
    const card = screen.getByTestId(`followed-${group.channelId}-${group.root.id}`);
    // The one-line root: a pill for @Review, none inside the backticks.
    const root = within(card).getByTestId(`followed-${group.channelId}-${group.root.id}-root`);
    expect(pills(root)).toEqual(['@Review']);
    expect(root).toHaveTextContent('`@Review` in code stays code');
    const latest = within(card).getByTestId(`followed-${group.channelId}-${group.root.id}-latest`);
    expect(pills(latest)).toEqual(['@You', '@inbox']);
    expect(latest.querySelector('[data-self="true"]')).toHaveTextContent('@You');
  });

  it('draws pills in the replies it reads, with the thread’s own members, and keeps code as code', async () => {
    // The card reads its replies once it comes near the viewport.
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) { queueMicrotask(() => this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as never)); }
      disconnect() {}
      unobserve() {}
    });
    const rooms = fixtureRooms();
    const thread = rooms[0]!.thread as { items: Array<{ id: string; text: string }> };
    thread.items[0]!.text = '@Review the build passed. Run `@Review rerun` if it flakes.';
    const store = new ConversationStore(fixtureConversations(rooms));
    await act(async () => { await store.loadDirectory(); });
    const group = (conversationScene().followedThreadsWithGroups.items as unknown as FollowedThread[]).find(row => row.channelKind === 'group')!;
    render(<LocaleProvider><FollowedThreadsView threads={[group]} loaded error={null} unreadOnly={false} onUnreadOnly={() => undefined}
                                                unreadThreadCount={1} bots={new Map()} runtime={{ store }}
                                                onOpen={() => undefined} onUnfollow={() => undefined} /></LocaleProvider>);
    const replies = screen.getByTestId(`followed-${group.channelId}-${group.root.id}-replies`);
    await waitFor(() => expect(pills(replies)).toEqual(['@Review']));
    expect(replies.querySelector('code')).toHaveTextContent('@Review rerun');
  });
});

describe('Saved', () => {
  it('draws pills in a saved message, with its conversation’s members', async () => {
    const item: LaterItem = {
      id: 'saved-1', channelId: 'build', rootId: null, entryId: 'question', author: { kind: 'bot', id: 'review', name: 'Review' },
      text: '@Inbox please pin the runner.\n\n- `@Inbox` in code stays code\n- @owner, over to you',
      at: Date.parse('2026-12-01T10:00:00.000Z'), savedAt: Date.parse('2026-12-01T10:05:00.000Z'), done: false,
    };
    const state = laterState(createMockLocalImExtras({ later: [item] }));
    await state.load();
    const store = new ConversationStore(fixtureConversations());
    await store.loadDirectory();
    render(<LocaleProvider><LaterView later={state} directory={store.getSnapshot().directory} bots={new Map()}
                                      onOpenAt={() => undefined} rootText={() => null} /></LocaleProvider>);
    const body = await screen.findByTestId('later-body-saved-1');
    // Inbox is a member of #Build (no bots map needed); the owner by handle is you.
    expect(pills(body)).toEqual(['@Inbox', '@owner']);
    expect(body.querySelector('[data-self="true"]')).toHaveTextContent('@owner');
    expect(body.querySelector('code')).toHaveTextContent('@Inbox');
  });
});

describe('forwarded quotes', () => {
  it('draws pills in the forwarded messages and the note', () => {
    const card: ForwardCard = {
      id: 'fwd-1', at: 1000, target: { channelId: 'build', rootId: null }, note: '@Review for you', mentionedBotIds: [],
      source: { channelId: 'inbox-dm', title: 'Inbox', kind: 'dm' },
      messages: [{ entryId: 'm1', author: { kind: 'bot', id: 'inbox', name: 'Inbox' }, at: 900, text: '@You the notes are out. `@Inbox` stays code' }],
    };
    render(
      <LocaleProvider>
        <MentionTargetsContext.Provider value={mentionTargets([{ kind: 'bot', id: 'inbox', name: 'Inbox' }, { kind: 'bot', id: 'review', name: 'Review' }], 'You')}>
          <ForwardedCardBody card={card} bots={BOTS} />
        </MentionTargetsContext.Provider>
      </LocaleProvider>,
    );
    const body = document.querySelector('.cv-fwd-body')!;
    expect(pills(body)).toEqual(['@You']);
    expect(body.querySelector('code')).toHaveTextContent('@Inbox');
  });
});

describe('the "replied to a thread" excerpt', () => {
  it('draws pills in the parent message excerpt', async () => {
    const rooms = fixtureRooms();
    const root = (rooms[0]!.history as { items: Array<{ id: string; text: string }> }).items.find(item => item.id === 'question')!;
    root.text = '@Inbox check the build before tonight';
    const thread = rooms[0]!.thread as { root: { text: string } };
    thread.root.text = root.text;
    const store = new ConversationStore(fixtureConversations(rooms));
    await act(async () => { await store.loadDirectory(); });
    render(<LocaleProvider><ConversationView store={store} channelId="build" bots={new Map()} pane={null} onPane={() => undefined}
                                             onOpenWorker={() => undefined} /></LocaleProvider>);
    await screen.findByTestId('timeline');
    const excerpt = await waitFor(() => {
      const found = document.querySelector('.cv-broadcast-excerpt');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(pills(excerpt)).toEqual(['@Inbox']);
  });
});

describe('remote authors’ avatars', () => {
  it('shows a remote or bridged author’s avatarUrl, else the letter', () => {
    const url = 'https://avatars.example.test/ops.png';
    const { container } = render(
      <LocaleProvider>
        <span data-testid="remote-bot"><AuthorAvatar size={32} bots={new Map()} author={{ kind: 'bot', id: 'ops', name: 'Ops', avatarUrl: url,
          remote: { environmentId: 'env', environmentName: 'Studio', remoteBotId: 'ops', connected: true } }} /></span>
        <span data-testid="person"><AuthorAvatar size={32} bots={new Map()} author={{ kind: 'human', id: 'dana', name: 'Dana', avatarUrl: url }} /></span>
        <span data-testid="plain-person"><AuthorAvatar size={32} bots={new Map()} author={{ kind: 'human', id: 'lee', name: 'Lee' }} /></span>
        <span data-testid="local-bot"><AuthorAvatar size={32} bots={BOTS} author={{ kind: 'bot', id: 'inbox', name: 'Inbox' }} /></span>
      </LocaleProvider>,
    );
    expect(within(screen.getByTestId('remote-bot')).getByRole('img', { hidden: true, name: 'Ops' }).querySelector('img')).toHaveAttribute('src', url);
    expect(screen.getByTestId('person').querySelector('img')).toHaveAttribute('src', url);
    expect(screen.getByTestId('plain-person').querySelector('img')).toBeNull();
    expect(screen.getByTestId('plain-person')).toHaveTextContent('L');
    expect(screen.getByTestId('local-bot').querySelector('img')).toBeNull();
    expect(container).toBeTruthy();
  });
});

describe('Home', () => {
  it('draws pills in a Home row (a mention of you and of a bot); code stays code', async () => {
    const [mention] = fixtureMentions(Date.now());
    const extras = createMockLocalImExtras({ mentions: [{ ...mention!, text: '@You the runner is back. @Review has the notes; `@Inbox` stays code.' }] });
    const store = new ConversationStore(fixtureConversations());
    await act(async () => { await store.loadDirectory(); });
    const runtime = createRuntime(store, null, { answer: async () => undefined });
    const bot = (id: string, name: string) => ({ id, name, icon: null, color: null, sessionId: `${id}-session`, pausedAt: null, deletedAt: null,
      activity: 'idle', activeWorkers: 0, openAsks: 0, instructions: '' }) as unknown as BotView;
    render(
      <LocaleProvider>
        <LocalImExtrasContext.Provider value={extras}>
          <HostHomeTab runtime={runtime} bots={[bot('inbox', 'Inbox'), bot('review', 'Review')]} onOpenAt={vi.fn()} onOpenWorker={vi.fn()} />
        </LocalImExtrasContext.Provider>
      </LocaleProvider>,
    );
    const row = await screen.findByTestId('im-home-item-mention:mention-build');
    const words = row.querySelector('.cv-li-txt')!;
    await waitFor(() => expect(pills(words)).toEqual(['@You', '@Review']));
    expect(words.querySelector('code')).toHaveTextContent('@Inbox');
    expect(words.querySelector('code [data-testid="mention-pill"]')).toBeNull();
  });
});
