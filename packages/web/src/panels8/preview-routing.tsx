import { createContext, useContext, useEffect, useState } from 'react';
import { MarkdownText } from '@gian/chat-ui';
import { Download, ExternalLink } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { checkFile, previewKind, readFileText, useFileGone } from './shared-file.js';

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
  /** Its MIME type, when the message says it. */
  type?: string;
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

function AttachmentNote({ text, name, testId }: { text: string; name: string; testId: string }) {
  return <div className="p8-attachment-note" role="status" data-testid={testId}><p>{text}</p><p className="p8-attachment-named">{name}</p></div>;
}

/** The beginning of a text file (shared-file.ts), Markdown as it is meant. */
function AttachmentText({ url, name, markdown }: { url: string; name: string; markdown: boolean }) {
  const t = useT();
  const [read, setRead] = useState<{ text: string; cut: boolean } | 'loading' | 'failed' | 'none'>('loading');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setRead('loading');
    void readFileText(url, controller.signal).then(
      found => { if (!controller.signal.aborted) setRead(found === null || found === 'gone' ? 'none' : found); },
      () => { if (!controller.signal.aborted) setRead('failed'); },
    );
    return () => controller.abort();
  }, [url, attempt]);
  if (read === 'loading') return <p className="p8-attachment-note" role="status">{t('im.history.loading')}</p>;
  if (read === 'none') return <AttachmentNote text={t('preview.attachment.none')} name={name} testId="preview-attachment-none" />;
  if (read === 'failed') {
    return (
      <div className="p8-attachment-note" role="alert"><p>{t('im.history.failed')}</p>
        <button type="button" className="ui-btn ui-btn-sm" onClick={() => setAttempt(value => value + 1)}>{t('im.search.tryAgain')}</button></div>
    );
  }
  return (
    <div className="p8-attachment-text" data-testid="preview-attachment-text" tabIndex={0} aria-label={name}>
      {read.cut && <p className="p8-attachment-cut" role="status">{t('preview.attachment.cut')}</p>}
      {markdown ? <div className="md-preview"><MarkdownText>{read.text}</MarkdownText></div> : <pre>{read.text}</pre>}
    </div>
  );
}

/** A sent file in Preview: a picture fits the panel, a text can be read, and
 *  anything else says that it can't be shown; with safe browser/download actions. */
export function AttachmentPreviewView({ name, url, type = '' }: { name: string; url: string; type?: string }) {
  const t = useT();
  const gone = useFileGone(url);
  const safeUrl = isSafeBrowserUrl(url) && !gone;
  const kind = previewKind(name, type);
  // A key, a clipping without a name: what always opened here is a picture.
  const picture = kind === 'image' || (kind === 'none' && !type && !/\.[a-z0-9]+$/i.test(name));
  // Nothing here reads such a file, so ask whether it is still there before offering its download.
  const unread = kind === 'none' && !picture && url.startsWith('/api/');
  useEffect(() => { if (unread) void checkFile(url); }, [unread, url]);
  return (
    <div className="doc-view p8-attachment-wrap" data-testid="preview-attachment">
      {safeUrl && (
        <div className="fhead">
          <span className="p8-attachment-title">{name}</span>
          <span className="sp" />
          <span className="sheet-content-actions">
            {picture && (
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
            )}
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
      {gone ? <AttachmentNote text={t('im.history.gone')} name={name} testId="preview-attachment-gone" />
        : picture ? (
          <figure className="p8-attachment">
            <div className="p8-attachment-stage"><img src={url} alt={name} onError={() => { void checkFile(url); }} /></div>
            <figcaption>{name}</figcaption>
          </figure>
        )
        : kind === 'none' ? <AttachmentNote text={t('preview.attachment.none')} name={name} testId="preview-attachment-none" />
        : <AttachmentText url={url} name={name} markdown={kind === 'markdown'} />}
    </div>
  );
}
