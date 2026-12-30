/**
 * What a decision chip in a conversation does (SPEC §A "Approval still
 * requires an explicit choice", B2 "Tasks and decisions"). A message carries
 * only the public decision (occurrence + choices); the channel's task
 * projection binds that occurrence to its Worker session and interaction.
 *
 * A card with a channel-entry target (on the message, or the task's
 * `ownerDecision`) is answered by occurrence through the owner operation
 * (decision-answers.ts), inputs included. A legacy card without a target
 * keeps the 0.7.3 path below:
 * - A `decision` or `native` choice with no inputs answers through the
 *   existing owner path, `approval.resolve` (interaction ID = approval ID),
 *   with the exact native option ID when there is one. The Host revalidates
 *   occurrence, option, live status, actor and permission at answer.
 * - A choice that needs inputs (structured answers) or is an ask opens the
 *   Worker's conversation, where the full card lives.
 * - An occurrence no task of this channel carries does nothing: the chip
 *   never guesses a session.
 */
import { approvalAnswer } from '@gian/chat-ui';
import type { ApprovalDecision } from '@gian/shared';
import type { ConversationDecision, TaskProjection } from './shared-types.js';
import type { DecisionTarget } from './decision-answers.js';

export type DecisionAction =
  | { kind: 'resolve'; sessionId: string; approvalId: string; decision: ApprovalDecision | undefined; nativeOptionId?: string }
  | { kind: 'open'; sessionId: string };

/** The chip's option ID: the choice's `optionId`, else its decision. */
export const choiceId = (choice: { optionId?: string; decision?: string }): string => choice.optionId ?? choice.decision ?? '';

export function decisionAction(tasks: readonly TaskProjection[], occurrenceId: string, optionId: string): DecisionAction | null {
  const decision = tasks.find(task => task.decision?.occurrenceId === occurrenceId)?.decision;
  if (!decision) return null;
  const choice = decision.response.choices.find(item => choiceId(item) === optionId);
  if (!choice || choice.kind === 'ask' || decision.response.inputs.length > 0) return { kind: 'open', sessionId: decision.sessionId };
  return {
    kind: 'resolve',
    sessionId: decision.sessionId,
    approvalId: decision.interactionId,
    // The Host writes `allow_once` on every option it doesn't know: not a yes to pass on.
    decision: choice.kind === 'native' && choice.decision === 'allow_once' ? approvalAnswer({ id: choice.optionId }) : choice.decision,
    ...(choice.kind === 'native' ? { nativeOptionId: choice.optionId } : {}),
  };
}

/** Where a card lives: its own target, else the target its task carries. */
export function decisionTarget(tasks: readonly TaskProjection[], card: Pick<ConversationDecision, 'occurrenceId' | 'target'>): DecisionTarget | null {
  if (card.target) return card.target;
  for (const task of tasks) {
    if (task.ownerDecision?.occurrenceId === card.occurrenceId) return task.ownerDecision.target;
    if (task.decision?.occurrenceId === card.occurrenceId && task.decision.target) return task.decision.target;
  }
  return null;
}

/** A task's waiting decision target (`ownerDecision`, else a targeted legacy decision). */
export const taskDecisionTarget = (task: TaskProjection): DecisionTarget | null =>
  task.ownerDecision?.target ?? task.decision?.target ?? null;

export type DecisionPane =
  | { kind: 'thread'; rootId: string; focusEntryId?: string; channelId?: string }
  | { kind: 'tasks' };

/** Where Needs you opens a channel: the card of its first waiting decision
 *  (its channel, root and entry), else the thread of the task's origin, else
 *  Tasks (a decision with no originating post). */
export function decisionPane(tasks: readonly TaskProjection[]): DecisionPane | null {
  const waiting = tasks.find(task => task.decision !== null || task.ownerDecision !== undefined);
  if (!waiting) return null;
  const target = taskDecisionTarget(waiting);
  if (target) return { kind: 'thread', rootId: target.rootId, focusEntryId: target.entryId, channelId: target.channelId };
  return waiting.origin ? { kind: 'thread', rootId: waiting.origin.rootId } : { kind: 'tasks' };
}
