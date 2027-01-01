/**
 * What went out of the box of a session and has not arrived yet (v0.8.8):
 * words for an answer that is still being written (operations/steer.ts), and
 * messages to a bot. Kept in this browser until they arrive, so they outlast
 * the conversation on screen, the window and the app.
 *
 * All windows of Gian have the same ones, as with the messages of IM
 * (im-composer/outbox.ts): what one of them takes out is gone from the others,
 * and what a window had on its way when it went is for whoever is left. Nobody
 * knows then whether it arrived. A message to a bot has failed: sent again it
 * has the same key, and the Host takes it once. Other words have no such key,
 * so they stay `unsure` until somebody decides.
 */
import { useSyncExternalStore } from 'react';
import type { ComposerDraft } from './components/Composer.js';
import type { ComposerSendFields } from './im-composer/model.js';
import { onStored, THIS_PAGE, whenGone } from './other-pages.js';

const KEY = 'gian.session.outbox.v1.';

export interface SentWords {
  /** What the Host knows it by: the send's own id, or the key of a message to a bot. */
  id: string;
  session: string;
  text: string;
  at: number;
  /** The window that sends it, or did last. */
  by: string;
  /** `back`: on its way into the draft again, for the boxes in the other windows. */
  state: 'sending' | 'unsure' | 'failed' | 'back';
  /** `unsure`, and the window that sent it may still get an answer. */
  waits?: boolean;
  error?: string;
  /** Words for a running answer: the draft they were. */
  draft?: ComposerDraft;
  /** A message to a bot: its chips. */
  fields?: ComposerSendFields;
}

const storage = (): Storage | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };
const NONE: readonly SentWords[] = [];
const bySession = new Map<string, readonly SentWords[]>();
/** The ones the storage had room for: gone from there, another window took them. */
const kept = new Set<string>();
const listeners = new Set<() => void>();

function read(value: string | null): SentWords | null {
  try {
    const item = JSON.parse(value ?? 'null') as SentWords | null;
    return item && [item.id, item.session, item.text, item.by].every(part => typeof part === 'string') ? item : null;
  } catch { return null; }
}

function find(id: string): SentWords | undefined {
  for (const items of bySession.values()) for (const item of items) if (item.id === id) return item;
  return undefined;
}

/** What is on its way into this session, or didn't arrive; oldest first. */
export const outboxOf = (session: string): readonly SentWords[] => bySession.get(session) ?? NONE;

/** Here only: puts one in its place, or takes it out. */
function show(id: string, item: SentWords | null): void {
  const session = item?.session ?? find(id)?.session;
  if (session === undefined) return;
  const others = outboxOf(session).filter(other => other.id !== id);
  const items = item ? [...others, item].sort((a, b) => a.at - b.at) : others;
  if (items.length > 0) bySession.set(session, items); else bySession.delete(session);
  for (const listener of [...listeners]) listener();
}

/** Here and for the other windows. */
export function keepSent(item: SentWords): void {
  try { storage()?.setItem(KEY + item.id, JSON.stringify(item)); kept.add(item.id); } catch { /* No room: it is safe as long as this window is. */ }
  show(item.id, item);
}

/** Takes it out, or nothing: it has arrived, or another window was first. Whoever has it may give it back or send it again. */
export function takeSent(id: string): SentWords | null {
  const item = find(id) ?? null;
  const first = item !== null && (!kept.has(id) || storage()?.getItem(KEY + id) !== null);
  try { storage()?.removeItem(KEY + id); } catch { /* It never was there. */ }
  kept.delete(id);
  show(id, null);
  return first ? item : null;
}

/** What changes about one that is still there. */
export function changeSent(id: string, change: Partial<SentWords>): void {
  const item = find(id);
  if (item && (!kept.has(id) || storage()?.getItem(KEY + id) !== null)) keepSent({ ...item, ...change });
}

/** For the boxes of the other windows, right before these words are in the draft again (`onSentBack`). */
export function tellBack(item: SentWords): void {
  try {
    storage()?.setItem(KEY + item.id, JSON.stringify({ ...item, state: 'back' }));
    storage()?.removeItem(KEY + item.id);
  } catch { /* They come with the draft. */ }
}

const backListeners = new Set<(item: SentWords) => void>();
/** Another window puts these words back into the draft. */
export function onSentBack(then: (item: SentWords) => void): () => void {
  backListeners.add(then);
  return () => { backListeners.delete(then); };
}

/** One that was kept, by another window or before the app closed. */
function restore(item: SentWords): void {
  kept.add(item.id);
  show(item.id, item);
  const open = (one: SentWords): boolean => one.state === 'sending' || one.waits === true;
  if (!open(item)) return;
  // On its way from another window: that one's affair, as long as it is there.
  whenGone(item.by, () => {
    const now = read(storage()?.getItem(KEY + item.id) ?? null);
    if (now && open(now) && now.by === item.by) keepSent({ ...now, state: now.draft ? 'unsure' : 'failed', waits: false });
  });
}
onStored(key => key.startsWith(KEY), (key, value) => {
  if (key === null) return;
  const item = read(value);
  if (item?.state === 'back') { for (const listener of [...backListeners]) listener(item); return; }
  if (item) { restore(item); return; }
  kept.delete(key.slice(KEY.length));
  show(key.slice(KEY.length), null);
});

/** What another window has on its way is not for this one to show. */
export const isMine = (item: SentWords): boolean => item.state !== 'sending' || item.by === THIS_PAGE;

export function useOutbox(session: string): readonly SentWords[] {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => outboxOf(session), () => NONE);
}

/** Forget everything (tests). */
export function clearSessionOutbox(): void {
  for (const items of [...bySession.values()]) for (const { id } of items) takeSent(id);
}

// What was there before this page: the rest of the module has to stand by now.
for (const key of Object.keys(storage() ?? {})) {
  const item = key.startsWith(KEY) ? read(storage()!.getItem(key)) : null;
  if (item) restore(item);
}
