/**
 * The conversation adapter over the frozen 0.7.4 fixture
 * (`conversationScene()` in @gian/shared/bot-channel-fixtures): the harness
 * and the tests run the real conversation views with no Host. Writes change
 * an in-memory copy the way the Host would (a thread reply stays in its
 * thread unless also sent; the root summary counts it), and `emit` replays
 * an invalidation such as the scene's revocation. Never imported by the app.
 *
 * Two rooms (`fixtureRooms`): Build, the group scene with its task, and
 * Inbox's DM from the shared `conversationScene().dm` pages.
 */
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import type { ConversationAdapter, PageQuery } from '../../src/conversations/conversation-store.js';
import { answerOptionId } from '../../src/conversations/decision-answers.js';
import type {
  ConversationHistory,
  DecisionAnswerEnvelope,
  DecisionAnswerReceipt,
  TaskActivityPage,
  ConversationOwnerSend,
  ConversationReadAck,
  ConversationReply,
  ConversationRoot,
  ConversationThread,
  TaskProjection,
} from '../../src/conversations/shared-types.js';

export type Scene = ReturnType<typeof conversationScene>;

const clone = <T>(value: T): T => structuredClone(value);

/** The shared scene's rooms: Build (the group, with its task) and Inbox's DM
 *  (`conversationScene().dm`: directory, history and thread, no task). Each
 *  room keeps the scene's shape so a test can reach its pages and task. */
export function fixtureRooms(): Scene[] {
  const scene = conversationScene();
  const build = { ...scene, directory: { nextCursor: null, items: scene.directory.items.filter(item => item.kind === 'group') } };
  const dmEntry = scene.dm.directory.items[0]!;
  const scope = { channelId: dmEntry.channelId, epoch: dmEntry.epoch };
  const dm = { ...scene, directory: scene.dm.directory, history: scene.dm.history, thread: scene.dm.thread, task: null,
    hint: { ...scene.hint, ...scope, messageId: scene.dm.thread.root.id }, revoked: { ...scene.revoked, ...scope } };
  return [build, dm] as unknown as Scene[];
}

export interface FixtureConversations extends ConversationAdapter {
  readonly writes: Array<
    | { op: 'send'; input: ConversationOwnerSend }
    | { op: 'ack'; input: ConversationReadAck }
    | { op: 'answer'; input: DecisionAnswerEnvelope }>;
  /** Serve each task's activity `size` entries a page (the projection carries
   *  the first); a room's `task.activity.items` is the whole exchange. */
  pageActivity(size: number): void;
  /** Fail the next `count` activity pages. */
  failActivity(count: number): void;
  taskActivity(botId: string, taskId: string, cursor: string): Promise<TaskActivityPage>;
  /** Fail the next `count` decision answers with `reason` (as the Host would refuse). */
  failAnswers(count: number, reason?: string): void;
  answerDecision(envelope: DecisionAnswerEnvelope): Promise<DecisionAnswerReceipt>;
  /** Push an invalidation to subscribers (e.g. the scene's `revoked`). */
  emit(event: unknown): void;
  /** Resolve the next history/thread read only when `release()` is called. */
  hold(): { release: () => void };
  readonly scenes: Scene[];
}

export function fixtureConversations(scenes: Scene[] = fixtureRooms()): FixtureConversations {
  const state = scenes.map(scene => clone(scene));
  const listeners = new Set<(event: unknown) => void>();
  const writes: FixtureConversations['writes'] = [];
  let gate: Promise<void> | null = null;
  let seq = 100;
  let failing = { count: 0, reason: 'Decision occurrence unavailable' };
  let activitySize = 100;
  let activityFails = 0;
  /** One page of `log` from `offset`. */
  const activityFrom = (log: TaskActivityPage, offset: number): TaskActivityPage => {
    const items = log.items.slice(offset, offset + activitySize);
    const next = offset + activitySize;
    return { ...clone(log), items: clone(items), nextCursor: next < log.items.length ? `activity:${log.revision}:${next}` : null };
  };
  const receipts = new Map<string, { params: string; receipt: DecisionAnswerReceipt }>();
  const find = (channelId: string) => {
    const scene = state.find(item => item.directory.items[0]!.channelId === channelId);
    if (!scene) throw new Error(`No such channel: ${channelId}`);
    return scene;
  };
  const wait = async (signal?: AbortSignal) => {
    if (gate) await gate;
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  };
  return {
    writes,
    scenes: state,
    hold() {
      let release = () => {};
      gate = new Promise<void>(resolve => { release = () => { gate = null; resolve(); }; });
      return { release };
    },
    emit(event) { for (const listener of listeners) listener(event); },
    async directory() {
      return { nextCursor: null, items: state.map(scene => clone(scene.directory.items[0]!)) };
    },
    async history(channelId: string, _query: PageQuery, signal?: AbortSignal) {
      await wait(signal);
      return clone(find(channelId).history) as ConversationHistory;
    },
    async thread(channelId: string, rootId: string, _query: PageQuery, signal?: AbortSignal) {
      await wait(signal);
      const scene = find(channelId);
      if (scene.thread.root.id === rootId) return clone(scene.thread) as ConversationThread;
      const root = scene.history.items.find(item => item.kind === 'post' && item.id === rootId) as ConversationRoot | undefined;
      if (!root) throw new Error(`No such thread: ${rootId}`);
      const { items: _items, root: _root, ...page } = scene.thread;
      return { ...clone(page), root: clone(root), items: [] } as ConversationThread;
    },
    async tasks(channelId: string) {
      const { task } = find(channelId) as { task: TaskProjection | null };
      if (!task) return [];
      return [{ ...clone(task), ...(task.activity ? { activity: activityFrom(task.activity, 0) } : {}) }];
    },
    pageActivity(size) { activitySize = size; },
    failActivity(count) { activityFails = count; },
    async taskActivity(botId, taskId, cursor) {
      if (activityFails > 0) { activityFails -= 1; throw new Error('Activity unavailable'); }
      const log = state.map(room => (room.task as unknown as TaskProjection | null)?.activity)
        .find(page => page?.botId === botId && page.taskId === taskId);
      const [, revision, offset] = cursor.split(':');
      // A cursor belongs to the revision it came from.
      if (!log || Number(revision) !== log.revision) throw new Error('Activity cursor expired');
      return activityFrom(log, Number(offset));
    },
    async send(input) {
      writes.push({ op: 'send', input });
      const scene = find(input.channelId);
      seq += 1;
      const owner = scene.directory.items[0]!.members.find(member => member.kind === 'owner')!;
      // The Host keeps a sent image or file as a row attachment (name and kind).
      const attachments = (input.items ?? []).flatMap((item, index) => (item.type === 'localImage' || item.type === 'localFile'
        ? [{ ref: `sent-${seq}-${index}`, name: item.name ?? item.path.split('/').pop() ?? 'file', kind: item.type === 'localImage' ? 'image' as const : 'file' as const }]
        : []));
      // …and its pastes and paths as the row's context_items.
      const body = { id: `sent-${seq}`, seq, createdAt: 4000 + seq, author: owner, text: input.text, attachments, mentionedBotIds: input.mentionedBotIds,
        ...(input.context_items?.length ? { context_items: input.context_items } : {}) };
      const page = scene as unknown as { history: ConversationHistory; thread: ConversationThread; directory: { items: Array<{ revision: number }> } };
      if (input.action === 'post') {
        page.history.items.push({ ...body, kind: 'post', summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false } });
      } else {
        const reply: ConversationReply = { ...body, kind: 'reply', rootId: input.rootId, alsoSend: input.alsoSend };
        if (page.thread.root.id === input.rootId) {
          page.thread.items.push(reply);
          const summary = page.thread.root.summary;
          page.thread.root.summary = { ...summary, replyCount: summary.replyCount + 1, latestReply: { id: reply.id, author: owner, at: reply.createdAt } };
          const root = page.history.items.find(item => item.id === input.rootId);
          if (root && root.kind === 'post') root.summary = page.thread.root.summary;
        }
        if (input.alsoSend) page.history.items.push({ ...reply, alsoSend: true });
      }
      page.history.revision += 1;
      page.thread.revision = page.history.revision;
      return { channelId: input.channelId, epoch: input.epoch, revision: page.history.revision, entryId: body.id,
        rootId: input.action === 'reply' ? input.rootId : body.id };
    },
    async ack(input) {
      writes.push({ op: 'ack', input });
      const scene = find(input.channelId) as unknown as { history: ConversationHistory; thread: ConversationThread };
      if (input.rootId === null) {
        scene.history.readThrough = Math.max(scene.history.readThrough, input.throughSeq);
        return;
      }
      scene.thread.readThrough = Math.max(scene.thread.readThrough, input.throughSeq);
      // Reading a thread through its latest reply clears the root's unread
      // replies, announced as a revisioned attention update (as the Host does).
      const latest = Math.max(0, ...scene.thread.items.map(reply => reply.seq));
      if (scene.thread.root.id !== input.rootId || !scene.thread.root.summary.hasUnreadReplies || scene.thread.readThrough < latest) return;
      scene.thread.root.summary = { ...scene.thread.root.summary, hasUnreadReplies: false };
      const root = scene.history.items.find(item => item.id === input.rootId);
      if (root && root.kind === 'post') root.summary = scene.thread.root.summary;
      scene.history.revision += 1;
      scene.thread.revision = scene.history.revision;
      const event = { channelId: input.channelId, epoch: scene.history.epoch, revision: scene.history.revision, reason: 'attention', rootId: input.rootId };
      queueMicrotask(() => { for (const listener of listeners) listener(event); });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    failAnswers(count, reason = 'Decision occurrence unavailable') { failing = { count, reason }; },
    // As the Host: one receipt per key (an identical retry gets it back, other
    // data under the key is refused), the occurrence must still wait at the
    // same entry, the option must be exactly one advertised choice.
    async answerDecision(envelope) {
      writes.push({ op: 'answer', input: clone(envelope) });
      const { params, idempotency_key: key } = envelope;
      const print = JSON.stringify(params);
      const earlier = receipts.get(key);
      if (earlier) {
        if (earlier.params !== print) throw new Error('idempotency key reused with different data');
        return clone(earlier.receipt);
      }
      if (failing.count > 0) { failing.count -= 1; throw new Error(failing.reason); }
      const scene = state.find(item => (item.task as unknown as TaskProjection | null)?.ownerDecision?.occurrenceId === params.occurrenceId);
      const task = scene?.task as unknown as TaskProjection | undefined;
      const card = task?.ownerDecision;
      if (!scene || !card || JSON.stringify(card.target) !== JSON.stringify(params.target)) throw new Error('Decision occurrence unavailable');
      if (card.response.choices.filter(choice => answerOptionId(choice) === params.optionId).length !== 1) throw new Error('Invalid decision option');
      const page = scene as unknown as { history: ConversationHistory; thread: ConversationThread };
      page.history.revision += 1;
      page.thread.revision = page.history.revision;
      const receipt: DecisionAnswerReceipt = { occurrenceId: params.occurrenceId, target: clone(params.target), answered: true, revision: page.history.revision };
      receipts.set(key, { params: print, receipt });
      const settled = scene.task as unknown as { decision: unknown; ownerDecision?: unknown };
      settled.decision = null;
      delete settled.ownerDecision;
      const event = { channelId: params.target.channelId, epoch: params.target.epoch, revision: page.history.revision, reason: 'tasks' };
      queueMicrotask(() => { for (const listener of listeners) listener(event); });
      return clone(receipt);
    },
  };
}
