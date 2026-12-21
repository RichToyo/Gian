import { createContext, useContext } from 'react';
import { Download, ExternalLink } from 'lucide-react';
import { useT } from '../i18n/index.js';

/**
 * Where a click in a conversation goes (PRD §§4.4, 5.4, Q20; M1.12, M9.7):
 * paths and supported attachments open in Panel 2 › Preview (a single click
 * is an ephemeral tab, a double click or the tab's double click keeps it);
 * web URLs open in Browser. The App provides the route; IM rows (lane B,
 * S03) and sent attachments read it with `usePreviewRoute()`.
 */
export interface AttachmentPreview {
  /** Stable per message and attachment (`${entryId}:${ref}`). */
  key: string;
  name: string;
  url: string;
}

export interface PreviewRoute {
  openPath: (absolutePath: string, options?: { pin?: boolean; line?: number | null }) => void;
  openAttachment: (attachment: AttachmentPreview, options?: { pin?: boolean }) => void;
  /** False when there is no Browser to take it (the caller falls back). */
  openUrl: (url: string) => boolean;
}

export const PreviewRouteContext = createContext<PreviewRoute | null>(null);

export function usePreviewRoute(): PreviewRoute | null {
  return useContext(PreviewRouteContext);
}

export type ImLinkRoute =
  | { kind: 'preview'; path: string; line: number | null }
  | { kind: 'browser'; url: string }
  /** A relative (or `~`) path whose sender workspace is unknown (M1.H3). */
  | { kind: 'unresolved'; path: string };

/** Where an IM link or path chip goes. A relative path resolves against
 *  the sender's workspace when the Host says which one it is; until then
 *  it stays unresolved (M1.H3) instead of guessing a folder. */
export function routeImLink(target: string, context: { senderRoot?: string | null; home?: string | null } = {}): ImLinkRoute {
  const raw = target.trim();
  if (/^https?:\/\//i.test(raw)) return { kind: 'browser', url: raw };
  let path = raw.replace(/^file:\/\//i, '');
  try { path = decodeURI(path); } catch { /* keep as typed */ }
  let line: number | null = null;
  const hash = /#L(\d+)(?:-L?\d+)?$/.exec(path);
  const colon = /:(\d+)(?::\d+)?$/.exec(path);
  if (hash) { line = Number(hash[1]); path = path.slice(0, hash.index); }
  else if (colon) { line = Number(colon[1]); path = path.slice(0, colon.index); }
  if (path.startsWith('~/') || path === '~') {
    if (!context.home) return { kind: 'unresolved', path: raw };
    return { kind: 'preview', path: `${context.home}${path.slice(1)}`, line };
  }
  if (path.startsWith('/')) return { kind: 'preview', path, line };
  if (!context.senderRoot) return { kind: 'unresolved', path: raw };
  const root = context.senderRoot.replace(/\/+$/, '');
  const parts: string[] = root.split('/');
  for (const part of path.replace(/^\.\//, '').split('/')) {
    if (part === '..') { if (parts.length > 1) parts.pop(); }
    else if (part && part !== '.') parts.push(part);
  }
  return { kind: 'preview', path: parts.join('/') || '/', line };
}

/** Route and open an IM link; returns what happened so the row can say
 *  why an unresolved path did nothing. */
export function openImLink(route: PreviewRoute | null, target: string, context: { senderRoot?: string | null; home?: string | null } = {}, pin = false): ImLinkRoute {
  const decision = routeImLink(target, context);
  if (!route) return decision;
  if (decision.kind === 'preview') route.openPath(decision.path, { pin, line: decision.line });
  else if (decision.kind === 'browser' && !route.openUrl(decision.url)) window.open(decision.url, '_blank', 'noopener,noreferrer');
  return decision;
}

function isSafeBrowserUrl(url: string): boolean {
  const trimmed = url.trim();
  return /^https?:\/\//i.test(trimmed) || trimmed.startsWith('/');
}

/** A sent picture in Preview: fit to the panel, with safe browser/download actions. */
export function AttachmentPreviewView({ name, url }: { name: string; url: string }) {
  const t = useT();
  const safeUrl = isSafeBrowserUrl(url);
  return (
    <div className="doc-view p8-attachment-wrap" data-testid="preview-attachment">
      {safeUrl && (
        <div className="fhead">
          <span className="p8-attachment-title">{name}</span>
          <span className="sp" />
          <span className="sheet-content-actions">
            <button
              type="button"
              className="sheet-tabs-act sheet-open-main"
              title={t('sheet.openInBrowser')}
              aria-label={t('sheet.openInBrowser')}
              onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}
            >
              <ExternalLink size={14} aria-hidden />
              <span className="sheet-open-label">{t('sheet.openInBrowser')}</span>
            </button>
            <a
              className="sheet-tabs-act"
              href={url}
              download={name}
              title={t('sheet.download')}
              aria-label={t('sheet.download')}
            >
              <Download size={14} aria-hidden />
            </a>
          </span>
        </div>
      )}
      <figure className="p8-attachment">
        <div className="p8-attachment-stage"><img src={url} alt={name} /></div>
        <figcaption>{name}</figcaption>
      </figure>
    </div>
  );
}
