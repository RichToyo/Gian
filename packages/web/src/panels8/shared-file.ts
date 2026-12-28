/**
 * A file somebody shared in a conversation: the Host keeps it, and it can be
 * gone (its message stays). What found that out says so here, and every place
 * that shows the file knows (`useFileGone`).
 */
import { useCallback, useSyncExternalStore } from 'react';
import { hostFetch } from '../api.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';

const gone = new Set<string>();
const listeners = new Set<() => void>();
/** One file has two addresses: the conversation's, and the one of its message. */
const fileOf = (url: string) => url.replace(/\/entries\/[^/]+(?=\/attachments\/)/, '');

export function markFileGone(url: string): void {
  if (gone.has(fileOf(url))) return;
  gone.add(fileOf(url));
  for (const listener of [...listeners]) listener();
}

export function useFileGone(url: string): boolean {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => gone.has(fileOf(url)),
    () => false,
  );
}

export interface FileInfo { type: string; size: number }

/** Asks the Host about a file, without reading it. */
export async function askFile(url: string): Promise<FileInfo | 'gone' | 'failed'> {
  try {
    const response = await hostFetch(url, { method: 'HEAD' });
    if (response.status === 404) { markFileGone(url); return 'gone'; }
    return response.ok ? { type: response.headers.get('content-type') ?? '', size: Number(response.headers.get('content-length')) || 0 } : 'failed';
  } catch { return 'failed'; }
}

/** Whether the Host still has it. */
export async function checkFile(url: string): Promise<'there' | 'gone' | 'failed'> {
  const found = await askFile(url);
  return typeof found === 'string' ? found : 'there';
}

/** Saves the file where the browser saves; never the Host's answer to a file it doesn't have. */
export async function downloadFile(file: { url: string; name: string }): Promise<'started' | 'gone' | 'failed'> {
  const found = await checkFile(file.url);
  if (found !== 'there') return found;
  const link = document.createElement('a');
  link.href = `${file.url}${file.url.includes('?') ? '&' : '?'}download=1`;
  link.download = file.name;
  document.body.append(link);
  link.click();
  link.remove();
  return 'started';
}

/** Download, with a word when the file is gone or the Host doesn't answer. */
export function useSaveFile(): (file: { url: string; name: string }) => Promise<void> {
  const t = useT();
  return useCallback(async file => {
    const result = await downloadFile(file);
    if (result !== 'started') toast({ kind: 'error', message: t(result === 'gone' ? 'im.history.goneNamed' : 'im.history.downloadFailed').replace('{name}', () => file.name || t('im.history.unnamed')) });
  }, [t]);
}

const CODE = /\.(jsonl?|ya?ml|toml|xml|html?|css|scss|[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|zsh|sql|vue|svelte|diff|patch)$/i;

export type PreviewKind = 'image' | 'svg' | 'markdown' | 'code' | 'text' | 'pdf' | 'none';

/** What Preview can show of a file, by its type and its name. */
export function previewKind(name: string, type: string): PreviewKind {
  const mime = type.split(';')[0]!.trim().toLowerCase();
  // A drawing is a text; the Host calls it one, too.
  if (mime === 'image/svg+xml' || /\.svg$/i.test(name)) return 'svg';
  if (mime.startsWith('image/') || (!mime && /\.(png|jpe?g|gif|webp|bmp)$/i.test(name))) return 'image';
  if (/\.(md|markdown)$/i.test(name) || mime === 'text/markdown') return 'markdown';
  if (mime === 'application/pdf' || /\.pdf$/i.test(name)) return 'pdf';
  if (CODE.test(name)) return 'code';
  if (mime.startsWith('text/') || /^application\/(json|xml|yaml|x-yaml|toml|javascript|x-sh|sql)$/.test(mime) || /\+(json|xml)$/.test(mime)
    || /\.(txt|log|csv|tsv|ini|env)$/i.test(name)) return 'text';
  return 'none';
}

/** Preview reads this much of a text; the rest is in the file. */
export const PREVIEW_TEXT_BYTES = 512 * 1024;

/** The beginning of a text file; null when it isn't text after all. */
export async function readFileText(url: string, signal: AbortSignal): Promise<{ text: string; cut: boolean } | 'gone' | null> {
  const response = await hostFetch(url, { signal });
  if (response.status === 404) { markFileGone(url); return 'gone'; }
  if (!response.ok || !response.body) throw new Error(`Request failed (${response.status})`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size > PREVIEW_TEXT_BYTES) { cut = true; void reader.cancel().catch(() => undefined); break; }
  }
  const bytes = new Uint8Array(Math.min(size, PREVIEW_TEXT_BYTES));
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk.subarray(0, bytes.length - at), at); at += chunk.length; if (at >= bytes.length) break; }
  if (bytes.includes(0)) return null;
  return { text: new TextDecoder().decode(bytes), cut };
}

/** The bytes of a PDF, as a page of the browser's own viewer; null when it is something else. */
export async function readPdf(url: string, signal: AbortSignal): Promise<Blob | 'gone' | null> {
  const response = await hostFetch(url, { signal });
  if (response.status === 404) { markFileGone(url); return 'gone'; }
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  const bytes = await response.arrayBuffer();
  // The mark of a PDF stands near its beginning.
  if (!new TextDecoder('latin1').decode(bytes.slice(0, 1024)).includes('%PDF-')) return null;
  return new Blob([bytes], { type: 'application/pdf' });
}
