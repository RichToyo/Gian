// Messages as an IM inbox (owner 2026-12-05): the pure reading the list,
// its filters and the activity-bar badge share.
import { describe, expect, it } from 'vitest';
import type { Session } from '@gian/shared';
import {
  buildInbox,
  filterRows,
  formatRemindAt,
  groupTone,
  groupUnread,
  isInLater,
  locateInAll,
  loadMessagesFilter,
  messagesBadge,
  messagesCounts,
  remindPresets,
  saveMessagesFilter,
  sessionPlace,
  forgetMessagesView,
  MESSAGES_FILTER_KEY,
  MESSAGES_VIEW_KEY,
} from '../src/presentation/messages-inbox.js';
import type { BotView } from '../src/bots/bots-client.js';
import { EN } from '../src/i18n/en.js';

const t = (key: string) => EN[key] ?? key;

function session(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id, name: id, workspace_id: 'ws-1', task_id: null, type: 'coding', executor: 'codex', agent_name: 'Codex',
    status: 'done', unread: 0, archived: 0, pinned_at: null, completed_at: null,
    created_at: '2026-11-01T08:00:00.000Z', updated_at: '2026-12-01T08:00:00.000Z',
    ...overrides,
  } as Session;
}

function bot(overrides: Partial<BotView>): BotView {
  return {
    id: 'bot-1', name: 'Lead', instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: Date.UTC(2026, 10, 1),
    workspaceId: 'ws-1', taskId: 'bot-task', sessionId: 'bot-chat', conversationError: null, homeWorkspaceId: null,
    pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
    ...overrides,
  } as BotView;
}

describe('Messages counts and badge', () => {
  it('counts unread Done, Later and Needs you; the badge is Needs you + Unread', () => {
    const sessions = [
      session('unread', { unread: 1 }),
      session('running-unread', { status: 'running', unread: 1 }),
      session('later', { later_at: '2026-12-01T09:00:00.000Z' }),
      session('later-but-running', { status: 'running', later_at: '2026-12-01T09:00:00.000Z' }),
      session('pending', { status: 'pending' }),
      session('failed', { status: 'error' }),
      session('archived-unread', { unread: 1, archived: 1 }),
      session('manager', { type: 'manager', status: 'pending' }),
      session('bot-chat'),
    ];
    const asking = bot({ openAsks: 1 });
    const counts = messagesCounts(sessions, [asking]);
    expect(counts).toEqual({ unread: 1, later: 1, needsYou: 2 });
    expect(messagesBadge(counts)).toBe(3);
    // A paused bot asks nothing.
    expect(messagesCounts(sessions, [bot({ openAsks: 1, pausedAt: 5 })]).needsYou).toBe(1);
  });

  it('counts assigned Workers as ordinary chats while bots are off', () => {
    for (const quiet of [true, false]) {
      const worker = { created_by_actor_kind: 'internal_session' as const, quiet_for_owner: quiet };
      const chats = [
        session('pending-worker', { ...worker, status: 'pending' }),
        session('done-worker', { ...worker, unread: 1 }),
        session('other-child', { created_by_actor_kind: 'internal_session', status: 'pending' }),
      ];
      expect(messagesCounts(chats)).toEqual({ unread: quiet ? 0 : 1, later: 0, needsYou: quiet ? 0 : 1 });
      expect(filterRows('needs', chats).map(chat => chat.id)).toEqual(quiet ? [] : ['pending-worker']);
    }
  });

  it('keeps only Done conversations in Later', () => {
    expect(isInLater({ status: 'done', later_at: 'x' })).toBe(true);
    for (const status of ['running', 'pending', 'error', 'new'] as const) {
      expect(isInLater({ status, later_at: 'x' })).toBe(false);
    }
    expect(isInLater({ status: 'done', later_at: null })).toBe(false);
  });
});

describe('the All list', () => {
  const repos = [{ id: 'ws-1', name: 'gian-app' }, { id: 'ws-2', name: 'pa-repo' }];
  const groups = (model: ReturnType<typeof buildInbox>) =>
    model.chats.map(group => `${group.id}: ${group.entries.map(entry => entry.key).join(' ')}`);

  it('has no Repos | Tasks choice any more: a saved Tasks view is forgotten', () => {
    localStorage.setItem(MESSAGES_VIEW_KEY, 'tasks');
    forgetMessagesView();
    expect(localStorage.getItem(MESSAGES_VIEW_KEY)).toBeNull();
    // The model has one arrangement, whatever was saved.
    localStorage.setItem(MESSAGES_VIEW_KEY, 'tasks');
    const model = buildInbox({ sessions: [session('a')], workspaces: repos });
    expect(groups(model)).toEqual(['repos: repo:ws-1']);
    expect(model).not.toHaveProperty('views');
    expect(model).not.toHaveProperty('taskOf');
    localStorage.removeItem(MESSAGES_VIEW_KEY);
  });

  it('lists pinned chats (latest pin on top), then repos by their newest chat, chats with no repo last', () => {
    const model = buildInbox({
      sessions: [
        session('a', { updated_at: '2026-12-01T08:00:00.000Z' }),
        session('b', { updated_at: '2026-12-03T08:00:00.000Z' }),
        session('c', { workspace_id: 'ws-2', updated_at: '2026-12-02T08:00:00.000Z' }),
        session('loose', { workspace_id: null, updated_at: '2026-12-05T08:00:00.000Z' }),
        session('unknown-repo', { workspace_id: 'ws-gone', updated_at: '2026-12-04T08:00:00.000Z' }),
        session('p1', { updated_at: '2026-10-01T08:00:00.000Z', pinned_at: '2026-11-01T08:00:00.000Z' }),
        session('p2', { updated_at: '2026-10-01T08:00:00.000Z', pinned_at: '2026-11-02T08:00:00.000Z' }),
      ],
      workspaces: repos,
    });
    expect(model.bots.entries).toEqual([]);
    expect(groups(model)).toEqual([
      'pinned: chat:p2 chat:p1',
      'repos: repo:ws-1 repo:ws-2 chat:loose chat:unknown-repo',
    ]);
    const repo = model.chats[1]!.entries[0]!;
    if (repo.kind !== 'repo') throw new Error('expected a repo');
    expect(repo.workspace).toEqual({ id: 'ws-1', name: 'gian-app' });
    // A pinned chat is not repeated under its repo.
    expect(repo.chats.map(chat => chat.id)).toEqual(['b', 'a']);
    expect(repo.activity).toBe('2026-12-03T08:00:00.000Z');
  });

  it("lists a Task's chats under their repos, whatever the Task's state", () => {
    // The model no longer reads Tasks (owner 2026-12-07): a chat of an open,
    // a finished or an archived Task is an ordinary chat of its repo.
    const model = buildInbox({
      sessions: [
        session('t1-a', { type: 'subtask', task_id: 'task-1', updated_at: '2026-12-02T08:00:00.000Z' }),
        session('t1-b', { type: 'subtask', task_id: 'task-1', updated_at: '2026-12-04T08:00:00.000Z' }),
        session('done-a', { type: 'subtask', task_id: 'task-done', workspace_id: 'ws-2', updated_at: '2026-11-04T08:00:00.000Z' }),
        session('done-b', { type: 'subtask', task_id: 'task-done', completed_at: '2026-11-06T08:00:00.000Z', updated_at: '2026-11-05T08:00:00.000Z' }),
        session('archived-task', { type: 'subtask', task_id: 'task-3', updated_at: '2026-12-05T08:00:00.000Z' }),
        session('plain', { updated_at: '2026-12-03T08:00:00.000Z' }),
      ],
      workspaces: repos,
    });
    expect(groups(model)).toEqual(['repos: repo:ws-1 repo:ws-2']);
    const [first, second] = model.chats[0]!.entries;
    if (first?.kind !== 'repo' || second?.kind !== 'repo') throw new Error('expected repos');
    expect(first.chats.map(chat => chat.id)).toEqual(['archived-task', 't1-b', 'plain', 't1-a', 'done-b']);
    expect(second.chats.map(chat => chat.id)).toEqual(['done-a']);
    // Each is found there.
    expect(locateInAll(model, 'done-a')).toEqual({ group: 'repos', key: 'repo:ws-2', index: 1, unfold: 'repo:ws-2' });
    expect(locateInAll(model, 'done-b')).toEqual({ group: 'repos', key: 'repo:ws-1', index: 0, unfold: 'repo:ws-1' });
  });

  it('lists one row per bot: pinned bots first (latest pin on top), then by its conversation', () => {
    const model = buildInbox({
      sessions: [
        session('bot-chat', { type: 'subtask', task_id: 'bot-task', updated_at: '2026-11-02T08:00:00.000Z' }),
        session('pinned-chat', { type: 'subtask', task_id: 'pinned-task', updated_at: '2026-10-02T08:00:00.000Z', pinned_at: '2026-11-01T08:00:00.000Z' }),
        session('later-pin-chat', { updated_at: '2026-10-01T08:00:00.000Z', pinned_at: '2026-11-05T08:00:00.000Z' }),
        session('worker', { type: 'subtask', task_id: 'bot-task', updated_at: '2026-12-05T08:00:00.000Z' }),
      ],
      bots: [
        bot({}),
        bot({ id: 'bot-2', sessionId: null, taskId: null, createdAt: Date.UTC(2026, 11, 6) }),
        bot({ id: 'bot-3', sessionId: 'pinned-chat', taskId: 'pinned-task' }),
        bot({ id: 'bot-4', sessionId: 'later-pin-chat', taskId: null }),
      ],
      workspaces: repos,
    });
    expect(model.bots.entries.map(entry => entry.key)).toEqual(['bot:bot-4', 'bot:bot-3', 'bot:bot-2', 'bot:bot-1']);
    const entry = model.bots.entries[3]!;
    if (entry.kind !== 'bot') throw new Error('expected the bot');
    expect(entry.chat?.id).toBe('bot-chat');
    // A Worker no longer moves its bot: the bot sorts by its conversation.
    expect(entry.activity).toBe('2026-11-02T08:00:00.000Z');
    // A bot's own conversation is in Bots only, never among the chats.
    expect(model.chats.flatMap(group => group.entries).some(item => item.key.endsWith('bot-chat'))).toBe(false);
  });

  it("folds a bot's Workers and earlier chats under it, and lists only the owner's own sessions by repo (0.7.4)", () => {
    const model = buildInbox({
      sessions: [
        session('bot-chat', { type: 'subtask', task_id: 'bot-task', updated_at: '2026-11-02T08:00:00.000Z' }),
        session('worker', { type: 'subtask', task_id: 'bot-task', updated_at: '2026-12-05T08:00:00.000Z' }),
        session('spawned', { created_by_session_id: 'bot-chat', updated_at: '2026-11-03T08:00:00.000Z' }),
        session('old-job', { workspace_id: 'ws-2', updated_at: '2026-10-01T08:00:00.000Z' }),
        session('elsewhere', { type: 'subtask', task_id: 'task-1', created_by_session_id: 'bot-chat', updated_at: '2026-11-04T08:00:00.000Z' }),
        session('plain', { updated_at: '2026-12-04T08:00:00.000Z' }),
      ],
      bots: [bot({}), bot({ id: 'bot-2', sessionId: 'quiet-chat', taskId: 'quiet-task' })],
      botHistory: [{ botId: 'bot-1', sessionId: 'old-job' }],
      workspaces: repos,
    });
    // Under the bot (owner 2026-12-06, as in 0.7.0): its Workers newest
    // first, a Worker in another Task included, then its earlier chats.
    const lead = model.bots.entries.find(entry => entry.key === 'bot:bot-1')!;
    if (lead.kind !== 'bot') throw new Error('expected the bot');
    expect(lead.workers.map(chat => chat.id)).toEqual(['worker', 'elsewhere', 'spawned']);
    expect(lead.history.map(chat => chat.id)).toEqual(['old-job']);
    const quiet = model.bots.entries.find(entry => entry.key === 'bot:bot-2')!;
    if (quiet.kind !== 'bot') throw new Error('expected the bot');
    expect(quiet.workers).toEqual([]);
    expect(quiet.history).toEqual([]);
    // Sessions (SPEC §A): a bot's Workers and earlier chats are not repeated.
    expect(groups(model)).toEqual(['repos: repo:ws-1']);
    const repo = model.chats[0]!.entries[0]!;
    if (repo.kind !== 'repo') throw new Error('expected a repo');
    expect(repo.chats.map(chat => chat.id)).toEqual(['plain']);
    expect(model.botOf.get('old-job')?.id).toBe('bot-1');
    expect(model.botOf.get('worker')?.id).toBe('bot-1');
  });

  it('leads with the pinned chats, most recently pinned first, and never repeats them under a repo', () => {
    const model = buildInbox({
      sessions: [
        session('bot-chat', { type: 'subtask', task_id: 'bot-task', pinned_at: '2026-11-09T08:00:00.000Z' }),
        session('t1-a', { type: 'subtask', task_id: 'task-1' }),
        session('t1-pinned', { type: 'subtask', task_id: 'task-1', pinned_at: '2026-11-02T08:00:00.000Z' }),
        session('done-pinned', { type: 'subtask', task_id: 'task-done', pinned_at: '2026-11-04T08:00:00.000Z' }),
        session('plain-pinned', { pinned_at: '2026-11-01T08:00:00.000Z' }),
      ],
      bots: [bot({})],
      workspaces: repos,
    });
    expect(model.bots.entries.map(entry => `${entry.key} ${entry.pinnedAt}`)).toEqual(['bot:bot-1 2026-11-09T08:00:00.000Z']);
    expect(groups(model)).toEqual([
      'pinned: chat:done-pinned chat:t1-pinned chat:plain-pinned',
      'repos: repo:ws-1',
    ]);
    const repo = model.chats[1]!.entries[0]!;
    if (repo.kind !== 'repo') throw new Error('expected a repo');
    expect(repo.chats.map(chat => chat.id)).toEqual(['t1-a']);
  });

  it('leaves the internal root workspace out of the repos', () => {
    const model = buildInbox({
      sessions: [session('root-chat', { workspace_id: 'ws-root' })],
      workspaces: [{ id: 'ws-root', name: '__gian_root__' }],
    });
    expect(groups(model)).toEqual(['repos: chat:root-chat']);
  });

  it("finds a conversation's group, its row and the fold to open", () => {
    const model = buildInbox({
      sessions: [
        session('bot-chat', { type: 'subtask', task_id: 'bot-task' }),
        session('worker', { type: 'subtask', task_id: 'bot-task' }),
        session('in-task', { type: 'subtask', task_id: 'task-1', updated_at: '2026-12-02T08:00:00.000Z' }),
        session('new', { updated_at: '2026-12-03T08:00:00.000Z' }),
        session('old', { workspace_id: 'ws-2', updated_at: '2026-11-03T08:00:00.000Z' }),
        session('loose', { workspace_id: null }),
        session('pinned', { pinned_at: '2026-11-01T08:00:00.000Z' }),
      ],
      bots: [bot({})],
      workspaces: repos,
    });
    expect(locateInAll(model, 'bot-chat')).toEqual({ group: 'bots', key: 'bot:bot-1', index: 0, unfold: null });
    // A Worker is only under its bot: revealing it unfolds the bot.
    expect(locateInAll(model, 'worker')).toEqual({ group: 'bots', key: 'bot:bot-1', index: 0, unfold: 'bot:bot-1' });
    expect(locateInAll(model, 'in-task')).toEqual({ group: 'repos', key: 'repo:ws-1', index: 0, unfold: 'repo:ws-1' });
    expect(locateInAll(model, 'old')).toEqual({ group: 'repos', key: 'repo:ws-2', index: 1, unfold: 'repo:ws-2' });
    expect(locateInAll(model, 'loose')).toEqual({ group: 'repos', key: 'chat:loose', index: 2, unfold: null });
    expect(locateInAll(model, 'pinned')).toEqual({ group: 'pinned', key: 'chat:pinned', index: 0, unfold: null });
    expect(locateInAll(model, 'nowhere')).toBeNull();
    // A Worker shows under its unfolded bot: no other fold opens for it.
    const openBots = new Set(['bot:bot-1', 'repo:ws-1']);
    expect(locateInAll(model, 'worker', openBots)).toEqual({ group: 'bots', key: 'bot:bot-1', index: 0, unfold: 'bot:bot-1' });
    expect(locateInAll(model, 'in-task', openBots)).toEqual({ group: 'repos', key: 'repo:ws-1', index: 0, unfold: 'repo:ws-1' });
    expect(locateInAll(model, 'bot-chat', openBots)).toEqual({ group: 'bots', key: 'bot:bot-1', index: 0, unfold: null });
  });

  it("finds a bot's earlier chat under its bot, folded or not", () => {
    const model = buildInbox({
      sessions: [
        session('bot-chat', { type: 'subtask', task_id: 'bot-task' }),
        session('old-job', { workspace_id: 'ws-2' }),
      ],
      bots: [bot({})],
      botHistory: [{ botId: 'bot-1', sessionId: 'old-job' }],
      workspaces: repos,
    });
    expect(locateInAll(model, 'old-job', new Set(['bot:bot-1']))).toEqual({ group: 'bots', key: 'bot:bot-1', index: 0, unfold: 'bot:bot-1' });
    expect(locateInAll(model, 'old-job')).toEqual({ group: 'bots', key: 'bot:bot-1', index: 0, unfold: 'bot:bot-1' });
  });

  it("gives a repo its chats' most pressing word, never Idle, and an unread dot", () => {
    const chats = (...states: Array<Partial<Session>>) => states.map((state, index) => session(`c${index}`, state));
    expect(groupTone(chats({ status: 'done' }, { status: 'error' }, { status: 'running' }, { status: 'pending' }), null)).toBe('need');
    expect(groupTone(chats({ status: 'error' }, { status: 'running' }), null)).toBe('work');
    expect(groupTone(chats({ status: 'done', unread: 1 }, { status: 'error' }), null)).toBe('fail');
    expect(groupTone(chats({ status: 'done', unread: 1 }), null)).toBe('done');
    // Done counts only while unread, and not for the chat open now.
    expect(groupTone(chats({ status: 'done', unread: 1 }), 'c0')).toBeNull();
    expect(groupTone(chats({ status: 'done' }, { status: 'idle' as Session['status'] }), null)).toBeNull();
    expect(groupUnread(chats({ status: 'running', unread: 1 }), null)).toBe(true);
    expect(groupUnread(chats({ unread: 1 }), 'c0')).toBe(false);
    expect(groupUnread(chats({}), null)).toBe(false);
  });

  it('says where a chat lives: its bot, else its repo — never a Task', () => {
    const lead = bot({});
    const place = (id: string, overrides: Partial<Session> = {}) => sessionPlace(session(id, overrides), {
      botOf: new Map([['worker', lead], ['bot-chat', lead]]),
      workspaceName: () => 'Gian-Dev',
    });
    expect(place('worker')).toBe('Lead');
    expect(place('bot-chat')).toBe('Gian-Dev');
    expect(place('tasked', { type: 'subtask', task_id: 'task-1' })).toBe('Gian-Dev');
    expect(place('plain')).toBe('Gian-Dev');
    expect(place('loose', { workspace_id: null })).toBeNull();
  });
});

describe('the filters', () => {
  const sessions = [
    session('u-old', { unread: 1, updated_at: '2026-12-01T08:00:00.000Z' }),
    session('u-new', { unread: 1, updated_at: '2026-12-02T08:00:00.000Z' }),
    session('read'),
    session('l-first', { later_at: '2026-12-01T08:00:00.000Z' }),
    session('l-last', { later_at: '2026-12-03T08:00:00.000Z' }),
    session('ask', { status: 'pending' }),
    session('failed', { status: 'error' }),
  ];

  it('Unread lists unread Done, newest first, plus the rows it keeps', () => {
    expect(filterRows('unread', sessions).map(row => row.id)).toEqual(['u-new', 'u-old']);
    expect(filterRows('unread', sessions, [], new Set(['read'])).map(row => row.id)).toContain('read');
  });

  it('Later lists by when each went in, latest first', () => {
    expect(filterRows('later', sessions).map(row => row.id)).toEqual(['l-last', 'l-first']);
  });

  it('Needs you lists pending only, never Failed', () => {
    expect(filterRows('needs', sessions).map(row => row.id)).toEqual(['ask']);
  });

  it('remembers the last filter and falls back to All', () => {
    saveMessagesFilter('later');
    expect(loadMessagesFilter()).toBe('later');
    localStorage.setItem(MESSAGES_FILTER_KEY, 'bogus');
    expect(loadMessagesFilter()).toBe('all');
    localStorage.removeItem(MESSAGES_FILTER_KEY);
  });
});

describe('Remind me', () => {
  it('offers in 1 hour, this evening at 18:00 and tomorrow at 09:00', () => {
    const now = new Date(2026, 11, 5, 10, 30);
    const presets = remindPresets(now);
    expect(presets.map(preset => preset.id)).toEqual(['hour', 'evening', 'tomorrow']);
    expect(presets[0]!.at.getTime()).toBe(now.getTime() + 60 * 60 * 1000);
    expect(presets[1]!.at).toEqual(new Date(2026, 11, 5, 18, 0));
    expect(presets[2]!.at).toEqual(new Date(2026, 11, 6, 9, 0));
  });

  it('drops "this evening" once 18:00 has passed: it would be tomorrow 09:00', () => {
    const presets = remindPresets(new Date(2026, 11, 5, 19, 0));
    expect(presets.map(preset => preset.id)).toEqual(['hour', 'tomorrow']);
  });

  it('shows the reminder as a time, "Tomorrow", a weekday or a date', () => {
    const now = new Date(2026, 11, 5, 10, 0);
    expect(formatRemindAt(new Date(2026, 11, 5, 18, 0).toISOString(), now, t)).toBe('18:00');
    expect(formatRemindAt(new Date(2026, 11, 6, 9, 0).toISOString(), now, t)).toBe('Tomorrow 09:00');
    expect(formatRemindAt(new Date(2026, 11, 8, 9, 0).toISOString(), now, t)).toBe('Tue 09:00');
    expect(formatRemindAt(new Date(2026, 11, 20, 9, 0).toISOString(), now, t)).toBe('Dec 20, 09:00');
    expect(formatRemindAt('not a time', now, t)).toBe('');
  });
});

describe('conversations the owner did not start stay quiet (owner 2026-12-07)', () => {
  const worker = (id: string, overrides: Partial<Session> = {}) =>
    session(id, { created_by_actor_kind: 'internal_session', created_by_session_id: 'bot-chat', ...overrides });

  it('never count in Unread, Needs you or the badge', () => {
    const sessions = [
      worker('w-unread', { unread: 1 }),
      worker('w-pending', { status: 'pending' }),
      session('mine-unread', { unread: 1 }),
      session('mine-pending', { status: 'pending' }),
    ];
    const counts = messagesCounts(sessions);
    expect(counts).toMatchObject({ unread: 1, needsYou: 1 });
    expect(messagesBadge(counts)).toBe(2);
    expect(filterRows('unread', sessions).map(s => s.id)).toEqual(['mine-unread']);
    expect(filterRows('needs', sessions).map(s => s.id)).toEqual(['mine-pending']);
  });

  it('still show their live state, but never as Needs you or unread', () => {
    expect(groupTone([worker('w', { status: 'pending' })], null)).toBe('work');
    expect(groupTone([worker('w', { status: 'error' })], null)).toBe('fail');
    expect(groupTone([worker('w', { unread: 1 })], null)).toBeNull();
    expect(groupUnread([worker('w', { unread: 1 })], null)).toBe(false);
    expect(groupTone([worker('w', { status: 'pending' }), session('mine', { status: 'pending' })], null)).toBe('need');
  });
});
