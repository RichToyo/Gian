/**
 * Reads for the search of one conversation (docs/im-conversation-search.md).
 *
 * - `readHistory`: GET /api/im/conversations/{id}/search with a `kind`: one
 *   page of a tab, newest first. Without words, files, links and images are
 *   everything that was shared; all and messages are empty.
 * - `readOlderSearch`: the Host's older search of one conversation, for what the
 *   tabs don't answer: an older Host, a conversation outside its history, more
 *   words than they take. Messages only, and only the newest.
 *
 * Whatever the Host answers, a message of another conversation goes no
 * further than here.
 */
import { hostFetch } from '../api.js';
import { carries } from '../workbench/carry.js';

export const HISTORY_TABS = ['all', 'messages', 'files', 'links', 'images'] as const;
export type HistoryTab = (typeof HISTORY_TABS)[number];

export interface HistoryFile {
  id: string;
  kind: 'file' | 'image';
  name: string;
  /** The MIME type; '' when nobody noted it. */
  type: string;
  /** In bytes; 0 when nobody noted it. */
  size: number;
  url: string;
}

/** One message of the conversation. */
export interface HistoryItem {
  entryId: string;
  senderId: string;
  sender: string;
  timestamp: string;
  snippet: string;
  /** The thread it is a reply in; null for a message of its own. */
  rootId: string | null;
  links: readonly string[];
  files: readonly HistoryFile[];
}

/** Messages per tab in the whole conversation, for these words and sender. */
export type HistoryCounts = Readonly<Record<HistoryTab, number>>;
export interface HistoryPage { items: HistoryItem[]; counts: HistoryCounts; nextCursor: string | null }

/** The Host's limit for one search, in characters. */
export const SEARCH_MAX_QUERY = 256;
export const HISTORY_PAGE = 50;
/** `readOlderSearch` has no pages: at most this many. */
export const OLDER_SEARCH_LIMIT = 100;

interface WireItem {
  conversation_id?: string;
  entryId: string; senderId?: string; sender: string; timestamp: string; snippet: string; rootId?: string | null;
  links?: string[] | null;
  attachments?: Array<{ id: string; kind: string; name?: string; type?: string; size?: number; raw_url: string }> | null;
}

const isWeb = (url: string) => /^https?:\/\//i.test(url);

function item(wire: WireItem): HistoryItem {
  return {
    entryId: wire.entryId, senderId: wire.senderId ?? '', sender: wire.sender, timestamp: wire.timestamp, snippet: wire.snippet,
    rootId: wire.rootId ?? null,
    links: (wire.links ?? []).filter(isWeb),
    // Files come from this Host only.
    files: (wire.attachments ?? []).filter(file => file.raw_url.startsWith('/api/')).map(file => ({
      id: file.id, kind: file.kind === 'image' ? 'image' as const : 'file' as const, name: file.name ?? '', type: file.type ?? '', size: file.size ?? 0, url: file.raw_url,
    })),
  };
}

const path = (channelId: string) => `/api/im/conversations/${encodeURIComponent(channelId)}`;

/** One page of a tab; null when this Host has no tabs for that conversation. */
export async function readHistory(channelId: string, tab: HistoryTab, words: string, from: string | null, cursor: string | null, signal: AbortSignal): Promise<HistoryPage | null> {
  const params = new URLSearchParams({ kind: tab, limit: String(HISTORY_PAGE) });
  if (words) params.set('q', words);
  if (from) params.set('sender_id', from);
  if (cursor) params.set('cursor', cursor);
  const response = await hostFetch(`${path(channelId)}/search?${params}`, { signal });
  // Not a member any more, archived, only on a server: the older search may
  // still know it. An older Host wants words and refuses the rest.
  if (response.status === 404 || response.status === 501 || response.status === 503) return null;
  const body = await response.json().catch(() => null) as { items?: WireItem[]; counts?: HistoryCounts; next_cursor?: string | null } | null;
  if (response.status === 400 && !words && !cursor) return null;
  if (!response.ok || !body || !Array.isArray(body.items)) throw new Error(`Request failed (${response.status})`);
  if (!body.counts) return null;
  return { items: body.items.filter(found => found.conversation_id === channelId).map(item), counts: body.counts, nextCursor: body.next_cursor ?? null };
}

/** The newest messages with these words, at most OLDER_SEARCH_LIMIT, newest first. */
export async function readOlderSearch(channelId: string, kind: 'group' | 'dm', words: string, signal: AbortSignal): Promise<HistoryItem[]> {
  const base = kind === 'group' ? `/api/pa/channels/${encodeURIComponent(channelId)}` : path(channelId);
  const response = await hostFetch(`${base}/search?${new URLSearchParams({ q: words, limit: String(OLDER_SEARCH_LIMIT) })}`, { signal });
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  const body = await response.json() as { items?: WireItem[] };
  return (body.items ?? []).filter(found => (found.conversation_id ?? channelId) === channelId).map(item)
    .sort((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0));
}

export interface HistorySender { id: string; name: string }

/** The owner as the Host's IM store names them; the directory says "owner". */
export const isOwnerId = (id: string): boolean => id === 'mem_local_owner' || id === 'owner';
/** The store's `bot_inbox` is the directory's `inbox`. */
export const sameMember = (a: string, b: string): boolean => (isOwnerId(a) && isOwnerId(b)) || a.replace(/^bot_/, '') === b.replace(/^bot_/, '');

/** Who is in the conversation, by the IDs the tabs take as `sender_id`. */
export async function readSenders(channelId: string, signal: AbortSignal): Promise<HistorySender[]> {
  const response = await hostFetch(`${path(channelId)}/members`, { signal });
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  const body = await response.json() as { members?: Array<{ id: string; handle?: string; display_name?: string }> };
  return (body.members ?? []).map(member => ({ id: member.id, name: member.display_name || member.handle || member.id }));
}

/** The search of a conversation left with the panel open, or closed after one
 *  of its results was opened (`opened`): Search in that conversation carries
 *  on with it, once. In memory only. */
export interface KeptSearch { query: string; tab: HistoryTab; from: HistorySender | null; opened: boolean }
const kept = new Map<string, KeptSearch>();
carries<KeptSearch>('search', {
  pack: ref => (ref.kind === 'conversation' ? kept.get(ref.channelId) : undefined),
  unpack: (search, ref) => { if (ref.kind === 'conversation') kept.set(ref.channelId, search); },
});
export const readKeptSearch = (channelId: string): KeptSearch | null => kept.get(channelId) ?? null;
let forgotten = 0;
/** An open panel uses up what was kept, and keeps its own search when it goes
 *  (not when everything was forgotten meanwhile: tests, sign-out). */
export function takeKeptSearch(channelId: string): (search: KeptSearch | null) => void {
  kept.delete(channelId);
  const since = forgotten;
  return search => { if (search && since === forgotten) kept.set(channelId, search); };
}
/** The owner put the panel away: only a search they opened a result of stays. */
export function closeKeptSearch(channelId: string): void {
  if (!kept.get(channelId)?.opened) kept.delete(channelId);
}
export const clearKeptSearches = (): void => { forgotten += 1; kept.clear(); };
