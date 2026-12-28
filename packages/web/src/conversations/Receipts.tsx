/**
 * M2 receipt chip (B2, screen 1b): one chip per Bot under the message it
 * answers (avatar + phase emoji). Nothing shows before 👀 (R3). Reduced
 * motion keeps the emoji, not the motion. Styles: `.ima-receipt*` in
 * `company-im-view.css`.
 *
 * v0.8.2 (im.md change #8): in the local IM the chips sit on their own
 * muted "Seen by" strip after the reactions (`SeenBy`, styles `.cv-seen*`
 * in `styles/conversations.css`), so they never look like reactions.
 */
import type { ReactNode } from 'react';
import type { ImReceiptPhase } from './im-types.js';
import { tip } from '../ui/index.js';

const PHASE: Record<ImReceiptPhase, { emoji: string; label: string }> = {
  picked_up: { emoji: '👀', label: 'Picked up' },
  thinking: { emoji: '🤔', label: 'Thinking' },
  working: { emoji: '🔨', label: 'Working' },
  delegating: { emoji: '🤖', label: 'Delegating' },
  needs_you: { emoji: '🙋', label: 'Needs you' },
  done: { emoji: '✅', label: 'Done' },
  failed: { emoji: '❌', label: 'Failed' },
};

/** One bot-attributed chip (14 px avatar + phase emoji). The local IM route
 *  passes its own avatar and a hover title that names the host (P3). */
export function ReceiptChip({ avatar, name, phase, title, label, testId = 'im-receipt' }: {
  avatar: ReactNode; name: string; phase: ImReceiptPhase; title?: string; label?: string; testId?: string;
}) {
  const look = PHASE[phase];
  return (
    <span className="ima-receipt" data-phase={phase} {...tip(title ?? `${name} · ${look.label}`)}
          data-testid={testId} aria-label={`${name}: ${label ?? look.label}`} role="img">
      {avatar}<span className="ima-receipt-emoji" aria-hidden>{look.emoji}</span>
    </span>
  );
}

/** The muted "Seen by" strip under a message: a label, then the receipt chips. */
export function SeenBy({ label, testId, children }: { label: string; testId?: string; children: ReactNode }) {
  return (
    <div className="cv-seen ima-receipts" data-testid={testId}>
      <span className="cv-seen-k">{label}</span>
      {children}
    </div>
  );
}
