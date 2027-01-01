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
 * "Open in Bot" leads from a conversation to a bot's page, and that page says
 * so: it has a way back (`origins`), for as long as it is that visit in that
 * tab. The way back is a visit of this history like any other.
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

/** Where somebody was led to a bot's page from. */
export type NavOrigin = Extract<NavPlace, { kind: 'conversation' | 'im' }>;
/** A visit; one of a bot's page may have its way back. */
export interface NavEntry extends NavLocation { origin?: NavOrigin }

export interface NavState {
  entries: readonly NavEntry[];
  /** The entry on screen (or the last one that was). */
  index: number;
  /** The entry Back or Forward is opening. */
  pending: number | null;
  /** What is on screen; null before the app says so. */
  here: NavLocation | null;
  /** The owner's gesture this state belongs to. */
  gesture: number;
  /** The way back each bot's page has now, by bot. */
  origins: Readonly<Record<string, NavOrigin>>;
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
  return { entries: [], index: -1, pending: null, here: null, gesture: 0, origins: {} };
}

const withOrigin = (state: NavState, botId: string, origin: NavOrigin | undefined): NavState => {
  if (state.origins[botId] === origin) return state;
  const { [botId]: _gone, ...others } = state.origins;
  return { ...state, origins: origin ? { ...others, [botId]: origin } : others };
};

/** A visit of a bot's page keeps the way back it has: Back and Forward bring it again. */
function stamp(state: NavState): NavState {
  const entry = state.entries[state.index];
  if (entry?.place.kind !== 'bot') return state;
  const { origin: before, ...location } = entry, origin = state.origins[entry.place.botId];
  if (before === origin) return state;
  return { ...state, entries: state.entries.map((item, index) => (index === state.index ? { ...location, ...(origin ? { origin } : {}) } : item)) };
}

/** The bot opens by itself (its row, a search, History): coming to it from
 *  somewhere else, it has no way back. Already there, nothing changes. */
export function openedByItself(state: NavState, botId: string): NavState {
  const here = state.here?.place;
  return here?.kind === 'bot' && here.botId === botId ? state : withOrigin(state, botId, undefined);
}

/** "Open in Bot": the page the owner is led to gets a way back to where they are in IM. */
export function lead(state: NavState, botId: string): NavState {
  const from = state.here?.place;
  return from?.kind === 'conversation' || from?.kind === 'im' ? withOrigin(state, botId, from) : openedByItself(state, botId);
}

/** The visit the way back of a bot's page leads to; null: it fell off the end. */
export function originEntry(state: NavState, botId: string, exists: (location: NavLocation) => boolean): number | null {
  const origin = state.origins[botId];
  if (!origin) return null;
  for (let index = state.index; index >= 0; index -= 1) {
    const entry = state.entries[index]!;
    if (placeKey(outer(entry.place)) === placeKey(outer(origin)) && exists(entry)) return index;
  }
  return null;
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
 * opened, `closed` that the owner closed what was there: a page or a tab, and
 * `led` that they were led here: a visit of its own, also when the same
 * gesture opened the conversation it came from.
 */
export function arrive(state: NavState, location: NavLocation, how: {
  gesture: number;
  exists: (location: NavLocation) => boolean;
  closed?: boolean;
  led?: boolean;
}): NavState {
  return stamp(arriveAt(state, location, how));
}

function arriveAt(state: NavState, location: NavLocation, { gesture, exists, closed = false, led = false }: Parameters<typeof arrive>[2]): NavState {
  if (state.pending !== null && !led) {
    const target = state.entries[state.pending];
    if (target && sameLocation(location, target)) {
      const entries = state.entries.map((entry, index) => (index === state.pending ? location : entry));
      const next = { ...state, entries, index: state.pending, pending: null, here: location, gesture };
      return location.place.kind === 'bot' ? withOrigin(next, location.place.botId, target.origin) : next;
    }
    // Still on the way (it loads, or settles in steps), or gone meanwhile.
    if (gesture === state.gesture) return sameLocation(state.here, location) ? state : { ...state, here: location };
  }
  state = { ...state, pending: null };
  const next = { ...state, gesture, here: location };
  const current = state.entries[state.index];
  if (!current) return { ...next, entries: [location], index: 0 };
  if (sameLocation(current, location) || (!led && gesture === state.gesture) || !exists(current)) return replaceCurrent(next, location);
  // The last tab of a view leaves nothing to look at: a visit, so that Back opens it again.
  const out = closed && (location.place.kind !== 'empty' || isPagePlace(current.place));
  if (!led && (out || isBackOut(current, location))) return goOut(next, location);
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

/** Starts opening an entry; `arrive` ends it. Back where a bot's page was led
 *  to from, that page has no way back any more. */
export function depart(state: NavState, index: number, gesture: number): NavState {
  const target = state.entries[index];
  if (!target) return state;
  const next = { ...state, pending: index, gesture }, from = state.here?.place;
  if (from?.kind !== 'bot') return next;
  const origin = state.origins[from.botId];
  return origin && placeKey(outer(origin)) === placeKey(outer(target.place)) ? withOrigin(next, from.botId, undefined) : next;
}

/** The tab a place is in (`tabKey`); null for a page and for no tab. */
export function tabOf(place: NavPlace): string | null {
  switch (place.kind) {
    case 'im': return tabKey({ kind: 'im', view: place.view });
    case 'conversation': return tabKey({ kind: 'conversation', channelId: place.channelId });
    case 'bot': return tabKey({ kind: 'bot', botId: place.botId });
    case 'session': return tabKey({ kind: 'chat', sessionId: place.sessionId });
    case 'page': return isPage(place.ref) ? null : tabKey(place.ref);
    default: return null;
  }
}
/** The visits of one tab, in their order, and which of them is the last. */
export interface Visits { entries: readonly NavEntry[]; index: number }
export function visitsOf(state: NavState, tab: string): Visits {
  const entries: NavEntry[] = [];
  let index = -1;
  state.entries.forEach((entry, at) => {
    if (tabOf(entry.place) !== tab) return;
    const alone = { ...entry, file: null };
    if (!sameLocation(entries.at(-1) ?? null, alone)) entries.push(alone);
    if (at <= state.index) index = entries.length - 1;
  });
  return { entries, index: Math.max(0, index) };
}
/** The tab comes to another window with its visits: they are the last ones there, with what was forward of them. */
export function bringVisits(state: NavState, { entries, index }: Visits): NavState {
  const current = entries[index];
  if (!current) return state;
  const before = state.entries.slice(0, state.index + 1).filter(entry => entry.place.kind !== 'empty');
  const next = { ...state, entries: [...before, ...entries], index: before.length + index, pending: null };
  return current.place.kind === 'bot' ? withOrigin(next, current.place.botId, current.origin) : next;
}

/** Forgets every visit; what is on screen stays as the only one. */
export function clearNav(state: NavState): NavState {
  return { ...state, entries: state.here ? [state.here] : [], index: state.here ? 0 : -1, pending: null };
}
