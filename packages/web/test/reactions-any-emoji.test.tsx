// v0.8.5, #190: a Host that takes any emoji as a reaction gets the whole
// picker, with the thirteen on top. An older Host keeps the thirteen (the
// tests for that are in conversation-reactions.test.tsx). Every page reads any
// emoji, whoever gave it; a skin tone makes no second reaction of the same.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { reactionSchema } from '@gian/shared/bot-channel';
import { loadHostCapabilities } from '../src/api.js';
import { forgetEmojiPrefs, loadEmoji, setEmojiTone, usedEmoji } from '../src/components/composer/emoji.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { httpConversations } from '../src/conversations/conversations-http.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { PICKER_EMOJI, reactionChipViews, toggled } from '../src/conversations/reactions.js';
import { fixtureHost, fixtureReactions } from './fixtures/conversation-host.js';
import { mockFetch } from './setup.js';

beforeAll(async () => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
  await loadEmoji();
});
beforeEach(() => { localStorage.clear(); forgetEmojiPrefs(); });
afterEach(async () => {
  clearScopeMemory();
  mockFetch((async () => Response.json({ version: 1, features: {} })) as typeof fetch);
  await loadHostCapabilities();
});

async function open(any = true, reactions = fixtureReactions()) {
  const host = fixtureHost({ reactions });
  mockFetch((async (input: RequestInfo | URL, init?: RequestInit) => (String(input).startsWith('/api/capabilities')
    ? Response.json({ version: 1, features: any ? { agentSwitch: true } : {} }) : host.fn(input, init))) as typeof fetch);
  await loadHostCapabilities();
  const store = new ConversationStore(httpConversations());
  store.start();
  await act(async () => { await store.loadDirectory(); });
  render(
    <LocaleProvider>
      <HostConversationTab runtime={createRuntime(store, null)} channelId="inbox-dm" bots={[]} agentOf={() => null} onOpenWorker={() => {}} />
    </LocaleProvider>,
  );
  const conversation = await screen.findByTestId('conversation-inbox-dm');
  await within(conversation).findByTestId('reactions-update');
  const user = userEvent.setup();
  const openPicker = async () => {
    await user.click(within(conversation).getByTestId('reactions-add-update'));
    return screen.findByTestId('reaction-picker-update');
  };
  const writes = () => host.calls.filter(call => call.method !== 'GET' && call.url.includes('/reactions/')).map(call => `${call.method} ${decodeURIComponent(call.url.split('/reactions/')[1]!)}`);
  return { host, conversation, user, openPicker, writes };
}
const group = (picker: HTMLElement, name: string) => within(picker).getByRole('group', { name });

describe('a Host that takes any emoji', () => {
  it('offers the thirteen first, then every other, and gives one of those', async () => {
    const { conversation, user, openPicker, writes } = await open();
    const picker = await openPicker();
    expect(within(group(picker, 'Quick reactions')).getAllByRole('option').map(option => option.dataset.emoji)).toEqual([...PICKER_EMOJI]);
    expect(within(picker).getAllByRole('group')[0]).toHaveAccessibleName('Quick reactions');
    expect(within(group(picker, 'Quick reactions')).getByRole('option', { name: 'thumbs up' })).toHaveAttribute('aria-selected', 'true');
    await user.type(within(picker).getByRole('combobox'), 'clown face');
    await user.keyboard('{Enter}');
    expect(await within(conversation).findByTestId('chip-update-🤡')).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(writes()).toEqual(['PUT 🤡']));
    expect(usedEmoji()[0]).toBe('🤡');
  });

  it('gives it in your skin tone, and takes back the one you gave, whatever the tone is now', async () => {
    const { host, conversation, user, openPicker, writes } = await open();
    act(() => setEmojiTone(3));
    let picker = await openPicker();
    await user.type(within(picker).getByRole('combobox'), 'waving hand');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(host.reactions!.update).toContainEqual({ emoji: '👋🏽', actorId: 'owner' }));
    act(() => setEmojiTone(0));
    picker = await openPicker();
    await user.type(within(picker).getByRole('combobox'), 'waving hand');
    expect(within(picker).getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(writes()).toEqual(['PUT 👋🏽', 'DELETE 👋🏽']));
    expect(within(conversation).queryByTestId('chip-update-👋🏽')).toBeNull();
  });
});

describe('an older Host', () => {
  it('is offered only what it takes', async () => {
    const { openPicker, user } = await open(false);
    const picker = await openPicker();
    expect(within(picker).queryByRole('group', { name: 'Quick reactions' })).toBeNull();
    expect(within(picker).getAllByRole('option').map(option => option.dataset.emoji)).toEqual([...PICKER_EMOJI]);
    await user.type(within(picker).getByRole('combobox'), 'clown');
    expect(within(picker).queryAllByRole('option')).toHaveLength(0);
  });

  it('still shows the messages where somebody gave another emoji', async () => {
    const { conversation } = await open(false, { ...fixtureReactions(), update: [{ emoji: '🦊', actorId: 'inbox' }] });
    expect(within(conversation).getByTestId('chip-update-🦊')).toHaveTextContent('🦊1');
  });
});

describe('what a reaction is', () => {
  it('one emoji of any kind, never words', () => {
    for (const emoji of ['🤡', '👋🏽', '1️⃣', '🇨🇭', '👩‍❤️‍💋‍👨', '❤️', '☕']) expect(reactionSchema.safeParse({ emoji, actorId: 'inbox' }).success).toBe(true);
    for (const emoji of ['', 'ok', 'fire 🔥', '<b>', '🔥'.repeat(37)]) expect(reactionSchema.safeParse({ emoji, actorId: 'inbox' }).success).toBe(false);
  });

  it('the same one in two skin tones is one chip, and one person counts once', () => {
    expect(reactionChipViews([
      { emoji: '👋', actorId: 'inbox' }, { emoji: '👋🏽', actorId: 'owner' }, { emoji: '👋🏿', actorId: 'owner' }, { emoji: '☕️', actorId: 'inbox' }, { emoji: '☕', actorId: 'owner' },
    ], 'owner', id => id)).toEqual([
      { emoji: '👋', count: 2, mine: true, names: ['inbox', 'owner'] },
      { emoji: '☕️', count: 2, mine: true, names: ['inbox', 'owner'] },
    ]);
    expect(toggled([{ emoji: '👋🏽', actorId: 'owner' }], 'owner', '👋')).toEqual({ on: false, emoji: '👋🏽', next: [] });
  });
});
