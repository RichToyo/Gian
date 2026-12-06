import { useSyncExternalStore } from 'react';
import { EVENT_SUBSCRIPTION_SET_MAX, type EventSubscribeSetMessage, type EventsSubscribedMessage } from '@gian/shared';

/**
 * Live events of the conversations on screen besides the active one (the
 * other pane): the client asks the Host to follow them with
 * `events:subscribe_set` and the Host answers `events:subscribed`. The set
 * belongs to the connection, so it is sent again after every reconnect.
 * Until the Host has confirmed a conversation, the app keeps refreshing it
 * by reading its transcript (also the fallback for a Host that never
 * answers).
 */
type Send = (message: EventSubscribeSetMessage) => void;

let wanted: string[] = [];
let followed: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const addedListeners = new Set<(sessionIds: string[]) => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/** The conversations to follow now; sends the whole set when it changed. */
export function requestFollowedSessions(sessionIds: readonly string[], send: Send): void {
  const next = [...new Set(sessionIds)].sort().slice(0, EVENT_SUBSCRIPTION_SET_MAX);
  if (sameIds(next, wanted)) return;
  wanted = next;
  send({ type: 'events:subscribe_set', op: 'replace', session_ids: next });
}

/** A new connection follows nothing yet: ask again for the current set. */
export function resubscribeFollowedSessions(send: Send): void {
  if (followed.size > 0) {
    followed = new Set();
    emit();
  }
  if (wanted.length > 0) send({ type: 'events:subscribe_set', op: 'replace', session_ids: wanted });
}

/** The Host's answer: what it follows now. Conversations it just started
 *  following are read once more, so nothing before the subscription is
 *  missed. */
export function applyEventsSubscribed(message: EventsSubscribedMessage): void {
  followed = new Set(message.session_ids);
  emit();
  if (message.added.length > 0) for (const listener of addedListeners) listener(message.added);
}

/** Calls `listener` with the conversations the Host started following. */
export function onSessionsFollowed(listener: (sessionIds: string[]) => void): () => void {
  addedListeners.add(listener);
  return () => addedListeners.delete(listener);
}

/** The conversations the Host streams to this client besides the active one. */
export function useFollowedSessions(): ReadonlySet<string> {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener); },
    () => followed,
    () => followed,
  );
}

export function __resetEventSubscriptionsForTests(): void {
  wanted = [];
  followed = new Set();
  addedListeners.clear();
  emit();
}
