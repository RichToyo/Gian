// What counts as unread and as waiting for the owner (owner 2026-12-05): the
// one reading of the app's badges and of the Host's Dock badge. What the
// sidebar lists is in conversation-sidebar.test.tsx and bots-sidebar.test.tsx.
import { describe, expect, it } from 'vitest';
import { isInLater, messagesBadge, messagesCounts, type Session } from '@gian/shared';
import type { BotView } from '../src/bots/bots-client.js';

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
  });
});
