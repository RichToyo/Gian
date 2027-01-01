/**
 * What a conversation keeps per scope (SPEC B3 local web: "scope
 * drafts/scroll/focus to channel and root"). A draft is kept in this browser
 * at once (kept-drafts.ts) and its words go to the Host, debounced; the other
 * state is in memory. A scope is a channel's top level or one thread
 * (channel + root). For each scope:
 *
 * - the composer draft, and in a thread the "Also send" box. Where the Host
 *   counts a draft's changes (`revision`), one that was changed in another
 *   window too is not written over: both texts stay until you say (`elsewhere`).
 *   What another window of this browser writes comes here at once, by the kept
 *   copy, with its files and all (v0.8.8). What was written in another place
 *   comes with the Host's message about it, and when this window comes back to
 *   the front. Neither goes into the box somebody is writing in;
 * - the client key of a send that has not been confirmed. Sending the same
 *   words again reuses it, so the Host answers a retry of a send it already
 *   took with the original receipt instead of posting twice. Editing the
 *   draft (or the box) drops the key: different words are a different send;
 * - the scroll position, restored when the scope shows again.
 */
import type { RightPane } from './ConversationView.js';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLatestState } from '../utils/use-latest-state.js';
import { hasParts, NO_PARTS, releasePreviews, uploadsPending, type ImParts } from '../im-composer/model.js';
import { imRequest, ImRequestError, peekHostCapabilities } from '../api.js';
import type { ImDraft } from './im-types.js';
import { forgetKeptDrafts, INTERRUPTED, keepDraft, keptDraft, keptDrafts, onKeptDraft, type KeptDraft } from './kept-drafts.js';
import { THIS_PAGE, whenGone } from '../other-pages.js';
import { clearKeptSearches } from './history-client.js';
import { isAtEnd, roomOf } from '../utils/stay-at-end.js';
import { carries } from '../workbench/carry.js';

export interface ScopeDraft {
  text: string;
  also: boolean;
  /** Images, files, folded pastes and paths (the IM composer's chips). */
  parts: ImParts;
  /** The unconfirmed send's client key, while the draft is unchanged. */
  key: string | null;
  /** Channel members picked from the @ picker (0.7.7), by ID. Only an
   *  explicit pick mentions: two members may share a name. */
  mentionedBotIds: readonly string[];
  /** When the draft last changed (Drafts lists newest first). */
  editedAt?: number;
}

const EMPTY: ScopeDraft = { text: '', also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] };
/** What this browser kept, from before the window opened. */
const drafts = new Map<string, ScopeDraft>();
/** Kept words the Host may not have. */
const unsynced = new Set<string>();
/** The Host's words as this browser last knew them. */
const known = new Map<string, string>();
/** Which page wrote the words here. */
const authors = new Map<string, string | null>();
/** Drafts that another window of this browser wrote last (each time a new entry), and whether the Host has them: that window tells it, not this one. */
const followed = new Map<string, { synced: boolean }>();
function fromKept(scope: string, { synced: _, known: before, by, ...draft }: KeptDraft): void {
  if (draft.text || draft.also || hasParts(draft.parts)) drafts.set(scope, { ...EMPTY, ...draft }); else drafts.delete(scope);
  known.set(scope, before);
  authors.set(scope, by);
}
for (const [scope, kept] of keptDrafts()) {
  fromKept(scope, kept);
  if (!kept.synced) unsynced.add(scope);
}
const keep = (scope: string, synced: boolean): void => {
  const draft = drafts.get(scope);
  if (synced) known.set(scope, draft?.text ?? '');
  // Words that are gone from here, but maybe not from the Host yet (or on their way there), are remembered as gone.
  const gone = !synced && (Boolean(known.get(scope)) || telling.has(scope));
  keepDraft(scope, draft && (unsent(draft) || draft.also) || gone
    ? { text: draft?.text ?? '', also: draft?.also ?? false, parts: draft?.parts ?? NO_PARTS, mentionedBotIds: draft?.mentionedBotIds ?? [], editedAt: draft?.editedAt ?? Date.now(), synced, known: known.get(scope) ?? '',
      by: authors.get(scope) ?? null, key: draft?.key ?? null } : null);
};
/** Two drafts of one place that don't know of each other: the older words, then the newer ones. Nothing is dropped. */
const both = (here: ScopeDraft, body: string, at: number): string => {
  if (here.text.includes(body)) return here.text;
  if (body.includes(here.text)) return body;
  return (at > (here.editedAt ?? 0) ? [here.text, body] : [body, here.text]).join('\n\n');
};
const draftSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** The Host's count of a draft's changes, as this window last heard it; 0: the Host has no draft there. */
const hostRevisions = new Map<string, number>();
/** This Host counts them: it said a revision, or can do what came with them. An older one refuses a request that names one. */
let counted = false;
const countsRevisions = (): boolean => counted || peekHostCapabilities()?.features?.agentSwitch === true;
const revisionOf = (rows: readonly ImDraft[] | undefined, scope: string): number => rows?.find(row => scopeKey(row.conversation_id, row.root_id) === scope)?.revision ?? 0;
/** Words of another window that are not in the ones here. The Host keeps them, and doesn't get the ones here, until you say what to do. */
const elsewhere = new Map<string, string>();
/** What the Host was told last, whether or not it answered. */
const told = new Map<string, string>();
/** Scopes whose words are on their way to the Host, and those that changed meanwhile: one after the other, or a window would be in its own way. */
const telling = new Set<string>();
const again = new Set<string>();
/** How often this window changed it. */
const draftRevisions = new Map<string, number>();
let scopeMemoryGeneration = 0;
/** `at`: the message at the top (or, at the end, the last one), and how far past its start (or its end) the view was. */
interface Place { top: number; edge: number | null; at: { id: string; past: number } | null }
const scrolls = new Map<string, Place>();
/** What each conversation's right pane shows, kept
 *  while the app runs: the conversation tab remounts when another tab comes
 *  forward, and comes back with its sidebar as the owner left it. */
const panes = new Map<string, NonNullable<RightPane>>();

carries<{ scrolls: Array<[string, Place]>; pane: RightPane }>('conversation', {
  pack: ref => (ref.kind === 'conversation'
    ? { scrolls: [...scrolls].filter(([scope]) => scope.split('\u0000')[0] === ref.channelId), pane: readPane(ref.channelId) } : undefined),
  unpack: (kept, ref) => {
    if (ref.kind !== 'conversation') return;
    for (const [scope, place] of kept.scrolls) scrolls.set(scope, place);
    writePane(ref.channelId, kept.pane);
  },
});

export const readPane = (channelId: string): RightPane => panes.get(channelId) ?? null;
const paneListeners = new Set<() => void>();
let threadsVersion = 0;
const threadIn = (pane: RightPane): string | null => (pane?.kind === 'thread' ? pane.rootId : null);
export function writePane(channelId: string, pane: RightPane): void {
  const before = threadIn(readPane(channelId));
  if (pane) panes.set(channelId, pane); else panes.delete(channelId);
  if (threadIn(pane) === before) return;
  threadsVersion += 1;
  for (const listener of paneListeners) listener();
}
const subscribePanes = (listener: () => void) => { paneListeners.add(listener); return () => { paneListeners.delete(listener); }; };
/** Draws again when a conversation opens or closes a thread: the window's history has it as a place. */
export const useOpenThreads = (): number => useSyncExternalStore(subscribePanes, () => threadsVersion);

export const scopeKey = (channelId: string, rootId: string | null): string =>
  (rootId === null ? channelId : `${channelId}\u0000${rootId}`);

export function readDraft(scope: string): ScopeDraft {
  const draft = drafts.get(scope);
  return draft ? { ...draft, parts: draft.parts ?? NO_PARTS } : EMPTY;
}

async function tellHost(scope: string): Promise<void> {
  if (telling.has(scope)) { again.add(scope); return; }
  if (elsewhere.has(scope) || followed.has(scope)) return;
  const generation = scopeMemoryGeneration, revision = draftRevisions.get(scope), body = readDraft(scope).text;
  const [channelId, rootId = null] = scope.split('\u0000');
  const expected = countsRevisions() ? hostRevisions.get(scope) ?? 0 : null;
  telling.add(scope);
  const before = told.get(scope);
  told.set(scope, body);
  try {
    const answer = await imRequest<{ drafts?: ImDraft[]; revision?: number }>('drafts', 'PUT',
      { conversation_id: channelId, root_id: rootId, body, ...(expected === null ? {} : { expected_revision: expected }) });
    if (generation !== scopeMemoryGeneration) return;
    if (typeof answer?.revision === 'number') { counted = true; hostRevisions.set(scope, revisionOf(answer.drafts, scope)); }
    // Written on in another window meanwhile: what is kept is newer than this.
    if (followed.has(scope)) return;
    known.set(scope, body);
    keep(scope, draftRevisions.get(scope) === revision);
  } catch (error) {
    if (generation !== scopeMemoryGeneration || followed.has(scope)) return;
    const now = error instanceof ImRequestError && error.status === 409 ? error.answer as { draft?: ImDraft | null; revision?: number } | null : null;
    if (typeof now?.revision !== 'number' || now.revision === expected) return;
    hostRevisions.set(scope, now.revision);
    const theirs = now.draft?.body ?? '';
    // Words that are here too, that these began with, or that went from here and whose answer got lost: nothing would be lost.
    if (readDraft(scope).text.includes(theirs) || theirs === known.get(scope) || theirs === before) again.add(scope);
    else { elsewhere.set(scope, theirs); draftsChanged(); }
  } finally {
    if (generation === scopeMemoryGeneration) {
      telling.delete(scope);
      if (again.delete(scope)) void tellHost(scope);
    }
  }
}

/** What to do with the words of another window: put them under the ones here, or throw them away. The Host gets the outcome. */
function settleElsewhere(scope: string, add: boolean): void {
  const theirs = elsewhere.get(scope);
  if (theirs === undefined) return;
  elsewhere.delete(scope);
  known.set(scope, theirs);
  const here = readDraft(scope);
  writeDraft(scope, add ? { ...here, text: [here.text, theirs].filter(text => text.trim()).join('\n\n'), key: null } : here);
}

function syncDraft(scope: string): void {
  const previous = draftSyncTimers.get(scope);
  if (previous) clearTimeout(previous);
  const revision = (draftRevisions.get(scope) ?? 0) + 1;
  draftRevisions.set(scope, revision);
  const generation = scopeMemoryGeneration;
  const timer = setTimeout(() => {
    draftSyncTimers.delete(scope);
    if (generation !== scopeMemoryGeneration || draftRevisions.get(scope) !== revision) return;
    void tellHost(scope);
  }, 300);
  draftSyncTimers.set(scope, timer);
}

export function writeDraft(scope: string, draft: ScopeDraft): void {
  if (draft.text !== readDraft(scope).text) authors.set(scope, THIS_PAGE);
  followed.delete(scope);
  if (scope === writingIn) overtaken = false;
  if (draft.text || draft.also || draft.key || hasParts(draft.parts ?? NO_PARTS)) drafts.set(scope, { ...draft, editedAt: Date.now() });
  else drafts.delete(scope);
  keep(scope, false);
  syncDraft(scope);
  draftsChanged();
}

/** Whether the Host's answer is older than what another window has written since this one asked (`before`), or has not told
 *  the Host yet: by the kept copy, too, if this window has not heard of it. */
const olderThanKept = (scope: string, before: ReadonlyMap<string, unknown>): boolean =>
  followed.get(scope) !== before.get(scope) || followed.get(scope)?.synced === false || keptDraft(scope)?.synced === false;

export async function loadHostDrafts(): Promise<void> {
  const generation = scopeMemoryGeneration, before = new Map(followed);
  try {
    const data = await imRequest<{ drafts?: ImDraft[] }>('drafts');
    if (generation !== scopeMemoryGeneration) return;
    const onHost = new Set<string>();
    hostRevisions.clear();
    for (const row of data.drafts ?? []) {
      const scope = scopeKey(row.conversation_id, row.root_id), here = readDraft(scope), at = Date.parse(row.updated_at) || Date.now();
      onHost.add(scope);
      if (typeof row.revision === 'number') { counted = true; hostRevisions.set(scope, row.revision); }
      if (draftRevisions.has(scope) || unsynced.has(scope)) {
        // Typed here since, or kept here and never told the Host. The Host's words are what these began
        // with, or an echo of them; or somebody wrote them elsewhere meanwhile: then both stay.
        const text = row.body === (known.get(scope) ?? '') || !row.body ? here.text : both(here, row.body, at);
        known.set(scope, row.body);
        elsewhere.delete(scope);
        if (text !== here.text) writeDraft(scope, { ...here, text, key: null });
        continue;
      }
      if (olderThanKept(scope, before)) continue;
      const news = row.body !== here.text || row.body !== known.get(scope);
      drafts.set(scope, { ...here, text: row.body, editedAt: at });
      if (news) keep(scope, true);
    }
    for (const scope of unsynced) {
      if (draftRevisions.has(scope)) continue;
      if (readDraft(scope).text || onHost.has(scope)) syncDraft(scope); else keep(scope, true);
    }
    for (const [scope, draft] of [...drafts]) {
      if (draftRevisions.has(scope) || unsynced.has(scope) || olderThanKept(scope, before)) continue;
      // The Host had the words and has them no more: they were sent or thrown away elsewhere.
      if (onHost.has(scope) || !draft.text) continue;
      if (hasParts(draft.parts)) drafts.set(scope, { ...draft, text: '' }); else drafts.delete(scope);
      keep(scope, true);
    }
    unsynced.clear();
    draftsChanged();
  } catch { /* Keep this browser's drafts when the Host is unavailable. */ }
}

export const hostDraftsReady = loadHostDrafts();

/** The box somebody is writing in, from the first key on: nothing from elsewhere changes it under their hands. */
let writingIn: string | null = null;
/** It has other words on the Host: looked at again once nobody writes in it. */
let missed = false;
/** Another window has written its draft meanwhile, and these are its words, if they are not from here. */
let overtaken = false;
let waiting: KeptDraft | null = null;
/** For the element around a box: whether somebody writes in it. A box that only has the caret, as every
 *  conversation's has when it opens, still takes the words of another window; one in the background has nobody. */
export function useWriting(scope: string): { onKeyDownCapture: () => void; onInputCapture: () => void; onBlur: () => void } {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!on) return;
    writingIn = scope;
    const done = () => {
      if (writingIn === scope) writingIn = null;
      if (overtaken || waiting) {
        // Written in both: what is here is the draft, and the words of the other window come to it.
        const here = readDraft(scope), other = waiting;
        overtaken = false;
        waiting = null;
        writeDraft(scope, other ? { ...here, text: here.text.trim() ? both(here, other.text, other.editedAt) : other.text, key: null } : here);
      }
      if (missed) { missed = false; void readElsewhere(); }
    };
    window.addEventListener('pagehide', done);
    return () => { window.removeEventListener('pagehide', done); done(); };
  }, [on, scope]);
  return useMemo(() => {
    const begin = () => setOn(true);
    return { onKeyDownCapture: begin, onInputCapture: begin, onBlur: () => setOn(false) };
  }, []);
}

/** The words here are the Host's as this window last heard them, and nothing is on its way there. */
const settled = (scope: string): boolean =>
  readDraft(scope).text === (known.get(scope) ?? '') && !draftSyncTimers.has(scope) && !telling.has(scope) && !elsewhere.has(scope) && !unsynced.has(scope) && followed.get(scope)?.synced !== false;

/** The files and pastes of both, each once, as the other window has them; a preview is this window's own. */
function joined(here: ImParts, there: ImParts, both: boolean): ImParts {
  const mine = new Map(here.uploads.map(upload => [upload.id, upload]));
  const add = <Item extends { id: string }>(list: readonly Item[], others: readonly Item[]): Item[] => {
    const ids = new Set(list.map(item => item.id));
    return both ? [...list, ...others.filter(item => !ids.has(item.id))] : [...list];
  };
  return {
    uploads: add(there.uploads.map(upload => ({ ...upload, previewUrl: mine.get(upload.id)?.previewUrl ?? upload.previewUrl })), here.uploads),
    pastes: add(there.pastes, here.pastes),
    paths: add(there.paths, here.paths),
  };
}

/** Another window of this browser wrote this draft, sent it or threw it away: so it is here, too. */
function takeKept(scope: string): void {
  const kept = keptDraft(scope), here = readDraft(scope);
  if (scope === writingIn) {
    // The words here stay: only files come at once.
    overtaken = true;
    if (kept?.text.trim() && kept.by !== THIS_PAGE && !here.text.includes(kept.text)) waiting = kept;
    if (!kept || !hasParts(kept.parts)) return;
    drafts.set(scope, { ...here, parts: joined(here.parts, kept.parts, true) });
    watchUploads(scope);
    draftsChanged();
    return;
  }
  const shown = kept ? joined(here.parts, kept.parts, false).uploads : [];
  releasePreviews(here.parts.uploads.filter(upload => !shown.some(other => other.previewUrl === upload.previewUrl)));
  unsynced.delete(scope);
  followed.set(scope, { synced: kept?.synced ?? true });
  // The other window tells the Host: these words there are nobody else's.
  told.set(scope, kept?.text ?? '');
  if (kept) fromKept(scope, { ...kept, parts: { ...kept.parts, uploads: shown } });
  else { drafts.delete(scope); known.delete(scope); authors.delete(scope); }
  watchUploads(scope);
  draftsChanged();
  // How often the Host has counted this draft only the Host says.
  if (kept?.synced ?? true) void readElsewhere();
}

/** A file on its way from another window that is gone, or from the app before it closed, won't arrive. */
const watched = new Set<string>();
function watchUploads(scope: string): void {
  for (const { id, state, by = THIS_PAGE } of readDraft(scope).parts.uploads) {
    if (state !== 'uploading' || by === THIS_PAGE || watched.has(id)) continue;
    watched.add(id);
    whenGone(by, () => {
      watched.delete(id);
      const here = readDraft(scope);
      if (!here.parts.uploads.some(upload => upload.id === id && upload.state === 'uploading')) return;
      drafts.set(scope, { ...here, parts: { ...here.parts, uploads: here.parts.uploads.map(upload => (upload.id === id ? { ...upload, state: 'failed', error: INTERRUPTED } : upload)) } });
      draftsChanged();
    });
  }
}

/** The Host says that drafts changed (`im:drafts`): here, or in another window, whose words then come here too. */
export function draftsOnHost(rows: readonly ImDraft[]): void {
  const theirs = new Map(rows.map(row => [scopeKey(row.conversation_id, row.root_id), row.body]));
  for (const scope of new Set([...theirs.keys(), ...known.keys()])) {
    if (settled(scope) && (theirs.get(scope) ?? '') !== readDraft(scope).text) { void readElsewhere(); return; }
  }
}

let reading = false;
let readAgain = false;
/** Messages may come late and in any order, so the words are read from the Host: what was settled when it was asked, and still is, is not newer here. */
async function readElsewhere(): Promise<void> {
  if (reading) { readAgain = true; return; }
  reading = true;
  const generation = scopeMemoryGeneration, revisions = new Map(draftRevisions), before = new Map(followed);
  const busy = new Set([...draftRevisions.keys(), ...drafts.keys(), ...known.keys()].filter(scope => !settled(scope)));
  try {
    const data = await imRequest<{ drafts?: ImDraft[] }>('drafts');
    if (generation !== scopeMemoryGeneration) return;
    const rows = new Map((data.drafts ?? []).map(row => [scopeKey(row.conversation_id, row.root_id), row]));
    for (const scope of new Set([...rows.keys(), ...known.keys()])) {
      if (busy.has(scope) || !settled(scope) || draftRevisions.get(scope) !== revisions.get(scope) || followed.get(scope) !== before.get(scope)) continue;
      const here = readDraft(scope), row = rows.get(scope), text = row?.body ?? '';
      if (text !== here.text && olderThanKept(scope, before)) continue;
      if (text !== here.text && scope === writingIn) { missed = true; continue; }
      if (typeof row?.revision === 'number') counted = true;
      if (countsRevisions()) hostRevisions.set(scope, row?.revision ?? 0);
      if (text === here.text) continue;
      if (text || here.also || hasParts(here.parts)) drafts.set(scope, { ...here, text, key: null, editedAt: Date.parse(row?.updated_at ?? '') || Date.now() });
      else drafts.delete(scope);
      keep(scope, true);
    }
    draftsChanged();
  } catch { /* The next message, or the next look at this window, asks again. */ } finally {
    reading = false;
    if (readAgain) { readAgain = false; void readElsewhere(); }
  }
}

// The Go Host's IM V2 sends no message about drafts yet. What another window of this browser wrote or
// threw away is known by its copy, and who comes from another place finds what they wrote there by the focus.
if (typeof window !== 'undefined') window.addEventListener('focus', () => { void readElsewhere(); });
onKeptDraft(takeKept);

/** Unsent drafts change (the IM sidebar's pencil marker, M1.3 / M4.3). */
const draftListeners = new Set<() => void>();
let draftVersion = 0;
export function subscribeDrafts(listener: () => void): () => void {
  draftListeners.add(listener);
  return () => { draftListeners.delete(listener); };
}
export const draftsVersion = (): number => draftVersion;
function draftsChanged(): void {
  draftVersion += 1;
  for (const listener of [...draftListeners]) listener();
}
// Files that were on their way when the app closed, or are still on theirs from another window.
for (const scope of drafts.keys()) watchUploads(scope);

/** A scope with words or chips in its composer (not just a box ticked). */
function unsent(draft: ScopeDraft): boolean { return draft.text.trim().length > 0 || hasParts(draft.parts ?? NO_PARTS); }

/** The channels with an unsent draft at the top level or in a thread, as
 *  one stable string (a snapshot for useSyncExternalStore). */
export function draftChannelsKey(): string {
  const ids = new Set<string>();
  for (const [scope, draft] of drafts) if (unsent(draft)) ids.add(scope.split('\u0000')[0]!);
  return [...ids].sort().join('\n');
}

export const countDrafts = (): number => [...drafts.values()].filter(unsent).length;

/** Throws a draft away (Drafts › Discard): its words, chips and unconfirmed key. */
export function discardDraft(channelId: string, rootId: string | null): void {
  const scope = scopeKey(channelId, rootId);
  releasePreviews(drafts.get(scope)?.parts?.uploads ?? []);
  writeDraft(scope, EMPTY);
}

/** Every unsent draft, newest first: channel, thread root (null: the top level), words and when. */
export interface DraftEntry { channelId: string; rootId: string | null; text: string; editedAt: number; attachments: number }
export function listDrafts(): DraftEntry[] {
  return [...drafts].filter(([, draft]) => unsent(draft)).map(([scope, draft]) => {
    const [channelId, rootId] = scope.split('\u0000');
    const parts = draft.parts ?? NO_PARTS;
    return { channelId: channelId!, rootId: rootId ?? null, text: draft.text, editedAt: draft.editedAt ?? 0,
      attachments: parts.uploads.length + parts.pastes.length + parts.paths.length };
  }).sort((a, b) => b.editedAt - a.editedAt);
}

/** Where a scope was left. One left at its end is back at the message that was last, however tall the view (`room`) is now.
 *  With the `element` it goes by the message: a wider or narrower view breaks the lines elsewhere. */
export function readScroll(scope: string, room = Infinity, element?: HTMLElement | null): number | null {
  const place = scrolls.get(scope);
  if (!place) return null;
  const row = element && place.at && rowsOf(element).find(item => item.dataset.entryId === place.at!.id);
  if (place.edge === null) return row ? topIn(element, row) + Math.min(place.at!.past, Math.max(row.offsetHeight, 0) || Infinity) : place.top;
  const moved = row ? topIn(element, row) + row.offsetHeight + place.at!.past - place.edge : 0;
  return Math.max(place.top + moved, place.edge + moved - room);
}

/** `edge`: how far down the content could be seen, for a scope left at its end. */
export function writeScroll(scope: string, top: number, edge: number | null = null, at: Place['at'] = null): void {
  scrolls.set(scope, { top, edge, at });
}

export function keepScroll(scope: string, element: HTMLElement, dock?: HTMLElement | null): void {
  const top = element.scrollTop, rows = rowsOf(element);
  const edge = isAtEnd(element) ? top + roomOf(element, dock) : null;
  const row = edge === null ? firstBelow(element, rows, top) : rows.at(-1);
  writeScroll(scope, top, edge, row ? { id: row.dataset.entryId!, past: edge === null ? top - topIn(element, row) : edge - topIn(element, row) - row.offsetHeight } : null);
}

const rowsOf = (element: HTMLElement): HTMLElement[] => [...element.querySelectorAll<HTMLElement>('[data-entry-id]')];

/** How far down a row is in what the element scrolls. */
function topIn(element: HTMLElement, row: HTMLElement): number {
  let top = 0;
  let at: HTMLElement | null = row;
  while (at && at !== element && element.contains(at)) { top += at.offsetTop; at = at.offsetParent as HTMLElement | null; }
  return at === element ? top : top - element.offsetTop;
}

/** The first row that reaches below `top`: the rows are in order, so not every one has to be asked. */
function firstBelow(element: HTMLElement, rows: HTMLElement[], top: number): HTMLElement | undefined {
  let from = 0;
  let to = rows.length - 1;
  while (from < to) {
    const middle = (from + to) >> 1;
    if (topIn(element, rows[middle]!) + rows[middle]!.offsetHeight > top) to = middle; else from = middle + 1;
  }
  return rows[from];
}

/** Forget every draft, key and position (tests, sign-out). */
export function clearScopeMemory(): void {
  scopeMemoryGeneration += 1;
  for (const timer of draftSyncTimers.values()) clearTimeout(timer);
  draftSyncTimers.clear();
  draftRevisions.clear();
  hostRevisions.clear();
  counted = missed = overtaken = false;
  writingIn = waiting = null;
  for (const kept of [elsewhere, told, telling, again, authors, followed, watched]) kept.clear();
  for (const draft of drafts.values()) releasePreviews(draft.parts?.uploads ?? []);
  drafts.clear();
  unsynced.clear();
  known.clear();
  forgetKeptDrafts();
  draftsChanged();
  scrolls.clear();
  clearKeptSearches();
  panes.clear();
}

let clientKeys = 0;
/** No two windows make the same one. */
export const nextClientKey = (): string => `web-${Date.now().toString(36)}-${THIS_PAGE.slice(0, 8)}-${(clientKeys += 1).toString(36)}`;

export interface ScopeComposer {
  /** Whose draft this is. */
  scope: string;
  text: string;
  also: boolean;
  sending: boolean;
  /** The last send failed; `submit` again retries it with the same key. */
  failed: boolean;
  parts: ImParts;
  /** Whether the draft can go: words or chips, and no upload still running or failed. */
  ready: boolean;
  /** The draft as it is now, also when React has not drawn the last letter or
   *  chip yet. The fields above are the last render's: draw with them, send
   *  and compare with this. */
  latest(): { text: string; parts: ImParts };
  edit(next: { text?: string; also?: boolean }): void;
  /** Changes the chips. A new or removed chip is another send (the key goes);
   *  an upload finishing is the same one (`sameSend`). */
  editParts(update: (parts: ImParts) => ImParts, options?: { sameSend?: boolean }): void;
  /** The members picked to mention (a channel's @ picker). */
  mentions: readonly string[];
  /** Mentions a member: `@Name ` goes into the text. Another send (the key goes). */
  mention(botId: string, name: string): void;
  /** Takes a pick back (its `@Name` stays as plain text). Another send. */
  unmention(botId: string): void;
  /** Other words for this draft, from another window (null: none), and what can be done with them. */
  elsewhere?: { text: string; add(): void; drop(): void } | null;
  /** Sends the draft; true once the Host took it. */
  submit(): Promise<boolean>;
}

export interface ScopeSend { text: string; also: boolean; clientKey: string; parts: ImParts;
  /** The picks whose `@Name` is still in the text: deleting it from the text takes the mention back. */
  mentionedBotIds: string[] }

/** The picks a send carries: those whose `@Name` is still in the words. */
export function sentMentions(text: string, picks: readonly string[], nameOf: (botId: string) => string | null): string[] {
  return picks.filter(botId => {
    const name = nameOf(botId);
    return name !== null && text.includes(`@${name}`);
  });
}

/** A composer bound to one scope's draft and unconfirmed client key. */
export function useScopeComposer(
  scope: string,
  deliver: (input: ScopeSend) => Promise<unknown>,
): ScopeComposer {
  const [draft, setDraft, latestDraft] = useLatestState<ScopeDraft>(() => readDraft(scope));
  const [sending, setSending, isSending] = useLatestState(false);
  const [failed, setFailed] = useState(false);
  const shown = useRef(scope);
  // Another scope: its draft, in this render. One render later, the box would
  // show the old scope's words under the new name, and undo would find them.
  if (shown.current !== scope) {
    shown.current = scope;
    setDraft(readDraft(scope));
    setFailed(false);
  }
  const latest = latestDraft;

  // Written from somewhere else: thrown away in the list of drafts, an unsent
  // message taken back to be edited, words the Host had from another place.
  useEffect(() => subscribeDrafts(() => {
    const now = readDraft(scope), here = latestDraft();
    if (shown.current === scope && (now.text !== here.text || now.also !== here.also || now.parts !== here.parts || now.key !== here.key || now.mentionedBotIds !== here.mentionedBotIds)) {
      setDraft(now);
      if (now.text !== here.text) setFailed(false);
    }
  }), [scope, latestDraft, setDraft]);

  const edit = useCallback((next: { text?: string; also?: boolean }) => {
    const current = readDraft(scope);
    // Other words (or another box) are another send: drop the old key.
    const updated = { ...current, text: next.text ?? current.text, also: next.also ?? current.also, key: null };
    writeDraft(scope, updated);
    setDraft(updated);
    setFailed(false);
  }, [scope, setDraft]);

  const mention = useCallback((botId: string, name: string) => {
    const current = readDraft(scope);
    const picks = current.mentionedBotIds.includes(botId) ? current.mentionedBotIds : [...current.mentionedBotIds, botId];
    const tag = `@${name}`;
    const text = current.text.includes(tag) ? current.text
      : `${current.text}${current.text && !/\s$/.test(current.text) ? ' ' : ''}${tag} `;
    const updated = { ...current, text, mentionedBotIds: picks, key: null };
    writeDraft(scope, updated);
    setDraft(updated);
    setFailed(false);
  }, [scope, setDraft]);

  const unmention = useCallback((botId: string) => {
    const current = readDraft(scope);
    const updated = { ...current, mentionedBotIds: current.mentionedBotIds.filter(id => id !== botId), key: null };
    writeDraft(scope, updated);
    setDraft(updated);
    setFailed(false);
  }, [scope, setDraft]);

  const editParts = useCallback((update: (parts: ImParts) => ImParts, options: { sameSend?: boolean } = {}) => {
    // Uploads finish later, maybe after the owner moved on: change the draft
    // of the scope they started in, and show it only if it is still shown.
    const stored = readDraft(scope);
    const updated = { ...stored, parts: update(stored.parts), key: options.sameSend ? stored.key : null };
    writeDraft(scope, updated);
    if (shown.current === scope) setDraft(updated);
    if (!options.sameSend) setFailed(false);
  }, [scope, setDraft]);

  const submit = useCallback(async () => {
    const draft = latest();
    if ((!draft.text.trim() && !hasParts(draft.parts)) || uploadsPending(draft.parts) || isSending()) return false;
    const sent = scope;
    const attempt = { ...draft, key: draft.key ?? nextClientKey() };
    writeDraft(sent, EMPTY);
    if (shown.current === sent) setDraft(EMPTY);
    setSending(true);
    setFailed(false);
    try {
      // An empty line at the end was for the next words: it is not sent.
      await deliver({ text: attempt.text.trimEnd(), also: attempt.also, clientKey: attempt.key, parts: attempt.parts,
        mentionedBotIds: [...(attempt.mentionedBotIds ?? [])] });
      if (shown.current === sent) setDraft(readDraft(sent));
      return true;
    } catch {
      const current = readDraft(sent);
      // Something new was written since: the words that did not go stand before it, and it is another send.
      const back = unsent(current) ? {
        ...current, key: null, also: attempt.also || current.also,
        text: [attempt.text, current.text].filter(text => text.trim()).join('\n\n'),
        parts: { uploads: [...attempt.parts.uploads, ...current.parts.uploads], pastes: [...attempt.parts.pastes, ...current.parts.pastes], paths: [...attempt.parts.paths, ...current.parts.paths] },
        mentionedBotIds: [...new Set([...attempt.mentionedBotIds, ...current.mentionedBotIds])],
      } : attempt;
      writeDraft(sent, back);
      if (shown.current === sent) { setDraft(back); setFailed(true); }
      return false;
    } finally {
      setSending(false);
    }
  }, [latest, isSending, scope, deliver, setDraft, setSending]);

  const theirs = useSyncExternalStore(subscribeDrafts, () => elsewhere.get(scope) ?? null);
  const other = useMemo(() => (theirs === null ? null : { text: theirs, add: () => settleElsewhere(scope, true), drop: () => settleElsewhere(scope, false) }), [scope, theirs]);
  const ready = (draft.text.trim().length > 0 || hasParts(draft.parts)) && !uploadsPending(draft.parts);
  return { scope, text: draft.text, also: draft.also, parts: draft.parts, ready, sending, failed, latest, edit, editParts,
    mentions: draft.mentionedBotIds ?? [], mention, unmention, elsewhere: other, submit };
}
