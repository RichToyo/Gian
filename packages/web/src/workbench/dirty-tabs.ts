import { useSyncExternalStore } from 'react';

/**
 * Tabs with unsaved edits (a file or a bot's memory file), keyed by tab id.
 * The tab strip shows the unsaved dot from it; closing such a tab asks
 * first. Each editor reports its own state and registers how to save, so
 * the close prompt can save without knowing what kind of document it is.
 */
type Saver = () => Promise<boolean>;

let dirty = new Map<string, Saver>();
const listeners = new Set<() => void>();
let snapshot: ReadonlySet<string> = new Set();

function emit(): void {
  snapshot = new Set(dirty.keys());
  for (const listener of listeners) listener();
}

export function setTabDirty(tabId: string, save: Saver | null): void {
  if (save) {
    const had = dirty.has(tabId);
    dirty.set(tabId, save);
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
  const save = dirty.get(tabId);
  if (!save) return true;
  return await save();
}

export function useDirtyTabs(): ReadonlySet<string> {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener); },
    () => snapshot,
    () => snapshot,
  );
}

export function __resetDirtyTabsForTests(): void {
  dirty = new Map();
  emit();
}
