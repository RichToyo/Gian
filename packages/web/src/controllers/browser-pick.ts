/**
 * An element that somebody picks in a page, for the composer of a session. The
 * pick belongs to the window that asked, not to its Browser panel: the Browser
 * may be in another window by the time the element is clicked (v0.8.8).
 */
import type { GianBrowserApi } from '@gian/shared';
import { injectComposerContextItems } from '../components/Composer.js';

let asked: { tabId: string; sessionId: string; full: () => void } | null = null;
let listening: { browser: GianBrowserApi; stop: () => void } | null = null;

/** The next element picked in this tab goes to the session. `full`: its composer has no room for it. */
export function askForElement(browser: GianBrowserApi, tabId: string, sessionId: string, full: () => void): void {
  asked = { tabId, sessionId, full };
  if (listening?.browser === browser) return;
  listening?.stop();
  const stop = browser.subscribeElement((from, capture) => {
    if (asked?.tabId !== from) return;
    const { sessionId: target, full: noRoom } = asked;
    asked = null;
    if (!injectComposerContextItems(target, [{ type: 'browserElement', id: crypto.randomUUID(), ...capture }])) noRoom();
  });
  listening = { browser, stop };
}

/** Nobody waits for one any more. */
export function forgetElement(): void {
  asked = null;
}
