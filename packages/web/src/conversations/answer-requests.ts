/**
 * Where the answers to the owner's messages stand (v0.8.6), as the Host keeps
 * it: one row per message and bot (`GET /api/im/conversations/{id}/requests`),
 * kept current by the `pa.request.updated` frames. Only a Host that was
 * started for it tells this (`requestPathEnabled`, bots/quick-replies.ts);
 * without a row a message looks as it always did.
 *
 * A conversation on the screen reads its list once, and again after a
 * reconnect; nothing is asked per message. The rows live outside React: a
 * frame draws the one message it is about and the line under the composer,
 * never the list.
 *
 * A row goes forward only. A frame of an earlier run (`epoch`) or an earlier
 * moment is dropped, and a list that was asked for before a frame came does
 * not undo it. One case goes the other way: a message that was tried again and
 * then answered together with another one shows that one's run, whose number
 * may be lower. The frame alone can't tell this from an old one, so the list
 * is read again, and the list is right.
 */
import { createContext, createElement, useCallback, useContext, useEffect, useReducer, useSyncExternalStore, type ReactNode } from 'react';
import { imRequest } from '../api.js';
import { quickRepliesAsked, quickRepliesChanged, readQuickReplies } from '../bots/quick-replies.js';
import { runRetryAnswer } from '../operations/conversations.js';

const STATES = ['received', 'queued', 'running', 'posting', 'held', 'answered', 'failed', 'expired', 'cancelled'] as const;
/** About the answer; a first reply ends none of them. */
export type AnswerState = (typeof STATES)[number];
/** The names in the Host's store, as a receipt and a Retry have them. */
const STORED: Record<string, AnswerState> = { main_queued: 'queued', main_running: 'running', done: 'answered' };

export interface AnswerRequest {
  id: string;
  messageId: string;
  botId: string;
  /** The run it is about; a Retry starts the next one. */
  epoch: number;
  state: AnswerState;
  /** A first reply was sent. */
  firstReply: boolean;
  retryable: boolean;
  /** The Host's words for what went wrong. */
  error: string;
  /** Why it waits (`paused`, `quota`), once the receipts have said it. */
  reason: string;
  updatedAt: string;
}
export type AnswersByMessage = ReadonlyMap<string, readonly AnswerRequest[]>;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const stateOf = (value: unknown): AnswerState | null => {
  const name = STORED[text(value)] ?? value;
  return (STATES as readonly unknown[]).includes(name) ? name as AnswerState : null;
};

/** A row of the list or a frame; null: not one, or in a state this version doesn't know. */
export function parseAnswerRequest(raw: unknown): (AnswerRequest & { conversationId: string }) | null {
  const row = raw as Record<string, unknown> | null;
  const state = stateOf(row?.state);
  if (!row || !state || !text(row.id) || !text(row.message_id) || !text(row.bot_id) || !Number.isInteger(row.epoch)) return null;
  return {
    id: text(row.id), conversationId: text(row.conversation_id), messageId: text(row.message_id), botId: text(row.bot_id), epoch: row.epoch as number,
    state, firstReply: row.ack_state === 'sent', retryable: row.retryable === true, error: text(row.error_summary), reason: '', updatedAt: text(row.updated_at),
  };
}

/** What a receipt says about its request: why it waits, and enough for a Retry of a message that is too old for the list. */
interface Mark { messageId: string; botId: string; id: string; epoch: number; state: AnswerState; reason: string; retry: boolean; error: string }

interface Room {
  rows: Map<string, AnswerRequest>;
  marks: readonly Mark[];
  /** When a frame or a Retry last wrote a row. */
  written: Map<string, number>;
  shown: AnswersByMessage;
  watchers: number;
  loading: Promise<void> | null;
  /** Asked for while a read was running: read once more. */
  again: boolean;
}

const LIMIT = 100;
const NONE: readonly AnswerRequest[] = [];
const NO_ROWS: AnswersByMessage = new Map();
const rooms = new Map<string, Room>();
const listeners = new Set<() => void>();
let clock = 0;

const same = (a: AnswerRequest, b: AnswerRequest): boolean => (Object.keys(a) as Array<keyof AnswerRequest>).every(key => a[key] === b[key]);

/** Puts the rows and the marks together; a message whose rows say the same keeps its list, so it isn't drawn again. */
function show(room: Room): void {
  const next = new Map<string, AnswerRequest[]>();
  const add = (row: AnswerRequest) => { next.set(row.messageId, [...(next.get(row.messageId) ?? []), row]); };
  const marks = new Map(room.marks.map(mark => [mark.id, mark]));
  for (const row of room.rows.values()) {
    const mark = marks.get(row.id);
    add(mark?.reason && mark.epoch === row.epoch && mark.state === row.state ? { ...row, reason: mark.reason } : row);
  }
  for (const mark of room.marks) {
    if (!mark.retry || room.rows.has(mark.id)) continue;
    add({ id: mark.id, messageId: mark.messageId, botId: mark.botId, epoch: mark.epoch, state: mark.state, firstReply: false, retryable: true, error: mark.error, reason: mark.reason, updatedAt: '' });
  }
  let changed = next.size !== room.shown.size;
  const shown = new Map<string, readonly AnswerRequest[]>();
  for (const [messageId, list] of next) {
    const before = room.shown.get(messageId);
    const kept = before?.length === list.length && before.every((row, index) => same(row, list[index]!));
    shown.set(messageId, kept ? before! : list);
    if (!kept) changed = true;
  }
  if (!changed) return;
  room.shown = shown;
  for (const listener of listeners) listener();
}

function empty(room: Room): void {
  room.rows.clear();
  room.marks = [];
  show(room);
}

async function read(channelId: string, room: Room): Promise<void> {
  if (!(await readQuickReplies())?.pathOn) { empty(room); return; }
  const began = clock;
  const answer = await imRequest<{ requests?: unknown }>(`conversations/${encodeURIComponent(channelId)}/requests?limit=${LIMIT}`);
  const list = Array.isArray(answer.requests) ? answer.requests : [];
  const listed = new Set<string>();
  for (const raw of list) {
    const row = parseAnswerRequest(raw);
    if (!row) continue;
    listed.add(row.id);
    const { conversationId: _, ...next } = row;
    const old = room.rows.get(row.id);
    // Without a frame since it was asked for, the list is the newer one.
    if (!old || (room.written.get(row.id) ?? 0) <= began || next.updatedAt > old.updatedAt) room.rows.set(row.id, next);
  }
  // The whole list, and it isn't in it: its bot or the message is gone.
  if (list.length < LIMIT) for (const id of [...room.rows.keys()]) if (!listed.has(id) && (room.written.get(id) ?? 0) <= began) room.rows.delete(id);
  show(room);
}

function load(channelId: string, room: Room): Promise<void> {
  if (room.loading) { room.again = true; return room.loading; }
  const run: Promise<void> = (async () => {
    do {
      room.again = false;
      // No list, no news: the messages look as before.
      await read(channelId, room).catch(() => undefined);
    } while (room.again);
  })().finally(() => { room.loading = null; });
  room.loading = run;
  return run;
}

function roomOf(channelId: string): Room {
  let room = rooms.get(channelId);
  if (!room) {
    room = { rows: new Map(), marks: [], written: new Map(), shown: NO_ROWS, watchers: 0, loading: null, again: false };
    rooms.set(channelId, room);
  }
  return room;
}

function write(room: Room, row: AnswerRequest): void {
  clock += 1;
  room.written.set(row.id, clock);
  room.rows.set(row.id, row);
  show(room);
}

/** `pa.request.updated`. A conversation nobody has opened reads its list when it is. */
export function answerRequestFrame(raw: unknown): void {
  const parsed = parseAnswerRequest(raw);
  const { id, conversation_id: channel } = raw as { id?: unknown; conversation_id?: unknown };
  const room = rooms.get(text(channel));
  if (!room) return;
  if (!parsed) { if (room.rows.delete(text(id))) show(room); return; }
  const { conversationId, ...next } = parsed;
  const old = room.rows.get(next.id);
  if (old && next.epoch < old.epoch) {
    if (next.updatedAt > old.updatedAt) void load(conversationId, room);
    return;
  }
  if (old && next.epoch === old.epoch && next.updatedAt < old.updatedAt) return;
  write(room, next);
}

/** The receipts of a conversation, as the Host lists them (host-im-extras.ts reads them for the chips). */
export function noteReceiptRequests(channelId: string, receipts: unknown): void {
  const marks: Mark[] = [];
  for (const raw of Array.isArray(receipts) ? receipts as Array<Record<string, unknown> | null> : []) {
    const about = raw?.request as Record<string, unknown> | null | undefined;
    const state = stateOf(about?.state);
    if (!raw || !about || !state || !text(about.id) || !Number.isInteger(about.epoch)) continue;
    marks.push({ messageId: text(raw.message_id), botId: text(raw.bot_member_id).replace(/^bot_/, ''), id: text(about.id), epoch: about.epoch as number,
      state, reason: text(about.reason), retry: about.retry === true, error: text(raw.status_detail) });
  }
  const room = marks.length ? roomOf(channelId) : rooms.get(channelId);
  if (!room) return;
  room.marks = marks;
  show(room);
}

/** After a reconnect frames may be missing, and it may be another Host: what is on the screen is read again. */
export function answerRequestsReconnected(): void {
  for (const [channelId, room] of rooms) if (room.watchers === 0) rooms.delete(channelId);
  if (rooms.size === 0 && !quickRepliesAsked()) return;
  void quickRepliesChanged().then(() => { for (const [channelId, room] of rooms) void load(channelId, room); });
}

/** Tries once more to get an answer, for the run that was on the screen. Is
 *  that one over (pressed in another window, or answered meanwhile), the Host
 *  starts nothing, and the message shows how it really stands. */
export async function retryAnswer(channelId: string, { id, epoch }: Pick<AnswerRequest, 'id' | 'epoch'>): Promise<void> {
  const room = roomOf(channelId);
  const before = room.rows.get(id);
  const started = await runRetryAnswer({ requestId: id, epoch });
  const state = stateOf(started?.state);
  if (started && state && before && room.rows.get(id) === before) {
    write(room, { ...before, epoch: started.epoch, state, retryable: false, error: '' });
  }
  await load(channelId, room);
}

/** The conversation whose rows a message shows; null: it shows none. */
export const AnswerRoomContext = createContext<string | null>(null);

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const shownIn = (channelId: string | null): AnswersByMessage => (channelId ? rooms.get(channelId)?.shown ?? NO_ROWS : NO_ROWS);

/** A conversation on the screen: its rows are kept current, and its messages show them. */
export function AnswerRoom({ channelId, children }: { channelId: string; children: ReactNode }) {
  useEffect(() => {
    const room = roomOf(channelId);
    room.watchers += 1;
    void load(channelId, room);
    return () => { room.watchers -= 1; };
  }, [channelId]);
  return createElement(AnswerRoomContext.Provider, { value: channelId }, children);
}

/** One message's rows. */
export function useAnswers(messageId: string): readonly AnswerRequest[] {
  const channelId = useContext(AnswerRoomContext);
  const get = useCallback(() => shownIn(channelId).get(messageId) ?? NONE, [channelId, messageId]);
  return useSyncExternalStore(subscribe, get, get);
}

/** All rows of the conversation, for its one line under the composer. */
export function useAllAnswers(): AnswersByMessage {
  const channelId = useContext(AnswerRoomContext);
  const get = useCallback(() => shownIn(channelId), [channelId]);
  return useSyncExternalStore(subscribe, get, get);
}

/** Draws again at that moment: a message that still waits by then says so. */
export function useAgainAt(at: number | undefined) {
  const [, again] = useReducer((times: number) => times + 1, 0);
  useEffect(() => {
    if (at === undefined) return;
    const timer = setTimeout(again, Math.max(0, at - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [at]);
}

export function resetAnswerRequestsForTests(): void {
  rooms.clear();
  for (const listener of listeners) listener();
}
