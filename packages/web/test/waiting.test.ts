// v0.8.5: one number says how much waits for the owner in a conversation. The
// Bots list, the sidebar of IM, the head, the pill and the tab "Tasks" show it.
import { describe, expect, it } from 'vitest';
import type { Session } from '@gian/shared';
import type { BotView } from '../src/bots/bots-client.js';
import { buildSidebar } from '../src/conversations/sidebar-model.js';
import { buildImSidebar, localPresence } from '../src/conversations/im-sidebar-model.js';
import { botsWaiting, botWaiting, conversationWaiting } from '../src/conversations/waiting.js';
import { askedIn, nextQuestion, openQuestions, questionPlace } from '../src/conversations/questions.js';
import type { ConversationDirectoryEntry, TaskProjection } from '../src/conversations/shared-types.js';

const bot = (extra: Partial<BotView> = {}): BotView => ({ id: 'inbox', name: 'Inbox', sessionId: 'inbox-session', pausedAt: null, deletedAt: null,
  activity: 'idle', activeWorkers: 0, openAsks: 0, openWorkItems: 0, unseenMessages: 0, ...extra } as unknown as BotView);
const chat = (extra: Partial<Session> = {}): Session => ({ id: 'inbox-session', name: 'Inbox', status: 'idle', archived: 0, type: 'chat', unread: 0,
  workspace_id: null, updated_at: '2026-12-08T09:00:00.000Z', created_at: '2026-12-08T08:00:00.000Z', ...extra } as unknown as Session);
const dm = (extra: Partial<ConversationDirectoryEntry> = {}): ConversationDirectoryEntry => ({ channelId: 'inbox-dm', epoch: 'e', kind: 'dm', title: 'Inbox',
  members: [{ kind: 'owner', id: 'me', name: 'You' }, { kind: 'bot', id: 'inbox', name: 'Inbox' }], unread: 0, needsYou: 0, busy: false, ...extra } as unknown as ConversationDirectoryEntry);

describe('what a bot has waiting', () => {
  it.each([
    ['nothing', bot(), null, 0],
    ['two questions', bot({ openAsks: 2, activity: 'needs_you' }), null, 2],
    ['it says so without a number', bot({ activity: 'needs_you' }), null, 1],
    ['an approval in its own session', bot(), chat({ status: 'pending' }), 1],
    ['a question and an approval of the same turn', bot({ openAsks: 1 }), chat({ status: 'pending' }), 1],
    ['paused, its questions wait too', bot({ openAsks: 2, pausedAt: 1 }), null, 0],
    ['paused, but its turn waits for an approval', bot({ openAsks: 2, activity: 'paused' }), chat({ status: 'pending' }), 1],
    ['a session the owner is not asked about', bot(), chat({ status: 'pending', quiet_for_owner: true } as never), 0],
  ])('%s', (_name, one, session, n) => {
    expect(botWaiting(one, session)).toBe(n);
    // The Bots list says the same number, in every one of these.
    const row = buildSidebar({ bots: [one], sessions: session ? [session] : [] }).bots[0]!;
    expect(row.needsYou).toBe(n);
    // And so does the row of its DM, on a Host that counts none itself.
    const waits = botsWaiting([one], session ? [session] : []);
    expect(buildImSidebar({ directory: [dm()], bots: [one], waits }).dms[0]!.needsYou).toBe(n);
    // Also before it has a DM.
    expect(buildImSidebar({ directory: [], bots: [one], waits }).dms[0]!.needsYou).toBe(n);
  });

  it('an archived session waits for nobody', () => {
    expect(botsWaiting([bot()], [chat({ status: 'pending', archived: 1 })]).get('inbox')).toBe(0);
  });

  it('in its DM: the larger of the Host’s count and the bot’s, never both added', () => {
    expect(conversationWaiting(dm({ needsYou: 2 }), 1)).toBe(2);
    expect(conversationWaiting(dm(), 3)).toBe(3);
    expect(conversationWaiting(null, 1)).toBe(1);
  });

  it('a bot of another computer waits only as its Host says', () => {
    const remote = dm({ needsYou: 1, members: [{ kind: 'bot', id: 'inbox', name: 'Inbox', remote: { environmentId: 'e', environmentName: 'Mac mini', remoteBotId: 'r', connected: true } }] } as never);
    expect(buildImSidebar({ directory: [remote], bots: [bot({ openAsks: 5 })] }).dms[0]!.needsYou).toBe(1);
  });

  it('the dot beside its name agrees: an approval alone makes it amber too', () => {
    const waits = botsWaiting([bot()], [chat({ status: 'pending' })]);
    expect(buildImSidebar({ directory: [dm()], bots: [bot()], waits }).dms[0]!.presence).toBe('waiting');
    expect(localPresence(bot({ pausedAt: 1 }), null, 1)).toBe('paused');
  });
});

/** A task that waits; its message and its Worker may each know it by an id. */
const task = (id: string, ids: { owner?: string; worker?: string }): TaskProjection => ({
  taskId: id, title: id, origin: { channelId: 'build', epoch: 'e', rootId: `root-${id}`, entryId: `root-${id}` }, workers: [], activity: [],
  decision: ids.worker ? { occurrenceId: ids.worker, sessionId: `session-${id}` } : null,
  ...(ids.owner ? { ownerDecision: { occurrenceId: ids.owner, target: { kind: 'channel_entry', channelId: 'build', epoch: 'e', rootId: `root-${id}`, entryId: ids.owner } } } : {}),
} as unknown as TaskProjection);
const count = (extra: Partial<Parameters<typeof openQuestions>[0]> = {}) => openQuestions({
  needsYou: 0, tasks: [], seen: new Set(), answered: () => false, bot: 0, phases: 0, ...extra });

describe('how many wait in a conversation, and how many the owner does not see', () => {
  const two = [task('a', { owner: 'a1' }), task('b', { owner: 'b1' })];

  it('one answered here, the Host’s count already lower, its tasks not yet: the other one still counts', () => {
    expect(count({ needsYou: 1, tasks: two, answered: id => id === 'a1' })).toEqual({ waiting: 1, hidden: 1 });
  });

  it('one answered here and only the count read again, for good: the same', () => {
    expect(count({ needsYou: 0, tasks: two, answered: id => id === 'a1' })).toEqual({ waiting: 1, hidden: 1 });
  });

  it('one answered here, neither read again yet: one', () => {
    expect(count({ needsYou: 2, tasks: two, answered: id => id === 'a1' })).toEqual({ waiting: 1, hidden: 1 });
  });

  it('both answered: none, though the Host still counts them', () => {
    expect(count({ needsYou: 2, tasks: two, answered: () => true })).toEqual({ waiting: 0, hidden: 0 });
  });

  it('a task with two ids is one question: answered by the one, the other says nothing more', () => {
    const both = task('a', { owner: 'a1', worker: 'a2' });
    expect(count({ needsYou: 2, tasks: [both, task('b', { owner: 'b1' })], answered: id => id === 'a1' })).toEqual({ waiting: 1, hidden: 1 });
    expect(count({ needsYou: 1, tasks: [both], answered: id => id === 'a2' })).toEqual({ waiting: 0, hidden: 0 });
  });

  it('a task with two ids is seen once', () => {
    const both = task('a', { owner: 'a1', worker: 'a2' });
    expect(count({ needsYou: 2, tasks: [both, task('b', { owner: 'b1' })], seen: new Set(['a1', 'a2']) })).toEqual({ waiting: 2, hidden: 1 });
  });

  it('an answered one still on the screen hides no other', () => {
    expect(count({ needsYou: 2, tasks: two, seen: new Set(['a1']), answered: id => id === 'a1' })).toEqual({ waiting: 1, hidden: 1 });
  });

  it('what only the bot has waiting is on its page: said as long as it waits', () => {
    expect(count({ bot: 2 })).toEqual({ waiting: 2, hidden: 2 });
    expect(count({ bot: 2, needsYou: 1, tasks: [task('a', { owner: 'a1' })], seen: new Set(['a1']) })).toEqual({ waiting: 2, hidden: 1 });
  });

  it('the same question in a message and in the bot’s count is one', () => {
    expect(count({ needsYou: 1, bot: 1, tasks: [task('a', { owner: 'a1' })], seen: new Set(['a1']) })).toEqual({ waiting: 1, hidden: 0 });
  });

  it('bots that only say it in a phase count while the Host has nothing else', () => {
    expect(count({ phases: 1 })).toEqual({ waiting: 1, hidden: 1 });
    expect(count({ needsYou: 1, tasks: [task('a', { owner: 'a1' })], answered: () => true, phases: 1 })).toEqual({ waiting: 0, hidden: 0 });
  });
});

describe('the tasks whose question waits in this conversation', () => {
  const from = (channelId: string | null, asked: string | null) => ({ ...task('a', { owner: 'a1' }), origin: channelId ? { channelId, rootId: 'r' } : null,
    ...(asked ? { ownerDecision: { occurrenceId: 'a1', target: { channelId: asked } } } : { ownerDecision: undefined, decision: { occurrenceId: 'a1', sessionId: 'w' } }) } as unknown as TaskProjection);

  it.each([
    ['began here and asks here', 'inbox-dm', 'inbox-dm', true],
    ['began here, its message is elsewhere', 'inbox-dm', 'build', true],
    ['began elsewhere, its message is here', 'build', 'inbox-dm', true],
    ['began elsewhere, asked by its Worker', 'build', null, false],
    ['the bot’s DM lists it, but it is a channel’s', 'build', 'build', false],
    ['from before channels', null, null, true],
    ['from before channels, its message is elsewhere', null, 'build', false],
  ])('%s', (_name, origin, asked, here) => {
    expect(askedIn('inbox-dm', [from(origin, asked)])).toHaveLength(here ? 1 : 0);
  });
});

describe('where the next question is', () => {
  it('not the answered or seen one, by whichever of its ids', () => {
    const tasks = [task('a', { owner: 'a1', worker: 'a2' }), task('b', { owner: 'b1' })];
    expect(questionPlace(tasks, id => id === 'a2')).toMatchObject({ kind: 'message', target: { entryId: 'b1' } });
    expect(questionPlace(tasks, id => id === 'a1')).toMatchObject({ kind: 'message', target: { entryId: 'b1' } });
  });

  it('first in this conversation, then the bot’s cards, and away from it only when nothing waits here', () => {
    const at = (id: string, channelId: string, origin = channelId) => ({ ...task(id, { owner: `${id}1` }), origin: { channelId: origin, rootId: 'r' },
      ownerDecision: { occurrenceId: `${id}1`, target: { kind: 'channel_entry', channelId, epoch: 'e', rootId: 'r', entryId: `${id}1` } } } as unknown as TaskProjection);
    const next = (tasks: TaskProjection[], extra: { seen?: string[]; answered?: string[]; bot?: number } = {}) => {
      const place = nextQuestion({ channelId: 'inbox-dm', tasks, seen: new Set(extra.seen), answered: id => (extra.answered ?? []).includes(id), bot: extra.bot ?? 0 });
      return place?.kind === 'message' ? place.target.entryId : place;
    };
    const tasks = [at('far', 'build'), at('sent', 'build', 'inbox-dm'), at('own', 'inbox-dm')];
    expect(next(tasks, { bot: 1 })).toBe('own1');
    expect(next(tasks, { bot: 1, seen: ['own1'] })).toBeNull();
    expect(next(tasks, { bot: 1, answered: ['own1'] })).toBeNull();
    expect(next(tasks, { seen: ['own1'] })).toBe('own1');
    expect(next(tasks, { answered: ['own1'] })).toBe('sent1');
    expect(next(tasks, { answered: ['own1', 'sent1'] })).toBe('far1');
  });

  it('none of them left: nowhere', () => {
    expect(questionPlace([task('a', { owner: 'a1' }), task('b', {})], () => true)).toBeNull();
    expect(questionPlace([task('b', {})], () => false)).toBeNull();
  });
});
