/**
 * What you wrote in a conversation and have not sent, kept in this browser at
 * once (v0.8.5): the words, the files and pastes, who is meant, "Also send",
 * and sends that did not arrive. The Host gets the words too, 300 ms later,
 * for the other places you use Gian in; a crash or a restart in between, and
 * everything but the words, would be lost without this copy. Files and pastes
 * have a place of their own, written when they change: a letter writes words.
 * It is also how the windows of Gian share a draft (v0.8.8): what one writes
 * here the others show.
 */
import { NO_PARTS, type ImParts, type ImUpload } from '../im-composer/model.js';
import { onStored, THIS_PAGE } from '../other-pages.js';

const DRAFT = 'gian.im.draft.v1.';
const PARTS = 'gian.im.parts.v1.';
/** A send that hasn't arrived, each in a place of its own: two windows never write over each other's. */
const UNSENT = 'gian.im.unsent.v2.';
/** All of them as v0.8.6 and older read them, for the way back to one. */
const UNSENT_LIST = 'gian.im.unsent.v1';

/** An upload that was running when the app closed; the chip says it in the reader's words. */
export const INTERRUPTED = 'interrupted';

const store = (): Storage | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };

/** A preview belongs to the window it was made in, and so does an upload that is still running. */
const portable = (parts: ImParts): ImParts => ({ ...parts, uploads: parts.uploads.map(({ by = THIS_PAGE, ...upload }) => ({ ...upload, previewUrl: null, ...(upload.state === 'uploading' ? { by } : {}) })) });
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const named = (value: unknown): boolean => typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'string';

/** The files and pastes as they can be used again: an upload that never ended has failed, unless a window may still be at it (`by`). */
export function restoredParts(value: unknown): ImParts {
  const { uploads, pastes, paths } = (value ?? {}) as Partial<Record<keyof ImParts, unknown>>;
  return {
    uploads: (listOf(uploads).filter(named) as ImUpload[]).map(upload => (upload.state === 'uploading' && !upload.by ? { ...upload, state: 'failed', error: INTERRUPTED } : upload)),
    pastes: listOf(pastes).filter(named) as ImParts['pastes'],
    paths: listOf(paths).filter(named) as ImParts['paths'],
  };
}

export interface KeptDraft {
  text: string;
  also: boolean;
  parts: ImParts;
  mentionedBotIds: readonly string[];
  editedAt: number;
  /** The Host has these words. */
  synced: boolean;
  /** The words the Host had when these were begun: other ones there now were written elsewhere. */
  known: string;
  /** The page that wrote these words. */
  by: string | null;
  /** The client key of a send of just this that nobody has confirmed. */
  key: string | null;
}

/** The files and pastes as last written, by scope. */
const written = new Map<string, ImParts>();
function keepParts(scope: string, parts: ImParts): void {
  if (written.get(scope) === parts) return;
  try {
    if (parts.uploads.length + parts.pastes.length + parts.paths.length > 0) store()?.setItem(PARTS + scope, JSON.stringify(portable(parts)));
    else store()?.removeItem(PARTS + scope);
    written.set(scope, parts);
  } catch {
    // No room: the words at least. Files that are not the draft's any more must not come back with it.
    try { store()?.removeItem(PARTS + scope); } catch { /* Memory still has them. */ }
    written.set(scope, parts);
  }
}

export function keepDraft(scope: string, draft: KeptDraft | null): void {
  const { parts, ...words } = draft ?? { parts: NO_PARTS };
  keepParts(scope, parts);
  try {
    if (draft) store()?.setItem(DRAFT + scope, JSON.stringify(words)); else store()?.removeItem(DRAFT + scope);
  } catch { /* Memory and the Host still have them. */ }
}

const stringOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

export function keptDraft(scope: string): KeptDraft | null {
  const storage = store();
  try {
    const value = JSON.parse(storage?.getItem(DRAFT + scope) ?? 'null') as Partial<KeptDraft> | null;
    if (!value || typeof value.text !== 'string') return null;
    const parts = restoredParts(JSON.parse(storage!.getItem(PARTS + scope) ?? 'null'));
    written.set(scope, parts);
    return {
      text: value.text, also: value.also === true, parts, editedAt: Number(value.editedAt) || 0, synced: value.synced === true,
      known: stringOf(value.known) ?? '', by: stringOf(value.by), key: stringOf(value.key),
      mentionedBotIds: listOf(value.mentionedBotIds).filter((id): id is string => typeof id === 'string'),
    };
  } catch { return null; /* Not one of ours. */ }
}

export function keptDrafts(): Map<string, KeptDraft> {
  const found = new Map<string, KeptDraft>();
  for (const key of Object.keys(store() ?? {})) {
    const draft = key.startsWith(DRAFT) ? keptDraft(key.slice(DRAFT.length)) : null;
    if (draft) found.set(key.slice(DRAFT.length), draft);
  }
  return found;
}

/** Another window wrote a draft, or it is gone there. Its files are in their place by then. */
export const onKeptDraft = (then: (scope: string) => void): (() => void) =>
  onStored(key => key.startsWith(DRAFT), key => { if (key !== null) then(key.slice(DRAFT.length)); });

type Unsent = { send: { parts: ImParts } };
const unsentKeys = (): string[] => Object.keys(store() ?? {}).filter(key => key.startsWith(UNSENT));
const read = (key: string): unknown => { try { return JSON.parse(store()?.getItem(key) ?? 'null'); } catch { return null; } };

/** A send that has not arrived (a running one may not, so it is kept as well), or that it has (`null`). */
export function keepUnsent(id: string, item: Unsent | null): void {
  try {
    if (item) store()?.setItem(UNSENT + id, JSON.stringify({ ...item, send: { ...item.send, parts: portable(item.send.parts) } })); else store()?.removeItem(UNSENT + id);
    const all = unsentKeys().map(read);
    if (all.length > 0) store()?.setItem(UNSENT_LIST, JSON.stringify(all)); else store()?.removeItem(UNSENT_LIST);
  } catch { /* It stays on screen as long as the window. */ }
}
export const keptUnsent = (id: string): unknown => read(UNSENT + id);
/** All of them, and those an older version wrote: it doesn't say which page (`by`). */
export const allUnsent = (): unknown[] => [...unsentKeys().map(read), ...listOf(read(UNSENT_LIST)).filter(item => !(item as { by?: unknown } | null)?.by)];
/** Another window sends one, or it arrived, or it didn't. */
export const onKeptUnsent = (then: (id: string) => void): (() => void) =>
  onStored(key => key.startsWith(UNSENT), key => { if (key !== null) then(key.slice(UNSENT.length)); });

export function forgetKeptDrafts(): void {
  const storage = store();
  for (const key of storage ? Object.keys(storage) : []) if (key.startsWith(DRAFT) || key.startsWith(PARTS)) storage!.removeItem(key);
  written.clear();
}
