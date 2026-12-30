/**
 * Cmd+F (Ctrl+F elsewhere) in a conversation of IM (v0.8.4): search it. The key
 * stays with whoever has a use of their own for it: an open dialog, the Browser
 * panel, the terminal, a file in Panel 2, and any field outside the conversation.
 */
import { useEffect, useRef, type RefObject } from 'react';
import { comboMatches } from '../shortcut-prefs.js';
import { ofInputMethod } from '../ui/LiveInput.js';

export const FIND_COMBO = 'mod+f';
/** On a Mac Ctrl+F moves the caret in a field, and Ctrl+Cmd+F is full screen. */
const otherOnMac = (event: KeyboardEvent) => event.ctrlKey && /mac/i.test(navigator.platform);

export function useFindKey(active: boolean, root: RefObject<HTMLElement | null>, onFind: () => void): void {
  const latest = useRef(onFind);
  latest.current = onFind;
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || ofInputMethod(event) || !comboMatches(event, FIND_COMBO) || otherOnMac(event)) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target && !root.current?.contains(target)) {
        if (target.closest('[data-own-find], [data-testid="panel2-preview"], [data-testid="right-panel"]')) return;
        if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return;
      }
      if (document.querySelector('[aria-modal="true"]')) return;
      const browser = document.querySelector<HTMLElement>('.browser-panel');
      if (browser && browser.offsetParent !== null) return;
      event.preventDefault();
      latest.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [active, root]);
}
