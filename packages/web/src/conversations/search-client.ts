/**
 * Reads for Cmd+K's Messages: GET /api/im/search, one page of matches from
 * every conversation the owner can read, newest first (the Host's index). The
 * search of one conversation is history-client.ts.
 */
import { hostFetch } from '../api.js';
import type { SearchRange } from './search-words.js';

/** A message the Host found, and where. */
export interface SearchHit {
  channelId: string;
  entryId: string;
  /** The thread it is a reply in. */
  rootId: string | null;
  senderId?: string;
  sender: string;
  timestamp: string;
  snippet: string;
  /** Where the words are in the snippet. */
  ranges: readonly SearchRange[];
  place: { kind: 'channel' | 'dm'; title: string };
}

/** channel and dm include their threads; thread is replies, wherever they are. */
export type SearchKind = 'channel' | 'dm' | 'thread';
export interface SearchFilters { from: string | null; inChannel: string | null; kind: SearchKind | null }
export const NO_FILTERS: SearchFilters = { from: null, inChannel: null, kind: null };

export interface SearchSender { id: string; name: string; count: number }
export interface SearchPlace { id: string; kind: 'channel' | 'dm'; title: string; count: number }
export interface SearchPage {
  hits: SearchHit[];
  nextCursor: string | null;
  /** `complete`: nothing that matches can be missing. */
  coverage: { state: 'ready' | 'building' | 'error'; complete: boolean };
  /** With the first page only. `complete` false: more than `count`. */
  total: { count: number; complete: boolean };
  senders: SearchSender[];
  places: SearchPlace[];
}

export const SEARCH_PAGE = 25;
const SEARCH_PAGE_MAX = 50;

interface WirePage {
  items: Array<Omit<SearchHit, 'channelId' | 'place'> & { conversationId: string; conversationKind: 'channel' | 'dm'; conversationTitle: string }>;
  nextCursor?: string | null;
  coverage?: SearchPage['coverage'];
  total?: SearchPage['total'];
  senders?: SearchSender[];
  conversations?: SearchPlace[];
}

/** One page over every conversation; null when this Host can't do that. */
export async function searchMessages(q: string, filters: SearchFilters, page: { cursor?: string | null; limit?: number }, signal: AbortSignal): Promise<SearchPage | null> {
  const params = new URLSearchParams({ q, limit: String(Math.min(SEARCH_PAGE_MAX, page.limit ?? SEARCH_PAGE)) });
  if (filters.inChannel) params.set('conversation_id', filters.inChannel);
  if (filters.from) params.set('sender_id', filters.from);
  if (filters.kind) params.set('kind', filters.kind);
  if (page.cursor) params.set('cursor', page.cursor);
  const response = await hostFetch(`/api/im/search?${params}`, { signal });
  // An older Host doesn't know the route; one whose index can't be opened says so.
  if (response.status === 404 || response.status === 501 || response.status === 503) return null;
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  const body = await response.json() as Partial<WirePage>;
  if (!Array.isArray(body.items)) return null;
  const hits = body.items.map(({ conversationId, conversationKind, conversationTitle, ...item }) =>
    ({ ...item, ranges: item.ranges ?? [], channelId: conversationId, place: { kind: conversationKind, title: conversationTitle } }));
  return {
    hits,
    nextCursor: body.nextCursor ?? null,
    coverage: body.coverage ?? { state: 'ready', complete: true },
    total: body.total ?? { count: hits.length, complete: true },
    senders: body.senders ?? [],
    places: body.conversations ?? [],
  };
}
