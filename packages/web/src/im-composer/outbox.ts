/**
 * The IM outbox (v0.8.2 im.md §10): what you sent that the Host has not
 * taken yet, per scope (a conversation's timeline or one thread).
 *
 * - **Sending**: the message shows at once at the end of the timeline, faded,
 *   with a small clock; it goes when the Host takes it (the real row is in by
 *   then: the conversation's send waits for the history revision).
 * - **Failed**: it stays where it was with a red "Not sent" line: Retry (the
 *   same send, with the same client key, so the Host never takes it twice),
 *   Edit (back into the composer: another send) and Delete (with Undo). The
 *   composer is never refilled and there is no toast.
 *
 * `useImOutbox` wraps a scope's `deliver` for `useScopeComposer`: a failure
 * stays here instead of going back into the draft. An error marked with
 * `holdInComposer` (a failed send translation: "Send original" is the
 * composer's choice) still goes back to the composer as before.
 *
 * Module-level (not React state) so a send that finishes after the owner
 * moved to another conversation still settles its own row.
 *
 * All windows of Gian have the same outbox (v0.8.8): one that failed is in
 * each, and once it is sent again, edited or deleted in one, it is gone from
 * the others. One that is on its way shows only where it was sent; if that
 * window goes before it arrives, it has failed.
 */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { ScopeSend } from '../conversations/scope-memory.js';
import { allUnsent, INTERRUPTED, keepUnsent, keptUnsent, onKeptUnsent, restoredParts } from '../conversations/kept-drafts.js';
import { THIS_PAGE, whenGone } from '../other-pages.js';

export type OutboxState = 'sending' | 'failed';

export interface OutboxItem {
  id: string;
  scope: string;
  /** The send as the composer made it (text, chips, Also send, client key, @ picks). */
  send: ScopeSend;
  state: OutboxState;
  /** Why the last attempt failed (shown as the line's tooltip). */
  error: string | null;
  /** When it was first sent (ms). */
  at: number;
  /** The window that sends it or did last. */
  by: string;
}

const HELD = Symbol('gian.im.outbox.held');

/** Marks an error that must go back to the composer (not the outbox). */
export function holdInComposer<E>(error: E): E {
  if (error && typeof error === 'object') (error as Record<symbol, unknown>)[HELD] = true;
  return error;
}

function held(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as Record<symbol, unknown>)[HELD]);
}

const NONE: readonly OutboxItem[] = [];
const byScope = new Map<string, readonly OutboxItem[]>();
const listeners = new Set<() => void>();

function show(scope: string, items: readonly OutboxItem[]): void {
  if (items.length === 0) byScope.delete(scope); else byScope.set(scope, items);
  for (const listener of [...listeners]) listener();
}

/** Adds, changes or takes out one send, here and for the other windows. */
function put(scope: string, id: string, item: OutboxItem | null): void {
  keepUnsent(id, item);
  const others = outboxItems(scope).filter(candidate => candidate.id !== id);
  show(scope, item ? [...others, item].sort((a, b) => a.at - b.at) : others);
}

function patch(scope: string, id: string, change: Partial<OutboxItem>): void {
  const item = outboxItems(scope).find(candidate => candidate.id === id);
  if (item) put(scope, id, { ...item, ...change });
}

/** One that was kept, by another window or before the app closed. Retry is the same send, so one that did arrive is not posted twice. */
function restore(value: unknown): void {
  const { scope, send, at, error, state, by } = (value ?? {}) as Partial<OutboxItem>;
  if (typeof scope !== 'string' || typeof send?.text !== 'string' || typeof send.clientKey !== 'string') return;
  const id = send.clientKey;
  const failed = (why: string | null): OutboxItem => ({
    id, scope, at: Number(at) || 0, state: 'failed', error: why, by: by ?? THIS_PAGE,
    send: { text: send.text, also: send.also === true, clientKey: id, mentionedBotIds: send.mentionedBotIds ?? [], parts: restoredParts(send.parts) },
  });
  // From an older version, which kept them in another place.
  if (!by) put(scope, id, failed(state === 'failed' ? error ?? null : INTERRUPTED));
  else if (state === 'failed') show(scope, [...outboxItems(scope).filter(item => item.id !== id), failed(error ?? null)].sort((a, b) => a.at - b.at));
  else whenGone(by, () => {
    const now = keptUnsent(id) as Partial<OutboxItem> | null;
    if (now?.state === 'sending' && now.by === by) put(scope, id, failed(INTERRUPTED));
  });
}
for (const value of allUnsent()) restore(value);

onKeptUnsent(id => {
  for (const [scope, items] of [...byScope]) {
    const item = items.find(candidate => candidate.id === id);
    // What this window is sending is its own affair.
    if (item?.state === 'sending') return;
    if (item) show(scope, items.filter(candidate => candidate !== item));
  }
  restore(keptUnsent(id));
});

/** The scope's outbox, oldest first. */
export function outboxItems(scope: string): readonly OutboxItem[] {
  return byScope.get(scope) ?? NONE;
}

/** This window still sends one. */
export const outboxBusy = (): boolean => [...byScope.values()].some(items => items.some(({ state }) => state === 'sending'));

/** Takes one item out (Edit, Delete); returns it, for Undo. */
export function takeOutboxItem(scope: string, id: string): OutboxItem | null {
  const item = outboxItems(scope).find(candidate => candidate.id === id) ?? null;
  if (item) put(scope, id, null);
  return item;
}

/** Puts a deleted item back where it was (Undo). */
export function restoreOutboxItem(item: OutboxItem): void {
  put(item.scope, item.id, item);
}

/** Forget everything (tests, sign-out). */
export function clearOutbox(): void {
  for (const [scope, items] of [...byScope]) for (const item of items) put(scope, item.id, null);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const reason = (error: unknown) => (error instanceof Error && error.message ? error.message : String(error));

async function attempt(scope: string, id: string, deliver: (input: ScopeSend) => Promise<unknown>, send: ScopeSend): Promise<void> {
  try {
    await deliver(send);
    put(scope, id, null);
  } catch (error) {
    if (held(error)) {
      put(scope, id, null);
      throw error;
    }
    patch(scope, id, { state: 'failed', error: reason(error) });
  }
}

export interface ImOutbox {
  items: readonly OutboxItem[];
  /** For `useScopeComposer`: shows the send at once; a failure stays here. */
  deliver: (input: ScopeSend) => Promise<void>;
  /** The same send again (same client key). */
  retry(id: string): Promise<void>;
  /** Takes a failed send out (Edit, Delete). */
  take(id: string): OutboxItem | null;
}

/**
 * The outbox for one scope. Off (`enabled` false): `deliver` is the scope's
 * own, unchanged (a failure goes back into the composer, the 0.7 way).
 */
export function useImOutbox(scope: string, deliver: (input: ScopeSend) => Promise<unknown>, enabled: boolean): ImOutbox {
  const items = useSyncExternalStore(subscribe, () => outboxItems(scope), () => NONE);
  const latest = useRef(deliver);
  useEffect(() => { latest.current = deliver; }, [deliver]);
  const wrapped = useCallback(async (input: ScopeSend) => {
    if (!enabled) { await deliver(input); return; }
    const id = input.clientKey;
    put(scope, id, { id, scope, send: input, state: 'sending', error: null, at: Date.now(), by: THIS_PAGE });
    await attempt(scope, id, deliver, input);
  }, [scope, deliver, enabled]);
  const retry = useCallback(async (id: string) => {
    const item = outboxItems(scope).find(candidate => candidate.id === id);
    if (!item || item.state === 'sending') return;
    patch(scope, id, { state: 'sending', error: null, by: THIS_PAGE });
    try {
      await attempt(scope, id, input => latest.current(input), item.send);
    } catch {
      // A held error on retry (a translation that failed this time): the send
      // stays failed here; the composer is not refilled behind the owner's back.
      restoreOutboxItem({ ...item, state: 'failed', by: THIS_PAGE });
    }
  }, [scope]);
  const take = useCallback((id: string) => takeOutboxItem(scope, id), [scope]);
  return useMemo(() => ({ items: enabled ? items : NONE, deliver: wrapped, retry, take }), [enabled, items, wrapped, retry, take]);
}
