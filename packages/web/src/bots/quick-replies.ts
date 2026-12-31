/**
 * Quick first replies (v0.8.6): whether a bot may confirm a message in one
 * short reply at once, while it works on the answer. The Host has one setting
 * for all bots (`GET/PUT /api/pa/settings`) and says of each bot what is in
 * force (`front` on the bot). There are two choices, and off is the default.
 *
 * A Host without the setting leaves `pa_front_mode` out of its answer: then
 * nothing of this shows anywhere. `requestPathEnabled` says whether the Host
 * was started so that it can do it at all; only then does it tell where an
 * answer stands (conversations/answer-requests.ts).
 */
import { useEffect, useSyncExternalStore } from 'react';
import { loadPaResource } from '../api.js';

export type QuickReplyMode = 'off' | 'ack';

/** What the Host reports for one bot. */
export interface BotFront {
  mode: QuickReplyMode;
  state: string;
  /** Why it isn't sent although it is on; empty: nothing is in the way. */
  stateReason: string;
  /** The bot has a choice of its own; without one it follows the setting for all. */
  override: boolean;
  provider: string;
  model: string;
  effort: string;
  /** `strict`, `best_effort`, or empty: not known. Only ever what the Host says. */
  enforcement: string;
  eligible: boolean;
}

/** A save for one bot. `mode: null` goes back to the setting for all; what is left out stays as it is, and an empty model or effort is the agent's default. */
export interface BotFrontChange { mode?: QuickReplyMode | null; model?: string; effort?: string; /** Whose they are: the Host refuses them once the bot has another agent. */ agentId?: string }

export interface QuickReplySettings { mode: QuickReplyMode; pathOn: boolean }

/** undefined: not read yet; null: this Host doesn't have it. */
type Known = QuickReplySettings | null | undefined;

export function parseQuickReplySettings(raw: unknown): QuickReplySettings | null {
  const said = raw as { pa_front_mode?: unknown; requestPathEnabled?: unknown } | null;
  if (said?.pa_front_mode !== 'off' && said?.pa_front_mode !== 'ack') return null;
  return { mode: said.pa_front_mode, pathOn: said.requestPathEnabled === true };
}

let known: Known;
let reading: Promise<Known> | null = null;
/** Counts the reads and saves: an answer that was asked for before the last of them is dropped. */
let generation = 0;
const listeners = new Set<() => void>();

function set(next: Known): Known {
  if (known === next || (known && next && known.mode === next.mode && known.pathOn === next.pathOn)) return known;
  known = next;
  for (const listener of listeners) listener();
  return known;
}

/** Reads it again: another window changed it, or this one reconnected (maybe to
 *  another Host). Until then the last one stays; no answer says nothing. */
export function quickRepliesChanged(): Promise<Known> {
  generation += 1;
  const mine = generation;
  const run: Promise<Known> = loadPaResource<unknown>('/api/pa/settings')
    .then(raw => (mine === generation ? set(parseQuickReplySettings(raw)) : reading ?? known), () => known)
    .finally(() => { if (reading === run) reading = null; });
  reading = run;
  return run;
}

/** What the Host said, asked for once. */
export function readQuickReplies(): Promise<Known> {
  return known !== undefined ? Promise.resolve(known) : reading ?? quickRepliesChanged();
}

/** Whether anybody has asked for it yet. */
export const quickRepliesAsked = (): boolean => known !== undefined || reading !== null;

/** The Host's answer to a save. */
export function putQuickReplies(raw: unknown): void {
  const next = parseQuickReplySettings(raw);
  if (!next) return;
  generation += 1;
  reading = null;
  set(next);
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** The setting for all bots; null while it isn't known, and on a Host without it. */
export function useQuickReplies(): QuickReplySettings | null {
  const now = useSyncExternalStore(subscribe, () => known, () => known);
  useEffect(() => { void readQuickReplies(); }, []);
  return now ?? null;
}

export function resetQuickRepliesForTests(): void {
  generation += 1;
  known = undefined;
  reading = null;
}
