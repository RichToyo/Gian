/**
 * `ConversationAdapter` over the local Host (production seam).
 *
 * Built on the contract only (@gian/shared conversations.ts,
 * `conversationLocalMethods` + `conversationRoutes`). Every request is
 * checked with the method's params schema and every answer with its result
 * schema. IDs in the URL are authoritative: they are left out of the query
 * and body, and the Host combines them with the rest before validating.
 *
 * Each piece and the Host endpoint it uses (OWNERSHIP Core rows):
 * - directory  → `GET /api/pa/channels` (conversationLocalMethods.list)
 * - history    → `GET /api/pa/channels/:channelId/history`
 * - thread     → `GET /api/pa/channels/:channelId/threads/:rootId`
 * - send       → `POST /api/pa/channels/:channelId/messages`
 * - ack        → `PUT /api/pa/channels/:channelId/reads`
 * - tasks      → `GET /api/pa/bots/:botId/tasks` for each active bot member
 *                of the channel, kept when the task's origin is this channel
 *                (a DM also keeps its bot's tasks without an origin)
 * - task       → `GET /api/pa/bots/:botId/tasks/:taskId/projection`
 * - taskActivity → `GET /api/pa/bots/:botId/tasks/:taskId/activity` (later
 *                pages of a task's private bot ↔ Worker exchange)
 * - answerDecision → `POST /api/pa/decisions/:occurrenceId/answer`
 *                (conversationLocalMethods.answerDecision)
 * - subscribe / watch → the `channels.changed` / `channels.subscribe`
 *                envelopes (`conversationSocketSchemas`) on the Host
 *                connection's subscription socket (ws.ts `conversationSocket`)
 * A Host without the reads fails `probeConversations` and nothing mounts.
 *
 * Transport (UI Operation Layer): reads go through api.ts `loadPaResource`
 * like every other `/api/pa` read; the send, the read acknowledgement and
 * a decision answer are the registered `conversation.send` /
 * `conversation.read` / `conversation.answer` operations
 * (operations/conversations.ts). Nothing here calls `fetch` itself.
 */
import { conversationLocalMethods, conversationRoutes, conversationSocketSchemas, taskProjectionSchema } from '@gian/shared';
import { loadPaResource } from '../api.js';
import { runAnswerDecision, runMarkChannelRead, runSendChannelMessage } from '../operations/conversations.js';
import { loadBots } from '../bots/bots-client.js';
import { normalizeReceiptEvent, type ConversationAdapter, type PageQuery } from './conversation-store.js';
import { relabelRetiredCompanyIm } from './remote-origin.js';
import { answeredHere } from './answered-text.js';
import { normalizePageReactions } from './reactions.js';
import type { FollowedThreadsSocket } from './followed-threads-http.js';
import type { ConversationDirectory, ConversationOwnerSend, ConversationReadAck, DecisionAnswerEnvelope, DecisionAnswerReceipt, TaskActivityPage, TaskProjection } from './shared-types.js';

/** The socket a Host connection offers: send an envelope, hear raw frames. */
export type ConversationSocket = FollowedThreadsSocket;

export interface HttpConversationAdapter extends ConversationAdapter {
  /** `channels.subscribe` for one channel (or one thread) from `lastRevision`.
   *  Send again after a reconnect. */
  watch(scope: { channelId: string; epoch: string; rootId: string | null }, lastRevision: number): void;
  /** One task's projection (`conversationLocalMethods.task`). */
  task(botId: string, taskId: string, signal?: AbortSignal): Promise<TaskProjection>;
  answerDecision(envelope: DecisionAnswerEnvelope): Promise<DecisionAnswerReceipt>;
  taskActivity(botId: string, taskId: string, cursor: string, signal?: AbortSignal): Promise<TaskActivityPage>;
}

const path = (route: string) => route.split(' ')[1]!;
const fill = (route: string, ids: Record<string, string>) =>
  path(route).replace(/:([A-Za-z]+)/g, (_, name: string) => encodeURIComponent(ids[name]!));

function search(params: Record<string, unknown>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, String(value));
  const text = query.toString();
  return text ? `?${text}` : '';
}

function without<T extends Record<string, unknown>>(value: T, ...keys: string[]): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key))) as Partial<T>;
}

const MAX_PAGES = 20;

export function httpConversations(options: { socket?: ConversationSocket | null } = {}): HttpConversationAdapter {
  // Remote members keep rendering; only the retired "Company IM" placeholder label is replaced.
  const get = (url: string, signal?: AbortSignal) => loadPaResource<unknown>(url, signal).then(relabelRetiredCompanyIm);
  /** The latest directory, for the bot members a channel's tasks come from. */
  let directory: ConversationDirectory | null = null;
  let activeBots: Promise<ReadonlySet<string>> | null = null;

  const activeBotIds = (signal?: AbortSignal): Promise<ReadonlySet<string>> => {
    if (!activeBots) {
      const pending = loadBots(signal).then(
        result => new Set(result.bots.filter(bot => !bot.deletedAt).map(bot => bot.id)),
        err => {
          if (activeBots === pending) activeBots = null;
          throw err;
        },
      );
      activeBots = pending;
    }
    return activeBots;
  };

  const listDirectory = async (signal?: AbortSignal): Promise<ConversationDirectory> => {
    activeBots = null;
    const items: ConversationDirectory['items'] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const params = conversationLocalMethods.list.params.parse(cursor ? { cursor } : {});
      const answer = conversationLocalMethods.list.result.parse(await get(`${path(conversationRoutes.list)}${search({ ...params, notifications: 1 })}`, signal));
      items.push(...answer.items);
      if (!answer.nextCursor) break;
      cursor = answer.nextCursor;
    }
    directory = { nextCursor: null, items };
    return directory;
  };

  const botTasks = async (botId: string, signal?: AbortSignal): Promise<TaskProjection[]> => {
    const tasks: TaskProjection[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const params = conversationLocalMethods.tasks.params.parse({ botId, ...(cursor ? { cursor } : {}) });
      const url = `${fill(conversationRoutes.tasks, { botId })}${search(without(params, 'botId'))}`;
      const answer = conversationLocalMethods.tasks.result.parse(await get(url, signal));
      tasks.push(...answer.items);
      if (!answer.nextCursor) break;
      cursor = answer.nextCursor;
    }
    return tasks;
  };

  return {
    directory: listDirectory,

    async history(channelId: string, query: PageQuery, signal?: AbortSignal) {
      const params = conversationLocalMethods.history.params.parse({ ...query, channelId });
      const url = `${fill(conversationRoutes.history, { channelId })}${search(without(params, 'channelId'))}`;
      const page = answeredHere(conversationLocalMethods.history.result.parse(normalizePageReactions(await get(url, signal))));
      if (page.channelId !== channelId) throw new Error('Unexpected channel');
      return page;
    },

    async thread(channelId: string, rootId: string, query: PageQuery, signal?: AbortSignal) {
      const params = conversationLocalMethods.thread.params.parse({ ...query, channelId, rootId });
      const url = `${fill(conversationRoutes.thread, { channelId, rootId })}${search(without(params, 'channelId', 'rootId'))}`;
      const page = answeredHere(conversationLocalMethods.thread.result.parse(normalizePageReactions(await get(url, signal))));
      if (page.channelId !== channelId || page.root.id !== rootId) throw new Error('Unexpected thread');
      return page;
    },

    async tasks(channelId: string, signal?: AbortSignal) {
      const entry = (directory ?? await listDirectory(signal)).items.find(item => item.channelId === channelId);
      if (!entry) return [];
      const active = await activeBotIds(signal);
      const byId = new Map<string, TaskProjection>();
      for (const member of entry.members) {
        if (member.kind !== 'bot' || member.remote || !active.has(member.id)) continue;
        for (const task of await botTasks(member.id, signal)) {
          const mine = task.origin ? task.origin.channelId === channelId : entry.kind === 'dm';
          if (mine) byId.set(task.taskId, task);
        }
      }
      return [...byId.values()];
    },

    async task(botId: string, taskId: string, signal?: AbortSignal) {
      conversationLocalMethods.task.params.parse({ botId, taskId });
      return taskProjectionSchema.parse(await get(fill(conversationRoutes.task, { botId, taskId }), signal));
    },

    async taskActivity(botId: string, taskId: string, cursor: string, signal?: AbortSignal) {
      const params = conversationLocalMethods.taskActivity.params.parse({ botId, taskId, cursor });
      const page = conversationLocalMethods.taskActivity.result.parse(
        await get(`${fill(conversationRoutes.taskActivity, { botId, taskId })}${search({ cursor: params.cursor })}`, signal));
      if (page.botId !== botId || page.taskId !== taskId) throw new Error('Activity for another task');
      return page;
    },

    async send(input: ConversationOwnerSend) {
      const params = conversationLocalMethods.send.params.parse(input);
      const receipt = conversationLocalMethods.send.result.parse(
        await runSendChannelMessage({ channelId: params.channelId, body: without(params, 'channelId') as { clientKey: string } }));
      if (receipt.channelId !== params.channelId) throw new Error('Unexpected receipt');
      return receipt;
    },

    async ack(input: ConversationReadAck) {
      const params = conversationLocalMethods.acknowledge.params.parse(input);
      conversationLocalMethods.acknowledge.result.parse(await runMarkChannelRead({
        channelId: params.channelId,
        body: without(params, 'channelId') as { epoch: string; rootId: string | null; throughSeq: number },
      }));
    },

    subscribe(listener) {
      const socket = options.socket;
      if (!socket) return () => {};
      return socket.onMessage(raw => {
        const frame = conversationSocketSchemas['channels.changed'].safeParse(normalizeReceiptEvent(raw));
        if (!frame.success) return;
        // The store reads the invalidation itself (conversationEventSchema).
        const { type: _type, version: _version, ...event } = frame.data;
        listener(event);
      });
    },

    async answerDecision(envelope) {
      const request = conversationLocalMethods.answerDecision.params.parse(envelope);
      return conversationLocalMethods.answerDecision.result.parse(await runAnswerDecision(request));
    },

    watch(scope, lastRevision) {
      options.socket?.send(conversationSocketSchemas['channels.subscribe'].parse({
        type: 'channels.subscribe', version: 1, ...scope, lastRevision,
      }));
    },
  };
}

/** Whether this Host serves the channel reads: a 404/405/501 (routes not
 *  registered yet), a refusal or a malformed page means no. */
export async function probeConversations(adapter: Pick<ConversationAdapter, 'directory'>, signal?: AbortSignal): Promise<boolean> {
  try {
    await adapter.directory(signal);
    return true;
  } catch {
    return false;
  }
}
