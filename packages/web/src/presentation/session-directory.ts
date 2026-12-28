import { createContext, useContext } from 'react';
import type { Session } from '@gian/shared';

/** The app's conversation list and a way to open one, for surfaces deep in
 *  a chat (the status Summary lists Workers, which are other chats). */
/** The open request (an approval, a question) to show in the conversation. */
export interface SessionRequest {
  interactionId: string;
  /** Instead, when the conversation is deleted or archived. */
  unavailable: () => void;
}

export interface SessionDirectory {
  find: (sessionId: string) => Session | undefined;
  /** Open a conversation; from inside a conversation, beside it (the
   *  other pane). */
  open: (sessionId: string, at?: SessionRequest) => void;
  /** Open it as a tab in this pane instead. */
  openHere?: (sessionId: string) => void;
  /** "Open in Bot": to a bot's own page. Missing on that page itself. */
  openBot?: (botId: string) => void;
  /** Where `open` lands ("Open in left pane"). */
  otherSide?: 'left' | 'right';
}

export const SessionDirectoryContext = createContext<SessionDirectory | null>(null);

export function useSessionDirectory(): SessionDirectory | null {
  return useContext(SessionDirectoryContext);
}
