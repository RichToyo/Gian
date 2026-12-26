/**
 * What a conversation keeps per scope (SPEC B3 local web: "scope
 * drafts/scroll/focus to channel and root"). Draft text is restored from and
 * debounced to the Host; the other state is in memory. A scope is a
 * channel's top level or one thread (channel + root). For each scope:
 *
 * - the composer draft, and in a thread the "Also send" box;
 * - the client key of a send that has not been confirmed. Sending the same
 *   words again reuses it, so the Host answers a retry of a send it already
 *   took with the original receipt instead of posting twice. Editing the
 *   draft (or the box) drops the key: different words are a different send;
 * - the scroll position, restored when the scope shows again.
 */
import type { RightPane } from './ConversationView.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLatestState } from '../utils/use-latest-state.js';
import { hasParts, NO_PARTS, releasePreviews, uploadsPending, type ImParts } from '../im-composer/model.js';
import { imRequest } from '../api.js';
import type { ImDraft } from './im-types.js';
import { clearKeptSearches } from './history-client.js';
import { isAtEnd, roomOf } from '../utils/stay-at-end.js';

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
const drafts = new Map<string, ScopeDraft>();
const draftSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();
const draftRevisions = new Map<string, number>();
let scopeMemoryGeneration = 0;
const scrolls = new Map<string, { top: number; edge: number | null }>();
/** What each conversation's right sidebar shows (a thread or Status), kept
 *  while the app runs: the conversation tab remounts when another tab comes
 *  forward, and comes back with its sidebar as the owner left it. */
const panes = new Map<string, NonNullable<RightPane>>();

const paneListeners = new Set<() => void>();
let paneVersion = 0;
const samePane = (a: RightPane, b: RightPane) => (a === null || b === null ? a === b
  : a.kind === b.kind && (a.kind !== 'thread' || (b.kind === 'thread' && a.rootId === b.rootId && a.focusEntryId === b.focusEntryId)));

export const readPane = (channelId: string): RightPane => panes.get(channelId) ?? null;
export function writePane(channelId: string, pane: RightPane): void {
  if (samePane(readPane(channelId), pane)) return;
  if (pane) panes.set(channelId, pane); else panes.delete(channelId);
  paneVersion += 1;
  for (const listener of [...paneListeners]) listener();
}
/** Which sidebar each conversation shows, as it changes (the app reports
 *  the open thread as on screen: R-UI4 notification suppression). */
export function subscribePanes(listener: () => void): () => void {
  paneListeners.add(listener);
  return () => { paneListeners.delete(listener); };
}
export const panesVersion = (): number => paneVersion;

export const scopeKey = (channelId: string, rootId: string | null): string =>
  (rootId === null ? channelId : `${channelId}\u0000${rootId}`);

export function readDraft(scope: string): ScopeDraft {
  const draft = drafts.get(scope);
  return draft ? { ...draft, parts: draft.parts ?? NO_PARTS } : EMPTY;
}

function syncDraft(scope: string, draft: ScopeDraft): void {
  const previous = draftSyncTimers.get(scope);
  if (previous) clearTimeout(previous);
  const revision = (draftRevisions.get(scope) ?? 0) + 1;
  draftRevisions.set(scope, revision);
  const generation = scopeMemoryGeneration;
  const timer = setTimeout(() => {
    draftSyncTimers.delete(scope);
    if (generation !== scopeMemoryGeneration || draftRevisions.get(scope) !== revision) return;
    const [channelId, rootId = null] = scope.split('\u0000');
    void imRequest('drafts', 'PUT', { conversation_id: channelId, root_id: rootId, body: draft.text }).catch(() => undefined);
  }, 300);
  draftSyncTimers.set(scope, timer);
}

export function writeDraft(scope: string, draft: ScopeDraft): void {
  if (draft.text || draft.also || draft.key || hasParts(draft.parts ?? NO_PARTS)) drafts.set(scope, { ...draft, editedAt: Date.now() });
  else drafts.delete(scope);
  syncDraft(scope, draft);
  draftVersion += 1;
  for (const listener of [...draftListeners]) listener();
}

export async function loadHostDrafts(): Promise<void> {
  const generation = scopeMemoryGeneration;
  try {
    const data = await imRequest<{ drafts?: ImDraft[] }>('drafts');
    if (generation !== scopeMemoryGeneration) return;
    for (const row of data.drafts ?? []) {
      const scope = scopeKey(row.conversation_id, row.root_id);
      if (draftRevisions.has(scope)) continue;
      drafts.set(scope, { ...EMPTY, text: row.body, editedAt: Date.parse(row.updated_at) || Date.now() });
    }
    draftVersion += 1;
    for (const listener of [...draftListeners]) listener();
  } catch { /* Keep the fast in-memory drafts when the Host is unavailable. */ }
}

export const hostDraftsReady = loadHostDrafts();

/** Unsent drafts change (the IM sidebar's pencil marker, M1.3 / M4.3). */
const draftListeners = new Set<() => void>();
let draftVersion = 0;
export function subscribeDrafts(listener: () => void): () => void {
  draftListeners.add(listener);
  return () => { draftListeners.delete(listener); };
}
export const draftsVersion = (): number => draftVersion;

/** A scope with words or chips in its composer (not just a box ticked). */
const unsent = (draft: ScopeDraft) => draft.text.trim().length > 0 || hasParts(draft.parts ?? NO_PARTS);

/** The channels with an unsent draft at the top level or in a thread, as
 *  one stable string (a snapshot for useSyncExternalStore). */
export function draftChannelsKey(): string {
  const ids = new Set<string>();
  for (const [scope, draft] of drafts) if (unsent(draft)) ids.add(scope.split('\u0000')[0]!);
  return [...ids].sort().join('\n');
}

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
      attachments: parts.uploads.length + parts.paths.length };
  }).sort((a, b) => b.editedAt - a.editedAt);
}

/** Where a scope was left. One left at its end is back at the message that was last, however tall the view (`room`) is now. */
export function readScroll(scope: string, room = Infinity): number | null {
  const place = scrolls.get(scope);
  if (!place) return null;
  return place.edge === null ? place.top : Math.max(place.top, place.edge - room);
}

/** `edge`: how far down the content could be seen, for a scope left at its end. */
export function writeScroll(scope: string, top: number, edge: number | null = null): void {
  scrolls.set(scope, { top, edge });
}

export function keepScroll(scope: string, element: HTMLElement, dock?: HTMLElement | null): void {
  writeScroll(scope, element.scrollTop, isAtEnd(element) ? element.scrollTop + roomOf(element, dock) : null);
}

/** Forget every draft, key and position (tests, sign-out). */
export function clearScopeMemory(): void {
  scopeMemoryGeneration += 1;
  for (const timer of draftSyncTimers.values()) clearTimeout(timer);
  draftSyncTimers.clear();
  draftRevisions.clear();
  for (const draft of drafts.values()) releasePreviews(draft.parts?.uploads ?? []);
  drafts.clear();
  draftVersion += 1;
  for (const listener of [...draftListeners]) listener();
  scrolls.clear();
  clearKeptSearches();
  panes.clear();
  paneVersion += 1;
  for (const listener of [...paneListeners]) listener();
}

let clientKeys = 0;
export const nextClientKey = (): string => `web-${Date.now().toString(36)}-${(clientKeys += 1).toString(36)}`;

export interface ScopeComposer {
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
  useEffect(() => {
    shown.current = scope;
    setDraft(readDraft(scope));
    setFailed(false);
  }, [scope, setDraft]);

  // Another scope was just rendered and its draft not taken over yet: that one, not the old scope's.
  const latest = useCallback(() => (shown.current === scope ? latestDraft() : readDraft(scope)), [scope, latestDraft]);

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
      await deliver({ text: attempt.text, also: attempt.also, clientKey: attempt.key, parts: attempt.parts,
        mentionedBotIds: [...(attempt.mentionedBotIds ?? [])] });
      if (shown.current === sent) setDraft(readDraft(sent));
      return true;
    } catch {
      const current = readDraft(sent);
      if (!current.text && !current.also && !current.key && !hasParts(current.parts)) {
        writeDraft(sent, attempt);
        if (shown.current === sent) setDraft(attempt);
      } else if (shown.current === sent) {
        setDraft(current);
      }
      if (shown.current === sent) setFailed(true);
      return false;
    } finally {
      setSending(false);
    }
  }, [latest, isSending, scope, deliver, setDraft, setSending]);

  const ready = (draft.text.trim().length > 0 || hasParts(draft.parts)) && !uploadsPending(draft.parts);
  return { text: draft.text, also: draft.also, parts: draft.parts, ready, sending, failed, latest, edit, editParts,
    mentions: draft.mentionedBotIds ?? [], mention, unmention, submit };
}
