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
 * Nothing shows before pickup (R3): a `pending` delivery says nothing (the
 * 0.7.7 "Sending to…" line is gone). Order (R4): chips, then reactions, then
 * `+`; delivery lines on their own line below that row. A failed delivery
 * keeps its reason and Retry below the row, so a failure is never hidden.
 */
import type { ReceiptPhase } from './local-im-extras.js';
import type { ConversationMessage } from './shared-types.js';

type Delivery = NonNullable<ConversationMessage['deliveries']>[number];

export interface ReceiptChipView { botId: string; phase: ReceiptPhase }
export interface DeliveryLineView {
  botId: string;
  state: 'queued' | 'offline' | 'paused' | 'cancelled' | 'failed';
  queuePosition?: number;
  dispatchId?: string;
  error?: string;
}

const CHIP: Partial<Record<Delivery['state'], ReceiptPhase>> = { accepted: 'picked_up', working: 'working', done: 'done', failed: 'failed' };
const LINE = new Set<Delivery['state']>(['queued', 'offline', 'paused', 'cancelled']);

/** The phases the Host reported for this conversation, by `entryId:botId`; `held`: the bot hasn't got it yet. */
export type PhaseMap = ReadonlyMap<string, ReceiptPhase | 'held'>;
export const phaseKey = (entryId: string, botId: string): string => `${entryId}:${botId}`;

export function messageReceipts(message: ConversationMessage, phases: PhaseMap = new Map()): { chips: ReceiptChipView[]; lines: DeliveryLineView[] } {
  const chips: ReceiptChipView[] = [];
  const lines: DeliveryLineView[] = [];
  const seen = new Set<string>();
  for (const delivery of message.deliveries ?? []) {
    seen.add(delivery.botId);
    const said = phases.get(phaseKey(message.id, delivery.botId));
    if (said === 'held' && delivery.state === 'accepted') { lines.push({ botId: delivery.botId, state: 'queued' }); continue; }
    const reported = said === 'held' ? undefined : said;
    if (delivery.state === 'failed') {
      chips.push({ botId: delivery.botId, phase: 'failed' });
      lines.push({ botId: delivery.botId, state: 'failed', ...(delivery.dispatchId ? { dispatchId: delivery.dispatchId } : {}),
        ...(delivery.error ? { error: delivery.error } : {}) });
      continue;
    }
    if (LINE.has(delivery.state) && !reported) {
      lines.push({ botId: delivery.botId, state: delivery.state as DeliveryLineView['state'],
        ...(delivery.queuePosition ? { queuePosition: delivery.queuePosition } : {}),
        ...(delivery.dispatchId ? { dispatchId: delivery.dispatchId } : {}), ...(delivery.error ? { error: delivery.error } : {}) });
      continue;
    }
    // A reported phase wins over what the stored delivery says, except that
    // nothing shows before pickup (R3): a pending delivery with no phase stays silent.
    const phase = reported ?? CHIP[delivery.state];
    if (phase) chips.push({ botId: delivery.botId, phase });
  }
  // A phase for a bot without a stored delivery (a bot that joined on its own).
  for (const [key, phase] of phases) {
    const [entryId, botId] = key.split(':') as [string, string];
    if (entryId === message.id && !seen.has(botId) && phase !== 'held') chips.push({ botId, phase });
  }
  return { chips, lines };
}

/** Which bots are working (or waiting on the owner) in a scope: the ephemeral working bar (PRD §4.5 B). */
export function scopeActivity(messages: readonly ConversationMessage[], phases: PhaseMap = new Map()): { working: string[]; waiting: string[] } {
  const latest = new Map<string, ReceiptPhase | 'queued' | 'paused'>();
  for (const message of messages) {
    for (const chip of messageReceipts(message, phases).chips) latest.set(chip.botId, chip.phase);
    for (const delivery of message.deliveries ?? []) if (delivery.state === 'done' || delivery.state === 'cancelled') latest.delete(delivery.botId);
  }
  const working = [...latest].filter(([, phase]) => phase === 'picked_up' || phase === 'thinking' || phase === 'working' || phase === 'delegating').map(([id]) => id);
  const waiting = [...latest].filter(([, phase]) => phase === 'needs_you').map(([id]) => id);
  return { working, waiting };
}
