import { useState } from 'react';
import type { Session } from '@gian/shared';
import { useSessionOnScreen } from '../workbench/on-screen.js';

/**
 * The first thing in a session the owner hadn't seen when it came onto the
 * screen, by the Host's ID of the event: the "New" line stands over it. The
 * session is read as soon as it is seen, so the Host forgets it at once; the
 * line stays until the owner leaves the session. What comes while they look
 * is not new to them. Null: nothing, or an older Host that doesn't say.
 */
export function useFirstUnread(session: Pick<Session, 'id' | 'first_unread_event_id'>): string | null {
  const shown = useSessionOnScreen(session.id);
  const now = session.first_unread_event_id ?? null;
  const [kept, setKept] = useState({ shown, id: now });
  if (kept.shown && shown) return kept.id;
  if (kept.shown !== shown || kept.id !== now) setKept({ shown, id: now });
  return now;
}
