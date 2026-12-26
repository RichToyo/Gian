/**
 * Where the owner is and has been (v0.8.4): the one navigation model behind
 * Back, Forward and History, for the whole window. Pure, so every rule is
 * tested without a DOM.
 *
 * A location has two parts: the place in the main area (a conversation and its
 * open thread, a bot and its open Worker, a session, a Settings page, anything
 * else that opens there) and the file shown beside it in Panel 2 › Preview.
 * The sidebar has the list of the place, so it is no part of it.
 *
 * The app does not call "push" from its many places. It says where it is now
 * (`arrive`), and the rules here decide what that means:
 * - one gesture is at most one visit: what changes on its own (a tab restored
 *   at start-up, a session deleted elsewhere, a page that settles in two
 *   steps) replaces the location it happened on;
 * - closing a thread, a Worker, a file, a page or a tab goes back out of it: no
 *   new visit;
 * - while Back, Forward or History opens its target, nothing on the way there
 *   is recorded, unless the owner goes somewhere else first.
 *
 * Whatever comes to the front is a visit, in the order it was seen: something
 * opened, a click on a tab, the rail. So Back returns to what was there right
 * before, in whichever view or on whichever page, and opens a closed tab again.
 */
import { previewKey, type PreviewRef } from '../panels8/preview-model.js';
import type { SettingsItemKey } from '../settings/registry.js';
import { isPage, tabKey, type PageRef, type TabRef } from '../workbench/model.js';
import type { ViewId } from '../workbench/views.js';

export type OtherRef = Exclude<TabRef | PageRef, { kind: 'chat' | 'settings' | 'conversation' | 'im' | 'bot' }>;

export type NavPlace =
  /** A view with no tab open. */
  | { kind: 'empty'; view: ViewId }
  | { kind: 'im'; view: 'threads' | 'later' | 'drafts' }
  /** A channel or DM, with its open thread. */
  | { kind: 'conversation'; channelId: string; rootId: string | null }
  /** A bot's page, with the Worker open in it. */
  | { kind: 'bot'; botId: string; workerId: string | null }
  | { kind: 'session'; sessionId: string }
  | { kind: 'settings'; section: SettingsItemKey }
  /** Anything else: automations, connectors, a memory file, a document… */
  | { kind: 'page'; ref: OtherRef };

export interface NavLocation {
  place: NavPlace;
  /** What Panel 2 › Preview shows beside it. */
  file: PreviewRef | null;
}

export interface NavState {
  entries: readonly NavLocation[];
  /** The entry on screen (or the last one that was). */
  index: number;
  /** The entry Back or Forward is opening. */
  pending: number | null;
  /** What is on screen; null before the app says so. */
  here: NavLocation | null;
  /** The owner's gesture this state belongs to. */
  gesture: number;
}

/** Older visits fall off the end. */
export const NAV_LIMIT = 50;

export function placeKey(place: NavPlace): string {
  switch (place.kind) {
    case 'empty': return `empty:${place.view}`;
    case 'im': return `im:${place.view}`;
    case 'conversation': return `conversation:${place.channelId}${place.rootId ? `:${place.rootId}` : ''}`;
    case 'bot': return `bot:${place.botId}${place.workerId ? `:${place.workerId}` : ''}`;
    case 'session': return `session:${place.sessionId}`;
    case 'settings': return `settings:${place.section}`;
    case 'page': return `page:${tabKey(place.ref)}`;
  }
}

const fileKey = (file: PreviewRef | null) => (file ? previewKey(file) : '');

/** The same place with the same file beside it. */
export function sameLocation(a: NavLocation | null, b: NavLocation | null): boolean {
  if (!a || !b) return a === b;
  return placeKey(a.place) === placeKey(b.place) && fileKey(a.file) === fileKey(b.file);
}

/** A place without the thread or the Worker open in it. */
function outer(place: NavPlace): NavPlace {
  if (place.kind === 'conversation') return { ...place, rootId: null };
  if (place.kind === 'bot') return { ...place, workerId: null };
  return place;
}

/** `to` is `from` with something closed: its thread, its Worker or the file. */
export function isBackOut(from: NavLocation, to: NavLocation): boolean {
  if (sameLocation(from, to)) return false;
  const samePlace = placeKey(from.place) === placeKey(to.place);
  if (!samePlace && placeKey(outer(from.place)) !== placeKey(to.place)) return false;
  return to.file === null || fileKey(to.file) === fileKey(from.file);
}

export function initialNav(): NavState {
  return { entries: [], index: -1, pending: null, here: null, gesture: 0 };
}

/** Puts `location` in the current entry's place; joins it with an equal neighbour. */
function replaceCurrent(state: NavState, location: NavLocation): NavState {
  const entries = [...state.entries];
  let { index } = state;
  entries[index] = location;
  if (index + 1 < entries.length && sameLocation(entries[index + 1]!, location)) entries.splice(index + 1, 1);
  if (index > 0 && sameLocation(entries[index - 1]!, location)) { entries.splice(index, 1); index -= 1; }
  return { ...state, entries, index, here: location };
}

const isPagePlace = (place: NavPlace) => place.kind === 'settings' || (place.kind === 'page' && isPage(place.ref));

/** Out of what was closed: to the visit right before it or, out of a page, to
 *  the one before all of its places. `location` takes theirs if it is another. */
function goOut(state: NavState, location: NavLocation): NavState {
  const { entries, index } = state;
  let at = index - 1;
  if (isPagePlace(entries[index]!.place)) while (at >= 0 && isPagePlace(entries[at]!.place) && !sameLocation(entries[at]!, location)) at -= 1;
  if (sameLocation(entries[at] ?? null, location)) return { ...state, index: at };
  return replaceCurrent({ ...state, entries: [...entries.slice(0, at + 1), ...entries.slice(index)], index: at + 1 }, location);
}

/**
 * The app is at `location` now. `gesture` counts what the owner did (pointer,
 * key, a notification clicked), `exists` says whether a place can still be
 * opened, and `closed` that the owner closed what was there: a page or a tab.
 */
export function arrive(state: NavState, location: NavLocation, { gesture, exists, closed = false }: {
  gesture: number;
  exists: (location: NavLocation) => boolean;
  closed?: boolean;
}): NavState {
  if (state.pending !== null) {
    if (sameLocation(location, state.entries[state.pending] ?? null)) {
      const entries = state.entries.map((entry, index) => (index === state.pending ? location : entry));
      return { entries, index: state.pending, pending: null, here: location, gesture };
    }
    // Still on the way (it loads, or settles in steps), or gone meanwhile.
    if (gesture === state.gesture) return sameLocation(state.here, location) ? state : { ...state, here: location };
    state = { ...state, pending: null };
  }
  const next = { ...state, gesture, here: location };
  const current = state.entries[state.index];
  if (!current) return { ...next, entries: [location], index: 0 };
  if (sameLocation(current, location) || gesture === state.gesture || !exists(current)) return replaceCurrent(next, location);
  // The last tab of a view leaves nothing to look at: a visit, so that Back opens it again.
  const out = closed && (location.place.kind !== 'empty' || isPagePlace(current.place));
  if (out || isBackOut(current, location)) return goOut(next, location);
  const entries = [...state.entries.slice(0, state.index + 1), location].slice(-NAV_LIMIT);
  return { ...next, entries, index: entries.length - 1 };
}

/** The entry Back (-1) or Forward (1) opens, or null: nowhere to go. */
export function nextEntry(state: NavState, delta: -1 | 1, exists: (location: NavLocation) => boolean): number | null {
  const base = state.pending ?? state.index;
  for (let index = base + delta; index >= 0 && index < state.entries.length; index += delta) {
    const entry = state.entries[index]!;
    if (state.pending === null && sameLocation(entry, state.here)) continue;
    if (exists(entry)) return index;
  }
  return null;
}

/** Starts opening an entry; `arrive` ends it. */
export function depart(state: NavState, index: number, gesture: number): NavState {
  return state.entries[index] ? { ...state, pending: index, gesture } : state;
}

/** Forgets every visit; what is on screen stays as the only one. */
export function clearNav(state: NavState): NavState {
  return { ...state, entries: state.here ? [state.here] : [], index: state.here ? 0 : -1, pending: null };
}
