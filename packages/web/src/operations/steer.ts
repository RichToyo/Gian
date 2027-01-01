/**
 * Words sent into an answer that is still being written (`message.steer`), and
 * what becomes of them (v0.8.8). The box is empty as soon as they go, so until
 * they have arrived they are kept in the outbox (session-outbox.ts):
 *
 * - taken: they stand in the transcript, as the Host tells it;
 * - refused, or never sent: back into the draft of the session they came from,
 *   before what has been written since, and a note says why;
 * - unknown (no answer in time, an error that is no refusal, the connection
 *   or the window gone): they may have arrived, so they never go back by
 *   themselves. As with an ordinary message, the transcript shows them as
 *   maybe not sent, until the Host's record has them or the person puts them
 *   back.
 *
 * One after the other for each session: what was sent behind words that were
 * refused comes back with them, in the same order.
 */
import type { EventEnvelope } from '@gian/shared';
import { loadEvents } from '../api.js';
import { joinDrafts, returnToComposer, type ComposerDraft } from '../components/Composer.js';
import { legacyDocument } from '../components/composer/draft-document.js';
import { toast } from '../feedback.js';
import { whenComposed } from '../ui/LiveInput.js';
import { EN } from '../i18n/en.js';
import { THIS_PAGE } from '../other-pages.js';
import { changeSent, keepSent, onSentBack, outboxOf, takeSent, tellBack, type SentWords } from '../session-outbox.js';
import type { OperationDispatcher } from './dispatcher.js';
import type { SteerInput } from './message.js';
import type { OperationError } from './types.js';
import { waitForRunSettle } from './use-operations.js';

const say = (key: string): string => EN[key] ?? key;

const REASONS: Record<string, string> = {
  SESSION_BUSY: 'busy', TURN_NOT_FOUND: 'ended', RUNTIME_AUTH_REQUIRED: 'signedOut', CAPABILITY_NOT_SUPPORTED: 'never', TRANSPORT_NOT_READY: 'offline',
};

/** Why the Host or the agent refused, in words. What a connector says comes
 *  through the Host as text, with its code in brackets; one without a code of
 *  ours gets the general sentence. `sure`: the words were not taken. When the
 *  agent gave no answer (it or its connector went away, or took too long),
 *  they may have been. */
export function refusalOf(error: Partial<OperationError> | undefined): { reason: string; why: string; sure: boolean } {
  const byAgent = /^proxy rpc error -?\d+(?: \(([A-Z_]+)\))?:/.exec(error?.message ?? '');
  const code = error?.code === 'INTERNAL_ERROR' ? byAgent?.[1] : error?.code;
  const reason = REASONS[code ?? ''] ?? 'other';
  return { reason, why: say(`steer.refused.${reason}`), sure: (byAgent !== null || code !== undefined) && code !== 'RUNTIME_UNAVAILABLE' && code !== 'CANCELLED' };
}

/** What a note needs of the app about a session that is not on screen: its name, and the way there. */
export interface SteerPlace { nameOf(sessionId: string): string; open(sessionId: string): void }
let place: SteerPlace | null = null;
export function wireSteerPlace(next: SteerPlace | null): void { place = next; }

function note(sessionId: string, reason: string, count: number, onScreen: boolean): void {
  const there = onScreen ? null : place;
  const where = say(there ? (count > 1 ? 'steer.back.elsewhere.many' : 'steer.back.elsewhere') : count > 1 ? 'steer.back.many' : 'steer.back.one').replace('{name}', () => there?.nameOf(sessionId) ?? '');
  toast({
    kind: 'warning', title: say(`steer.refused.${reason}`), message: `${where} ${say(`steer.next.${reason}`)}`,
    ...(there ? { action: { label: say('steer.back.open'), run: () => there.open(sessionId) } } : {}),
  });
}

/** Back into the draft, as one piece; the boxes of the other windows hear of it first. One that has arrived after all, or that another window took, stays out. */
async function giveBack(ids: readonly string[], reason: string | null): Promise<void> {
  await whenComposed();
  const items = ids.flatMap(id => takeSent(id) ?? []).filter((item): item is SentWords & { draft: ComposerDraft } => item.draft !== undefined);
  const first = items[0];
  if (!first) return;
  const draft = joinDrafts(items.map(item => item.draft));
  tellBack({ ...first, draft });
  const onScreen = returnToComposer(first.session, draft);
  if (reason) note(first.session, reason, items.length, onScreen);
}
onSentBack(({ session, draft }) => { if (draft) returnToComposer(session, draft, true); });

type Ops = Pick<OperationDispatcher, 'dispatch' | 'store' | 'mayAnswerLate'>;
/** What waits behind the one on its way, for each session. */
const lines = new Map<string, SteerInput[]>();
/** Runs that were given up and may still get their answer, and the words they had. */
const waiting = new Map<string, string>();

export function steer(ops: Ops, input: Omit<SteerInput, 'sendId'>, draft?: ComposerDraft): void {
  const id = globalThis.crypto?.randomUUID?.() ?? `steer:${Date.now()}:${Math.random()}`;
  keepSent({
    id, session: input.sessionId, text: input.text, at: Date.now(), by: THIS_PAGE, state: 'sending',
    draft: draft ?? { text: input.text, document: legacyDocument(input.text, [], input.contextItems ?? []), attachments: [], contextItems: input.contextItems ?? [] },
  });
  const line = lines.get(input.sessionId);
  const message = { ...input, sendId: id };
  if (line) { line.push(message); return; }
  lines.set(input.sessionId, [message]);
  void sendNext(ops, input.sessionId);
}

async function sendNext(ops: Ops, sessionId: string): Promise<void> {
  const line = lines.get(sessionId)!;
  const [first] = line as [SteerInput];
  let error: OperationError | null = null, unknown = false, waits = false;
  try {
    const run = await waitForRunSettle(ops.store, ops.dispatch('message.steer', first).id);
    unknown = run.phase === 'timed-out';
    waits = ops.mayAnswerLate(run.id);
    if (waits) waiting.set(run.id, first.sendId!);
    if (!unknown && run.phase !== 'confirmed') error = { code: run.errorCode ?? 'INTERNAL_ERROR', message: run.error ?? '' };
  } catch (thrown) {
    error = { code: 'SEND_FAILED', message: String(thrown) };
  }
  if (!error && !unknown) {
    takeSent(first.sendId!);
    line.shift();
    if (line.length > 0) void sendNext(ops, sessionId); else lines.delete(sessionId);
    return;
  }
  lines.delete(sessionId);
  const ids = line.map(message => message.sendId!);
  const refusal = error && refusalOf(error);
  if (refusal?.sure) { await giveBack(ids, refusal.reason); return; }
  changeSent(ids[0]!, { state: 'unsure', waits });
  // The others never went out.
  await giveBack(ids.slice(1), 'notSent');
}

/** The Host answers words that were given up as unknown, or won't any more. */
export function steerAnsweredLate(runId: string, ok: boolean, error: OperationError | undefined): void {
  const id = waiting.get(runId);
  if (id === undefined || !waiting.delete(runId)) return;
  const { reason, sure } = refusalOf(error);
  if (ok) takeSent(id); else if (sure) void giveBack([id], reason); else changeSent(id, { waits: false });
}

const sendIdOf = (event: EventEnvelope): unknown => ({ ...event.data, ...event.display?.data } as Record<string, unknown>)['send_id'];

/** Words somebody put back into the box: an agent that was slow may have taken them all the same. */
const putBackByHand = new Set<unknown>();

/** The Host's record of a session, live or a page of it: words of ours in there have arrived. */
export function sawMessages(sessionId: string, events: readonly EventEnvelope[]): void {
  for (const { id } of outboxOf(sessionId)) if (events.some(event => sendIdOf(event) === id)) takeSent(id);
  for (const event of events) if (putBackByHand.delete(sendIdOf(event))) toast({ kind: 'warning', title: say('steer.unsure.arrivedLate'), message: say('steer.unsure.arrivedLate.see') });
}

/** Looks through the Host's record, back to when the words went out. Throws when it can't be read. */
async function look({ id, session, at }: SentWords): Promise<void> {
  for (let before: number | null = null; ;) {
    const page = await loadEvents(session, before);
    sawMessages(session, page.events);
    const there = outboxOf(session).some(item => item.id === id);
    if (!there || !page.hasMore || page.nextCursor === null || page.events.some(event => event.ts < at - 60_000)) return;
    before = page.nextCursor;
  }
}

/** The person wants words back of which nobody knows whether they arrived. In the box they could go out twice, so the record is read first. */
export async function putBack(item: SentWords): Promise<void> {
  try { await look(item); } catch { toast({ kind: 'warning', message: say('steer.unsure.unread') }); return; }
  if (outboxOf(item.session).some(other => other.id === item.id)) {
    putBackByHand.add(item.id);
    await giveBack([item.id], null);
  } else toast({ message: say('steer.unsure.arrived') });
}
