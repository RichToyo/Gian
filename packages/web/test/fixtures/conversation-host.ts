// A local Host serving the 0.7.4 conversation routes (`conversationRoutes`)
// from the frozen contract fixtures, as a fetch handler. `followed: true`
// also serves GET/PUT /api/pa/followed-threads. Unknown routes answer 404,
// like a Host that has not registered them.
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import { fixtureConversations } from '../../harness/fixtures/fixture-conversations.js';
import { fixtureFollowedThreads } from '../../harness/fixtures/followed-threads-fixture.js';
import type { TaskProjection } from '../../src/conversations/shared-types.js';

export interface Call { method: string; url: string; body?: unknown }

/** A local Host serving the contract routes from the fixtures. */
const withoutActivity = ({ activity: _activity, ...task }: TaskProjection): TaskProjection => task;

export interface FixtureHostOptions {
  followed?: boolean;
  deletedBots?: string[];
  tamper?: (url: string, body: unknown) => unknown;
  /** Serves each task's activity in pages of this size (cursor = offset). */
  activityPage?: number;
  /** Refuses this many activity page reads first. */
  activityFails?: number;
  /** Projects these reactions by entry into the DM's pages (as DmReader
   *  does) and serves the bot's reaction route (0.7.6 reactions). */
  reactions?: Record<string, Array<{ emoji: string; actorId: string }>>;
}

/** Reactions for the harness and the tests: the owner's 👍 on Inbox's
 *  post, Inbox's 👀 on the owner's reply, the owner's 🎉 and Inbox's ✅ on
 *  the last reply. */
export const fixtureReactions = (): Record<string, Array<{ emoji: string; actorId: string }>> => ({
  update: [{ emoji: '👍', actorId: 'owner' }],
  publish: [{ emoji: '👀', actorId: 'inbox' }],
  done: [{ emoji: '🎉', actorId: 'owner' }, { emoji: '✅', actorId: 'inbox' }],
});

/** What it serves, for a test that changes it first. */
export { fixtureConversations };

export function fixtureHost(options: FixtureHostOptions = {}) {
  const fixture = fixtureConversations();
  const followed = fixtureFollowedThreads({ groups: true });
  const group = conversationScene().task as TaskProjection;
  // A task of Inbox's that started in its DM (the shared DM has none): no
  // waiting decision, its own activity.
  const dmRoot = conversationScene().dm.thread.root;
  const { ownerDecision: _card, ...rest } = group;
  const dm = { ...rest, taskId: 'dm-task', decision: null, origin: group.origin && { ...group.origin, channelId: 'inbox-dm', epoch: 'dm-epoch', rootId: dmRoot.id, triggerId: dmRoot.id },
    ...(group.activity ? { activity: { ...group.activity, taskId: 'dm-task' } } : {}) } as TaskProjection;
  const tasks: TaskProjection[] = [group, dm,
    // An older projection: no activity.
    { ...withoutActivity(group), taskId: 'legacy', title: 'Before channels', origin: null }];
  let activityFails = options.activityFails ?? 0;
  const activityFrom = (task: TaskProjection, offset: number) => {
    const log = task.activity!;
    const size = options.activityPage ?? log.items.length;
    const end = offset + size;
    return { ...log, items: log.items.slice(offset, end), nextCursor: end < log.items.length ? `activity:${log.revision}:${end}` : null };
  };
  const listed = (task: TaskProjection) => (task.activity && options.activityPage ? { ...task, activity: activityFrom(task, 0) } : task);
  const calls: Call[] = [];
  const reactions = options.reactions ? structuredClone(options.reactions) : null;
  let reactionFails = 0;
  /** The DM's rows by ID, as the bot channel names their kinds (a question
   *  takes no reactions). */
  const dmRows = () => {
    const room = fixture.scenes.find(scene => scene.directory.items[0]?.kind === 'dm');
    const found = new Map<string, string>();
    if (!room) return found;
    for (const item of room.history.items) found.set(item.id, item.kind === 'post' ? (item.decision ? 'question' : 'message') : 'reply');
    found.set(room.thread.root.id, 'message');
    for (const item of room.thread.items) found.set(item.id, 'reply');
    return found;
  };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  /** The DM's history and thread pages carry reactions, as DmReader projects them. */
  const withReactions = (parts: string[], data: unknown): unknown => {
    if (!reactions || parts[3] !== 'channels' || (parts[5] !== 'history' && parts[5] !== 'threads') || !data || typeof data !== 'object') return data;
    const known = dmRows();
    const project = <T extends { id: string }>(message: T): T => (known.get(message.id) && known.get(message.id) !== 'question'
      ? { ...message, reactions: structuredClone(reactions[message.id] ?? []) } : message);
    const page = data as { items?: Array<{ id: string }>; root?: { id: string } };
    return { ...page, ...(page.items ? { items: page.items.map(project) } : {}), ...(page.root ? { root: project(page.root) } : {}) };
  };
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ method, url, ...(body ? { body } : {}) });
    const { pathname, searchParams } = new URL(url, 'http://host.test');
    const query = Object.fromEntries([...searchParams].map(([key, value]) => [key, key === 'limit' ? Number(value) : value]));
    const parts = pathname.split('/').map(decodeURIComponent);
    const answer = async (): Promise<unknown> => {
      if (pathname === '/api/pa/channels') return fixture.directory();
      if (pathname === '/api/pa/bots') {
        const bots = new Map<string, { id: string; name: string; deletedAt: number | null }>();
        for (const entry of (await fixture.directory()).items) {
          for (const member of entry.members) {
            if (member.kind === 'bot') bots.set(member.id, {
              id: member.id,
              name: member.name,
              deletedAt: options.deletedBots?.includes(member.id) ? 1 : null,
            });
          }
        }
        return { enabled: true, bots: [...bots.values()], agents: [] };
      }
      if (pathname === '/api/pa/followed-threads' && options.followed) {
        return method === 'PUT' ? followed.setFollowing(body as never) : followed.list(query);
      }
      if (parts[3] === 'channels' && parts[5] === 'history') return fixture.history(parts[4]!, query);
      if (parts[3] === 'channels' && parts[5] === 'threads') return fixture.thread(parts[4]!, parts[6]!, query);
      if (parts[3] === 'channels' && parts[5] === 'messages' && method === 'POST') return fixture.send({ ...body, channelId: parts[4]! } as never);
      if (parts[3] === 'channels' && parts[5] === 'reads' && method === 'PUT') {
        const ack = { ...body, channelId: parts[4]! } as { channelId: string; epoch: string; rootId: string | null; throughSeq: number };
        await fixture.ack(ack as never);
        return { channelId: ack.channelId, epoch: ack.epoch, revision: 3, rootId: ack.rootId, readThrough: ack.throughSeq };
      }
      if (parts[3] === 'decisions' && parts[5] === 'answer' && method === 'POST') {
        // The URL's occurrence is authoritative.
        const envelope = body as { idempotency_key: string; params: Record<string, unknown> };
        return fixture.answerDecision({ ...envelope, params: { ...envelope.params, occurrenceId: parts[4]! } } as never)
          .catch((error: Error) => ({ refused: error.message }));
      }
      if (reactions && parts[3] === 'bots' && parts[4] === 'inbox' && parts[5] === 'entries' && parts[7] === 'reactions') {
        const id = parts[6]!;
        if (!dmRows().has(id)) return undefined;
        if (reactionFails > 0) { reactionFails -= 1; return { refused: 'Message unavailable' }; }
        const list = reactions[id] ?? [];
        const emoji = parts[8]!;
        const others = list.filter(reaction => !(reaction.actorId === 'owner' && reaction.emoji === emoji));
        reactions[id] = method === 'PUT' ? [...others, { emoji, actorId: 'owner' }] : others;
        return { version: 1, entryId: id, revision: 4, reactions: reactions[id] };
      }
      if (parts[3] === 'bots' && parts[5] === 'tasks' && parts[7] === 'projection') return tasks.find(task => task.taskId === parts[6]);
      if (parts[3] === 'bots' && parts[5] === 'tasks' && parts[7] === 'activity') {
        const task = tasks.find(item => item.taskId === parts[6] && item.activity);
        const [, revision, offset] = String(query.cursor ?? '').split(':');
        if (!task || Number(revision) !== task.activity!.revision) return undefined;
        if (activityFails > 0) { activityFails -= 1; return { refused: 'Activity unavailable' }; }
        return activityFrom(task, Number(offset));
      }
      if (parts[3] === 'bots' && parts[5] === 'tasks' && parts.length === 6) {
        return { items: tasks.filter(task => (task.origin?.botId ?? 'inbox') === parts[4]).map(listed), nextCursor: null };
      }
      return undefined;
    };
    const data = withReactions(parts, await answer());
    if (data === undefined) return reply({ error: 'Not found' }, 404);
    if (typeof data === 'object' && data !== null && 'refused' in data) return reply({ error: (data as { refused: string }).refused }, 409);
    return reply(options.tamper ? options.tamper(pathname, data) : data);
  }) as typeof fetch;
  return { fn, calls, fixture, followed, reactions,
    /** Refuse the next `count` reaction writes. */
    failReactions(count: number) { reactionFails = count; } };
}

