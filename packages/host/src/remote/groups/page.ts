// Salvaged from codex/t074-groups @ a0c2ed7 and structurally typed to stay
// decoupled from Track 2's pa/groups internals.

import {
  channelReadMethods,
  channelReadMethodsForPeer,
  MAX_RELAY_PLAINTEXT_BYTES,
  RemoteProtocolError,
} from '@gian/remote-protocol';
import type { ConversationHistory, ConversationThread } from '@gian/shared';
import { ChannelError } from '../../pa/channel-reader.js';
import { remoteConversationPage } from '../channel-page.js';
import { remoteStableUuid } from '../projection.js';

export interface GroupPairedViewer {
  kind: 'paired';
  deviceId: string;
  readGrant: boolean;
}

export interface GroupHintReadRequest {
  channelId: string;
  epoch: string;
  rootId: string | null;
  messageIds: string[];
}

export interface GroupHintRecord {
  messageId: string;
  dismissed: boolean;
  lastShownAt: number | null;
  candidateBotIds: string[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface GroupPageHost<THintPage = any> {
  management: {
    db: { transaction<T>(fn: () => T): () => T };
  };
  reader: {
    page(
      viewer: GroupPairedViewer,
      query: { channelId: string; rootId?: string; around?: string; cursor?: string; limit?: number },
    ): ConversationHistory | ConversationThread;
  };
  timeline: {
    hintPage(request: GroupHintReadRequest, viewer: GroupPairedViewer): THintPage;
  };
  interactions: {
    readHints(
      request: GroupHintReadRequest,
      readPage: (request: GroupHintReadRequest) => THintPage,
    ): { hints: GroupHintRecord[] };
  };
}

type Device = { id: string; readGrant: boolean };

// The connector supplies its authenticated, refreshed device record. A room grant
// never follows from permission to see the bot's execution session.
export function remoteGroupPage<THintPage>(
  host: GroupPageHost<THintPage> | undefined,
  device: () => Device,
  features: readonly string[],
  method: 'channels.history' | 'channels.thread',
  raw: unknown,
) {
  if (!host || !(method in channelReadMethodsForPeer(features, true)))
    throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'Group reads unavailable');
  const q = channelReadMethods[method].params.parse(raw);
  const rootId = 'root_id' in q && typeof q.root_id === 'string' ? q.root_id : null;
  try {
    return host.management.db.transaction(() => {
      const current = device(),
        viewer: GroupPairedViewer = { kind: 'paired', deviceId: current.id, readGrant: current.readGrant };
      for (let limit = q.limit ?? 50; limit >= 1; limit = Math.floor(limit / 2)) {
        const page = host.reader.page(viewer, {
          channelId: q.channel_id,
          rootId: rootId ?? undefined,
          around: q.around,
          cursor: q.cursor,
          limit,
        });
        const wire = remoteConversationPage(page);
        const ids = page.items
          .filter((m) => m.author.kind === 'owner' && (rootId !== null || m.kind === 'post'))
          .map((m) => m.id);
        if (ids.length) {
          const hints = host.interactions.readHints(
            { channelId: page.channelId, epoch: page.epoch, rootId, messageIds: ids },
            (request) => host.timeline.hintPage(request, viewer),
          );
          const byId = new Map(hints.hints.map((h) => [h.messageId, h]));
          for (const item of wire.items) {
            const h = byId.get(item.id);
            if (h)
              item.hint = {
                dismissed: h.dismissed,
                last_shown_at: h.lastShownAt,
                candidate_bot_ids: h.candidateBotIds.slice(0, 100).map((id) => remoteStableUuid('actor', id)),
              };
          }
        }
        const result = channelReadMethods[method].result.parse(wire);
        if (Buffer.byteLength(JSON.stringify(result)) < MAX_RELAY_PLAINTEXT_BYTES - 8192) return result;
      }
      throw new RemoteProtocolError('INVALID_FRAME', 'Group entry exceeds frame size');
    })();
  } catch (error) {
    if (error instanceof ChannelError)
      throw new RemoteProtocolError(
        error.status === 409 ? 'PRECONDITION_FAILED' : 'REMOTE_CAPABILITY_DENIED',
        'Group page unavailable',
      );
    throw error;
  }
}
