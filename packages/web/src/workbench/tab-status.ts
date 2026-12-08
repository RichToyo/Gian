import { isQuietSession } from '../presentation/messages-inbox.js';
import type { SessionStatus } from '@gian/shared';

/** The dot at the right end of a conversation tab (0.7.0 mockup): only when
 *  something happened. Read or idle conversations have none. */
export type TabDot = 'done' | 'running' | 'pending' | 'failed';

export interface TabDotSource {
  status: SessionStatus;
  unread: 0 | 1;
  /** 'internal_session': a conversation the owner didn't start (quiet). */
  quiet_for_owner?: boolean;
  created_by_actor_kind?: string | null;
}

/**
 * Running (plum, pulsing), pending on the owner — an approval or an answer
 * (amber), failed (red), and finished but not yet read (green). A tab being
 * looked at never shows "done": viewing it marks it read.
 */
export function sessionTabDot(session: TabDotSource | null | undefined, viewing: boolean): TabDot | null {
  if (!session) return null;
  // A conversation the owner didn't start never asks for attention: waiting
  // on its bot or parent reads as running, and it is never unread.
  const quiet = isQuietSession(session);
  switch (session.status) {
    case 'running': return 'running';
    case 'pending': return quiet ? 'running' : 'pending';
    case 'error': return 'failed';
    case 'done': return session.unread === 1 && !viewing && !quiet ? 'done' : null;
    default: return null;
  }
}

/** "Mark as unread": only a finished (Done) conversation that was read.
 *  Running, Needs you and Failed show the same whether read or not, so
 *  reading never changes them (owner 2026-12-05). */
export function canMarkUnread(session: Pick<TabDotSource, 'status' | 'unread'> | null | undefined): boolean {
  return !!session && session.status === 'done' && session.unread !== 1;
}

export interface LaterSource {
  status: SessionStatus;
  later_at?: string | null;
}

/** Later (Messages): only a Done conversation can be set aside; the Host
 *  refuses anything else and takes it out again when it runs. */
export function canAddToLater(session: LaterSource | null | undefined): boolean {
  return !!session && session.status === 'done' && !session.later_at;
}

/** The "Later" command toggles: it adds a Done conversation, or takes one
 *  that is already in Later out. */
export function canToggleLater(session: LaterSource | null | undefined): boolean {
  return !!session && session.status === 'done';
}

/** Accessible label key for a tab dot (i18n `tabs.dot.*`). */
export function tabDotLabelKey(dot: TabDot): string {
  return `tabs.dot.${dot}`;
}
