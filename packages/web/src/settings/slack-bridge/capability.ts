/**
 * The Slack Bridge capability gate for the Settings nav, search and deep
 * links (v0.8.3 WS-4). The 0.8.3 contract gates every control on
 * `features.slackBridge` from `GET /api/capabilities`: absent or false hides
 * them. This store reads the flag once (through api.ts) and shares it:
 *
 * - `unknown`     not read yet, or the read failed: the nav item and the
 *                 search entries stay hidden; a deep link still opens the
 *                 page, which reads the flag itself.
 * - `available`   the nav item and the search entries are shown.
 * - `unavailable` hidden, and a deep link to the page opens General.
 *
 * The page reports what it learns (`noteSlackBridgeCapability`), so a Host
 * that gains or loses the bridge is followed without another read.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { loadSlackBridgeAvailability } from '../../api.js';

export type SlackBridgeCapability = 'unknown' | 'available' | 'unavailable';

let state: SlackBridgeCapability = 'unknown';
let inflight: Promise<SlackBridgeCapability> | null = null;
const listeners = new Set<() => void>();

function set(next: SlackBridgeCapability): void {
  if (next === state) return;
  state = next;
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function slackBridgeCapability(): SlackBridgeCapability {
  return state;
}

/** Reads the flag (one request at a time). A failed read keeps the last
 *  known state, so the controls stay hidden until a read succeeds. */
export function refreshSlackBridgeCapability(): Promise<SlackBridgeCapability> {
  if (inflight) return inflight;
  inflight = loadSlackBridgeAvailability().then(
    flag => { set(flag.available ? 'available' : 'unavailable'); return state; },
    () => state,
  ).finally(() => { inflight = null; });
  return inflight;
}

/** The page's own reads (capabilities or a 404 on status) update the gate. */
export function noteSlackBridgeCapability(available: boolean): void {
  set(available ? 'available' : 'unavailable');
}

/** The gate for a component. While `read` is true and nothing is known
 *  yet, the flag is read (once; later uses share the answer). */
export function useSlackBridgeCapability(read = true): SlackBridgeCapability {
  const current = useSyncExternalStore(subscribe, slackBridgeCapability, slackBridgeCapability);
  useEffect(() => {
    if (read && state === 'unknown') void refreshSlackBridgeCapability();
  }, [read]);
  return current;
}

/** Tests: forget what was read. */
export function resetSlackBridgeCapability(next: SlackBridgeCapability = 'unknown'): void {
  inflight = null;
  set(next);
}
