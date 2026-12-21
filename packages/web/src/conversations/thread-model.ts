/**
 * Threads everywhere, DMs included (SPEC §A, amendment 5). Pure rules for
 * what a timeline and a thread show, how a root reads its replies, what an
 * owner reply sends and which reads may be acknowledged.
 *
 * - A timeline shows posts and only the replies sent with "Also send to
 *   channel" / "Also send to DM" (owner or bot). Every other reply stays in
 *   its thread.
 * - A root shows its reply count, its latest reply and whether replies are
 *   unread.
 * - An incoming bot reply counts for the conversation's unread/Needs you
 *   when the owner started or joined the thread, or when it was also sent.
 * - Consecutive messages are grouped (im.md §6, owner decision Q14): the
 *   same author at the same thread level, on the same day, with no "New"
 *   line between them and less than 5 minutes apart. A continuation row
 *   shows no avatar and no name; its time shows on hover in the gutter.
 */
import {
  conversationOwnerSendSchema,
  conversationReadAckSchema,
  threadReplyAttention,
  type ComposerDocument,
  type InputItem,
  type MessageContextItem,
} from '@gian/shared';
import type {
  ConversationHistory,
  ConversationHistoryItem,
  ConversationMessage,
  ConversationOwnerSend,
  ConversationReadAck,
  ConversationReply,
  ConversationRoot,
  ConversationThread,
} from './shared-types.js';

export type ConversationKind = 'dm' | 'group';

/** `continued`: the row continues the group above it (no avatar, no name). */
export type TimelineItem =
  | { type: 'day'; key: string; at: number }
  | { type: 'new'; key: string }
  | { type: 'post'; key: string; message: ConversationRoot; continued?: boolean }
  | { type: 'also-sent'; key: string; message: ConversationReply; continued?: boolean };

export type ThreadItem =
  | { type: 'day'; key: string; at: number }
  | { type: 'new'; key: string }
  | { type: 'reply'; key: string; message: ConversationReply; continued?: boolean };

/** Messages from one author closer together than this are one group (Q14). */
export const GROUP_WINDOW_MS = 5 * 60 * 1000;

/** The thread level a message sits at: a top-level post, or a reply. */
function levelOf(message: ConversationMessage): 'post' | 'reply' {
  return message.kind === 'reply' ? 'reply' : 'post';
}

/**
 * Whether `next` continues the group that `previous` belongs to (im.md §6).
 * `previous` is null when a date or "New" line stands between them. A row
 * with its own context line (an also-sent reply says which thread it came
 * from) always starts a group, so its name and context stay together.
 */
export function continuesGroup(previous: ConversationMessage | null, next: ConversationMessage, options: { startsGroup?: boolean } = {}): boolean {
  if (!previous || options.startsGroup) return false;
  if (previous.author.id !== next.author.id || previous.author.kind !== next.author.kind) return false;
  if (levelOf(previous) !== levelOf(next)) return false;
  if (!sameDay(previous.createdAt, next.createdAt)) return false;
  const gap = next.createdAt - previous.createdAt;
  return Number.isFinite(gap) && gap >= 0 && gap < GROUP_WINDOW_MS;
}

export function sameDay(a: number, b: number): boolean {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

/** Whether a timeline row is visible there: a post, or a reply explicitly
 *  also sent. Anything else (an ordinary thread reply, Worker traffic, a
 *  task card) never shows in a timeline, whatever a page carries. */
export function visibleInTimeline(item: { kind: string; alsoSend?: boolean }): boolean {
  return item.kind === 'post' || (item.kind === 'reply' && item.alsoSend === true);
}

function eligibleForNew(message: ConversationMessage): boolean {
  return message.author.kind !== 'owner';
}

function withSeparators<M extends ConversationMessage, I>(messages: readonly M[], readThrough: number,
  row: (message: M, continued: boolean) => I, options: { newDivider: boolean; dayFrom?: number | null; startsGroup?: (message: M) => boolean }):
  Array<I | { type: 'day'; key: string; at: number } | { type: 'new'; key: string }> {
  const out: Array<I | { type: 'day'; key: string; at: number } | { type: 'new'; key: string }> = [];
  let previous: M | null = null;
  // The day the list continues from (a thread: its root's), so the first
  // chip only shows when the day changes.
  let lastDay: number | null = options.dayFrom ?? null;
  let newPlaced = !options.newDivider;
  for (const message of messages) {
    let grouped: M | null = previous;
    if (lastDay === null || !sameDay(lastDay, message.createdAt)) {
      out.push({ type: 'day', key: `day:${message.id}`, at: message.createdAt });
      grouped = null;
    }
    if (!newPlaced && message.seq > readThrough && eligibleForNew(message)) {
      out.push({ type: 'new', key: `new:${message.id}` });
      newPlaced = true;
      grouped = null;
    }
    out.push(row(message, continuesGroup(grouped, message, { startsGroup: options.startsGroup?.(message) ?? false })));
    previous = message;
    lastDay = message.createdAt;
  }
  return out;
}

/** Oldest first, deduplicated by entry ID (an also-sent reply keeps its ID
 *  in both views and appears once in the timeline). */
export function orderMessages<M extends ConversationMessage>(messages: readonly M[]): M[] {
  const byId = new Map<string, M>();
  for (const message of messages) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

export function timelineItems(history: Pick<ConversationHistory, 'items' | 'readThrough'>, options: { newDivider?: boolean } = {}): TimelineItem[] {
  const visible = orderMessages(history.items.filter(visibleInTimeline) as ConversationHistoryItem[]);
  return withSeparators(visible, history.readThrough, (message, continued) => message.kind === 'post'
    ? { type: 'post' as const, key: message.id, message, ...(continued ? { continued } : {}) }
    : { type: 'also-sent' as const, key: message.id, message: message as ConversationReply, ...(continued ? { continued } : {}) },
  { newDivider: options.newDivider ?? true, startsGroup: message => message.kind === 'reply' }) as TimelineItem[];
}

export function threadItems(thread: Pick<ConversationThread, 'items' | 'readThrough' | 'root'>, options: { newDivider?: boolean } = {}): ThreadItem[] {
  const replies = orderMessages(thread.items.filter(reply => reply.rootId === thread.root.id));
  // The root heads the pane: a date chip only when a reply's day differs from it.
  return withSeparators(replies, thread.readThrough, (message, continued) => ({ type: 'reply' as const, key: message.id, message, ...(continued ? { continued } : {}) }),
    { newDivider: options.newDivider ?? true, dayFrom: thread.root.createdAt }) as ThreadItem[];
}

export interface RootSummaryView {
  replyCount: number;
  latest: { id: string; author: ConversationRoot['author']; at: number } | null;
  unread: boolean;
}

/** The root's "● N replies · latest" line, from the Host's revisioned
 *  summary (thread.root.summary). Null when the root has no replies. */
export function rootSummary(root: ConversationRoot): RootSummaryView | null {
  const { replyCount, latestReply, hasUnreadReplies } = root.summary;
  if (replyCount === 0) return null;
  return { replyCount, latest: latestReply, unread: hasUnreadReplies };
}

/** The owner started the thread or replied in it. */
export function ownerParticipated(root: ConversationRoot, replies: readonly ConversationReply[]): boolean {
  return root.author.kind === 'owner' || replies.some(reply => reply.author.kind === 'owner');
}

/** Attention for an incoming reply (amendment 5): the root's unread replies
 *  and the conversation's unread/Needs you/notification. */
export function replyAttention(reply: ConversationReply, root: ConversationRoot, earlier: readonly ConversationReply[]) {
  return threadReplyAttention({
    authorKind: reply.author.kind,
    ownerParticipated: ownerParticipated(root, earlier.filter(row => row.seq < reply.seq)),
    alsoSend: reply.alsoSend,
  });
}

/** The thread composer's also-send label key: a DM's main timeline is "the
 *  DM", a group's is "the channel". */
export function alsoSendLabelKey(kind: ConversationKind): 'conversations.thread.alsoChannel' | 'conversations.thread.alsoDm' {
  return kind === 'dm' ? 'conversations.thread.alsoDm' : 'conversations.thread.alsoChannel';
}

/** The owner's new post (main composer). */
/** Attachments and context (the IM composer's chips), as the owner send contract takes them. */
export interface OwnerSendParts { items?: InputItem[]; context_items?: MessageContextItem[]; composer_document?: ComposerDocument }

const sendParts = (input: OwnerSendParts) => ({
  ...(input.items?.length ? { items: input.items } : {}),
  ...(input.context_items?.length ? { context_items: input.context_items } : {}),
  ...(input.composer_document ? { composer_document: input.composer_document } : {}),
});

export function ownerPost(input: { channelId: string; epoch: string; text: string; clientKey: string; mentionedBotIds?: string[] } & OwnerSendParts): ConversationOwnerSend {
  return conversationOwnerSendSchema.parse({
    action: 'post', channelId: input.channelId, epoch: input.epoch, clientKey: input.clientKey,
    text: input.text, mentionedBotIds: input.mentionedBotIds ?? [], ...sendParts(input),
  });
}

/** The owner's thread reply: stays in the thread unless `alsoSend`. */
export function ownerReply(input: { channelId: string; epoch: string; rootId: string; text: string; clientKey: string;
  alsoSend?: boolean; mentionedBotIds?: string[] } & OwnerSendParts): ConversationOwnerSend {
  return conversationOwnerSendSchema.parse({
    action: 'reply', channelId: input.channelId, epoch: input.epoch, rootId: input.rootId, clientKey: input.clientKey,
    text: input.text, mentionedBotIds: input.mentionedBotIds ?? [], alsoSend: input.alsoSend === true, ...sendParts(input),
  });
}

/**
 * The read acknowledgment for what the owner actually sees (SPEC B2 "Ack
 * only the visible scope"): the highest visible seq that the Host delivered,
 * with the page's issued fence. Null when there is no fence, nothing new is
 * visible, or the page belongs to another epoch.
 */
export function visibleReadAck(page: { channelId: string; epoch: string; readThrough: number; deliveredThrough: number; visibleFence: string | null },
  scope: { rootId: string | null; epoch: string }, visibleSeqs: readonly number[]): ConversationReadAck | null {
  if (!page.visibleFence || page.epoch !== scope.epoch) return null;
  let through = 0;
  for (const seq of visibleSeqs) if (seq <= page.deliveredThrough && seq > through) through = seq;
  if (through <= page.readThrough) return null;
  return conversationReadAckSchema.parse({ channelId: page.channelId, epoch: page.epoch, rootId: scope.rootId,
    visibleFence: page.visibleFence, throughSeq: through });
}

/** "Check the build" → the title a thread header or a backlink uses. */
export function messageTitle(message: Pick<ConversationMessage, 'text'>, fallback: string): string {
  const text = message.text.replace(/\s+/g, ' ').trim();
  return text ? (text.length > 60 ? `${text.slice(0, 57)}…` : text) : fallback;
}
