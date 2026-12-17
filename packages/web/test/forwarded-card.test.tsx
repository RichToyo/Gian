// Merged forwards in the live IM timeline (M4.1, batch 11): placed where they
// happened (never pinned under newer messages), inside the normal row column,
// with resolved authors, a single-source header, real Markdown, no bare
// "Forwarded" line, and long forwards collapsed by default.
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type ImSurface } from '../src/conversations/ConversationView.js';
import { fixtureConversations, fixtureRooms } from '../src/conversations/fixture-conversations.js';
import { LocalImExtrasContext } from '../src/conversations/local-im-extras.js';
import type { ForwardCard, ForwardedMessage } from '../src/conversations/local-im-extras.js';
import { createMockLocalImExtras } from '../src/conversations/local-im-extras-mock.js';
import { hostImExtras } from '../src/conversations/host-im-extras.js';
import { forwardNote, forwardSourceTitle } from '../src/conversations/ForwardedCard.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';

beforeAll(() => { Element.prototype.scrollIntoView ??= function scrollIntoView() {}; });
beforeEach(() => localStorage.clear());
afterEach(() => { clearScopeMemory(); vi.unstubAllGlobals(); });

const OPERATOR_ID = '152271ec-fa1e-416e-849f-645e005dbca1';
const RAW_BOT = `bot_${OPERATOR_ID}`;
const at = (hh: number, mm: number) => new Date(2026, 11, 17, hh, mm).getTime();
const owner = { kind: 'owner' as const, id: 'owner', name: 'Owner' };
const surface: ImSurface = { profileOf: () => null, forwardTargets: () => [] };

function card(over: Partial<ForwardCard> & { id: string }): ForwardCard {
  return {
    at: at(16, 42), target: { channelId: 'inbox-dm', rootId: null }, note: 'Forwarded', mentionedBotIds: [],
    source: { channelId: 'operator-dm', title: 'Work Gian Operator', kind: 'dm' },
    messages: [{ entryId: 'src-1', author: { kind: 'bot', id: RAW_BOT, name: RAW_BOT }, at: at(16, 36), text: 'Short reply.' }],
    ...over,
  };
}

/** The Inbox DM with the forward's own message (16:42) and a newer one (16:53). */
async function dm(cards: ForwardCard[], { persisted = true, body = 'Forwarded' } = {}) {
  const scenes = fixtureRooms();
  const room = scenes[1]! as unknown as { history: { items: Array<Record<string, unknown>> } };
  const base = room.history.items[0]!;
  const post = (id: string, seq: number, createdAt: number, text: string) => ({
    ...structuredClone(base), id, seq, createdAt, author: owner, text,
    summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
  });
  room.history.items = [
    ...room.history.items,
    ...(persisted ? [post('fwd-1', 2, at(16, 42), body)] : []),
    post('later-1', 3, at(16, 53), 'A newer message'),
  ];
  const store = new ConversationStore(fixtureConversations(scenes));
  await act(async () => { await store.loadDirectory(); });
  const bots = new Map([['inbox', { id: 'inbox', name: 'Inbox' }], [OPERATOR_ID, { id: OPERATOR_ID, name: 'Work Gian Operator' }]]);
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={createMockLocalImExtras({ forwards: cards })}>
        <ConversationView store={store} channelId="inbox-dm" bots={bots} pane={null} onPane={() => undefined} onOpenWorker={() => undefined} im={surface} />
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  const root = await screen.findByTestId('conversation-inbox-dm');
  await within(root).findByTestId('post-later-1');
  return { root, user: userEvent.setup() };
}

const precedes = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('Forwarded card in the timeline', () => {
  it('renders in the carrying message row at its own time, above newer messages, once', async () => {
    const { root } = await dm([card({ id: 'fwd-1' })]);
    const cardEl = await within(root).findByTestId('forwarded-card-fwd-1');
    const row = within(root).getByTestId('post-fwd-1');
    const timeline = within(root).getByTestId('timeline');
    expect(row).toContainElement(cardEl);
    expect(timeline).toContainElement(row);
    expect(precedes(row, within(root).getByTestId('post-later-1'))).toBe(true);
    // Deduplicated: no second, standalone row for the same forward.
    expect(within(root).queryByTestId('forwarded-fwd-1')).toBeNull();
    expect(within(root).getAllByTestId(/^forwarded-card-/)).toHaveLength(1);
    // The bare "Forwarded" body is not shown as a text line.
    expect(row.querySelector('.cv-bd')).toBeNull();
    expect(row.querySelector('.cv-hd')).toHaveTextContent('You');
  });

  it('merges a forward the history does not hold yet by time, inside the timeline column', async () => {
    const { root } = await dm([card({ id: 'fresh', note: 'Please look' })], { persisted: false });
    const row = await within(root).findByTestId('forwarded-fresh');
    expect(within(root).getByTestId('timeline')).toContainElement(row);
    expect(row).toHaveClass('cv-msg');
    expect(precedes(row, within(root).getByTestId('post-later-1'))).toBe(true);
    expect(within(row).getByTestId('forwarded-note-fresh')).toHaveTextContent('Please look');
  });

  it('shows the typed note above the card through Markdown', async () => {
    const { root } = await dm([card({ id: 'fwd-1', note: 'FYI **team**' })], { body: 'FYI **team**' });
    const cardEl = await within(root).findByTestId('forwarded-card-fwd-1');
    const note = within(root).getByTestId('post-fwd-1').querySelector('.cv-bd')!;
    expect(note).toHaveTextContent('FYI team');
    expect(note.querySelector('strong')).toHaveTextContent('team');
    expect(precedes(note, cardEl)).toBe(true);
    expect(cardEl).not.toHaveTextContent('FYI');
  });

  it('resolves a raw bot_<uuid> sender to the bot display name', async () => {
    const { root } = await dm([card({ id: 'fwd-1' })]);
    const cardEl = await within(root).findByTestId('forwarded-card-fwd-1');
    expect(within(cardEl).getByTestId('forwarded-item-src-1')).toHaveTextContent('Work Gian Operator');
    expect(cardEl).not.toHaveTextContent(OPERATOR_ID);
  });

  it('never shows a raw ID for an unknown sender', async () => {
    const unknown = 'bot_0f0f0f0f-1111-2222-3333-444444444444';
    const { root } = await dm([card({ id: 'fwd-1', messages: [{ entryId: 'u', author: { kind: 'bot', id: unknown, name: unknown }, at: at(16, 30), text: 'Hi' }] })]);
    const cardEl = await within(root).findByTestId('forwarded-card-fwd-1');
    expect(cardEl).not.toHaveTextContent(unknown);
    expect(within(cardEl).getByTestId('forwarded-item-u')).toHaveTextContent('A bot');
  });

  it('names a DM source without any hash, and a channel with exactly one hash icon', async () => {
    const { root } = await dm([
      card({ id: 'fwd-1', source: { channelId: 'operator-dm', title: '#Work Gian Operator', kind: 'dm' } }),
    ]);
    const hd = await within(root).findByTestId('forwarded-source-fwd-1');
    // A "#"-titled source is a channel by the Host's convention; the text never carries the "#".
    expect(hd).not.toHaveTextContent('#');
    expect(hd).toHaveTextContent('Forwarded fromWork Gian Operator· 1 message');
  });

  it('shows a DM source with a DM icon and no hash', async () => {
    const { root } = await dm([card({ id: 'fwd-1' })]);
    const hd = await within(root).findByTestId('forwarded-source-fwd-1');
    expect(hd).toHaveAttribute('data-source-kind', 'dm');
    expect(hd).not.toHaveTextContent('#');
    expect(within(hd).queryByTestId('forwarded-source-hash')).toBeNull();
  });

  it('shows a channel source with a single hash icon', async () => {
    const { root } = await dm([card({ id: 'fwd-1', source: { channelId: 'build', title: '##build', kind: 'group' } })]);
    const hd = await within(root).findByTestId('forwarded-source-fwd-1');
    expect(hd).toHaveAttribute('data-source-kind', 'group');
    expect(within(hd).getAllByTestId('forwarded-source-hash')).toHaveLength(1);
    expect(hd).not.toHaveTextContent('#');
    expect(hd).toHaveTextContent('build');
  });

  it('renders forwarded bodies with the shared Markdown renderer, keeping structure', async () => {
    const text = '**GianDev Developer**\n\n### Root cause\n\nFirst line.\n\n- one\n- two\n\n```ts\nconst a = 1;\n```';
    const { root } = await dm([card({ id: 'fwd-1', messages: [{ entryId: 'md', author: owner, at: at(16, 36), text }] })]);
    const item = await within(root).findByTestId('forwarded-item-md');
    expect(item.querySelector('strong')).toHaveTextContent('GianDev Developer');
    expect(item.querySelector('h3')).toHaveTextContent('Root cause');
    expect(item.querySelectorAll('li')).toHaveLength(2);
    expect(item.querySelector('pre')).toHaveTextContent('const a = 1;');
    expect(item).not.toHaveTextContent('**');
    expect(item).toHaveTextContent('You');
  });

  it('collapses a long forward by default and toggles Show all / Show less', async () => {
    const messages: ForwardedMessage[] = [1, 2, 3].map(n => ({ entryId: `m${n}`, author: owner, at: at(16, 30 + n), text: `Message ${n}` }));
    const { root, user } = await dm([card({ id: 'fwd-1', messages })]);
    const cardEl = await within(root).findByTestId('forwarded-card-fwd-1');
    const toggle = within(cardEl).getByTestId('forwarded-more-fwd-1');
    expect(cardEl).toHaveAttribute('data-collapsed', 'true');
    expect(toggle).toHaveTextContent('Show all 3 messages');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(cardEl).not.toHaveAttribute('data-collapsed');
    expect(toggle).toHaveTextContent('Show less');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(toggle);
    expect(cardEl).toHaveAttribute('data-collapsed', 'true');
  });

  it('collapses one very long message with Show more, and leaves a short one alone', async () => {
    const { root } = await dm([
      card({ id: 'fwd-1', messages: [{ entryId: 'long', author: owner, at: at(16, 36), text: 'word '.repeat(120) }] }),
    ]);
    const cardEl = await within(root).findByTestId('forwarded-card-fwd-1');
    expect(within(cardEl).getByTestId('forwarded-more-fwd-1')).toHaveTextContent('Show more');
  });

  it('shows a short single forward fully, with no toggle', async () => {
    const { root } = await dm([card({ id: 'fwd-1' })]);
    const cardEl = await within(root).findByTestId('forwarded-card-fwd-1');
    expect(cardEl).not.toHaveAttribute('data-collapsed');
    expect(within(cardEl).queryByTestId('forwarded-more-fwd-1')).toBeNull();
  });
});

describe('Forward helpers', () => {
  it('drops a bare or company-transcript "Forwarded" body, keeping a real note', () => {
    expect(forwardNote('Forwarded')).toBe('');
    expect(forwardNote('  forwarded \n')).toBe('');
    expect(forwardNote('')).toBe('');
    expect(forwardNote('Forwarded\n\n--- Forwarded from #build ---\n[t] bot_x: hi')).toBe('');
    expect(forwardNote('Please read\n\n--- Forwarded from #build ---\n[t] bot_x: hi')).toBe('Please read');
    expect(forwardNote('Forwarded this one for you')).toBe('Forwarded this one for you');
  });

  it('strips every leading hash from a source title', () => {
    expect(forwardSourceTitle('# #Work Gian Operator')).toBe('Work Gian Operator');
    expect(forwardSourceTitle('#build')).toBe('build');
  });

  it('reads Host forwards with the DM / channel kind and source members', async () => {
    const created = '2026-12-17T08:42:00.000Z';
    const msg = (id: string, title: string) => ({
      id, conversation_id: 'c2', sender_member_id: 'mem_local_owner', root_id: null, body: 'Forwarded', mentions: [], reply_count: 0,
      last_reply_at: null, created_at: created,
      forward: { source_conversation_id: 'src', source_title: title, messages: [{ sender_member_id: RAW_BOT, body: 'x', created_at: created }] },
    });
    const fetchMock = vi.fn((url: string) => {
      const body = url.endsWith('/conversations/c2/messages') ? { messages: [msg('a', 'Work Gian Operator'), msg('b', '#build')] }
        : url.endsWith('/conversations/src') ? { members: [{ id: RAW_BOT, kind: 'bot', status: 'active', handle: 'op', display_name: 'Work Gian Operator', host_label: null, is_local: true }] }
        : { members: [] };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const cards = await hostImExtras.forwards('c2');
    expect(cards.map(item => item.source)).toEqual([
      { channelId: 'src', title: 'Work Gian Operator', kind: 'dm' },
      { channelId: 'src', title: 'build', kind: 'group' },
    ]);
    expect(cards[0]!.messages[0]!.author).toEqual({ kind: 'bot', id: RAW_BOT, name: 'Work Gian Operator' });
  });
});
