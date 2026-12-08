import { useCallback } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { Session } from '@gian/shared';
import type { OperationDispatcher } from '../operations/dispatcher.js';

interface UseSessionSelectionInput {
  sessionsRef: RefObject<Session[]>;
  setActiveSessionId: Dispatch<SetStateAction<string | null>>;
  restoreChatPanelForSession: (sessionId: string | null) => void;
  ops: OperationDispatcher;
}

export function useSessionSelection({
  sessionsRef,
  setActiveSessionId,
  restoreChatPanelForSession,
  ops,
}: UseSessionSelectionInput): (sessionId: string) => void {
  // Mark-viewed routes through the operation layer (Phase 2a): the unread
  // dot clears immediately via the overlay instead of waiting for the Host
  // broadcast.
  const markSessionViewed = useCallback((sessionId: string) => {
    const session = sessionsRef.current?.find(candidate => candidate.id === sessionId);
    if (session?.unread === 1) {
      ops.dispatch('session.setUnread', { sessionId, unread: false });
    }
  }, [ops, sessionsRef]);

  const selectSession = useCallback((sessionId: string) => {
    restoreChatPanelForSession(sessionId);
    setActiveSessionId(sessionId);
    markSessionViewed(sessionId);
  }, [markSessionViewed, restoreChatPanelForSession, setActiveSessionId]);

  return selectSession;
}
