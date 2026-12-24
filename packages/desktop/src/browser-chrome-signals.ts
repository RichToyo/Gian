/**
 * Small, read-only signals the Browser panel chrome reads from a page:
 * the page icon for its tab, and the two tab-switch keys that must still
 * work while the native page has keyboard focus. Pure helpers so the
 * rules are testable without Electron.
 */

/** Longest http(s) icon URL forwarded to the renderer. */
export const BROWSER_FAVICON_URL_MAX = 2048;
/** Longest inline data: icon forwarded to the renderer (characters). */
export const BROWSER_FAVICON_DATA_MAX = 32 * 1024;

const DATA_IMAGE = /^data:image\/(?:png|gif|jpeg|webp|avif|svg\+xml|x-icon|vnd\.microsoft\.icon)[;,]/i;

/**
 * Pick the page icon from Electron's `page-favicon-updated` list: the first
 * http(s) URL (no embedded credentials) or inline data: image that fits
 * the size cap. Anything else yields null and the tab keeps its letter.
 * Main never fetches the icon; the renderer shows it as a plain image.
 */
export function pickBrowserFavicon(favicons: readonly unknown[]): string | null {
  for (const candidate of favicons) {
    if (typeof candidate !== 'string' || candidate === '') continue;
    if (candidate.startsWith('data:')) {
      if (candidate.length <= BROWSER_FAVICON_DATA_MAX && DATA_IMAGE.test(candidate)) return candidate;
      continue;
    }
    if (candidate.length > BROWSER_FAVICON_URL_MAX) continue;
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    if (parsed.username || parsed.password) continue;
    return parsed.href;
  }
  return null;
}

export interface BrowserTabCycleInput {
  type: string;
  key: string;
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
}

/**
 * Cmd/Ctrl+Option+Left/Right on a focused page: the same keys the panel
 * strip uses to move between Browser tabs. Only these two combos, and only
 * while the Browser panel is shown; every other key reaches the page.
 */
export function browserTabCycleDirection(
  input: BrowserTabCycleInput,
  panelShown: boolean,
): -1 | 1 | null {
  if (!panelShown || input.type !== 'keyDown') return null;
  if (!(input.meta || input.control) || !input.alt || input.shift) return null;
  const key = input.key.toLowerCase();
  if (key === 'arrowleft') return -1;
  if (key === 'arrowright') return 1;
  return null;
}
