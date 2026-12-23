/**
 * Option-click (Alt-click) on a web link opens it in the OS default browser
 * (0.8.3 WS-1). This is the one link-click handler for every surface that
 * renders links: IM messages, Bot and Session transcripts, Markdown preview
 * and File Preview.
 *
 * It is a single capture-phase `click` listener on the document. Capture on
 * the document runs before React's root listeners, so a handled click never
 * reaches the surface's own anchor handler (chat-ui's `WebLink` would
 * otherwise open the built-in Browser). Every other click passes through
 * untouched: plain clicks keep the built-in Browser, and Cmd, Ctrl, Shift
 * and middle clicks keep their current behavior.
 *
 * Only absolute http: and https: links qualify. The raw `href` attribute is
 * parsed with no base URL, so relative links, mailto:, file:, javascript:,
 * data: and app deep links never reach the external opener. The desktop main
 * process validates the URL again before it calls shell.openExternal.
 */

import { desktopBridge, type GianDesktopBridge } from '../desktop-bridge.js';

export interface ExternalLinkEnvironment {
  /** The desktop bridge; undefined on plain browser-hosted web. */
  bridge: () => GianDesktopBridge | undefined;
  /** Opens a new browser tab (the no-bridge fallback). */
  openWindow: (url: string, target: string, features: string) => unknown;
}

const defaultEnvironment: ExternalLinkEnvironment = {
  bridge: desktopBridge,
  openWindow: (url, target, features) => window.open(url, target, features),
};

/** The canonical http(s) URL of a raw href, or null for anything else
 *  (relative links, other schemes, malformed input). */
export function externalWebUrl(href: string | null | undefined): string | null {
  if (typeof href !== 'string' || !href.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.href;
}

/** Option/Alt plus the primary button, and no other modifier. */
export function isOptionPrimaryClick(event: Pick<MouseEvent, 'button' | 'altKey' | 'metaKey' | 'ctrlKey' | 'shiftKey'>): boolean {
  return event.button === 0 && event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey;
}

/** The link element a click landed on, if any (HTML or SVG anchors). */
function anchorFor(target: EventTarget | null): Element | null {
  let node = target as Node | null;
  if (node && node.nodeType !== 1) node = node.parentNode;
  if (!node || node.nodeType !== 1) return null;
  return (node as Element).closest('a[href]');
}

/** Opens an http(s) URL in the OS default browser: through the desktop
 *  bridge when there is one, otherwise in a new browser tab. Returns false
 *  (and opens nothing) for any other URL. */
export function openInDefaultBrowser(url: string, env: ExternalLinkEnvironment = defaultEnvironment): boolean {
  const href = externalWebUrl(url);
  if (!href) return false;
  const bridge = env.bridge();
  const fallback = () => { env.openWindow(href, '_blank', 'noopener,noreferrer'); };
  if (!bridge?.openExternalUrl) {
    fallback();
    return true;
  }
  // A rejected call means this desktop build has no handler for the
  // channel; a new window still reaches the system browser there. A false
  // result means the main process refused the URL: nothing opens.
  try {
    void bridge.openExternalUrl(href).catch(fallback);
  } catch {
    fallback();
  }
  return true;
}

/** The shared decision for one click on a URL: an Option-click on an
 *  http(s) URL opens the default browser and cancels the click. Returns true
 *  when it handled the click. Controls that hold a URL without being an
 *  anchor (Bot Activity result chips) call this from their own onClick. */
export function handleUrlClick(
  event: MouseEvent,
  url: string | null | undefined,
  env: ExternalLinkEnvironment = defaultEnvironment,
): boolean {
  if (event.defaultPrevented || !isOptionPrimaryClick(event)) return false;
  const href = externalWebUrl(url);
  if (!href) return false;
  // Chromium's own Alt-click downloads the link target; cancel it, and keep
  // the surface's handler from also opening the built-in Browser.
  event.preventDefault();
  event.stopPropagation();
  return openInDefaultBrowser(href, env);
}

/** The shared link-click handler (document capture phase). Returns true
 *  when it handled the click. */
export function handleLinkClick(event: MouseEvent, env: ExternalLinkEnvironment = defaultEnvironment): boolean {
  if (event.defaultPrevented || !isOptionPrimaryClick(event)) return false;
  const anchor = anchorFor(event.target);
  if (!anchor) return false;
  return handleUrlClick(event, anchor.getAttribute('href'), env);
}

/** Installs the handler on a document; returns the uninstaller. */
export function installLinkClickHandler(
  doc: Document = document,
  env: ExternalLinkEnvironment = defaultEnvironment,
): () => void {
  const listener = (event: MouseEvent) => { handleLinkClick(event, env); };
  doc.addEventListener('click', listener, true);
  return () => doc.removeEventListener('click', listener, true);
}
