import { createContext, useContext, type MouseEvent } from 'react';
import type { ImMember } from '../types.js';

/** View-level actions the panes call (profile card, thread drawer, navigation). */
export interface ImViewActions {
  me: string;
  openProfile(member: ImMember, event?: MouseEvent): void;
  openThread(conversationId: string, rootId: string): void;
  openConversation(conversationId: string): void;
  messageMember(member: ImMember): void;
  /** A local Bot's page in Bots & Sessions (integration callback). */
  openBot?: (member: ImMember) => void;
}

export const ImViewContext = createContext<ImViewActions | null>(null);

export function useImView(): ImViewActions {
  const value = useContext(ImViewContext);
  if (!value) throw new Error('useImView outside CompanyImView');
  return value;
}
