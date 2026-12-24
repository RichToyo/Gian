/**
 * The IM member directory signal: bumped by the Host's directory events
 * (`im:status`, `im:member`, and `im:changed` for members, bots or sync)
 * and on every socket (re)connect. The remote bot directory readers (the
 * channel member picker, Start DM) refetch `/api/pa/remote-bots` when it
 * moves, so Slack Bridge peers and bots on the owner's other Gians stay
 * current. Chat traffic never bumps it.
 *
 * v0.8.4 moved it here from the removed Company IM adapter
 * (`src/company-im/provider.tsx`); the behaviour is unchanged.
 */
import { useSyncExternalStore } from 'react';

let directoryVersion = 0;
const listeners = new Set<() => void>();

export function invalidateImDirectory(): void {
  directoryVersion += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The current directory version; re-renders when the directory moves. */
export function useImDirectoryVersion(): number {
  return useSyncExternalStore(subscribe, () => directoryVersion, () => directoryVersion);
}
