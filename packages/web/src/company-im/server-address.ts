/**
 * R6-D4: the server address is checked as you type, with the same rule as
 * the Host's `server_url` schema: https, or http only on localhost,
 * 127.0.0.1 or [::1]; the origin only (no path, query, fragment or
 * credentials). The Host's 400 stays the backstop.
 */
export type ServerAddressCheck =
  | { ok: true; origin: string }
  | { ok: false; reason: 'empty' | 'http' | 'origin-only' | 'invalid'; message: string };

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export function checkServerAddress(raw: string): ServerAddressCheck {
  const value = raw.trim();
  if (!value) return { ok: false, reason: 'empty', message: 'Enter the server address.' };
  let url: URL;
  try { url = new URL(value); } catch {
    return { ok: false, reason: 'invalid', message: 'Enter a full address that starts with https://.' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, reason: 'invalid', message: 'Enter a full address that starts with https://.' };
  }
  if (url.username || url.password || !/^https?:\/\/[^\s@/?#\\]+\/?$/i.test(value)) {
    return { ok: false, reason: 'origin-only', message: 'Enter the server address only.' };
  }
  if (url.protocol === 'http:' && !LOOPBACK.has(url.hostname)) {
    return { ok: false, reason: 'http', message: 'Use https://. Plain http:// is allowed only for localhost.' };
  }
  return { ok: true, origin: url.origin };
}
