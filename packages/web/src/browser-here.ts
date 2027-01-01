/**
 * The Browser is in one window at a time (v0.8.8), the one that opened it last.
 * In the others there is a note where it would be, and whatever opens it there
 * brings it over first (controllers/use-workbench.ts). An older desktop app has
 * one window, which has it.
 */
import { useSyncExternalStore } from 'react';
import type { GianBrowserApi } from '@gian/shared';
import { desktopBridge } from './desktop-bridge.js';

/** What was drawn last is on screen by then, and a native view that came back, too. */
export const twoFramesLater = (run: () => void): void => { requestAnimationFrame(() => requestAnimationFrame(run)); };

let here: boolean | null = null;
const listeners = new Set<() => void>();

/** The Browser, if this window has it. */
export function browserHere(): GianBrowserApi | undefined {
  const browser = desktopBridge()?.browser;
  if (!browser?.here) return browser;
  if (here === null) {
    here = browser.here();
    browser.onHere?.(now => {
      here = now;
      for (const listener of [...listeners]) listener();
      // The page still lies over this window until the note under it is there.
      if (!now) twoFramesLater(() => browser.left?.());
    });
  }
  return here ? browser : undefined;
}

export function onBrowserHere(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const useBrowserHere = (): GianBrowserApi | undefined => useSyncExternalStore(onBrowserHere, browserHere, browserHere);
