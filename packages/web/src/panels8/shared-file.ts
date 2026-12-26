/**
 * A file somebody shared in a conversation: the Host keeps it, and it can be
 * gone (its message stays). What found that out says so here, and every place
 * that shows the file knows (`useFileGone`).
 */
import { useSyncExternalStore } from 'react';
import { hostFetch } from '../api.js';

const gone = new Set<string>();
const listeners = new Set<() => void>();

export function markFileGone(url: string): void {
  if (gone.has(url)) return;
  gone.add(url);
  for (const listener of [...listeners]) listener();
}

export function useFileGone(url: string): boolean {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => gone.has(url),
    () => false,
  );
}

/** Asks the Host whether it still has the file, without reading it. */
export async function checkFile(url: string): Promise<'there' | 'gone' | 'failed'> {
  try {
    const response = await hostFetch(url, { method: 'HEAD' });
    if (response.status === 404) { markFileGone(url); return 'gone'; }
    return response.ok ? 'there' : 'failed';
  } catch { return 'failed'; }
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

/** What Preview can show of a file, by its type and its name. */
export function previewKind(name: string, type: string): 'image' | 'markdown' | 'text' | 'none' {
  const mime = type.split(';')[0]!.trim().toLowerCase();
  if (mime.startsWith('image/') || (!mime && /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(name))) return 'image';
  if (/\.(md|markdown)$/i.test(name) || mime === 'text/markdown') return 'markdown';
  if (mime.startsWith('text/') || /^application\/(json|xml|yaml|x-yaml|toml|javascript|x-sh|sql)$/.test(mime) || /\+(json|xml)$/.test(mime)
    || /\.(txt|log|csv|tsv|json|jsonl|ya?ml|toml|ini|env|xml|html?|css|scss|[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|zsh|sql|vue|svelte|diff|patch)$/i.test(name)) return 'text';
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
