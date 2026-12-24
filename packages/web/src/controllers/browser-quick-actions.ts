/**
 * Browser panel quick actions that do not change the page: copy the page
 * link and copy a screenshot of the visible page.
 *
 * Both reuse what the engine already exposes: the panel's current state URL
 * and the main-owned bounded viewport capture (`capturePageScreenshot`, the
 * same PNG "Attach screenshot" uploads). The rest of the quick actions are
 * existing paths called from the panel: `browser.openExternal` (operation),
 * find in page and zoom (bridge). Nothing new is wired into the engine.
 */
import type { GianBrowserApi } from '@gian/shared';

export interface BrowserClipboard {
  writeText(text: string): Promise<void>;
  /** Writes one PNG image. */
  writeImage(png: Blob): Promise<void>;
}

/** The renderer clipboard (async Clipboard API). */
export function systemClipboard(): BrowserClipboard | null {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (!clipboard) return null;
  return {
    writeText: text => clipboard.writeText(text),
    writeImage: async png => {
      if (typeof ClipboardItem === 'undefined' || typeof clipboard.write !== 'function') {
        throw new Error('Image clipboard is not available');
      }
      await clipboard.write([new ClipboardItem({ 'image/png': png })]);
    },
  };
}

export type BrowserCopyResult = 'copied' | 'nothing' | 'failed';

export async function copyBrowserPageUrl(
  url: string,
  clipboard: BrowserClipboard | null,
): Promise<BrowserCopyResult> {
  if (!url.trim()) return 'nothing';
  if (!clipboard) return 'failed';
  try {
    await clipboard.writeText(url);
    return 'copied';
  } catch {
    return 'failed';
  }
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mimeType });
}

export async function copyBrowserPageScreenshot(
  browser: Pick<GianBrowserApi, 'capturePageScreenshot'>,
  tabId: string,
  clipboard: BrowserClipboard | null,
): Promise<BrowserCopyResult> {
  if (!clipboard) return 'failed';
  try {
    const capture = await browser.capturePageScreenshot(tabId);
    if (!capture) return 'failed';
    await clipboard.writeImage(base64ToBlob(capture.base64, capture.mimeType));
    return 'copied';
  } catch {
    return 'failed';
  }
}
