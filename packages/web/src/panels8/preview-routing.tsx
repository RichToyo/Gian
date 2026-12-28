import { createContext, lazy, Suspense, useContext, useEffect, useState } from 'react';
import { MarkdownText } from '@gian/chat-ui';
import { Download, ExternalLink } from 'lucide-react';
import { fmtBytes, kindOf } from '../attachments.js';
import { useT } from '../i18n/index.js';
import { askFile, checkFile, previewKind, readFileText, readPdf, useFileGone, useSaveFile, type FileInfo } from './shared-file.js';
import { FilePath, ToolRow } from '../components/DocParts.js';
import { Button, EmptyLine, EmptyState } from '../ui/index.js';

const CodeEditor = lazy(() => import('../editor/CodeEditor.js').then(module => ({ default: module.CodeEditor })));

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
  /** Its MIME type and its size, when the message says them. */
  type?: string;
  size?: number;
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
  return <EmptyState kind="unavailable" role="status" title={text} description={name} data-testid={testId} />;
}

/** Reads a file for its page; `null` from `read`: it isn't what its name says. */
function useRead<T>(url: string, read: (url: string, signal: AbortSignal) => Promise<T | 'gone' | null>): [T | 'loading' | 'failed' | 'none', () => void] {
  const [found, setFound] = useState<T | 'loading' | 'failed' | 'none'>('loading');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFound('loading');
    void read(url, controller.signal).then(
      result => { if (!controller.signal.aborted) setFound(result === null || result === 'gone' ? 'none' : result); },
      () => { if (!controller.signal.aborted) setFound('failed'); },
    );
    return () => controller.abort();
  }, [url, read, attempt]);
  return [found, () => setAttempt(value => value + 1)];
}

function Loading() {
  const t = useT();
  return <EmptyLine middle busy role="status">{t('im.history.loading')}</EmptyLine>;
}

function Failed({ again }: { again: () => void }) {
  const t = useT();
  return (
    <EmptyState kind="unavailable" role="alert" title={t('im.history.failed')}
                action={<Button size="sm" onClick={again}>{t('im.search.tryAgain')}</Button>} />
  );
}

/** A file that can't be shown: what it is, and how to get it. */
function AttachmentNone({ url, name, info, size }: { url: string; name: string; info?: FileInfo; size?: number | undefined }) {
  const t = useT();
  const save = useSaveFile();
  const [asked, setAsked] = useState<FileInfo | null>(null);
  const ask = !info && url.startsWith('/api/');
  useEffect(() => {
    if (!ask) return;
    let shown = true;
    void askFile(url).then(found => { if (shown && typeof found !== 'string') setAsked(found); });
    return () => { shown = false; };
  }, [ask, url]);
  const bytes = (info ?? asked)?.size || size;
  return (
    <EmptyState kind="unavailable" role="status" title={name} data-testid="preview-attachment-none"
                description={<><span className="p8-attachment-kind">{[kindOf(name, false, t), bytes ? fmtBytes(bytes) : null].filter(Boolean).join(' · ')}</span>{t('preview.attachment.none')}</>}
                {...(isSafeBrowserUrl(url) && { action: <Button icon={<Download />} onClick={() => { void save({ url, name }); }}>{t('sheet.download')}</Button> })} />
  );
}

/** The beginning of a text file (shared-file.ts): Markdown as it is meant, code
 *  and a drawing as in a file's own tab. A drawing is a picture: its scripts
 *  never run and it loads nothing. */
function AttachmentText({ url, name, as }: { url: string; name: string; as: 'markdown' | 'code' | 'svg' | 'text' }) {
  const t = useT();
  const [read, again] = useRead(url, readFileText);
  const [broken, setBroken] = useState(false);
  if (read === 'loading') return <Loading />;
  if (read === 'none' || broken) return <AttachmentNone url={url} name={name} />;
  if (read === 'failed') return <Failed again={again} />;
  if (as === 'svg') {
    return <div className="doc-body doc-picture"><img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(read.text)}`} alt={name} onError={() => setBroken(true)} /></div>;
  }
  const cut = read.cut && <p className="p8-attachment-cut" role="status">{t('preview.attachment.cut')}</p>;
  if (as === 'code') {
    return (
      <div className="file-editor p8-attachment-code" data-testid="preview-attachment-code">
        {cut}
        <div className="file-source">
          <Suspense fallback={<Loading />}>
            <CodeEditor path={name} modelKey={`attachment-${url.replace(/[^A-Za-z0-9_-]/g, '_')}`} readOnly value={read.text} revision={0} onChange={() => undefined} onSave={() => undefined} />
          </Suspense>
        </div>
      </div>
    );
  }
  return (
    <div className="p8-attachment-text" data-testid="preview-attachment-text" tabIndex={0} aria-label={name}>
      {cut}
      {as === 'markdown' ? <div className="md-preview"><MarkdownText>{read.text}</MarkdownText></div> : <pre>{read.text}</pre>}
    </div>
  );
}

/**
 * A PDF in the browser's own viewer. It gets the bytes and not the Host's
 * address, which is an answer to save. The viewer is a page of its own: what
 * the file brings along never runs in Gian's. Its bar is off, ours is there.
 */
function AttachmentPdf({ url, name }: { url: string; name: string }) {
  const [read, again] = useRead(url, readPdf);
  const [page, setPage] = useState<string | null>(null);
  useEffect(() => {
    if (typeof read === 'string') return;
    const made = URL.createObjectURL(read);
    setPage(made);
    return () => { setPage(null); URL.revokeObjectURL(made); };
  }, [read]);
  if (read === 'none') return <AttachmentNone url={url} name={name} />;
  if (read === 'failed') return <Failed again={again} />;
  if (read === 'loading' || !page) return <Loading />;
  return <iframe className="p8-attachment-pdf" data-testid="preview-attachment-pdf" title={name} src={`${page}#toolbar=0&navpanes=0`} />;
}

/** A browser that saves PDFs instead of showing them would save this one, too. */
const showsPdf = () => navigator.pdfViewerEnabled === true;
/** The Host gives other pictures as a file to save. */
const opensInBrowser = (name: string, type: string) => /^image\/(png|jpeg|gif|webp)\b/i.test(type) || (!type && !/\.bmp$/i.test(name));

/** A sent file in Preview: a picture fits the panel, a PDF, a text and code can
 *  be read, and anything else says what it is; with Download for every kind. */
export function AttachmentPreviewView({ name, url, type = '', size }: { name: string; url: string; type?: string; size?: number }) {
  const t = useT();
  const save = useSaveFile();
  const gone = useFileGone(url);
  const safeUrl = isSafeBrowserUrl(url) && !gone;
  const [broken, setBroken] = useState(false);
  // Neither its name nor the message says what it is: the Host knows.
  const ask = !type && previewKind(name, '') === 'none' && url.startsWith('/api/');
  const [told, setTold] = useState<FileInfo | 'failed' | null>(null);
  useEffect(() => {
    if (!ask) return;
    let shown = true;
    void askFile(url).then(found => { if (shown && found !== 'gone') setTold(found); });
    return () => { shown = false; };
  }, [ask, url]);
  const info = ask && told && told !== 'failed' ? told : undefined;
  const known = type || (info?.type ?? '');
  const kind = previewKind(name, known);
  // A key, a clipping without a name: what is not from the Host is a picture.
  const picture = !broken && (kind === 'image' || (kind === 'none' && !type && !ask && !/\.[a-z0-9]+$/i.test(name)));
  return (
    <div className="doc-view p8-attachment-wrap" data-testid="preview-attachment">
      {safeUrl && (
        <ToolRow>
          <FilePath path={name} />
          <span className="tool-gap" />
          <span className="tool-actions">
            {picture && opensInBrowser(name, known) && (
              <Button size="sm" variant="ghost" icon={<ExternalLink />} onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}>{t('sheet.openInBrowser')}</Button>
            )}
            <Button size="sm" variant="ghost" icon={<Download />} onClick={() => { void save({ url, name }); }}>{t('sheet.download')}</Button>
          </span>
        </ToolRow>
      )}
      {gone ? <AttachmentNote text={t('im.history.gone')} name={name} testId="preview-attachment-gone" />
        : ask && told === null ? <Loading />
        : picture ? <div className="doc-body doc-picture"><img src={url} alt={name} onError={() => { void checkFile(url); setBroken(true); }} /></div>
        : kind === 'pdf' && showsPdf() ? <AttachmentPdf url={url} name={name} />
        : kind !== 'none' && kind !== 'image' && kind !== 'pdf' ? <AttachmentText url={url} name={name} as={kind} />
        : <AttachmentNone url={url} name={name} size={size} {...(info && { info })} />}
    </div>
  );
}
