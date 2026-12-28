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
 */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { ScopeSend } from '../conversations/scope-memory.js';
import { INTERRUPTED, keepUnsent, keptUnsent, restoredParts } from '../conversations/kept-drafts.js';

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
let ids = 0;

/** What had not arrived when the app closed: shown as not sent. Retry is the same send, so one that did arrive is not posted twice. */
function kept(): Map<string, readonly OutboxItem[]> {
  const found = new Map<string, readonly OutboxItem[]>();
  for (const value of keptUnsent()) {
    const { scope, send, at, error, state } = value as Partial<OutboxItem>;
    if (typeof scope !== 'string' || typeof send?.text !== 'string' || typeof send.clientKey !== 'string') continue;
    const item: OutboxItem = {
      id: `outbox-${(ids += 1)}`, scope, at: Number(at) || 0, state: 'failed', error: state === 'failed' ? error ?? null : INTERRUPTED,
      send: { text: send.text, also: send.also === true, clientKey: send.clientKey, mentionedBotIds: send.mentionedBotIds ?? [], parts: restoredParts(send.parts) },
    };
    found.set(scope, [...(found.get(scope) ?? NONE), item]);
  }
  return found;
}
const byScope = kept();
const listeners = new Set<() => void>();

function emit(): void {
  keepUnsent([...byScope.values()].flat());
  for (const listener of [...listeners]) listener();
}

function put(scope: string, update: (items: readonly OutboxItem[]) => readonly OutboxItem[]): void {
  const next = update(byScope.get(scope) ?? NONE);
  if (next.length === 0) byScope.delete(scope); else byScope.set(scope, next);
  emit();
}

function patch(scope: string, id: string, change: Partial<OutboxItem>): void {
  put(scope, items => items.map(item => (item.id === id ? { ...item, ...change } : item)));
}

/** The scope's outbox, oldest first. */
export function outboxItems(scope: string): readonly OutboxItem[] {
  return byScope.get(scope) ?? NONE;
}

/** Takes one item out (Edit, Delete); returns it, for Undo. */
export function takeOutboxItem(scope: string, id: string): OutboxItem | null {
  const item = outboxItems(scope).find(candidate => candidate.id === id) ?? null;
  if (item) put(scope, items => items.filter(candidate => candidate.id !== id));
  return item;
}

/** Puts a deleted item back where it was (Undo). */
export function restoreOutboxItem(item: OutboxItem): void {
  put(item.scope, items => (items.some(candidate => candidate.id === item.id) ? items
    : [...items, item].sort((a, b) => a.at - b.at)));
}

/** Forget everything (tests, sign-out). */
export function clearOutbox(): void {
  byScope.clear();
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const reason = (error: unknown) => (error instanceof Error && error.message ? error.message : String(error));

async function attempt(scope: string, id: string, deliver: (input: ScopeSend) => Promise<unknown>, send: ScopeSend): Promise<void> {
  try {
    await deliver(send);
    put(scope, items => items.filter(item => item.id !== id));
  } catch (error) {
    if (held(error)) {
      put(scope, items => items.filter(item => item.id !== id));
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
    ids += 1;
    const id = `outbox-${ids}`;
    put(scope, current => [...current, { id, scope, send: input, state: 'sending', error: null, at: Date.now() }]);
    await attempt(scope, id, deliver, input);
  }, [scope, deliver, enabled]);
  const retry = useCallback(async (id: string) => {
    const item = outboxItems(scope).find(candidate => candidate.id === id);
    if (!item || item.state === 'sending') return;
    patch(scope, id, { state: 'sending', error: null });
    try {
      await attempt(scope, id, input => latest.current(input), item.send);
    } catch {
      // A held error on retry (a translation that failed this time): the send
      // stays failed here; the composer is not refilled behind the owner's back.
      restoreOutboxItem({ ...item, state: 'failed' });
    }
  }, [scope]);
  const take = useCallback((id: string) => takeOutboxItem(scope, id), [scope]);
  return useMemo(() => ({ items: enabled ? items : NONE, deliver: wrapped, retry, take }), [enabled, items, wrapped, retry, take]);
}
