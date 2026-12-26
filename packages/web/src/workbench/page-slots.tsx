/**
 * Where a page puts its list (v0.8.4). A page the rail opens has its list in
 * the sidebar and what is picked there in the main pane: IdeShell lends the
 * places, and the page, which owns both, draws into them. In Settings, where the
 * sidebar has Settings' own list, there are none and the page keeps its list.
 */
import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface PageSlots {
  /** Beside the sidebar's title. */
  actions: HTMLElement | null;
  /** Between the title and the list: it does not scroll. */
  head: HTMLElement | null;
  list: HTMLElement | null;
}

export const PageSlotsContext = createContext<PageSlots | null>(null);

/** The sidebar's places, or null where the page keeps its list. While the
 *  sidebar is hidden or the page is not on screen, each of them is null. */
export const usePageSlots = (): PageSlots | null => useContext(PageSlotsContext);

export function InSlot({ to, children }: { to: HTMLElement | null; children: ReactNode }) {
  return to && createPortal(children, to);
}

/** What is picked in the list of the rail's page: its place, which Back and
 *  History know. In Settings a page keeps its pick itself. */
export interface PagePlace {
  id: string | null;
  show: (id: string | null, name?: string) => void;
}
