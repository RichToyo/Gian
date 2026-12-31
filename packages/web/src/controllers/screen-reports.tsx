import { useEffect, useRef } from 'react';
import type { Session } from '@gian/shared';
import { desktopBridge } from '../desktop-bridge.js';
import type { Locale } from '../i18n/messages.js';
import { visibleSessionOf } from '../notifications.js';
import type { OperationDispatcher } from '../operations/dispatcher.js';
import { useWindowInUse } from '../window-focus.js';
import { useScreen } from '../workbench/on-screen.js';

/**
 * What follows from what is on the screen (workbench/on-screen.ts): the desktop
 * app hears it, to keep quiet about it, and the sessions among it are read while
 * the owner has the window in front of them. A
 * component of its own, so that the app isn't drawn again for it.
 */
export function ScreenReports({ sessions, ops, ready, locale }: {
  sessions: ReadonlyMap<string, Session>;
  ops: OperationDispatcher;
  /** The connection is open and signed in. */
  ready: boolean;
  locale: Locale;
}): null {
  const screen = useScreen();
  const inUse = useWindowInUse();

  useEffect(() => {
    const notifications = desktopBridge()?.notifications;
    if (!notifications?.native) return;
    // The main process knows itself whether the window has the focus. It also
    // hears the language the app is set to, for the words of a notification.
    // `visibleSessionId` is for one that knows sessions only.
    void notifications.setContext({ visibleSessionId: visibleSessionOf(screen.surfaces), visibleSurfaces: [...screen.surfaces], locale });
  }, [screen, locale]);

  // Only over a ready connection: at launch the session list arrives before
  // the socket is ready, and a write sent then is dropped and rolled back,
  // which ran this effect again at once — a restored tab on an unread
  // conversation looped until React gave up. A try that did not succeed is
  // not repeated for the same update of the conversation (until it changes
  // or the connection comes back), so a refusal cannot loop either.
  const tries = useRef(new Map<string, { runId: string; updatedAt: string }>());
  useEffect(() => {
    if (!ready) {
      tries.current.clear();
      return;
    }
    if (!inUse) return;
    for (const sessionId of screen.sessions) {
      const session = sessions.get(sessionId);
      if (session?.unread !== 1 || session.status === 'running' || session.status === 'pending') continue;
      const tried = tries.current.get(sessionId);
      if (tried && tried.updatedAt === session.updated_at
        && ops.store.getRun(tried.runId)?.phase !== 'confirmed') continue;
      const run = ops.dispatch('session.setUnread', { sessionId, unread: false });
      tries.current.set(sessionId, { runId: run.id, updatedAt: session.updated_at });
    }
  }, [screen.sessions, sessions, ops, ready, inUse]);
  return null;
}
