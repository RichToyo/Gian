/**
 * Receipts on local conversations (PRD §4.5 A, lines 170–174; M2.1–M2.3).
 * A message's stored deliveries become, per bot:
 *
 * - a receipt chip: 👀 once the bot took it (`accepted`), 🔨 while it works
 *   (generic `working` until live phase telemetry, M2.H), ✅ done, ❌ failed;
 *   a phase the Host reports (local IM extras `phases`) wins over the
 *   delivery (🤔 thinking, 🤖 delegating, 🙋 needs you);
 * - or a plain delivery line: `Queued (#N)`, `Offline · Retry`, `· Paused`,
 *   `· Cancelled` (P1, C4). One the bot's Host keeps until the bot's agent has
 *   changed (`held`, v0.8.5) is `Queued` too, though its delivery says accepted.
 *
 * A Host that keeps a row per message and bot (v0.8.6, answer-requests.ts)
 * knows better how its answer stands. That goes into the same chip or line,
 * never beside it: the row says which, a reported phase only how the bot works.
 *
 * Nothing shows before pickup (R3): a `pending` delivery says nothing (the
 * 0.7.7 "Sending to…" line is gone). Order (R4): chips, then reactions, then
 * `+`; delivery lines on their own line below that row. A failed delivery
 * keeps its reason and Retry below the row, so a failure is never hidden.
 */
import type { AnswerRequest, AnswersByMessage } from './answer-requests.js';
import type { ReceiptPhase } from './local-im-extras.js';
import type { ConversationMessage } from './shared-types.js';

type Delivery = NonNullable<ConversationMessage['deliveries']>[number];

export interface ReceiptChipView {
  botId: string;
  phase: ReceiptPhase;
  /** More than the phase says: the answer is written and being posted, or only the first reply is out. */
  note?: 'posting' | 'firstReply';
}
export interface DeliveryLineView {
  botId: string;
  state: 'queued' | 'offline' | 'paused' | 'quota' | 'cancelled' | 'failed' | 'expired';
  queuePosition?: number;
  dispatchId?: string;
  /** The run that a Retry starts again. */
  request?: Pick<AnswerRequest, 'id' | 'epoch'>;
  error?: string;
}

const CHIP: Partial<Record<Delivery['state'], ReceiptPhase>> = { accepted: 'picked_up', working: 'working', done: 'done', failed: 'failed' };
const LINE = new Set<Delivery['state']>(['queued', 'offline', 'paused', 'cancelled']);
/** What a bot does while it works. */
const AT_WORK = new Set<ReceiptPhase>(['thinking', 'working', 'delegating', 'needs_you']);
/** A message normally gets to its bot at once. Only one that still waits after this says so. */
export const WAITS_AFTER_MS = 10_000;

/** The phases the Host reported for this conversation, by `entryId:botId`; `held`: the bot hasn't got it yet. */
export type PhaseMap = ReadonlyMap<string, ReceiptPhase | 'held'>;
export const phaseKey = (entryId: string, botId: string): string => `${entryId}:${botId}`;
/** Each map by message, read once: with rows a frame asks for every message of a long conversation. */
const byMessage = new WeakMap<PhaseMap, Map<string, Array<[string, ReceiptPhase | 'held']>>>();
function phasesAt(phases: PhaseMap, messageId: string): ReadonlyArray<[string, ReceiptPhase | 'held']> {
  let index = byMessage.get(phases);
  if (!index) {
    index = new Map();
    for (const [key, phase] of phases) {
      const [entryId, botId] = key.split(':') as [string, string];
      index.set(entryId, [...(index.get(entryId) ?? []), [botId, phase]]);
    }
    byMessage.set(phases, index);
  }
  return index.get(messageId) ?? [];
}
/** A bot is `<id>` to the assistants and `bot_<id>` as a member of a conversation. */
const bare = (botId: string) => botId.replace(/^bot_/, '');
/** Words, not a bare code like "failed". */
const sentence = (words: string | undefined): string | undefined => (words?.trim().includes(' ') ? words : undefined);

/** One bot and one message: a chip or a line, or neither. */
interface Standing { botId: string; chip?: ReceiptChipView; line?: DeliveryLineView; /** When it says something else by itself. */ dueAt?: number }

function answerStanding(row: AnswerRequest, botId: string, delivery: Delivery | undefined, said: ReceiptPhase | 'held' | undefined, now: number): Standing {
  const chip = (phase: ReceiptPhase, note?: ReceiptChipView['note']): Standing => ({ botId, chip: { botId, phase, ...(note ? { note } : row.firstReply ? { note: 'firstReply' as const } : {}) } });
  const line = (state: DeliveryLineView['state'], more: Partial<DeliveryLineView> = {}): Standing => ({ botId, line: { botId, state, ...more } });
  const again = row.retryable ? { request: { id: row.id, epoch: row.epoch } } : {};
  switch (row.state) {
    // Without its receipt (a restart) an old answered message shows nothing, as before.
    case 'answered': return delivery || said ? { botId, chip: { botId, phase: 'done' } } : { botId };
    case 'running': return chip(said && said !== 'held' && AT_WORK.has(said) ? said : 'working');
    case 'posting': return chip('working', 'posting');
    case 'cancelled': return line('cancelled');
    case 'expired': return line('expired', again);
    case 'failed': {
      const error = sentence(delivery?.state === 'failed' ? delivery.error : undefined) ?? sentence(row.error);
      return { botId, chip: { botId, phase: 'failed' }, line: { botId, state: 'failed', ...again, ...(error ? { error } : {}) } };
    }
    default: break;
  }
  if (row.state === 'held' && (row.reason === 'paused' || row.reason === 'quota')) return line(row.reason);
  if (said === 'held') return line('queued');
  if (delivery?.state === 'queued') return line('queued', delivery.queuePosition ? { queuePosition: delivery.queuePosition } : {});
  const dueAt = (Date.parse(row.updatedAt) || 0) + WAITS_AFTER_MS;
  return now >= dueAt ? line('queued') : { ...chip('picked_up'), dueAt };
}

function standings(message: ConversationMessage, phases: PhaseMap, answers: readonly AnswerRequest[], now: number): Standing[] {
  const all: Standing[] = [];
  const seen = new Set<string>();
  for (const delivery of message.deliveries ?? []) {
    const { botId } = delivery;
    seen.add(bare(botId));
    const said = phases.get(phaseKey(message.id, botId));
    const row = answers.find(answer => answer.botId === bare(botId));
    if (row) { all.push(answerStanding(row, botId, delivery, said, now)); continue; }
    if (said === 'held' && delivery.state === 'accepted') { all.push({ botId, line: { botId, state: 'queued' } }); continue; }
    const reported = said === 'held' ? undefined : said;
    if (delivery.state === 'failed') {
      all.push({ botId, chip: { botId, phase: 'failed' }, line: { botId, state: 'failed', ...(delivery.dispatchId ? { dispatchId: delivery.dispatchId } : {}),
        ...(delivery.error ? { error: delivery.error } : {}) } });
      continue;
    }
    if (LINE.has(delivery.state) && !reported) {
      all.push({ botId, line: { botId, state: delivery.state as DeliveryLineView['state'],
        ...(delivery.queuePosition ? { queuePosition: delivery.queuePosition } : {}),
        ...(delivery.dispatchId ? { dispatchId: delivery.dispatchId } : {}), ...(delivery.error ? { error: delivery.error } : {}) } });
      continue;
    }
    // A reported phase wins over what the stored delivery says, except that
    // nothing shows before pickup (R3): a pending delivery with no phase stays silent.
    const phase = reported ?? CHIP[delivery.state];
    all.push({ botId, ...(phase ? { chip: { botId, phase } } : {}) });
  }
  // A phase for a bot without a stored delivery (a bot that joined on its own).
  for (const [botId, phase] of phasesAt(phases, message.id)) {
    if (seen.has(bare(botId)) || phase === 'held') continue;
    seen.add(bare(botId));
    const row = answers.find(answer => answer.botId === bare(botId));
    all.push(row ? answerStanding(row, botId, undefined, phase, now) : { botId, chip: { botId, phase } });
  }
  // The Host keeps the row longer than the receipt.
  for (const row of answers) if (!seen.has(row.botId)) all.push(answerStanding(row, row.botId, undefined, undefined, now));
  return all;
}

export function messageReceipts(message: ConversationMessage, phases: PhaseMap = new Map(), answers: readonly AnswerRequest[] = [], now = Date.now()):
{ chips: ReceiptChipView[]; lines: DeliveryLineView[]; dueAt?: number } {
  const all = standings(message, phases, answers, now);
  const due = all.flatMap(one => one.dueAt ?? []);
  return { chips: all.flatMap(one => one.chip ?? []), lines: all.flatMap(one => one.line ?? []), ...(due.length ? { dueAt: Math.min(...due) } : {}) };
}

/** Which bots are working (or waiting on the owner) in a scope: the ephemeral working bar (PRD §4.5 B). */
export function scopeActivity(messages: readonly ConversationMessage[], phases: PhaseMap = new Map(), answers: AnswersByMessage = new Map(), now = Date.now()):
{ working: string[]; waiting: string[]; /** Of those at work: who has sent a first reply, and no more. */ replied?: string[]; dueAt?: number } {
  const latest = new Map<string, { chip: ReceiptChipView; exact: boolean }>();
  let dueAt: number | undefined;
  for (const message of messages) {
    const rows = answers.get(message.id) ?? [];
    const exact = (botId: string) => rows.some(row => row.botId === bare(botId));
    for (const { botId, chip, dueAt: due } of standings(message, phases, rows, now)) {
      if (due) dueAt = Math.min(due, dueAt ?? due);
      if (!exact(botId)) { if (chip) latest.set(botId, { chip, exact: false }); continue; }
      // A row is about its own message: one that is answered doesn't end the work on another.
      if (chip && (chip.phase === 'picked_up' || AT_WORK.has(chip.phase))) latest.set(botId, { chip, exact: true });
      else if (latest.get(botId)?.exact === false) latest.delete(botId);
    }
    for (const { botId, state } of message.deliveries ?? []) if ((state === 'done' || state === 'cancelled') && !exact(botId)) latest.delete(botId);
  }
  const working = [...latest].filter(([, { chip: { phase } }]) => phase === 'picked_up' || phase === 'thinking' || phase === 'working' || phase === 'delegating').map(([id]) => id);
  const waiting = [...latest].filter(([, { chip }]) => chip.phase === 'needs_you').map(([id]) => id);
  const replied = working.filter(id => latest.get(id)!.chip.note === 'firstReply');
  return { working, waiting, ...(replied.length ? { replied } : {}), ...(dueAt ? { dueAt } : {}) };
}

/** What a bot that has a row for this message waits for; null: it doesn't, undefined: it has no row. */
export function answerPending(message: ConversationMessage, botId: string, phases: PhaseMap, answers: readonly AnswerRequest[], now: number): 'working' | 'queued' | 'paused' | 'quota' | null | undefined {
  if (!answers.some(row => row.botId === bare(botId))) return undefined;
  const one = standings(message, phases, answers, now).find(standing => bare(standing.botId) === bare(botId));
  const state = one?.line?.state;
  if (state === 'queued' || state === 'paused' || state === 'quota') return state;
  return one?.chip && AT_WORK.has(one.chip.phase) ? 'working' : null;
}
