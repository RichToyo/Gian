/**
 * `FollowedThreadsSource` over the local Host (production seam).
 *
 * Built on the contract only (@gian/shared conversations.ts):
 * - `conversationRoutes.followedThreads` = `GET /api/pa/followed-threads`
 *   with `conversationLocalMethods.followedThreads.params` as the query;
 * - `conversationRoutes.setFollowing` = `PUT /api/pa/followed-threads`
 *   with the `{ idempotency_key, params }` envelope;
 * - `threads.followed.subscribe` / `threads.followed.changed`
 *   (`conversationSocketSchemas`) over a `FollowedThreadsSocket`.
 *
 * WAITS ON CORE: the two routes (OWNERSHIP "Followed Threads handoff",
 * Core rows) and the two socket envelopes in the local WebSocket protocol
 * (`ClientToServerMessage` / `ServerToClientMessage` in shared/web.ts do not
 * carry them yet). Until then `probeFollowedThreads` reports unavailable and
 * the app shows no Threads entry.
 *
 * Transport (UI Operation Layer): the list is read through api.ts
 * `loadPaResource`; a follow change is the registered `conversation.follow`
 * operation (operations/conversations.ts). Nothing here calls `fetch`.
 */
import { conversationLocalMethods, conversationRoutes, conversationSocketSchemas } from '@gian/shared';
import { loadPaResource } from '../api.js';
import { runSetFollowedThread } from '../operations/conversations.js';
import type { FollowedThreadsSource } from './followed-threads.js';

/** The socket the subscription needs: send an envelope, hear raw frames. */
export interface FollowedThreadsSocket {
  send(message: unknown): void;
  onMessage(listener: (raw: unknown) => void): () => void;
}

const pathOf = (route: string) => route.split(' ')[1]!;
const FOLLOWED_PATH = pathOf(conversationRoutes.followedThreads);

function query(params: { cursor?: string; limit?: number }): string {
  const parsed = conversationLocalMethods.followedThreads.params.parse(params);
  const search = new URLSearchParams();
  if (parsed.cursor) search.set('cursor', parsed.cursor);
  if (parsed.limit) search.set('limit', String(parsed.limit));
  const text = search.toString();
  return text ? `?${text}` : '';
}

export function httpFollowedThreads(options: { socket?: FollowedThreadsSocket | null } = {}): FollowedThreadsSource {
  return {
    async list(params, signal) {
      return conversationLocalMethods.followedThreads.result.parse(await loadPaResource<unknown>(`${FOLLOWED_PATH}${query(params)}`, signal));
    },
    async setFollowing(envelope) {
      const body = conversationLocalMethods.setFollowing.params.parse(envelope);
      return conversationLocalMethods.setFollowing.result.parse(await runSetFollowedThread(body));
    },
    subscribe(listener, lastRevision) {
      const socket = options.socket;
      if (!socket) return () => {};
      const stop = socket.onMessage(raw => {
        const event = conversationSocketSchemas['threads.followed.changed'].safeParse(raw);
        if (event.success) listener(event.data);
      });
      socket.send(conversationSocketSchemas['threads.followed.subscribe'].parse({
        type: 'threads.followed.subscribe', version: 1, lastRevision,
      }));
      return stop;
    },
  };
}

/** Whether this Host serves followed threads: a 404/405/501 (route not
 *  registered yet) or a malformed page means no Threads entry. */
export async function probeFollowedThreads(source: FollowedThreadsSource, signal?: AbortSignal): Promise<boolean> {
  try {
    await source.list({ limit: 1 }, signal);
    return true;
  } catch {
    return false;
  }
}
