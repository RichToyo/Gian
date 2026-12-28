import { createContext, useContext } from 'react';
import type { Executor } from '@gian/shared';

export type PathSegmentKind = 'environment' | 'workspace' | 'branch' | 'session';

export interface PathSegment {
  kind: PathSegmentKind;
  label: string;
  copyHint?: string;
  editing?: boolean;
  /** Environment segment only: the session executes on a paired remote
   *  environment — the segment carries a globe marker. */
  remote?: boolean;
  /** Marks the one segment that owns the session menu (click opens it, the
   *  caret shows). */
  menuAnchor?: boolean;
}

export interface SessionMenuActions {
  onRename: () => void;
  // All others are optional — when a callback is absent, its item is hidden.
  // The protocol head Fork (forkHead) is a standard control (§15: greyed
  // with its reason when unavailable).
  onCopyName?: () => void;
  onForceRecover?: () => void;
  /** True while a session.recover run is in flight — the Force-recover item
   *  renders disabled with a "recovering" label (Phase 2a pending policy). */
  recovering?: boolean;
  onMarkUnread?: () => void;
  onFork?: (executor: Executor) => void;
  /** Protocol head Fork entry (gian.proxy/2.0 proposal §10.6/§15): always
   *  present on the session menu when provided, greyed with `title` carrying
   *  the gating reason when disabled. */
  forkHead?: {
    disabled?: boolean;
    title?: string;
    onFork: () => void;
  };
  onDelete?: () => void;
}

/** The branch segment's worktree dropdown (view-level working-tree switch).
 *  Items are the workspace's working trees; `onPick` selects one. Every item
 *  shows the worktree directory name as its label; branch and "Primary" are
 *  secondary detail only. */
export interface BranchMenuActions {
  items: Array<{ id: string; label: string; detail?: string | null; active?: boolean }>;
  /** Refresh the available working trees immediately before opening. */
  onOpen?: () => void;
  onPick: (id: string) => void;
}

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
  /** `beside`: of a Worker in a right pane, which stays where it is. */
  open: (sessionId: string, anchor: Element, beside?: boolean) => void;
}

export const ConversationMenuContext = createContext<ConversationMenuOpener | null>(null);

export function useConversationMenu(): ConversationMenuOpener | null {
  return useContext(ConversationMenuContext);
}
