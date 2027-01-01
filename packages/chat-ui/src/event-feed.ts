import type { AutoNoticeItem, TranscriptItem } from './types.js';

/**
 * Turn work boundary / detail-feed projection: process events stay behind one
 * compact Working/terminal row. Resolved interactions join the details;
 * PENDING approvals stay inline after the row.
 */

/** Process-event kinds that collect into the Turn work details. */
export const TURN_WORK_KINDS: ReadonlySet<TranscriptItem['kind']> = new Set([
  'tool',
  'command',
  'diff',
  'file-read',
  'file-search',
  'web-search',
  'reasoning',
  'agent-spawn',
  'auto-notice',
  'compaction',
]);

/** The bar of a notice that stays in sight: red for an error and for a stopped
 *  auto mode, amber for a warning about a limit of the agent's plan (the
 *  connectors' codes for it end in USAGE_LIMIT). Any other notice is a row
 *  among the turn's work. */
export function noticeBar(item: AutoNoticeItem): 'danger' | 'warning' | null {
  if (item.variant === 'circuit-breaker') return 'danger';
  if (item.variant !== 'notice') return null;
  if (item.severity === 'error') return 'danger';
  return item.severity === 'warning' && /USAGE_LIMIT$/.test(item.code ?? '') ? 'warning' : null;
}

/** Detail-eligible: every process kind plus RESOLVED approvals. Two classes
 *  stay out:
 *  - a PENDING approval is the interactive surface and never enters the
 *    details until `interaction.resolved` flips its status in place;
 *  - a notice with a bar of its own (`noticeBar`) is no process noise: it
 *    stays inline, also when the turn is over, exactly like an `error` item. */
export function isTurnWorkItem(item: TranscriptItem): boolean {
  if (item.kind === 'auto-notice') return noticeBar(item) === null;
  if (TURN_WORK_KINDS.has(item.kind)) return true;
  return item.kind === 'approval' && item.status !== 'pending';
}

/** The live projection behind both the boundary and the detail feed. */
export function eventFeedItems(items: TranscriptItem[], turn: number): TranscriptItem[] {
  return items.filter(it => it.turn === turn && isTurnWorkItem(it));
}
