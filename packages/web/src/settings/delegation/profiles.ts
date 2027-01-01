/**
 * The saved profiles of all agents (v0.8.8), shared by the page and by the
 * line on an agent's own page. The Host has no message for a change: they are
 * read when somebody looks, after each save and when the window is in front
 * again.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { loadRoutingProfiles, RoutingRequestError, type RoutingProfile, type RoutingProfileFields } from '../../api.js';
import { runResetDelegation, runSaveDelegation } from '../../operations/delegation.js';
import { subscribeWindowInUse, windowInUse } from '../../window-focus.js';
import { noteDelegationCapability } from './capability.js';

export interface Profiles {
  /** In the Host's order, also agents that are off; null: not read yet. */
  profiles: readonly RoutingProfile[] | null;
  /** Why the last read failed. What was read before stays. */
  failed: unknown;
  /** What somebody just switched, until it is saved. */
  wishes: ReadonlyMap<string, boolean>;
  /** Counts how often the window came to the front again. */
  looks: number;
}

const NOTHING: Profiles = { profiles: null, failed: null, wishes: new Map(), looks: 0 };
let now = NOTHING;
const listeners = new Set<() => void>();
const set = (next: Partial<Profiles>): void => { now = { ...now, ...next }; for (const listener of [...listeners]) listener(); };
const get = (): Profiles => now;
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

let asked = 0;
let reading: Promise<void> = Promise.resolve();

/** Reads the list; only the answer to the last question counts. */
export const refreshProfiles = (): Promise<void> => reading = read();
async function read(): Promise<void> {
  const mine = asked += 1;
  try {
    const profiles = await loadRoutingProfiles();
    if (mine === asked) set({ profiles, failed: null });
  } catch (failure) {
    if (mine !== asked) return;
    set({ failed: failure });
    // The Host is another one by now, and doesn't have the page.
    if (failure instanceof RoutingRequestError && failure.status === 404) noteDelegationCapability(false);
  }
}

const turns = new Map<string, Promise<unknown>>();

/** The saves of one agent, one after another. */
async function inTurn(agentId: string, save: () => Promise<void>): Promise<void> {
  const mine = (turns.get(agentId) ?? Promise.resolve()).then(save);
  const settled = mine.catch(() => undefined);
  turns.set(agentId, settled);
  try {
    await mine;
  } finally {
    if (turns.get(agentId) === settled) turns.delete(agentId);
    // Also after a failure: it may have been made all the same.
    void refreshProfiles();
  }
}

/** Saves what was changed, over what the Host has now. */
export function saveProfile(agentId: string, changes: Partial<RoutingProfileFields>): Promise<void> {
  return inTurn(agentId, async () => {
    const saved = await runSaveDelegation({ agentId, changes });
    set({ profiles: now.profiles?.map(profile => (profile.agentId === agentId ? saved : profile)) ?? null });
  });
}

/** Back to the defaults. What they are is the Host's to say. */
export async function resetProfile(agentId: string): Promise<void> {
  await inTurn(agentId, () => runResetDelegation({ agentId }));
  await reading;
}

const clicks = new Map<string, object>();
function wish(agentId: string, on: boolean | null): void {
  const wishes = new Map(now.wishes);
  if (on === null) wishes.delete(agentId); else wishes.set(agentId, on);
  set({ wishes });
}

/** The switch of a row: it shows at once, and only the last click counts. A
 *  failure is told, and the switch goes back. */
export async function switchDelegation(agentId: string, on: boolean): Promise<void> {
  const mine = {};
  clicks.set(agentId, mine);
  wish(agentId, on);
  try {
    await inTurn(agentId, async () => {
      if (clicks.get(agentId) !== mine) return;
      const saved = await runSaveDelegation({ agentId, changes: { paDelegationEnabled: on } });
      set({ profiles: now.profiles?.map(profile => (profile.agentId === agentId ? saved : profile)) ?? null });
    });
  } catch (failure) {
    if (clicks.get(agentId) === mine) throw failure;
  } finally {
    if (clicks.get(agentId) === mine) { clicks.delete(agentId); wish(agentId, null); }
  }
}

/** For a page: read when it opens, and each time the window is in front again. */
export function useProfiles(wanted = true): Profiles {
  useEffect(() => {
    if (!wanted) return;
    void refreshProfiles();
    return subscribeWindowInUse(() => {
      if (!windowInUse()) return;
      set({ looks: now.looks + 1 });
      void refreshProfiles();
    });
  }, [wanted]);
  return useSyncExternalStore(subscribe, get, get);
}

export function __resetProfilesForTests(): void {
  asked += 1;
  turns.clear();
  clicks.clear();
  set(NOTHING);
}
