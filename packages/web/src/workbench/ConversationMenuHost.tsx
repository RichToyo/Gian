import { useMemo, useRef, type ReactNode } from 'react';
import { useAnchoredMenu, type ContextMenuEntry } from '../components/ContextMenu.js';
import { ConversationMenuContext } from '../presentation/chat-chrome.js';

/**
 * Provides the conversation menu to every title bar. `prepare` runs first
 * (it makes the conversation the active one when it is not), then the menu
 * opens under the anchor with the entries of that moment.
 */
export function ConversationMenuHost({ entriesFor, prepare, children }: {
  entriesFor: (sessionId: string) => ContextMenuEntry[];
  prepare: (sessionId: string, open: () => void) => void;
  children: ReactNode;
}) {
  const openAt = useAnchoredMenu();
  const entriesRef = useRef(entriesFor);
  entriesRef.current = entriesFor;
  const prepareRef = useRef(prepare);
  prepareRef.current = prepare;
  const value = useMemo(() => ({
    open: (sessionId: string, anchor: Element) => {
      prepareRef.current(sessionId, () => openAt(anchor, entriesRef.current(sessionId)));
    },
  }), [openAt]);
  return <ConversationMenuContext.Provider value={value}>{children}</ConversationMenuContext.Provider>;
}
