/**
 * M2 receipt chips and the working bar (B2, screen 1b). One chip per Bot
 * under the message it answers (14 px avatar + phase emoji), before the
 * reactions (R4). Remote Bots get the reduced ladder plus the 0.7.7
 * dispatch lines: Queued (#N), Offline · Retry, · Paused, · Cancelled (P1).
 * Nothing shows before 👀 (R3). Reduced motion keeps the emoji, not the motion.
 */
import type { ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { failureMessage, useImAction, type ImMember, type ImReceipt, type ImReceiptPhase } from '../index.js';
import { MemberAvatar, imToast } from './parts.js';

export const PHASE: Record<ImReceiptPhase, { emoji: string; label: string }> = {
  picked_up: { emoji: '👀', label: 'Picked up' },
  thinking: { emoji: '🤔', label: 'Thinking' },
  working: { emoji: '🔨', label: 'Working' },
  delegating: { emoji: '🤖', label: 'Delegating' },
  needs_you: { emoji: '🙋', label: 'Needs you' },
  done: { emoji: '✅', label: 'Done' },
  failed: { emoji: '❌', label: 'Failed' },
};
const ACTIVE: ImReceiptPhase[] = ['picked_up', 'thinking', 'working', 'delegating'];

/** One bot-attributed chip (14 px avatar + phase emoji). Shared with the
 *  local IM route (conversations/Receipts.tsx), which passes its own avatar
 *  and a hover title that names the host (P3). */
export function ReceiptChip({ avatar, name, phase, title, label, testId = 'im-receipt' }: {
  avatar: ReactNode; name: string; phase: ImReceiptPhase; title?: string; label?: string; testId?: string;
}) {
  const look = PHASE[phase];
  return (
    <span className="ima-receipt" data-phase={phase} title={title ?? `${name} · ${look.label}`}
          data-testid={testId} aria-label={`${name}: ${label ?? look.label}`} role="img">
      {avatar}<span className="ima-receipt-emoji" aria-hidden>{look.emoji}</span>
    </span>
  );
}

export function ReceiptChips({ receipts, members }: { receipts: ImReceipt[]; members: Map<string, ImMember> }) {
  const chips = receipts.filter(r => r.phase);
  if (!chips.length) return null;
  return (
    <span className="ima-receipts" data-testid="im-receipts">
      {chips.map(r => {
        const bot = members.get(r.bot_member_id);
        return <ReceiptChip key={r.bot_member_id} avatar={<MemberAvatar member={bot} size={14} />} name={bot?.display_name ?? 'Bot'} phase={r.phase!} />;
      })}
    </span>
  );
}

/** Remote dispatch lines, one per Bot, under the chips (R4). */
export function DispatchLines({ conversationId, receipts, members }: { conversationId: string; receipts: ImReceipt[]; members: Map<string, ImMember> }) {
  const retry = useImAction((api, messageId: string, botId: string) => api.retryDispatch(conversationId, messageId, botId));
  const lines = receipts.filter(r => r.dispatch);
  if (!lines.length) return null;
  return (
    <div className="ima-dispatch">
      {lines.map(r => {
        const bot = members.get(r.bot_member_id);
        const who = `${bot?.display_name ?? 'Bot'}${bot?.host_label && !bot.is_local ? ` @ ${bot.host_label}` : ''}`;
        return (
          <div key={r.bot_member_id} className="ima-dispatch-line" data-dispatch={r.dispatch} data-testid="im-dispatch">
            <MemberAvatar member={bot} size={14} />
            <span title={r.status_detail}>{who} · {r.dispatch === 'queued' ? `Queued${r.queue_position ? ` (#${r.queue_position})` : ''}`
              : r.dispatch === 'failed' ? 'Failed' : r.dispatch === 'offline' ? 'Offline' : r.dispatch === 'paused' ? 'Paused' : 'Cancelled'}</span>
            {(r.dispatch === 'offline' || r.dispatch === 'failed') && (
              <button type="button" className="ima-linkbtn" disabled={retry.pending} data-testid="im-dispatch-retry"
                      onClick={() => void retry.call(r.message_id, r.bot_member_id).then(res => { if (!res.ok) imToast(failureMessage(res.error)); })}>
                <RefreshCw aria-hidden />Retry
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** "Dev Bot is working…" above the composer; "is waiting for you" on 🙋; gone on ✅ / ❌. Ephemeral. */
export function WorkingBar({ receipts, members }: { receipts: ImReceipt[]; members: Map<string, ImMember> }) {
  const latest = new Map<string, ImReceipt>();
  for (const r of receipts) {
    const prev = latest.get(r.bot_member_id);
    if (!prev || prev.updated_at <= r.updated_at) latest.set(r.bot_member_id, r);
  }
  const working = [...latest.values()].filter(r => r.phase && ACTIVE.includes(r.phase));
  const waiting = [...latest.values()].filter(r => r.phase === 'needs_you');
  if (!working.length && !waiting.length) return null;
  const names = (list: ImReceipt[]) => {
    const n = list.map(r => members.get(r.bot_member_id)?.display_name ?? 'A bot');
    return n.length <= 2 ? n.join(' and ') : `${n.slice(0, -1).join(', ')} and ${n.at(-1)}`;
  };
  const first = (working[0] ?? waiting[0])!;
  return (
    <div className="ima-working" role="status" data-testid="im-working-bar" data-state={working.length ? 'working' : 'waiting'}>
      <MemberAvatar member={members.get(first.bot_member_id)} size={16} />
      {working.length > 0 && <span><b>{names(working)}</b> {working.length === 1 ? 'is' : 'are'} working<span className="ima-dots" aria-hidden><i /><i /><i /></span></span>}
      {working.length > 0 && waiting.length > 0 && <span className="ima-muted-inline">·</span>}
      {waiting.length > 0 && <span><b>{names(waiting)}</b> {waiting.length === 1 ? 'is' : 'are'} waiting for you</span>}
    </div>
  );
}
