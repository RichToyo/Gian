import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';

/**
 * Tabs with work that nothing else keeps, keyed by tab id. The page of such a
 * tab stays mounted behind the tab in front (components/shell/Workbench.tsx), so
 * what was typed is still there. Every other page goes when its tab does.
 *
 * Two kinds: unsaved edits (a file or a bot's memory file), which show the
 * unsaved dot and ask before the tab closes, and a form somebody is filling
 * in (`HoldTab`). Each editor reports its own state and registers how to
 * save, so the close prompt can save without knowing what it is.
 */
type Saver = () => Promise<boolean>;

let dirty = new Map<string, { save: Saver; edits?: () => unknown }>();
const listeners = new Set<() => void>();
let snapshot: ReadonlySet<string> = new Set();
const held = new Map<string, number>();
let staying: ReadonlySet<string> = new Set();

function emit(): void {
  snapshot = new Set(dirty.keys());
  staying = new Set([...dirty.keys(), ...held.keys()]);
  for (const listener of listeners) listener();
}

export function setTabDirty(tabId: string, save: Saver | null, edits?: () => unknown): void {
  if (save) {
    const had = dirty.has(tabId);
    dirty.set(tabId, { save, edits });
    if (!had) emit();
    return;
  }
  if (dirty.delete(tabId)) emit();
}

export function isTabDirty(tabId: string): boolean {
  return dirty.has(tabId);
}

/** Saves one dirty tab; true when it saved (or had nothing to save). */
export async function saveDirtyTab(tabId: string): Promise<boolean> {
  return await dirty.get(tabId)?.save() ?? true;
}

/** The unsaved edits of a tab (its `edits`): dragged to the other pane, a tab
 *  gets a new editor, which starts with what the old one held. */
export const movedEdits = <T,>(tabId: string): T | null => (dirty.get(tabId)?.edits?.() as T | undefined) ?? null;

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function useDirtyTabs(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}

/** Whether a tab holds work of either kind. */
export const tabStays = (tabId: string): boolean => staying.has(tabId);
export const useStayingTabs = (): ReadonlySet<string> => useSyncExternalStore(subscribe, () => staying, () => staying);

/** The tab a page is shown in; null outside the panes. */
export const TabIdContext = createContext<string | null>(null);
/** False for a page that stays behind the tab in front: nobody reads it. */
export const TabInFrontContext = createContext(true);

/** Goes into a form that has something in it, and keeps the tab the form is in. */
export function HoldTab(): null {
  const tabId = useContext(TabIdContext);
  useEffect(() => {
    if (tabId === null) return;
    held.set(tabId, (held.get(tabId) ?? 0) + 1);
    emit();
    return () => {
      const left = (held.get(tabId) ?? 1) - 1;
      if (left > 0) held.set(tabId, left); else held.delete(tabId);
      emit();
    };
  }, [tabId]);
  return null;
}

export function __resetDirtyTabsForTests(): void {
  dirty = new Map();
  held.clear();
  emit();
}
