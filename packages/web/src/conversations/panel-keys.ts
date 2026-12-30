/**
 * v0.8.4 WS-B2: the keyboard of the IM side panels (Members, Search).
 *
 * - Esc closes the panel (and nothing behind it takes the key).
 * - Tab and Shift+Tab stay inside the panel card while focus is in it.
 * - On close, focus goes back to the element that had it before the panel took
 *   it, else to the control that opens the panel.
 * - ↑ / ↓ move between the panel's list items (`[data-nav-item]`), from the
 *   search box into the list and back; Home / End jump to the ends.
 *
 * A docked panel is not modal: a click elsewhere still works. The trap only
 * keeps Tab from walking out of the card.
 */
import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { ofInputMethod } from '../ui/LiveInput.js';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(element => !element.closest('[hidden],[inert]'));
}

/** The pane around `inner` (`.right-pane`), else `inner` itself. */
function cardOf(inner: HTMLElement): HTMLElement {
  return inner.closest<HTMLElement>('.right-pane') ?? inner;
}

/**
 * Esc, the focus trap and focus restore for a panel whose content root is
 * `ref`. In the end the focus goes back to where it was when the panel mounted
 * (the composer, for one opened with Cmd+F), else to `returnTo`, the control
 * that opens it.
 */
export function usePanelKeys(ref: RefObject<HTMLElement | null>, onClose: () => void, returnTo?: RefObject<HTMLElement | null>) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // The opener, read on the first render: by the time effects run, the
  // panel's autofocus has already moved focus into it.
  const beforeRef = useRef<HTMLElement | null | undefined>(undefined);
  if (beforeRef.current === undefined) beforeRef.current = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null;
  useEffect(() => {
    const inner = ref.current;
    if (!inner) return;
    const card = cardOf(inner);
    const before = beforeRef.current ?? null;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || ofInputMethod(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const list = focusables(card);
      if (list.length === 0) return;
      const first = list[0]!;
      const last = list[list.length - 1]!;
      const at = document.activeElement;
      if (event.shiftKey && (at === first || !card.contains(at))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (at === last || !card.contains(at))) { event.preventDefault(); first.focus(); }
    };
    card.addEventListener('keydown', onKey);
    return () => {
      card.removeEventListener('keydown', onKey);
      // Still in the page: not a close (React StrictMode re-runs effects on a
      // mounted panel in development). Taking focus back would undo autofocus.
      if (card.isConnected) return;
      // Restore only when focus was in the panel (or fell to the page body):
      // a click that moved focus elsewhere keeps it there.
      const active = document.activeElement;
      const lost = !active || active === document.body || !active.isConnected;
      const target = before && before !== document.body && before.isConnected ? before : returnTo?.current;
      if (lost && target?.isConnected) target.focus({ preventScroll: true });
    };
  }, [ref, returnTo]);
}

/**
 * ↑ / ↓ / Home / End over the `[data-nav-item]` elements inside `list`.
 * From `search` (the panel's search box), ↓ enters the list; ↑ on the first
 * item goes back to it. Returns true when it moved focus.
 */
export function moveInList(event: ReactKeyboardEvent, list: HTMLElement | null, search?: HTMLElement | null): boolean {
  if (!list || event.altKey || event.metaKey || event.ctrlKey || ofInputMethod(event)) return false;
  const items = [...list.querySelectorAll<HTMLElement>('[data-nav-item]')].filter(item => !(item as HTMLButtonElement).disabled);
  if (items.length === 0) return false;
  const at = items.indexOf(document.activeElement as HTMLElement);
  let next: HTMLElement | null = null;
  switch (event.key) {
    case 'ArrowDown': next = at < 0 ? items[0]! : items[Math.min(items.length - 1, at + 1)]!; break;
    case 'ArrowUp': next = at <= 0 ? (search ?? items[0]!) : items[at - 1]!; break;
    case 'Home': if (at >= 0) next = items[0]!; break;
    case 'End': if (at >= 0) next = items[items.length - 1]!; break;
    default: return false;
  }
  if (!next) return false;
  event.preventDefault();
  next.focus();
  next.scrollIntoView?.({ block: 'nearest' });
  return true;
}
