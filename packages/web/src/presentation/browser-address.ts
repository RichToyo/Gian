/** Address-bar normalization. This is intentionally a URL bar, not a search
 * box: ambiguous text fails visibly instead of being sent to a third party. */
export function normalizeBrowserAddress(input: string): string | null {
  const value = input.trim();
  if (!value) return null;

  let candidate = value;
  if (/^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0)(?::\d+)?(?:[/?#]|$)/i.test(value)) {
    candidate = `http://${value}`;
  } else if (/^\[::1\](?::\d+)?(?:[/?#]|$)/i.test(value)) {
    candidate = `http://${value}`;
  } else if (!/^[a-z][a-z\d+.-]*:\/\//i.test(value)) {
    candidate = `https://${value}`;
  }

  try {
    const url = new URL(candidate);
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'gian-browser:') {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

/** How the address bar labels the page's connection. `local` covers loopback
 *  hosts and Gian's own project previews; `blank` is a tab with no page. */
export type BrowserAddressSecurity = 'secure' | 'insecure' | 'local' | 'blank';

/** The resting (not editing) address display: the host is emphasized and
 *  the rest of the URL is softened. `https://` is implied by the secure
 *  indicator and left out; any other scheme stays visible. */
export interface BrowserAddressDisplay {
  security: BrowserAddressSecurity;
  /** Scheme prefix kept visible (`http://`), or '' when implied. */
  prefix: string;
  /** Host (with port), or the whole value when it is not a parseable URL. */
  host: string;
  /** Path, query and fragment; '' for a bare `/`. */
  rest: string;
}

const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])$/i;

export function describeBrowserAddress(input: string): BrowserAddressDisplay {
  const value = input.trim();
  if (!value || value === 'about:blank') return { security: 'blank', prefix: '', host: '', rest: '' };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { security: 'blank', prefix: '', host: value, rest: '' };
  }
  const rest = `${url.pathname === '/' ? '' : url.pathname}${url.search}${url.hash}`;
  if (url.protocol === 'gian-browser:') {
    // Project previews: the host is an opaque site id, so the file path leads.
    let path = url.pathname.replace(/^\/+/, '');
    try { path = decodeURIComponent(path); } catch { /* keep the encoded path */ }
    return { security: 'local', prefix: '', host: path || url.host, rest: `${url.search}${url.hash}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { security: 'insecure', prefix: `${url.protocol}//`, host: url.host, rest };
  }
  if (LOOPBACK_HOST.test(url.hostname)) {
    return { security: 'local', prefix: url.protocol === 'https:' ? '' : 'http://', host: url.host, rest };
  }
  return url.protocol === 'https:'
    ? { security: 'secure', prefix: '', host: url.host, rest }
    : { security: 'insecure', prefix: 'http://', host: url.host, rest };
}

/** One-letter monogram standing in for a page icon: the first letter or
 *  digit of the host without a leading `www.`; null for a blank tab. */
export function browserMonogram(input: string): string | null {
  let host = '';
  try {
    const url = new URL(input.trim());
    if (url.protocol === 'gian-browser:') host = url.pathname.split('/').filter(Boolean).at(-1) ?? '';
    else if (url.protocol === 'http:' || url.protocol === 'https:') host = url.hostname;
  } catch {
    return null;
  }
  const match = host.replace(/^www\./i, '').match(/[\p{L}\p{N}]/u);
  return match ? match[0]!.toLocaleUpperCase('en-US') : null;
}

/** A stable 0..5 tint slot per host, so tabs from one site share a colour. */
export function browserMonogramTint(input: string): number {
  let host = '';
  try {
    host = new URL(input.trim()).hostname.replace(/^www\./i, '');
  } catch {
    return 0;
  }
  let hash = 0;
  for (const char of host) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return hash % 6;
}
