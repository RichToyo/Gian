/**
 * What a button of a request says: yes, yes for the session, or no.
 *
 * The one rule for every place that answers a request or shows its answer.
 * The Host checks the answer against the button and refuses one that
 * contradicts it (`validateDecisionMatchesOption` in
 * packages/host-go/internal/session/manager.go), so both have to read a
 * button the same way: packages/web/test/approval-answer.test.tsx holds this
 * file against the Host's own lists.
 *
 * In this order:
 * 1. the kind the agent or the Host names,
 * 2. an id the Host knows, spelled the way the Host spells it,
 * 3. the button's style: `danger` is a no.
 *
 * Anything else is undefined, never a yes: the button's id then goes out
 * without a decision, and the agent gets exactly the button that was pressed.
 */
export type ApprovalAnswer = 'allow_once' | 'allow_session' | 'decline';

export interface ApprovalButton {
  id: string;
  /** The option's kind. The Host repeats the id here when the agent named none. */
  kind?: string | undefined;
  style?: string | undefined;
}

/** Kinds, and the ids that mean one (`effectiveOptionKind` on the Host). */
const NAMED: ReadonlyMap<string, ApprovalAnswer> = new Map([
  ['allow_once', 'allow_once'],
  ['allow_always', 'allow_session'],
  ['allow_session', 'allow_session'],
  ['acceptForSession', 'allow_session'],
  ['grantForSession', 'allow_session'],
  ['reject_once', 'decline'],
  ['reject_always', 'decline'],
]);

const NO = new Set(['decline', 'deny', 'cancel', 'cancelled', 'dismiss']);

function saysNo(word: string | undefined): boolean {
  const lower = word?.toLowerCase() ?? '';
  return lower.startsWith('reject') || NO.has(lower);
}

/** Only what the agent or the Host calls by name, nothing read out of a word. */
export function namedAnswer({ id, kind }: ApprovalButton): ApprovalAnswer | undefined {
  return NAMED.get(kind ?? '') ?? NAMED.get(id);
}

export function approvalAnswer(button: ApprovalButton): ApprovalAnswer | undefined {
  const named = namedAnswer(button);
  if (named) return named;
  if (saysNo(button.kind) || saysNo(button.id)) return 'decline';
  if (/^(allow|accept|approve|grant)/i.test(button.id)) return /always|session/i.test(button.id) ? 'allow_session' : 'allow_once';
  return button.style === 'danger' ? 'decline' : undefined;
}
