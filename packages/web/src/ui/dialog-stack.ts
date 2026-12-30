/**
 * Which dialogs are open, the last one on top (v0.8.5), and where the focus
 * goes when one closes. Each dialog is put at the end of the page when it
 * opens, so what is on top here is on top there.
 */
import { useSyncExternalStore } from 'react';

const open: HTMLElement[] = [];
const listeners = new Set<() => void>();
const changed = () => { for (const listener of [...listeners]) listener(); };

export function enter(frame: HTMLElement): () => void {
  open.push(frame);
  changed();
  return () => { open.splice(open.indexOf(frame), 1); changed(); };
}

export const isOnTop = (frame: HTMLElement | null): boolean => frame !== null && open[open.length - 1] === frame;

/** Whether a dialog is open: a toast then stands over it, not in its pane. */
export const useDialogOpen = (): boolean => useSyncExternalStore(
  listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  () => open.length > 0,
  () => false,
);

export const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled, [type="hidden"]), select:not(:disabled), textarea:not(:disabled), [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

/** Can take the focus now: neither hidden nor taken out of the Tab order. */
const takes = (element: HTMLElement): boolean =>
  element.isConnected && element.tabIndex >= 0 && !element.matches(':disabled') && element.checkVisibility?.() !== false;

export const focusables = (root: Element | null): HTMLElement[] =>
  root ? [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(takes) : [];

let last: Element | null = null;
if (typeof document !== 'undefined') document.addEventListener('focusin', event => { last = event.target as Element; }, true);
/** What has the focus. A button that was locked by its own press ("Save",
 *  which asks something first) loses it: it still counts. */
export const lastFocus = (): Element | null =>
  document.activeElement && document.activeElement !== document.body ? document.activeElement : last?.isConnected && last.matches(':disabled') ? last : null;

/** Where the focus was, and everything that was around it. */
export type Trail = Element[];
/** A dialog's own trail, for one that was opened from it and outlives it. */
const trails = new WeakMap<Element, Trail>();

export function trailOf(element: Element | null): Trail {
  const trail: Trail = [];
  for (let at = element; at && at !== document.body; at = at.parentElement) trail.push(at);
  return trail;
}
export const keepTrail = (frame: Element, trail: Trail): void => { trails.set(frame, trail); };

/** Back to what opened the dialog; when that is gone (a deleted row), to the
 *  nearest thing that is still there. */
export function goBack(trail: Trail, frames = 3): void {
  const now = document.activeElement;
  if (now && now !== document.body) return;
  const from = trail[0];
  // Locked until the answer has got there: that is a matter of a moment.
  if (from?.isConnected && from.matches(':disabled') && frames > 0) { requestAnimationFrame(() => { if (open.length === 0) goBack(trail, frames - 1); }); return; }
  if (from instanceof HTMLElement && from.isConnected && !from.matches(':disabled') && from.checkVisibility?.() !== false) { from.focus({ preventScroll: true }); return; }
  // `from` itself can be a dialog: it has the focus while it is saving.
  for (const element of trail) {
    const outer = !element.isConnected && trails.get(element);
    if (outer) { goBack(outer); return; }
    const next = element.isConnected && focusables(element)[0];
    if (next) { next.focus({ preventScroll: true }); return; }
  }
}
