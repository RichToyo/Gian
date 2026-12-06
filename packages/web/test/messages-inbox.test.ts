// Messages as an IM inbox (owner 2026-12-05): the pure reading the list,
// its filters and the activity-bar badge share.
import { describe, expect, it } from 'vitest';
import type { Session, Task } from '@gian/shared';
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
  MESSAGES_FILTER_KEY,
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

function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id, name: `Task ${id}`, description: null, status: 'open', pinned_at: null,
    created_at: '2026-11-01T08:00:00.000Z', updated_at: '2026-11-01T08:00:00.000Z',
    ...overrides,
  } as Task;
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
  const keys = (model: ReturnType<typeof buildInbox>) =>
    model.sections.map(section => `${section.id}: ${section.entries.map(entry => entry.key).join(' ')}`);

  it('lists Pinned (latest pin on top), then Repos by their newest chat, chats with no repo last', () => {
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
    expect(keys(model)).toEqual([
      'pinned: chat:p2 chat:p1',
      'repos: repo:ws-1 repo:ws-2 chat:loose chat:unknown-repo',
    ]);
    const repo = model.sections[1]!.entries[0]!;
    if (repo.kind !== 'repo') throw new Error('expected a repo');
    expect(repo.workspace).toEqual({ id: 'ws-1', name: 'gian-app' });
    expect(repo.chats.map(chat => chat.id)).toEqual(['b', 'a']);
    expect(repo.activity).toBe('2026-12-03T08:00:00.000Z');
    // A pinned chat is not repeated under its repo.
    expect(model.repoOf.get('a')).toBe('ws-1');
    expect(model.repoOf.has('p1')).toBe(false);
    expect(model.repoOf.has('loose')).toBe(false);
  });

  it('folds a bot, its Workers and earlier chats into one entry in Bots, sorted by their newest activity', () => {
    const { sections, botOf, repoOf } = buildInbox({
      sessions: [
        session('bot-chat', { task_id: 'bot-task', updated_at: '2026-11-02T08:00:00.000Z' }),
        session('worker', { task_id: 'bot-task', updated_at: '2026-12-05T08:00:00.000Z' }),
        session('spawned', { created_by_session_id: 'bot-chat', updated_at: '2026-11-03T08:00:00.000Z' }),
        session('old-job', { updated_at: '2026-10-01T08:00:00.000Z' }),
        session('plain', { updated_at: '2026-12-04T08:00:00.000Z' }),
      ],
      bots: [bot({}), bot({ id: 'bot-2', sessionId: null, taskId: null, createdAt: Date.UTC(2026, 11, 6) })],
      botHistory: [{ botId: 'bot-1', sessionId: 'old-job' }],
      tasks: [task('bot-task')],
      workspaces: repos,
    });
    expect(sections.map(section => section.id)).toEqual(['bots', 'repos']);
    expect(sections[0]!.entries.map(entry => entry.key)).toEqual(['bot:bot-2', 'bot:bot-1']);
    const entry = sections[0]!.entries[1]!;
    if (entry.kind !== 'bot') throw new Error('expected the bot');
    expect(entry.workers.map(worker => worker.id)).toEqual(['worker', 'spawned']);
    expect(entry.history.map(chat => chat.id)).toEqual(['old-job']);
    expect(botOf.get('worker')?.id).toBe('bot-1');
    // Bot chats are never a repo's.
    expect(repoOf.has('worker')).toBe(false);
    expect(repoOf.get('plain')).toBe('ws-1');
  });

  it("folds a plain Task's chats under it in Tasks, sorted by the newest; a finished Task stays, an archived one goes", () => {
    const { sections, taskOf } = buildInbox({
      sessions: [
        session('t1-a', { type: 'subtask', task_id: 'task-1', updated_at: '2026-12-02T08:00:00.000Z' }),
        session('t1-b', { type: 'subtask', task_id: 'task-1', updated_at: '2026-12-04T08:00:00.000Z' }),
        session('t2-a', { type: 'subtask', task_id: 'task-2', updated_at: '2026-11-04T08:00:00.000Z' }),
        session('gone', { type: 'subtask', task_id: 'task-3', updated_at: '2026-12-05T08:00:00.000Z' }),
        session('plain', { updated_at: '2026-12-03T08:00:00.000Z' }),
      ],
      tasks: [
        task('task-1'),
        task('task-2', { status: 'done' }),
        task('task-3', { status: 'archived' }),
        task('empty', { updated_at: '2026-11-20T08:00:00.000Z' }),
      ],
      workspaces: repos,
    });
    expect(sections.map(section => `${section.id}: ${section.entries.map(entry => entry.key).join(' ')}`)).toEqual([
      'repos: repo:ws-1',
      'tasks: task:task-1 task:empty task:task-2',
    ]);
    const repo = sections[0]!.entries[0]!;
    if (repo.kind !== 'repo') throw new Error('expected a repo');
    // A chat whose Task was archived is the repo's again.
    expect(repo.chats.map(chat => chat.id)).toEqual(['gone', 'plain']);
    expect(taskOf.get('t1-a')?.id).toBe('task-1');
    expect(taskOf.has('gone')).toBe(false);
  });

  it('puts a pinned bot or Task in Pinned only', () => {
    const model = buildInbox({
      sessions: [
        session('bot-chat', { task_id: 'bot-task', pinned_at: '2026-11-01T08:00:00.000Z' }),
        session('t1-a', { type: 'subtask', task_id: 'task-1' }),
      ],
      bots: [bot({})],
      tasks: [task('bot-task'), task('task-1', { pinned_at: '2026-11-03T08:00:00.000Z' }), task('task-2')],
      workspaces: repos,
    });
    expect(keys(model)).toEqual([
      'pinned: task:task-1 bot:bot-1',
      'tasks: task:task-2',
    ]);
  });

  it('leaves the internal root workspace out of Repos', () => {
    const model = buildInbox({
      sessions: [session('root-chat', { workspace_id: 'ws-root' })],
      workspaces: [{ id: 'ws-root', name: '__gian_root__' }],
    });
    expect(keys(model)).toEqual(['repos: chat:root-chat']);
  });

  it("finds a conversation's section, its row and the fold to open", () => {
    const model = buildInbox({
      sessions: [
        session('bot-chat', { task_id: 'bot-task' }),
        session('worker', { task_id: 'bot-task' }),
        session('in-task', { type: 'subtask', task_id: 'task-1' }),
        session('new', { updated_at: '2026-12-03T08:00:00.000Z' }),
        session('old', { workspace_id: 'ws-2', updated_at: '2026-11-03T08:00:00.000Z' }),
        session('loose', { workspace_id: null }),
        session('pinned', { pinned_at: '2026-11-01T08:00:00.000Z' }),
      ],
      bots: [bot({})],
      tasks: [task('bot-task'), task('task-1')],
      workspaces: repos,
    });
    expect(locateInAll(model, 'worker')).toEqual({ section: 'bots', key: 'bot:bot-1', index: 0, unfold: 'bot:bot-1' });
    expect(locateInAll(model, 'bot-chat')).toEqual({ section: 'bots', key: 'bot:bot-1', index: 0, unfold: null });
    expect(locateInAll(model, 'in-task')).toEqual({ section: 'tasks', key: 'task:task-1', index: 0, unfold: 'task:task-1' });
    expect(locateInAll(model, 'old')).toEqual({ section: 'repos', key: 'repo:ws-2', index: 1, unfold: 'repo:ws-2' });
    expect(locateInAll(model, 'loose')).toEqual({ section: 'repos', key: 'chat:loose', index: 2, unfold: null });
    expect(locateInAll(model, 'pinned')).toEqual({ section: 'pinned', key: 'chat:pinned', index: 0, unfold: null });
    expect(locateInAll(model, 'nowhere')).toBeNull();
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

  it('says where a chat lives: its bot, its Task or its repo', () => {
    const lead = bot({});
    const place = (id: string) => sessionPlace(session(id), {
      botOf: new Map([['worker', lead], ['bot-chat', lead]]),
      taskOf: new Map([['tasked', task('task-1', { name: 'Ship 0.7' })]]),
      workspaceName: () => 'Gian-Dev',
    });
    expect(place('worker')).toBe('Lead');
    expect(place('bot-chat')).toBe('Gian-Dev');
    expect(place('tasked')).toBe('Ship 0.7');
    expect(place('plain')).toBe('Gian-Dev');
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
