import { createContext, useContext } from 'react';
import type { BranchMenuActions, PathSegment, SessionMenuActions } from '../components/PathBreadcrumb.js';

/**
 * What a conversation shows around itself (0.7.0): its title and session
 * menu in its own title bar. App owns the model; the chat reads it for its
 * own session only (the active conversation).
 */
export interface ChatChrome {
  sessionId: string;
  segments: PathSegment[];
  sessionMenu: SessionMenuActions | null;
  branchMenu: BranchMenuActions | null;
  onRenameSubmit: (value: string) => void;
  onRenameCancel: () => void;
}

export const ChatChromeContext = createContext<ChatChrome | null>(null);

export function useChatChrome(sessionId: string): ChatChrome | null {
  const chrome = useContext(ChatChromeContext);
  return chrome && chrome.sessionId === sessionId ? chrome : null;
}

/** Opens a conversation's menu (Rename, Fork, side chat, Pin Summary…)
 *  under an anchor: the title's caret, the top bar's last segment. */
export interface ConversationMenuOpener {
  open: (sessionId: string, anchor: Element) => void;
}

export const ConversationMenuContext = createContext<ConversationMenuOpener | null>(null);

export function useConversationMenu(): ConversationMenuOpener | null {
  return useContext(ConversationMenuContext);
}
