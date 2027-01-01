/**
 * The drafts of the session composer and the New Session view in this
 * browser's storage. Each letter writes its draft again, so a long paste has a
 * place of its own beside it (v0.8.5): it never changes, and is written once.
 * All windows of Gian have the same ones (shared-draft.ts); a draft says which
 * window wrote its words (`by`).
 */
import type { MessageContextItem } from '@gian/shared';
import { THIS_PAGE } from '../../other-pages.js';

const PASTE = 'gian.composer.paste.v1.';
const LONG = 2048;

/** The pastes a draft had when last read or written, to clear those that left. */
const kept = new Map<string, ReadonlySet<string>>();
/** Pastes the storage has no room for: safe as long as the window is. */
const noRoom = new Map<string, string>();

/** The words of a draft when last read or written, and the window that wrote them. */
const authors = new Map<string, { words: string; by: string | null }>();
interface Words { text?: string; message?: string }
const wordsOf = ({ text, message }: Words): string => text ?? message ?? '';

/** The window that wrote the words of this draft, as last read. */
export const draftAuthor = (key: string): string | null => authors.get(key)?.by ?? null;

const placeOf = (key: string, id: string): string => `${PASTE}${key}.${id}`;

function drop(place: string): void {
  localStorage.removeItem(place);
  noRoom.delete(place);
}

/** The draft's words are now these, because some came back to it (a message that didn't go out): whoever wrote the others stays the one who did. */
export function wordsCameBack(key: string, words: string): void {
  authors.set(key, { words, by: draftAuthor(key) });
}

export function storeDraft(key: string, draft: Words & { contextItems?: readonly MessageContextItem[] }): void {
  const pastes = new Set<string>();
  const contextItems = draft.contextItems?.map(item => {
    if (item.type !== 'pastedText' || item.text.length < LONG) return item;
    const place = placeOf(key, item.id);
    pastes.add(item.id);
    try {
      if (!(place in localStorage)) localStorage.setItem(place, item.text);
      noRoom.delete(place);
    } catch {
      noRoom.set(place, item.text);
    }
    return { ...item, text: '', apart: true };
  });
  const words = wordsOf(draft), before = authors.get(key);
  const by = before?.words === words ? before.by : THIS_PAGE;
  localStorage.setItem(key, JSON.stringify({ ...draft, ...(contextItems ? { contextItems } : {}), by }));
  authors.set(key, { words, by });
  for (const id of kept.get(key) ?? []) if (!pastes.has(id)) drop(placeOf(key, id));
  kept.set(key, pastes);
}

/** The draft with its pastes back in it. A chip whose thing isn't there goes: a paste
 *  that is gone, or a file or folder that was still on its way when the box was left. */
export function readStoredDraft(key: string): Record<string, unknown> | null {
  const raw = localStorage.getItem(key);
  const { by, ...draft } = (raw ? JSON.parse(raw) as Record<string, unknown> | null : null) ?? {};
  authors.set(key, { words: wordsOf(draft as Words), by: typeof by === 'string' ? by : null });
  if (Object.keys(draft).length === 0) return null;
  const pastes = new Set<string>();
  const contextItems = Array.isArray(draft['contextItems']) ? (draft['contextItems'] as Array<Record<string, unknown> | null>).flatMap(item => {
    if (item?.['apart'] !== true) return [item];
    const { apart: _, ...paste } = item;
    const id = String(paste['id']);
    const text = localStorage.getItem(placeOf(key, id)) ?? noRoom.get(placeOf(key, id));
    if (text === undefined) return [];
    pastes.add(id);
    return [{ ...paste, text }];
  }) : null;
  if (contextItems) kept.set(key, pastes);
  const there = new Set([contextItems, draft['attachments'], draft['screenshotAttachments']]
    .flatMap(list => (Array.isArray(list) ? list as Array<{ id?: unknown } | null> : [])).map(item => item?.id));
  const document = draft['document'] as { segments?: Array<{ type?: string; id?: string }> } | undefined;
  return {
    ...draft,
    ...(contextItems ? { contextItems } : {}),
    ...(Array.isArray(document?.segments)
      ? { document: { ...document, segments: document.segments.filter(segment => segment?.type !== 'reference' || there.has(segment.id)) } } : {}),
  };
}

export function forgetDraft(key: string): void {
  localStorage.removeItem(key);
  for (const place of [...Object.keys(localStorage), ...noRoom.keys()]) if (place.startsWith(`${PASTE}${key}.`)) drop(place);
  kept.delete(key);
  authors.delete(key);
}
