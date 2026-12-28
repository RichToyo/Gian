/**
 * What you wrote in a conversation and have not sent, kept in this browser at
 * once (v0.8.5): the words, the files and pastes, who is meant, "Also send",
 * and sends that did not arrive. The Host gets the words too, 300 ms later,
 * for the other places you use Gian in; a crash or a restart in between, and
 * everything but the words, would be lost without this copy. Files and pastes
 * have a place of their own, written when they change: a letter writes words.
 */
import { NO_PARTS, type ImParts, type ImUpload } from '../im-composer/model.js';

const DRAFT = 'gian.im.draft.v1.';
const PARTS = 'gian.im.parts.v1.';
const UNSENT = 'gian.im.unsent.v1';

/** An upload that was running when the app closed; the chip says it in the reader's words. */
export const INTERRUPTED = 'interrupted';

const store = (): Storage | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };

/** A preview belongs to the window it was made in. */
const portable = (parts: ImParts): ImParts => ({ ...parts, uploads: parts.uploads.map(upload => ({ ...upload, previewUrl: null })) });
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const named = (value: unknown): boolean => typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'string';

/** The files and pastes as they can be used again: an upload that never ended has failed. */
export function restoredParts(value: unknown): ImParts {
  const { uploads, pastes, paths } = (value ?? {}) as Partial<Record<keyof ImParts, unknown>>;
  return {
    uploads: (listOf(uploads).filter(named) as ImUpload[]).map(upload => (upload.state === 'uploading' ? { ...upload, state: 'failed', error: INTERRUPTED } : upload)),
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

export function keptDrafts(): Map<string, KeptDraft> {
  const found = new Map<string, KeptDraft>();
  const storage = store();
  for (const key of storage ? Object.keys(storage) : []) {
    if (!key.startsWith(DRAFT)) continue;
    try {
      const value = JSON.parse(storage!.getItem(key) ?? 'null') as Partial<KeptDraft> | null;
      if (!value || typeof value.text !== 'string') continue;
      const scope = key.slice(DRAFT.length);
      const parts = restoredParts(JSON.parse(storage!.getItem(PARTS + scope) ?? 'null'));
      written.set(scope, parts);
      found.set(scope, {
        text: value.text, also: value.also === true, parts, editedAt: Number(value.editedAt) || 0, synced: value.synced === true,
        known: typeof value.known === 'string' ? value.known : '',
        mentionedBotIds: listOf(value.mentionedBotIds).filter((id): id is string => typeof id === 'string'),
      });
    } catch { /* Not one of ours. */ }
  }
  return found;
}

/** Another window of this browser has told the Host about a draft (its words, or that they are gone). */
export function toldElsewhere({ key, newValue }: StorageEvent): boolean {
  if (!key?.startsWith(DRAFT)) return false;
  try { return newValue === null || (JSON.parse(newValue) as Partial<KeptDraft>).synced === true; } catch { return false; }
}

/** The sends that have not arrived: a running one may not, so it is kept as well. */
export function keepUnsent(items: ReadonlyArray<{ send: { parts: ImParts } }>): void {
  try {
    if (items.length === 0) { store()?.removeItem(UNSENT); return; }
    store()?.setItem(UNSENT, JSON.stringify(items.map(item => ({ ...item, send: { ...item.send, parts: portable(item.send.parts) } }))));
  } catch { /* They stay on screen as long as the window. */ }
}
export function keptUnsent(): unknown[] {
  try { return listOf(JSON.parse(store()?.getItem(UNSENT) ?? '[]')); } catch { return []; }
}

export function forgetKeptDrafts(): void {
  const storage = store();
  for (const key of storage ? Object.keys(storage) : []) if (key.startsWith(DRAFT) || key.startsWith(PARTS)) storage!.removeItem(key);
  written.clear();
}
