// v0.8.2 WS-5b: message grouping (im.md §6, owner decision Q14). Consecutive
// messages from one author within 5 minutes form one group: the first row
// carries the avatar and name, the rest are continuation rows. A sender
// change, a day change, the "New" line, a thread-level change or a gap of
// 5 minutes or more starts a new group.
import { describe, expect, it } from 'vitest';
import {
  continuesGroup,
  GROUP_WINDOW_MS,
  threadItems,
  timelineItems,
} from '../src/conversations/thread-model.js';
import type { ConversationActor, ConversationReply, ConversationRoot } from '../src/conversations/shared-types.js';

const OWNER: ConversationActor = { kind: 'owner', id: 'owner', name: 'Owner' };
const REVIEW: ConversationActor = { kind: 'bot', id: 'review', name: 'Review' };
const ALICE: ConversationActor = { kind: 'human', id: 'mem_alice', name: 'Alice' };

// Midday, so a few minutes either way never crosses midnight in any zone.
const DAY = new Date(2026, 5, 10, 12, 0, 0).getTime();
const MIN = 60 * 1000;

let seq = 0;
function post(id: string, author: ConversationActor, createdAt: number): ConversationRoot {
  seq += 1;
  return {
    kind: 'post', id, seq, createdAt, author, text: id, mentionedBotIds: [], attachments: [],
    summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
  } as ConversationRoot;
}
function reply(id: string, author: ConversationActor, createdAt: number, alsoSend = false): ConversationReply {
  seq += 1;
  return {
    kind: 'reply', id, seq, createdAt, author, text: id, mentionedBotIds: [], attachments: [],
    rootId: 'root', alsoSend,
  } as ConversationReply;
}

/** `id` for a row, `id+` for a continuation row, `day` / `new` for separators. */
function shape(items: ReadonlyArray<{ type: string; message?: { id: string }; continued?: boolean }>): string[] {
  return items.map(item => (item.message ? `${item.message.id}${item.continued ? '+' : ''}` : item.type));
}

describe('IM grouping (Q14: same sender within 5 minutes)', () => {
  it('groups one sender within the 5-minute window and breaks at 5 minutes or more', () => {
    expect(GROUP_WINDOW_MS).toBe(5 * 60 * 1000);
    const items = [
      post('a', OWNER, DAY),
      post('b', OWNER, DAY + 1 * MIN),
      post('c', OWNER, DAY + 5 * MIN + 59_999), // 4:59.999 after b: still grouped
      post('d', OWNER, DAY + 10 * MIN + 59_999), // exactly 5:00 after c: a new group
    ];
    expect(shape(timelineItems({ items, readThrough: 99 }))).toEqual(['day', 'a', 'b+', 'c+', 'd']);
  });

  it('breaks the group when the sender changes, also between two humans or a bot and a human', () => {
    const items = [
      post('a', OWNER, DAY),
      post('b', REVIEW, DAY + 10_000),
      post('c', REVIEW, DAY + 20_000),
      post('d', ALICE, DAY + 30_000),
      post('e', OWNER, DAY + 40_000),
      post('f', OWNER, DAY + 50_000),
    ];
    expect(shape(timelineItems({ items, readThrough: 99 }))).toEqual(['day', 'a', 'b', 'c+', 'd', 'e', 'f+']);
  });

  it('treats the same id with a different author kind as another sender', () => {
    const bot: ConversationActor = { kind: 'bot', id: 'owner', name: 'Owner bot' };
    expect(continuesGroup(post('a', OWNER, DAY), post('b', bot, DAY + 1000))).toBe(false);
  });

  it('breaks the group at a day change, even when less than 5 minutes apart', () => {
    const midnight = new Date(2026, 5, 11, 0, 0, 0).getTime();
    const items = [
      post('a', OWNER, midnight - 2 * MIN),
      post('b', OWNER, midnight - 1 * MIN),
      post('c', OWNER, midnight + 1 * MIN),
    ];
    expect(shape(timelineItems({ items, readThrough: 99 }))).toEqual(['day', 'a', 'b+', 'day', 'c']);
  });

  it('breaks the group at the "New" line', () => {
    seq = 0;
    const items = [
      post('a', REVIEW, DAY),
      post('b', REVIEW, DAY + 1 * MIN),
      post('c', REVIEW, DAY + 2 * MIN),
    ];
    // Read through b: the New line sits before c, which then starts a group.
    expect(shape(timelineItems({ items, readThrough: 2 }))).toEqual(['day', 'a', 'b+', 'new', 'c']);
    // Without the New line the three rows stay one group.
    expect(shape(timelineItems({ items, readThrough: 2 }, { newDivider: false }))).toEqual(['day', 'a', 'b+', 'c+']);
  });

  it('never groups across out-of-order or invalid timestamps', () => {
    expect(continuesGroup(post('a', OWNER, DAY + MIN), post('b', OWNER, DAY))).toBe(false);
    expect(continuesGroup(post('a', OWNER, DAY), post('b', OWNER, Number.NaN))).toBe(false);
    expect(continuesGroup(null, post('b', OWNER, DAY))).toBe(false);
  });

  it('starts a group at an also-sent reply in the timeline (its thread context stays with its name)', () => {
    const items = [
      post('a', REVIEW, DAY),
      reply('r', REVIEW, DAY + 10_000, true),
      post('b', REVIEW, DAY + 20_000),
    ];
    // The reply sits at another level than the posts around it, so b also starts a group.
    expect(shape(timelineItems({ items, readThrough: 99 }))).toEqual(['day', 'a', 'r', 'b']);
    expect(continuesGroup(post('a', REVIEW, DAY), reply('r', REVIEW, DAY + 1000))).toBe(false);
  });

  it('groups thread replies by the same rule, with no date chip when the replies share the root\'s day', () => {
    const root = post('root', OWNER, DAY);
    const replies = [
      reply('x', REVIEW, DAY + 30_000),
      reply('y', REVIEW, DAY + 60_000),
      reply('z', OWNER, DAY + 90_000),
      reply('w', OWNER, DAY + 20 * MIN),
    ];
    expect(shape(threadItems({ root, items: replies, readThrough: 99 }))).toEqual(['x', 'y+', 'z', 'w']);
  });

  it('shows a date chip in a thread when a reply lands on a later day than the root', () => {
    const root = post('root', OWNER, DAY);
    const next = new Date(2026, 5, 11, 9, 0, 0).getTime();
    const replies = [reply('x', REVIEW, DAY + 30_000), reply('y', REVIEW, next), reply('z', REVIEW, next + MIN)];
    expect(shape(threadItems({ root, items: replies, readThrough: 99 }))).toEqual(['x', 'day', 'y', 'z+']);
  });
});
