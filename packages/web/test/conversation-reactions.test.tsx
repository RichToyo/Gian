// 0.7.6 reactions: since 0.7.4 the conversation views showed no reactions
// and had no picker (only the 0.7.3 bot view did, and 0.7.6 sends that view
// to the DM). A DM and its threads (main area and sidebar) show each
// message's reactions and let the owner add and remove theirs through the
// 0.7.3 view's Host path: the pages carry `reactions` (DmReader), a change
// goes through the `bot.channel.react` operation — PUT/DELETE
// /api/pa/bots/:id/entries/:entry/reactions/:emoji → ChannelService.reaction,
// where an owner reaction on a bot message wakes the bot.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { httpConversations } from '../src/conversations/conversations-http.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { normalizePageReactions, normalizeReactionEmoji, PICKER_EMOJI, reactionChipViews, toggled } from '../src/conversations/reactions.js';
import { fixtureHost, fixtureReactions } from './fixtures/conversation-host.js';
import { mockFetch } from './setup.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
beforeEach(() => localStorage.clear());
afterEach(() => clearScopeMemory());

async function open(channelId: string, mode?: 'float', live = false, withoutReactionFields = false) {
  const host = fixtureHost({ reactions: fixtureReactions() });
  const fetch = (withoutReactionFields ? async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await host.fn(input, init);
    if (!String(input).includes('/history') && !String(input).includes('/threads/')) return response;
    const page = await response.json() as { items: Array<Record<string, unknown>>; root?: Record<string, unknown> };
    const strip = ({ reactions: _reactions, ...message }: Record<string, unknown>) => message;
    return Response.json({ ...page, items: page.items.map(strip), ...(page.root ? { root: strip(page.root) } : {}) }, { status: response.status });
  } : host.fn) as typeof fetch;
  mockFetch(fetch);
  // Through the Host routes, as the app reads them (the pages carry reactions).
  const store = new ConversationStore(httpConversations());
  store.start();
  await act(async () => { await store.loadDirectory(); });
  const runtime = createRuntime(store, null);
  render(
    <LocaleProvider>
      <HostConversationTab runtime={runtime} channelId={channelId} bots={[]} agentOf={() => null} onOpenWorker={() => {}}
                           {...(live ? { onOpenInBots: () => {} } : {})} {...(mode ? { mode } : {})} />
    </LocaleProvider>,
  );
  const conversation = await screen.findByTestId(`conversation-${channelId}`);
  return { host, conversation, user: userEvent.setup() };
}

const reactionWrites = (host: ReturnType<typeof fixtureHost>) => host.calls
  .filter(call => call.method !== 'GET' && call.url.includes('/reactions/'))
  .map(call => `${call.method} ${decodeURIComponent(call.url)}`);

describe('reactions in a DM', () => {
  it('shows each message’s reactions: the owner’s highlighted and toggleable, who reacted on hover', async () => {
    const { conversation } = await open('inbox-dm');
    const chip = await within(conversation).findByTestId('chip-update-👍');
    expect(chip.tagName).toBe('BUTTON');
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(chip).toHaveAttribute('data-mine', 'true');
    expect(chip).toHaveTextContent('👍1');
    expect(chip.querySelector('.cv-tip')).toHaveTextContent('You reacted with 👍');
    expect(within(conversation).getByTestId('reactions-update')).toBeInTheDocument();
  });

  it('a click on the owner’s chip removes it; the picker adds one; both go through the reaction route', async () => {
    const { host, conversation, user } = await open('inbox-dm');
    await user.click(await within(conversation).findByTestId('chip-update-👍'));
    await waitFor(() => expect(within(conversation).queryByTestId('chip-update-👍')).toBeNull());
    expect(reactionWrites(host)).toEqual(['DELETE /api/pa/bots/inbox/entries/update/reactions/👍']);

    await user.click(within(conversation).getByTestId('react-update'));
    const picker = within(conversation).getByTestId('reaction-picker-update');
    expect(picker).toHaveAttribute('role', 'dialog');
    await user.click(within(picker).getByTestId('pick-update-🙏'));
    expect(within(conversation).queryByTestId('reaction-picker-update')).toBeNull();
    const added = await within(conversation).findByTestId('chip-update-🙏');
    expect(added).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(reactionWrites(host)).toEqual([
      'DELETE /api/pa/bots/inbox/entries/update/reactions/👍',
      'PUT /api/pa/bots/inbox/entries/update/reactions/🙏',
    ]));
    expect(host.reactions!.update).toEqual([{ emoji: '🙏', actorId: 'owner' }]);
  });

  it('the picker is the fixed set (no search), opens from the trailing “+” too, and Escape closes it back to its button', async () => {
    const { conversation, user } = await open('inbox-dm');
    const plus = await within(conversation).findByTestId('reactions-add-update');
    await user.click(plus);
    const picker = within(conversation).getByTestId('reaction-picker-update');
    const offered = within(picker).getAllByRole('button').map(button => button.textContent);
    expect(offered).toEqual([...PICKER_EMOJI]);
    expect(offered).toEqual(['👍', '👎', '❤️', '😂', '🎉', '👀', '✅', '🙏']);
    expect(picker.querySelector('input')).toBeNull();
    // The owner's own reaction is marked in the picker.
    expect(within(picker).getByTestId('pick-update-👍')).toHaveAttribute('aria-pressed', 'true');
    expect(within(picker).getAllByRole('button')[0]).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(within(conversation).queryByTestId('reaction-picker-update')).toBeNull();
    expect(plus).toHaveFocus();
  });

  it('the hover action is reachable by keyboard', async () => {
    const { conversation, user } = await open('inbox-dm');
    const action = await within(conversation).findByTestId('react-update');
    action.focus();
    expect(action).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(within(conversation).getByTestId('reaction-picker-update')).toBeInTheDocument();
    // Focus starts on 👍, the owner's own: Enter takes it back.
    expect(within(conversation).getByTestId('pick-update-👍')).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(conversation).queryByTestId('chip-update-👍')).toBeNull());
    expect(action).toHaveFocus();
  });

  it('a refused write rolls the chip back', async () => {
    const { host, conversation, user } = await open('inbox-dm');
    host.failReactions(2);
    await user.click(await within(conversation).findByTestId('react-update'));
    await user.click(within(conversation).getByTestId('pick-update-🎉'));
    await waitFor(() => expect(reactionWrites(host)).toHaveLength(1));
    await waitFor(() => expect(within(conversation).queryByTestId('chip-update-🎉')).toBeNull());
    // Removing: the chip comes back.
    await user.click(within(conversation).getByTestId('chip-update-👍'));
    await waitFor(() => expect(reactionWrites(host)).toHaveLength(2));
    expect(await within(conversation).findByTestId('chip-update-👍')).toHaveAttribute('aria-pressed', 'true');
    expect(host.reactions!.update).toEqual([{ emoji: '👍', actorId: 'owner' }]);
  });
});

describe('reactions in a thread (right sidebar)', () => {
  it('the owner first saw it here: reacting on a bot reply in the thread pane hits the bot reaction route', async () => {
    const { host, conversation, user } = await open('inbox-dm');
    await user.click(await within(conversation).findByTestId('thread-link-update'));
    const pane = await within(conversation).findByTestId('thread-pane');
    // "Publishing now." — Inbox's reply, no reactions yet: the hover action is there.
    const reply = await within(pane).findByTestId('reply-publishing');
    expect(reply).toHaveAttribute('data-author', 'bot');
    expect(within(reply).queryByTestId('reactions-publishing')).toBeNull();
    await user.hover(reply);
    await user.click(within(reply).getByTestId('react-publishing'));
    await user.click(within(reply).getByTestId('pick-publishing-👍'));
    const chip = await within(reply).findByTestId('chip-publishing-👍');
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(reactionWrites(host)).toEqual(['PUT /api/pa/bots/inbox/entries/publishing/reactions/👍']));
    expect(host.reactions!.publishing).toEqual([{ emoji: '👍', actorId: 'owner' }]);
    // And off again: DELETE on the same route.
    await user.click(chip);
    await waitFor(() => expect(reactionWrites(host)).toEqual([
      'PUT /api/pa/bots/inbox/entries/publishing/reactions/👍',
      'DELETE /api/pa/bots/inbox/entries/publishing/reactions/👍',
    ]));
    await waitFor(() => expect(within(reply).queryByTestId('chip-publishing-👍')).toBeNull());
  });

  it('the root and replies show theirs; a bot’s is read-only; a toggle in the sidebar reaches the Host and the main row', async () => {
    const { host, conversation, user } = await open('inbox-dm');
    await user.click(await within(conversation).findByTestId('thread-link-update'));
    const pane = await within(conversation).findByTestId('thread-pane');
    // The bot's 👀 on the owner's reply: shown, not a button, named.
    const seen = await within(pane).findByTestId('chip-publish-👀');
    expect(seen.tagName).toBe('SPAN');
    expect(seen.querySelector('.cv-tip')).toHaveTextContent('Inbox reacted with 👀');
    // Mixed chips on the last reply.
    expect(within(pane).getByTestId('chip-done-🎉')).toHaveAttribute('aria-pressed', 'true');
    expect(within(pane).getByTestId('chip-done-✅').tagName).toBe('SPAN');
    // The root in the sidebar and in the timeline share one state.
    const rootChips = () => conversation.querySelectorAll('[data-testid="chip-update-👍"]');
    expect(rootChips()).toHaveLength(2);
    await user.click(within(pane).getByTestId('react-done'));
    await user.click(within(pane).getByTestId('pick-done-❤️'));
    expect(await within(pane).findByTestId('chip-done-❤️')).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(reactionWrites(host)).toEqual(['PUT /api/pa/bots/inbox/entries/done/reactions/❤️']));
    await user.click(within(pane).getAllByTestId('chip-update-👍')[0]!);
    await waitFor(() => expect(rootChips()).toHaveLength(0));
  });

  it('in the floating pane too', async () => {
    const { conversation, user } = await open('inbox-dm', 'float');
    await user.click(await within(conversation).findByTestId('thread-link-update'));
    const pane = await within(conversation).findByTestId('thread-pane');
    expect(await within(pane).findByTestId('chip-done-🎉')).toBeInTheDocument();
    expect(within(pane).getByTestId('react-publish')).toBeInTheDocument();
  });
});

describe('reactions in the live IM surface', () => {
  it('shows and uses Add reaction on DM messages even when pages omit reaction arrays', async () => {
    const { host, conversation, user } = await open('inbox-dm', undefined, true, true);
    const action = await within(conversation).findByTestId('react-update');
    await user.click(action);
    const picker = within(conversation).getByTestId('reaction-picker-update');
    expect(within(picker).getAllByRole('button')).toHaveLength(8);
    await user.click(within(picker).getByTestId('pick-update-🎉'));
    await waitFor(() => expect(reactionWrites(host)).toEqual(['PUT /api/pa/bots/inbox/entries/update/reactions/🎉']));
  });

  it('shows Add reaction on channel roots and thread replies when reaction arrays are omitted', async () => {
    const { conversation, user } = await open('build', undefined, true, true);
    expect(await within(conversation).findByTestId('react-question')).toBeInTheDocument();
    await user.click(await within(conversation).findByTestId('thread-link-question'));
    const pane = await within(conversation).findByTestId('thread-pane');
    expect(within(pane).getByTestId('react-question')).toBeInTheDocument();
    const replies = within(pane).getAllByTestId(/^reply-/);
    expect(replies.length).toBeGreaterThan(0);
    for (const reply of replies) {
      const id = reply.getAttribute('data-entry-id')!;
      expect(within(reply).getByTestId(`react-${id}`)).toBeInTheDocument();
    }
  });
});

describe('where reactions are not offered', () => {
  it('a group channel: the per-bot route can’t reach its entries, so no chips, no action', async () => {
    const { conversation } = await open('build');
    await within(conversation).findByTestId('post-question');
    expect(conversation.querySelector('.cv-rx, .cv-acts')).toBeNull();
  });

  it('a message whose page carries no `reactions` (a question, an older Host): no chips, no action', async () => {
    const host = fixtureHost({ reactions: fixtureReactions() });
    // An older Host: the same pages without the field.
    const older = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await host.fn(input, init);
      if (!String(input).includes('/history') && !String(input).includes('/threads/')) return response;
      const page = await response.json() as { items: Array<Record<string, unknown>>; root?: Record<string, unknown> };
      const strip = ({ reactions: _reactions, ...message }: Record<string, unknown>) => message;
      return new Response(JSON.stringify({ ...page, items: page.items.map(strip), ...(page.root ? { root: strip(page.root) } : {}) }),
        { status: response.status, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    mockFetch(older);
    const store = new ConversationStore(httpConversations());
    store.start();
    await act(async () => { await store.loadDirectory(); });
    render(
      <LocaleProvider>
        <HostConversationTab runtime={createRuntime(store, null)} channelId="inbox-dm" bots={[]} agentOf={() => null} onOpenWorker={() => {}} />
      </LocaleProvider>,
    );
    const conversation = await screen.findByTestId('conversation-inbox-dm');
    await within(conversation).findByTestId('post-update');
    expect(conversation.querySelector('.cv-rx, .cv-acts')).toBeNull();
  });
});

describe('the reaction model', () => {
  it('groups by emoji in first-reacted order, marks the owner’s, names who reacted', () => {
    const chips = reactionChipViews([
      { emoji: '👍', actorId: 'inbox' }, { emoji: '✅', actorId: 'owner' }, { emoji: '👍', actorId: 'owner' },
    ], 'owner', id => (id === 'owner' ? 'You' : 'Inbox'));
    expect(chips).toEqual([
      { emoji: '👍', count: 2, mine: true, names: ['Inbox', 'You'] },
      { emoji: '✅', count: 1, mine: true, names: ['You'] },
    ]);
  });

  it('a toggle adds or removes only the owner’s', () => {
    const bot = { emoji: '👍' as const, actorId: 'inbox' };
    expect(toggled([bot], 'owner', '👍')).toEqual({ on: true, next: [bot, { emoji: '👍', actorId: 'owner' }] });
    expect(toggled([bot, { emoji: '👍', actorId: 'owner' }], 'owner', '👍')).toEqual({ on: false, next: [bot] });
  });

  it('the picker offers only emoji the Host accepts', async () => {
    const { reactionEmojiSchema } = await import('@gian/shared/bot-channel');
    for (const emoji of PICKER_EMOJI) expect(reactionEmojiSchema.safeParse(emoji).success).toBe(true);
    expect(reactionEmojiSchema.safeParse('👎').success).toBe(true);
    expect(reactionEmojiSchema.safeParse('🤡').success).toBe(false);
  });

  it('normalizes thumbsdown, -1, and 👎 consistently with no duplicate chips', () => {
    for (const raw of ['👎', '👎\ufe0f', '-1', ':-1:', '-1::skin-tone-2', 'thumbsdown', ':thumbsdown:', 'thumbs_down', 'THUMBSDOWN']) {
      expect(normalizeReactionEmoji(raw)).toBe('👎');
    }
    for (const raw of ['👍', '👍\ufe0f', '+1', ':+1:', '+1::skin-tone-3', 'thumbsup', ':thumbsup:', 'thumbs_up']) {
      expect(normalizeReactionEmoji(raw)).toBe('👍');
    }
    const chips = reactionChipViews([
      { emoji: '-1', actorId: 'inbox' },
      { emoji: 'thumbsdown', actorId: 'owner' },
      { emoji: '👎', actorId: 'owner' },
      { emoji: ':-1:', actorId: 'inbox' },
    ], 'owner', id => (id === 'owner' ? 'You' : 'Inbox'));
    expect(chips).toEqual([
      { emoji: '👎', count: 2, mine: true, names: ['Inbox', 'You'] },
    ]);
    const page = normalizePageReactions({
      items: [{
        id: 'msg-1',
        reactions: [
          { emoji: '-1', actorId: 'owner' },
          { emoji: 'thumbsdown', actorId: 'owner' },
          { emoji: '👎', actorId: 'inbox' },
        ],
      }],
    }) as { items: Array<{ reactions: Array<{ emoji: string; actorId: string }> }> };
    expect(page.items[0]!.reactions).toEqual([
      { emoji: '👎', actorId: 'owner' },
      { emoji: '👎', actorId: 'inbox' },
    ]);
  });

  it('adds and removes 👎 from the picker and renders -1/thumbsdown pages as a single 👎 chip', async () => {
    const { host, conversation, user } = await open('inbox-dm');
    await user.click(await within(conversation).findByTestId('react-update'));
    const picker = within(conversation).getByTestId('reaction-picker-update');
    const thumbsDownPick = within(picker).getByTestId('pick-update-👎');
    expect(thumbsDownPick).toHaveAttribute('aria-label', 'React with 👎');
    await user.click(thumbsDownPick);
    const chip = await within(conversation).findByTestId('chip-update-👎');
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(chip).toHaveTextContent('👎1');
    expect(chip.querySelector('.cv-tip')).toHaveTextContent('You reacted with 👎');
    await waitFor(() => expect(reactionWrites(host)).toEqual(['PUT /api/pa/bots/inbox/entries/update/reactions/👎']));
    await user.click(chip);
    await waitFor(() => expect(within(conversation).queryByTestId('chip-update-👎')).toBeNull());
    await waitFor(() => expect(reactionWrites(host)).toEqual([
      'PUT /api/pa/bots/inbox/entries/update/reactions/👎',
      'DELETE /api/pa/bots/inbox/entries/update/reactions/👎',
    ]));
  });
});

describe('the picker closes on a click outside', () => {
  it('closes without reacting', async () => {
    const { host, conversation, user } = await open('inbox-dm');
    await user.click(await within(conversation).findByTestId('react-update'));
    expect(within(conversation).getByTestId('reaction-picker-update')).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(within(conversation).queryByTestId('reaction-picker-update')).toBeNull());
    expect(reactionWrites(host)).toEqual([]);
  });
});
