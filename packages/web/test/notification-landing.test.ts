// R-UI4 audit: until the Host names the entry (`channel_entry`), a bot's DM
// notification carries only the bot's session and turn (host/src/session/
// attention.ts publishConversationMessages). Its subject is the DM's newest
// unread bot message — a bot's answer to the owner's post is a reply in that
// post's thread, not a top-level post — and an approval or question lands
// at the DM's waiting decision.
import { describe, expect, it, vi } from 'vitest';
import { landBotNotification, latestBotEntry } from '../src/conversations/notification-target.js';

const bot = { kind: 'bot', id: 'inbox', name: 'Inbox' };
const owner = { kind: 'owner', id: 'me', name: 'You' };
const post = (id: string, seq: number, createdAt: number, author: object, reply?: { id: string; at: number; author: object; unread: boolean }) => ({
  kind: 'post', id, seq, createdAt, author, text: id,
  summary: { replyCount: reply ? 1 : 0, latestReply: reply ? { id: reply.id, at: reply.at, author: reply.author } : null, hasUnreadReplies: reply?.unread ?? false },
});
const page = (readThrough: number, items: unknown[]) => ({ channelId: 'inbox-dm', epoch: 'dm-epoch', readThrough, items }) as never;

describe('the newest bot message in a DM', () => {
  it('a bot’s answer to the owner’s post: that post’s thread, at the answer', () => {
    expect(latestBotEntry(page(1, [post('ask', 1, 100, owner, { id: 'answer', at: 200, author: bot, unread: true })])))
      .toEqual({ type: 'channel_entry', channel_id: 'inbox-dm', epoch: 'dm-epoch', root_id: 'ask', entry_id: 'answer' });
  });

  it('a bot’s top-level post (a reminder, a connector): the post itself', () => {
    expect(latestBotEntry(page(1, [post('ask', 1, 100, owner, { id: 'answer', at: 200, author: bot, unread: false }), post('reminder', 2, 300, bot)])))
      .toMatchObject({ root_id: null, entry_id: 'reminder' });
  });

  it('the newest unread one before a newer one already read', () => {
    expect(latestBotEntry(page(2, [post('old', 1, 100, owner, { id: 'unread-reply', at: 150, author: bot, unread: true }), post('read', 2, 300, bot)])))
      .toMatchObject({ root_id: 'old', entry_id: 'unread-reply' });
  });

  it('everything read: the newest; no bot message: none', () => {
    expect(latestBotEntry(page(9, [post('a', 1, 100, bot), post('b', 2, 50, owner, { id: 'r', at: 400, author: bot, unread: false })])))
      .toMatchObject({ root_id: 'b', entry_id: 'r' });
    expect(latestBotEntry(page(0, [post('mine', 1, 100, owner)]))).toBeNull();
  });
});

describe('where a bot-session notification lands in its DM', () => {
  const nowhere = () => { throw new Error('not to the bot'); };
  const runtime = (tasks: unknown[], items: unknown[]) => {
    const history = page(0, items);
    return {
      requestPane: vi.fn(), requestEntry: vi.fn(),
      store: {
        loadTasks: vi.fn(async () => tasks), loadHistory: vi.fn(async () => history),
        channel: () => ({ tasks, history }), entry: () => ({ epoch: 'dm-epoch', members: [{ kind: 'owner', id: 'owner' }, { kind: 'bot', id: 'inbox' }] }), subscribe: () => () => {},
      },
    };
  };
  const waiting = { taskId: 't', decision: { occurrenceId: 'o' }, ownerDecision: { target: { kind: 'channel_entry', channelId: 'inbox-dm', epoch: 'dm-epoch', rootId: 'job', entryId: 'card' } }, origin: null };

  it('an approval or a question: the waiting decision’s thread, at its card', async () => {
    const r = runtime([waiting], [post('x', 1, 1, bot)]);
    await landBotNotification(r as never, 'inbox-dm', 'approval', nowhere);
    expect(r.requestPane).toHaveBeenCalledWith('inbox-dm', { kind: 'thread', rootId: 'job', focusEntryId: 'card' });
    expect(r.requestEntry).not.toHaveBeenCalled();
  });

  it('an approval or a question no message holds: the DM goes on to where its buttons are, not to the newest message', async () => {
    for (const kind of ['approval', 'question'] as const) {
      const r = runtime([], [post('x', 1, 1, bot)]);
      // The Go Host's task list does not fit: the read fails.
      r.store.loadTasks.mockRejectedValueOnce(new Error('The task list does not fit'));
      const toCard = vi.fn();
      await landBotNotification(r as never, 'inbox-dm', kind, toCard);
      expect(toCard.mock.calls).toEqual([['inbox']]);
      expect(r.requestPane).not.toHaveBeenCalled();
      expect(r.requestEntry).not.toHaveBeenCalled();
    }
  });

  it('a message or a finished turn: the newest bot message', async () => {
    const r = runtime([waiting], [post('ask', 1, 1, owner, { id: 'answer', at: 2, author: bot, unread: true })]);
    await landBotNotification(r as never, 'inbox-dm', 'turn-completed', nowhere);
    expect(r.requestPane).toHaveBeenCalledWith('inbox-dm', { kind: 'thread', rootId: 'ask', focusEntryId: 'answer' });
    const top = runtime([], [post('note', 1, 1, bot)]);
    await landBotNotification(top as never, 'inbox-dm', 'error', nowhere);
    expect(top.requestEntry).toHaveBeenCalledWith('inbox-dm', 'note');
  });

  it('the conversation tab’s own read superseding this one: waits for the page, then lands', async () => {
    const history = page(0, [post('ask', 1, 1, owner, { id: 'answer', at: 2, author: bot, unread: true })]);
    let shown: unknown = null;
    const listeners = new Set<() => void>();
    const r = {
      requestPane: vi.fn(), requestEntry: vi.fn(),
      store: {
        // Superseded (the store keeps only the newest read): null.
        loadTasks: vi.fn(async () => []), loadHistory: vi.fn(async () => null),
        channel: () => ({ tasks: [], history: shown }), entry: () => ({ epoch: 'dm-epoch', members: [{ kind: 'owner', id: 'owner' }, { kind: 'bot', id: 'inbox' }] }),
        subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      },
    };
    const landing = landBotNotification(r as never, 'inbox-dm', 'turn-completed', nowhere);
    await Promise.resolve();
    expect(r.requestPane).not.toHaveBeenCalled();
    // The tab's read arrives.
    shown = history;
    for (const listener of [...listeners]) listener();
    await landing;
    expect(r.requestPane).toHaveBeenCalledWith('inbox-dm', { kind: 'thread', rootId: 'ask', focusEntryId: 'answer' });
  });
});
