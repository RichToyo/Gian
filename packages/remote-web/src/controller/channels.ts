/**
 * Channel-keyed reads on Remote Web (SPEC B3 "Remote Web / Gian Remote",
 * remote-protocol channels.ts): `channels.list`, `channels.history` and
 * `channels.thread` behind `wire.channels_v1` and its prerequisites.
 *
 * - `channelReadPath` picks the path: the rich channel reads only when the
 *   peer negotiated them and the Host's adapters are ready; else the
 *   existing negotiated DM path (`bots.channel` / `bots.thread`); else the
 *   flat transcript.
 * - `createChannelsReader` validates every request and answer with the
 *   strict display-only DTOs and rejects a page for another channel or
 *   root. It never acknowledges reads (Remote browsing issues no fences).
 * - `channelTimeline` / `channelThreadRows` apply the same thread rule as
 *   the desktop: the timeline shows posts and replies also sent to it; an
 *   ordinary reply stays in its thread. Every row keeps its author for
 *   attribution.
 * - `followedThreads` reads the owner's followed threads
 *   (`channels.list({ view: 'followed_threads' })`) for the Threads view.
 * - `ChannelsCache` drops cached pages on an invalidation of another epoch
 *   and on reconnect, so a revoked or rotated channel never shows stale rows.
 */

import {
  CHANNELS_FEATURE,
  RemoteProtocolError,
  channelDirectoryResultSchema,
  channelReadMethods,
  followedThreadsWirePageSchema,
  followedThreadsWireQuerySchema,
  channelReadMethodsForPeer,
  channelReadPrerequisites,
} from '@gian/remote-protocol';

type Methods = typeof channelReadMethods;
export type ChannelsMethod = keyof Methods;
/** The ordinary directory page (`channels.list` without a view). */
export type ChannelsListResult = ReturnType<typeof channelDirectoryResultSchema.parse>;
export type ChannelsHistoryResult = ReturnType<Methods['channels.history']['result']['parse']>;
export type ChannelsThreadResult = ReturnType<Methods['channels.thread']['result']['parse']>;
export type RemoteChannelEntry = ChannelsListResult['items'][number];
export type RemoteChannelRoot = ChannelsThreadResult['root'];
export type RemoteChannelReply = ChannelsThreadResult['items'][number];
export type RemoteChannelMessage = RemoteChannelRoot | RemoteChannelReply;
/** `channels.list({ view: 'followed_threads' })`: the owner's followed threads. */
export type RemoteFollowedPage = ReturnType<typeof followedThreadsWirePageSchema.parse>;
export type RemoteFollowedThread = RemoteFollowedPage['items'][number];

export type ChannelReadPath = 'channels' | 'dm' | 'flat';

/** Which read path a paired client uses (SPEC B3): rich channel reads only
 *  with `wire.channels_v1`, its prerequisites and ready Host adapters; the
 *  bot-keyed DM (`wire.bot_channel_v1`) otherwise; else the flat view. */
export function channelReadPath(input: { capabilities: readonly string[]; channelsReady: boolean; botChannel: boolean }): ChannelReadPath {
  if (Object.keys(channelReadMethodsForPeer(input.capabilities, input.channelsReady)).length > 0) return 'channels';
  return input.botChannel ? 'dm' : 'flat';
}

/** The features a client must have negotiated for the rich reads. */
export const CHANNEL_READ_FEATURES = [CHANNELS_FEATURE, ...channelReadPrerequisites] as const;

export interface ChannelsPageQuery { cursor?: string; around?: string; limit?: number }

export interface RemoteChannelsReader {
  list(query?: { cursor?: string; limit?: number }): Promise<ChannelsListResult>;
  /** The followed-threads view of `channels.list` (one page). */
  followedThreads(query?: { cursor?: string; limit?: number }): Promise<RemoteFollowedPage>;
  history(channelId: string, query?: ChannelsPageQuery): Promise<ChannelsHistoryResult>;
  thread(channelId: string, rootId: string, query?: ChannelsPageQuery): Promise<ChannelsThreadResult>;
}

/** A reader over an authenticated read call (the relay's command channel).
 *  Null unless the peer negotiated the rich reads and the Host is ready. */
export function createChannelsReader(
  call: (method: ChannelsMethod, params: unknown) => Promise<unknown>,
  gate: { capabilities: readonly string[]; ready: boolean },
): RemoteChannelsReader | null {
  const methods = channelReadMethodsForPeer(gate.capabilities, gate.ready) as Partial<Methods>;
  if (!methods['channels.list'] || !methods['channels.history'] || !methods['channels.thread']) return null;
  const read = async <M extends ChannelsMethod>(method: M, params: unknown) => {
    const spec = channelReadMethods[method];
    const parsed = spec.params.safeParse(params);
    if (!parsed.success) throw new RemoteProtocolError('INVALID_FRAME', `Invalid ${method} request`);
    const result = spec.result.safeParse(await call(method, parsed.data));
    if (!result.success) throw new RemoteProtocolError('INVALID_FRAME', `Unexpected ${method} result`);
    return result.data as ReturnType<Methods[M]['result']['parse']>;
  };
  return {
    async list(query) {
      // Without a view the answer must be the directory shape, never another view's page.
      const page = channelDirectoryResultSchema.safeParse(await read('channels.list', { ...query }));
      if (!page.success) throw new RemoteProtocolError('INVALID_FRAME', 'Unexpected channels.list result');
      return page.data;
    },
    async followedThreads(query = {}) {
      const params = followedThreadsWireQuerySchema.safeParse({ ...query, view: 'followed_threads' });
      if (!params.success) throw new RemoteProtocolError('INVALID_FRAME', 'Invalid channels.list request');
      // Only the followed-threads page answers this view, never the directory.
      const page = followedThreadsWirePageSchema.safeParse(await read('channels.list', params.data));
      if (!page.success) throw new RemoteProtocolError('INVALID_FRAME', 'Unexpected channels.list result');
      return page.data;
    },
    async history(channelId, query = {}) {
      const page = await read('channels.history', { ...query, channel_id: channelId });
      if (page.channel_id !== channelId) throw new RemoteProtocolError('INVALID_FRAME', 'Unexpected channel');
      return page;
    },
    async thread(channelId, rootId, query = {}) {
      const page = await read('channels.thread', { ...query, channel_id: channelId, root_id: rootId });
      if (page.channel_id !== channelId || page.root.id !== rootId) throw new RemoteProtocolError('INVALID_FRAME', 'Unexpected thread');
      return page;
    },
  };
}

/** Whether a history row shows in the timeline: a post, or a reply that was
 *  also sent there. */
export function inRemoteTimeline(row: { kind: string; also_send?: boolean }): boolean {
  return row.kind === 'post' || (row.kind === 'reply' && row.also_send === true);
}

export type RemoteTimelineItem =
  | { type: 'post'; key: string; message: RemoteChannelRoot; summary: { replies: number; latest: RemoteChannelRoot['latest_reply']; unread: boolean } }
  | { type: 'also-sent'; key: string; message: RemoteChannelReply; rootId: string };

/** Timeline rows, oldest first, deduplicated by entry ID. */
export function channelTimeline(pages: readonly Pick<ChannelsHistoryResult, 'items'>[]): RemoteTimelineItem[] {
  const byId = new Map<string, ChannelsHistoryResult['items'][number]>();
  for (const page of pages) for (const row of page.items) if (inRemoteTimeline(row)) byId.set(row.id, row);
  return [...byId.values()].sort((a, b) => a.seq - b.seq).map(row => (row.kind === 'post'
    ? { type: 'post' as const, key: row.id, message: row,
      summary: { replies: row.reply_count, latest: row.latest_reply, unread: row.has_unread_replies } }
    : { type: 'also-sent' as const, key: row.id, message: row as RemoteChannelReply, rootId: row.root_id }));
}

/** A thread's replies for its own root, oldest first. */
export function channelThreadRows(pages: readonly Pick<ChannelsThreadResult, 'items' | 'root'>[]): RemoteChannelReply[] {
  const byId = new Map<string, RemoteChannelReply>();
  for (const page of pages) for (const row of page.items) if (row.root_id === page.root.id) byId.set(row.id, row);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/** "You" for the owner, else the bot's name: every row is attributed. */
export function remoteAuthorName(author: RemoteChannelMessage['author'], you: string): string {
  return author.kind === 'owner' ? you : author.name;
}

interface CachedChannel { epoch: string; revision: number; history: ChannelsHistoryResult[]; threads: Map<string, ChannelsThreadResult> }

/** Pages per channel and epoch. An invalidation from another epoch, or a
 *  newer revision, drops what was cached; a reconnect drops everything. */
export class ChannelsCache {
  private readonly channels = new Map<string, CachedChannel>();

  putHistory(page: ChannelsHistoryResult, older = false): void {
    const current = this.fresh(page.channel_id, page.epoch, page.revision);
    current.history = older ? [...current.history, page] : [page];
  }

  putThread(page: ChannelsThreadResult): void {
    this.fresh(page.channel_id, page.epoch, page.revision).threads.set(page.root.id, page);
  }

  history(channelId: string): ChannelsHistoryResult[] {
    return this.channels.get(channelId)?.history ?? [];
  }

  thread(channelId: string, rootId: string): ChannelsThreadResult | null {
    return this.channels.get(channelId)?.threads.get(rootId) ?? null;
  }

  /** Returns true when the cached pages were dropped and must be refetched. */
  invalidate(stamp: { channel_id: string; epoch: string; revision: number }): boolean {
    const current = this.channels.get(stamp.channel_id);
    if (!current) return false;
    if (current.epoch !== stamp.epoch || stamp.revision > current.revision) {
      this.channels.delete(stamp.channel_id);
      return true;
    }
    return false;
  }

  /** A channel no longer listed (revoked or hidden) loses its pages. */
  retain(listed: readonly { channel_id: string }[]): void {
    const keep = new Set(listed.map(entry => entry.channel_id));
    for (const id of [...this.channels.keys()]) if (!keep.has(id)) this.channels.delete(id);
  }

  reconnect(): void {
    this.channels.clear();
  }

  private fresh(channelId: string, epoch: string, revision: number): CachedChannel {
    const current = this.channels.get(channelId);
    if (current && current.epoch === epoch) {
      current.revision = Math.max(current.revision, revision);
      return current;
    }
    const next: CachedChannel = { epoch, revision, history: [], threads: new Map() };
    this.channels.set(channelId, next);
    return next;
  }
}
