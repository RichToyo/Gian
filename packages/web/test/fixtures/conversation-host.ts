// A local Host serving the 0.7.4 conversation routes (`conversationRoutes`)
// from the frozen contract fixtures, as a fetch handler. `followed: true`
// also serves GET/PUT /api/pa/followed-threads. Unknown routes answer 404,
// like a Host that has not registered them.
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import { fixtureConversations } from '../../src/conversations/fixture-conversations.js';
import { fixtureFollowedThreads } from '../../src/conversations/followed-threads-fixture.js';
import type { TaskProjection } from '../../src/conversations/shared-types.js';

export interface Call { method: string; url: string; body?: unknown }

/** A local Host serving the contract routes from the fixtures. */
const withoutActivity = ({ activity: _activity, ...task }: TaskProjection): TaskProjection => task;

export interface FixtureHostOptions {
  followed?: boolean;
  tamper?: (url: string, body: unknown) => unknown;
  /** Serves each task's activity in pages of this size (cursor = offset). */
  activityPage?: number;
  /** Refuses this many activity page reads first. */
  activityFails?: number;
}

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
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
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
    const data = await answer();
    if (data === undefined) return reply({ error: 'Not found' }, 404);
    if (typeof data === 'object' && data !== null && 'refused' in data) return reply({ error: (data as { refused: string }).refused }, 409);
    return reply(options.tamper ? options.tamper(pathname, data) : data);
  }) as typeof fetch;
  return { fn, calls, fixture, followed };
}

