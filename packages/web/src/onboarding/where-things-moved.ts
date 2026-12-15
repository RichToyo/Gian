import { useSyncExternalStore } from 'react';
import { IDE_LAYOUT_STORAGE_KEY } from '../workbench/use-ide-layout.js';

/**
 * "Where things moved" (0.8 M8, design-v1 screen 0): when the sheet is
 * open. It opens once by itself for someone coming from 0.7 and can be
 * opened again from Settings › General.
 */
export const WHERE_MOVED_SEEN_KEY = 'gian.v08.whereThingsMoved.seen';

let open = false;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };

/** Offer it on first run only to people who used 0.7: their window layout
 *  (stored by 0.7.x under the same key) is already there, and they have not
 *  closed the sheet before. A fresh install gets the Getting started guide
 *  instead, since nothing moved for it. Read this during the first render,
 *  before the 0.8 layout is written. */
export function shouldOfferWhereThingsMoved(storage: Pick<Storage, 'getItem'> = localStorage): boolean {
  try {
    return storage.getItem(WHERE_MOVED_SEEN_KEY) !== '1' && storage.getItem(IDE_LAYOUT_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

export function openWhereThingsMoved(): void {
  if (open) return;
  open = true;
  emit();
}

/** Closing marks it seen, so it doesn't open by itself again. */
export function closeWhereThingsMoved(): void {
  try { localStorage.setItem(WHERE_MOVED_SEEN_KEY, '1'); } catch { /* best-effort */ }
  if (!open) return;
  open = false;
  emit();
}

export function useWhereThingsMovedOpen(): boolean {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => open,
    () => false,
  );
}

/** Tests: start closed. */
export function __resetWhereThingsMovedForTests(): void {
  open = false;
  listeners.clear();
}
