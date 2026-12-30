/**
 * v0.8.6: `&workers=none|running|needs|done` says how the Workers of #Build
 * and of Inbox's DM are doing. With `&grouped=1` two messages without replies
 * have some too: one with its author's name over it, and one that goes on from
 * the message above.
 */
type Task = Record<string, unknown> & { taskId: string; workers: Array<Record<string, unknown>>; activity?: { items: Array<Record<string, unknown>> } };
export type WorkersState = 'none' | 'running' | 'needs' | 'done';

const TITLES = ['Check build', 'Compare snapshots', 'Verify signing'];

export function workersSeed(state: string | null, url: string, body: unknown): unknown {
  if (!state) return body;
  if (url === '/api/pa/channels' && state !== 'needs') {
    const page = body as { items: Array<Record<string, unknown>> };
    return { ...page, items: page.items.map(entry => ({ ...entry, needsYou: 0 })) };
  }
  if (!url.endsWith('/bots/inbox/tasks')) return body;
  const page = body as { items: Task[] };
  if (state === 'none') return { ...page, items: [] };
  const task = page.items.find(item => item.taskId === 'task')!, dm = page.items.find(item => item.taskId === 'dm-task')!;
  const statuses = state === 'done' ? ['done', 'done', 'done'] : state === 'needs' ? ['waiting', 'running', 'done'] : ['running', 'running', 'done'];
  const like = (from: Task, id: string, title: string, count: number, rootId?: string): Task => ({
    ...from, taskId: id, title, ...(from.activity ? { activity: { ...from.activity, taskId: id, items: from.activity.items.map((row, n) => ({ ...row, at: Date.now() - (9 - n) * 60_000 })) } } : {}), status: state === 'done' ? 'done' : state === 'needs' ? 'waiting' : 'running',
    ...(state !== 'needs' && { decision: null, ownerDecision: undefined }),
    ...(rootId && { origin: { ...(from.origin as object), rootId, triggerId: rootId }, ownerDecision: undefined,
      decision: state === 'needs' ? { ...(from.decision as object), occurrenceId: `of-${id}`, target: undefined } : null }),
    workers: Array.from({ length: count }, (_, n) => ({ ...from.workers[0], sessionId: `${id}-${n}`, assignmentId: `${id}-${n}`, title: TITLES[n], status: statuses[n] })),
  });
  return { ...page, items: [
    like(task, 'task', 'Verify the release', 3), like(dm, 'dm-task', 'Write the release notes', 2),
    like(task, 'alone', 'Look at the Linux runner', 2, 'g-first'), like(task, 'goes-on', 'Pin the Windows runner', 1, 'g-review-2'),
  ] };
}
