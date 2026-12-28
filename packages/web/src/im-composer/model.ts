/**
 * The IM composer's draft and send payload (bot DM, channel and thread).
 *
 * Five inputs, nothing else: Markdown text; images (picked, dropped or
 * pasted); clipboard screenshots (a pasted image with no name of its own);
 * a large paste, folded into a `pastedText` context item; and local files
 * and folders by absolute path — images as `localImage` items, the rest as
 * `file` / `folder` context items. Nothing on disk is copied: only a
 * clipboard image (no path) is uploaded.
 *
 * The payload has the shape Worker sessions already accept: `items`
 * (localImage / localFile), `context_items` (pastedText / file / folder) and
 * `composer_document` (the text, then one reference per attachment and
 * context item, in the order the chips show).
 */
import {
  formatTime,
  MAX_MESSAGE_CONTEXT_ITEMS,
  MAX_PASTED_TEXT_BYTES,
  type ComposerDocument,
  type FileContextItem,
  type FolderContextItem,
  type InputItem,
  type MessageContextItem,
  type PastedTextContextItem,
} from '@gian/shared';
import { attachmentInputItem, isNativeImageMime } from '../attachments.js';

/** A paste this long (or longer) folds into a chip (same rule as the Worker composer). */
export const FOLD_MIN_CHARS = 800;
export const FOLD_MIN_LINES = 8;

export type UploadState = 'uploading' | 'ready' | 'failed';

/** A file whose bytes go to the Host attachment store (an image or a file). */
export interface ImUpload {
  id: string;
  kind: 'image' | 'file';
  /** Where it came from: a clipboard screenshot is labelled as one. */
  source: 'pick' | 'drop' | 'paste' | 'screenshot';
  name: string;
  mime: string;
  size: number;
  /** Local preview (object URL) for images. */
  previewUrl: string | null;
  state: UploadState;
  /** Host store path once uploaded. */
  path: string | null;
  error: string | null;
  /** The desktop still looks whether it is a file or a folder: no kind to show, nothing to send yet. */
  waiting?: true;
  /** A paste over the per-item cap, stored as a text attachment: shown as a
   *  folded paste (the owner never sees a "file"). */
  paste?: { text: string; lineCount: number; byteSize: number };
}

/** The name a paste over the cap is stored under (as the Worker composer does). */
export const storedPasteName = (at = Date.now()): string => `pasted-text-${at}.txt`;
export const isStoredPasteName = (name: string): boolean => /^pasted-text-\d+\.txt$/.test(name);

export type PathItem = FileContextItem | FolderContextItem;

export interface ImParts {
  uploads: ImUpload[];
  pastes: PastedTextContextItem[];
  paths: PathItem[];
}

export const NO_PARTS: ImParts = { uploads: [], pastes: [], paths: [] };

export const hasParts = (parts: ImParts): boolean => parts.uploads.length + parts.pastes.length + parts.paths.length > 0;

/** Still uploading, or an upload that failed: the draft cannot go yet. */
export const uploadsPending = (parts: ImParts): boolean => parts.uploads.some(upload => upload.state !== 'ready');

export const contextCount = (parts: ImParts): number => parts.pastes.length + parts.paths.length;

let ids = 0;
export const partId = (): string =>
  globalThis.crypto?.randomUUID?.() ?? `im-${Date.now().toString(36)}-${(ids += 1).toString(36)}`;

const byteSize = (text: string): number => new TextEncoder().encode(text).byteLength;
const lineCount = (text: string): number => text.split(/\r\n|\r|\n/).length;

/** An absolute local path (POSIX or Windows), one per line. */
const ABSOLUTE = /^(\/[^\0\n]*|[A-Za-z]:\\[^\0\n]*|~\/[^\0\n]*)$/;

/** The lines of a paste when every one is an absolute path (Finder's
 *  "Copy as Pathname", a terminal), else null. Quotes are stripped. */
export function pastedPaths(text: string): string[] | null {
  const lines = text.split(/\r\n|\r|\n/).map(line => line.trim().replace(/^(['"])(.*)\1$/, '$2')).filter(Boolean);
  if (lines.length === 0 || lines.length > MAX_MESSAGE_CONTEXT_ITEMS) return null;
  return lines.every(line => ABSOLUTE.test(line) && !/\s{2,}/.test(line)) ? lines : null;
}

const baseName = (path: string): string => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;

/** A path item: a trailing separator marks a folder, else a file. */
export function pathItem(path: string): PathItem {
  const folder = /[\\/]$/.test(path);
  const clean = folder && path.length > 1 ? path.replace(/[\\/]+$/, '') : path;
  return folder
    ? { type: 'folder', id: partId(), path: clean, name: baseName(clean) }
    : { type: 'file', id: partId(), path: clean, name: baseName(clean) };
}

export type PasteAction =
  | { kind: 'inline' }
  | { kind: 'paths'; paths: PathItem[] }
  | { kind: 'fold'; item: PastedTextContextItem }
  /** Over the pasted-text cap: stored as a text attachment in the session
   *  store (clipboard text has no Host path), shown as a paste. */
  | { kind: 'store'; file: File; paste: NonNullable<ImUpload['paste']> };

/** What a text paste becomes: paths, a folded chip, ordinary text, or —
 *  over the pasted-text cap — a stored text attachment. */
export function classifyPaste(text: string, parts: ImParts): PasteAction {
  if (!text) return { kind: 'inline' };
  const room = MAX_MESSAGE_CONTEXT_ITEMS - contextCount(parts);
  const paths = pastedPaths(text);
  if (paths && paths.length <= room) {
    const known = new Set(parts.paths.map(item => item.path));
    return { kind: 'paths', paths: paths.filter(path => !known.has(path)).map(pathItem) };
  }
  const lines = lineCount(text);
  if (text.length < FOLD_MIN_CHARS && lines < FOLD_MIN_LINES) return { kind: 'inline' };
  const size = byteSize(text);
  if (size > MAX_PASTED_TEXT_BYTES) {
    return { kind: 'store', file: new File([text], storedPasteName(), { type: 'text/plain' }), paste: { text, lineCount: lines, byteSize: size } };
  }
  if (room <= 0) return { kind: 'inline' };
  return { kind: 'fold', item: { type: 'pastedText', id: partId(), text, lineCount: lines, byteSize: size } };
}

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
};

/** An image type from a file name ('' when it is not a picture the agents read). */
export function mimeForName(name: string): string {
  return IMAGE_TYPES[name.split('.').pop()?.toLowerCase() ?? ''] ?? '';
}

/** A clipboard image without a name of its own is a screenshot. */
export function isScreenshotPaste(file: File): boolean {
  return !file.name || /^image\.(png|jpe?g|gif|webp|tiff?)$/i.test(file.name);
}

const pad = (n: number) => String(n).padStart(2, '0');
export function screenshotName(at: Date, taken: ReadonlySet<string>, mime = 'image/png'): string {
  // As the Mac names its own: no colon in a file name.
  const time = formatTime(at, true).replaceAll(':', '.').replace('\u00a0', ' ');
  const stem = `Screenshot ${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} at ${time}`;
  const ext = mime === 'image/jpeg' ? 'jpg' : 'png';
  let name = `${stem}.${ext}`;
  for (let n = 2; taken.has(name); n += 1) name = `${stem} (${n}).${ext}`;
  return name;
}

/** A new upload chip for `file`. */
export function uploadFor(file: File, source: ImUpload['source'], name = file.name): ImUpload {
  const image = isNativeImageMime(file.type);
  return {
    id: partId(), kind: image ? 'image' : 'file', source, name, mime: file.type || 'application/octet-stream', size: file.size,
    previewUrl: image && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : null,
    state: 'uploading', path: null, error: null,
  };
}

/** The card of a thing nobody has looked at yet. */
export const waitingFor = (name: string, source: ImUpload['source']): ImUpload =>
  ({ id: partId(), kind: 'file', source, name, mime: '', size: 0, previewUrl: null, state: 'uploading', path: null, error: null, waiting: true });

/** First non-empty line of a folded paste, for its chip. */
export function pastePreview(item: PastedTextContextItem, max = 80): string {
  const first = item.text.split(/\r\n|\r|\n/).find(line => line.trim()) ?? '';
  const line = first.trim().replace(/\s+/g, ' ');
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The parent folder of a path, as its last two folders (`…/packages/desktop`);
 *  the chip shows the full path on hover. */
export function parentFolder(path: string): string {
  const folders = path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  folders.pop();
  if (folders.length === 0) return '/';
  if (folders.length <= 2) return `${path.startsWith('/') ? '/' : ''}${folders.join('/')}`;
  return `…/${folders.slice(-2).join('/')}`;
}

export interface ImPayload {
  text: string;
  items: InputItem[];
  context_items: MessageContextItem[];
  composer_document: ComposerDocument;
}

/** The send payload for a draft whose uploads are all ready. */
export function buildPayload(text: string, parts: ImParts): ImPayload {
  const ready = parts.uploads.filter(upload => upload.state === 'ready' && upload.path);
  const items = ready.map(upload => attachmentInputItem({ path: upload.path!, name: upload.name, mime: upload.mime, size: upload.size }));
  const context_items: MessageContextItem[] = [...parts.pastes, ...parts.paths];
  const segments: ComposerDocument['segments'] = [];
  if (text) segments.push({ type: 'text', text });
  let images = 0;
  for (const upload of ready) {
    const label = upload.kind === 'image' ? `image${(images += 1)}`
      : upload.paste ? `Pasted text (${upload.paste.lineCount} lines)` : upload.name;
    segments.push({ type: 'reference', id: upload.id, referenceType: 'attachment', label });
  }
  for (const item of context_items) {
    const label = item.type === 'pastedText' ? `Pasted text (${item.lineCount} lines)` : item.type === 'file' || item.type === 'folder' ? item.name : item.id;
    segments.push({ type: 'reference', id: item.id, referenceType: 'context', label, ...(item.type === 'file' ? { kind: 'file' as const } : {}) });
  }
  return { text, items, context_items, composer_document: { version: 1, segments } };
}

/** The composer fields of an owner send (0.7.4 channel post / reply, 0.7.3
 *  bot DM post and thread reply): `items`, `context_items` and — whenever
 *  there are chips — the `composer_document` that places them. A plain text
 *  message sends none of them. */
export interface ComposerSendFields {
  items?: InputItem[];
  context_items?: MessageContextItem[];
  composer_document?: ComposerDocument;
}

export function ownerSendFields(payload: ImPayload): ComposerSendFields {
  const chips = payload.items.length + payload.context_items.length > 0;
  return {
    ...(payload.items.length ? { items: payload.items } : {}),
    ...(payload.context_items.length ? { context_items: payload.context_items } : {}),
    ...(chips ? { composer_document: payload.composer_document } : {}),
  };
}

/** The most one owner message or reply may weigh (the Host's body limit on
 *  the message and reply routes). */
export const MAX_SEND_BYTES = 2 * 1024 * 1024;

/** Whether a send fits the routes' body limit (with room for the envelope). */
export function fitsSendLimit(text: string, fields: ComposerSendFields): boolean {
  return new TextEncoder().encode(JSON.stringify({ text, ...fields })).byteLength + 1024 <= MAX_SEND_BYTES;
}

/** Frees the previews of uploads that are gone. */
export function releasePreviews(uploads: readonly ImUpload[]): void {
  for (const upload of uploads) if (upload.previewUrl && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(upload.previewUrl);
}
