import { useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { Mode } from '../components/Topbar.js';

/** One history entry: the sidebar view (mode) + the conversation selection.
 *  Nothing else participates — workbench rails/tabs, inspectors and other UI
 *  state deliberately stay out of the Topbar ‹ › history (decided 2026-08-03;
 *  replaces the old workbench rail/tab nav stack in use-workbench-layout). */
export interface ViewNavEntry {
  mode: Mode;
  sessionId: string | null;
  /** An explicit place (0.8 M1.6): the IM ↔ Bots & Sessions entity jump
   *  records where it left (scope + tab) so ‹ returns there. */
  place?: ViewNavPlace;
}

/** A sidebar scope and the tab in front, restored by ‹ › (an entity jump only). */
export interface ViewNavPlace { scope: 'im' | 'bots'; tabId: string | null }

interface UseViewNavInput {
  mode: Mode;
  activeSessionId: string | null;
  setMode: (mode: Mode) => void;
  setActiveSessionId: Dispatch<SetStateAction<string | null>>;
  /** Restores an entry's place (scope + tab). */
  restorePlace?: (place: ViewNavPlace) => void;
}

function sameEntry(a: ViewNavEntry, b: ViewNavEntry): boolean {
  return a.mode === b.mode && a.sessionId === b.sessionId;
}

export function useViewNav({
  mode,
  activeSessionId,
  setMode,
  setActiveSessionId,
  restorePlace,
}: UseViewNavInput) {
  const [navStack, setNavStack] = useState<ViewNavEntry[]>([
    { mode, sessionId: activeSessionId },
  ]);
  const [navIndex, setNavIndex] = useState(0);
  const navSkipRef = useRef(false);

  // Browser-style history: a state change pushes a new entry, truncating the
  // forward branch first. Restores via navigate() are skipped (navSkipRef).
  useEffect(() => {
    if (navSkipRef.current) {
      navSkipRef.current = false;
      return;
    }
    const entry: ViewNavEntry = { mode, sessionId: activeSessionId };
    const current = navStack[navIndex];
    if (current && sameEntry(current, entry)) return;
    const next = [...navStack.slice(0, navIndex + 1), entry];
    setNavStack(next);
    setNavIndex(next.length - 1);
  }, [mode, activeSessionId, navIndex, navStack]);

  function navigate(delta: -1 | 1): void {
    const entry = navStack[navIndex + delta];
    if (!entry) return;
    navSkipRef.current = true;
    setNavIndex(navIndex + delta);
    setMode(entry.mode);
    setActiveSessionId(entry.sessionId);
    if (entry.place) restorePlace?.(entry.place);
  }

  /** An entity jump: the current entry keeps where it left (`from`), and a
   *  new entry holds where it went (`to`), so ‹ goes back and › forward. */
  function jump(from: ViewNavPlace, to: ViewNavPlace): void {
    const here = navStack[navIndex] ?? { mode, sessionId: activeSessionId };
    const next = [...navStack.slice(0, navIndex), { ...here, place: from }, { ...here, place: to }];
    setNavStack(next);
    setNavIndex(next.length - 1);
  }

  return {
    canGoBack: navIndex > 0,
    canGoForward: navIndex < navStack.length - 1,
    navigate,
    jump,
  };
}
