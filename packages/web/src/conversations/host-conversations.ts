/**
 * The one place production web connects the 0.7.4 conversation surfaces to
 * the local Host. Each surface is probed on its own and offered only when
 * the Host answers it, so today's app is unchanged until Core registers the
 * endpoints (listed in conversations-http.ts and followed-threads-http.ts):
 *
 * - `conversations`: the channel-keyed reads and writes (`/api/pa/channels…`,
 *   `/api/pa/bots/:botId/tasks…`, `channels.subscribe` / `channels.changed`);
 * - `followed`: Threads (`/api/pa/followed-threads`,
 *   `threads.followed.subscribe` / `threads.followed.changed`).
 *
 * Mounting is the caller's: a null surface means "keep today's UI".
 */
import { httpConversations, probeConversations, type ConversationSocket, type HttpConversationAdapter } from './conversations-http.js';
import { httpFollowedThreads, probeFollowedThreads } from './followed-threads-http.js';
import type { FollowedThreadsSource } from './followed-threads.js';

export interface HostConversations {
  conversations: HttpConversationAdapter | null;
  followed: FollowedThreadsSource | null;
}

export async function connectHostConversations(
  options: { socket?: ConversationSocket | null } = {},
  signal?: AbortSignal,
): Promise<HostConversations> {
  const conversations = httpConversations(options);
  const followed = httpFollowedThreads(options);
  const [hasConversations, hasFollowed] = await Promise.all([
    probeConversations(conversations, signal),
    probeFollowedThreads(followed, signal),
  ]);
  return { conversations: hasConversations ? conversations : null, followed: hasFollowed ? followed : null };
}
