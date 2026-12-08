import { describe, expect, it } from 'vitest';
import type { Session, SessionStatus } from '@gian/shared';
import { sessionRowState } from '../src/components/SessionsSidebar.js';
import { chatRowMenuEntries, type ChatRowActions } from '../src/components/chat-row-menu.js';
import { canAddToLater, canMarkUnread, canToggleLater, sessionTabDot } from '../src/workbench/tab-status.js';
import { EN } from '../src/i18n/en.js';

// Owner 2026-12-05: a conversation shows only Running, Needs you (pending),
// Failed and Done; never "Idle". Only Done changes with reading: it shows
// while unread and only a read Done conversation can go back to unread.

const t = (key: string) => EN[key] ?? key;

function session(status: SessionStatus, unread: 0 | 1): Session {
  return {
    id: `s-${status}-${unread}`, name: 'Chat', workspace_id: 'ws', task_id: null, type: 'session',
    executor: 'codex', agent_name: 'Codex', status, unread, archived: 0,
    pinned_at: null, completed_at: null, updated_at: '2026-12-01T08:00:00.000Z',
  } as Session;
}

const actions: ChatRowActions = {
  open: () => {},
  splitSide: () => 'right',
  rename: () => {},
  markUnread: () => {},
};

describe('conversation status rules', () => {
  it('lists only Running, Needs you, Failed and unread Done', () => {
    const label = (status: SessionStatus, unread: 0 | 1, active = false) => sessionRowState(session(status, unread), active, t)?.label ?? null;
    for (const unread of [0, 1] as const) {
      expect(label('running', unread)).toBe('Running');
      expect(label('pending', unread)).toBe('Needs you');
      expect(label('error', unread)).toBe('Failed');
      expect(label('new', unread)).toBeNull();
    }
    expect(label('done', 1)).toBe('Done');
    expect(label('done', 0)).toBeNull();
    expect(label('done', 1, true)).toBeNull();
  });

  it('gives tabs the same four states', () => {
    for (const unread of [0, 1] as const) {
      expect(sessionTabDot(session('running', unread), false)).toBe('running');
      expect(sessionTabDot(session('pending', unread), false)).toBe('pending');
      expect(sessionTabDot(session('error', unread), false)).toBe('failed');
      expect(sessionTabDot(session('new', unread), false)).toBeNull();
    }
    expect(sessionTabDot(session('done', 1), false)).toBe('done');
    expect(sessionTabDot(session('done', 0), false)).toBeNull();
  });

  it('lets only a read Done conversation go back to unread', () => {
    expect(canMarkUnread(session('done', 0))).toBe(true);
    expect(canMarkUnread(session('done', 1))).toBe(false);
    for (const status of ['running', 'pending', 'error', 'new'] as const) {
      for (const unread of [0, 1] as const) expect(canMarkUnread(session(status, unread))).toBe(false);
    }
    expect(canMarkUnread(null)).toBe(false);
  });

  it('lets only a Done conversation go in Later, read or not, and toggles it out again', () => {
    for (const unread of [0, 1] as const) {
      expect(canAddToLater(session('done', unread))).toBe(true);
      expect(canToggleLater(session('done', unread))).toBe(true);
    }
    const inLater = { ...session('done', 0), later_at: '2026-12-05T08:00:00.000Z' };
    expect(canAddToLater(inLater)).toBe(false);
    expect(canToggleLater(inLater)).toBe(true);
    for (const status of ['running', 'pending', 'error', 'new'] as const) {
      expect(canAddToLater(session(status, 0))).toBe(false);
      expect(canToggleLater(session(status, 0))).toBe(false);
    }
    expect(canToggleLater(null)).toBe(false);
  });

  it('offers Mark as unread in the row menu only for a read Done conversation', () => {
    const ids = (s: Session) => chatRowMenuEntries(s, {}, actions, t).map(entry => entry.id);
    expect(ids(session('done', 0))).toContain('mark-unread');
    expect(ids(session('done', 1))).not.toContain('mark-unread');
    for (const status of ['running', 'pending', 'error'] as const) {
      expect(ids(session(status, 0))).not.toContain('mark-unread');
    }
  });
});

describe('a conversation the owner did not start (owner 2026-12-07)', () => {
  const quiet = (status: SessionStatus, unread: 0 | 1): Session =>
    ({ ...session(status, unread), created_by_actor_kind: 'internal_session' }) as Session;

  it('waiting on its bot reads as running, and it is never unread, on its row and its tab', () => {
    expect(sessionRowState(quiet('pending', 0), false, t)?.tone).toBe('work');
    expect(sessionRowState(quiet('done', 1), false, t)).toBeNull();
    expect(sessionRowState(quiet('error', 0), false, t)?.tone).toBe('fail');
    const workerWithBotsOff = { ...quiet('pending', 0), quiet_for_owner: false };
    expect(sessionRowState(workerWithBotsOff, false, t)?.tone).toBe('need');
    expect(sessionTabDot(workerWithBotsOff, false)).toBe('pending');
    expect(sessionTabDot(quiet('pending', 0), false)).toBe('running');
    expect(sessionTabDot(quiet('done', 1), false)).toBeNull();
    expect(sessionTabDot(quiet('error', 0), false)).toBe('failed');
  });
});
