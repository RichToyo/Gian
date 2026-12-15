/**
 * Answers a channel's decision cards (moved out of HostConversationTab so
 * Home answers in place through the same path): a targeted card through the
 * owner answer route (decision-answers.ts), a legacy card through the 0.7.3
 * approval path or by opening its Worker (decision-actions.ts).
 */
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import type { DecisionCardState, DecisionHandlers } from './ConversationMessages.js';
import type { DecisionAnswerState, DecisionTarget } from './decision-answers.js';
import { decisionAction, decisionTarget, type DecisionAction } from './decision-actions.js';
import type { HostConversationsRuntime } from './HostConversations.js';

const NO_ANSWERS: ReadonlyMap<string, DecisionAnswerState> = new Map();

export interface ChannelDecisionOptions {
  onOpenWorker: (sessionId: string) => void;
  /** Answers a legacy (untargeted) decision through the existing approval path. */
  onResolve?: (action: Extract<DecisionAction, { kind: 'resolve' }>) => void;
  /** Shows the card where it lives after an answer (its thread). */
  goTo: (target: DecisionTarget) => void;
}

export function useChannelDecisions(runtime: HostConversationsRuntime, channelId: string, { onOpenWorker, onResolve, goTo }: ChannelDecisionOptions): {
  decide: DecisionHandlers;
  decided: ReadonlyMap<string, DecisionCardState>;
} {
  // The card's room again: its thread and tasks (after an answer, or a stale/revoked one).
  const reread = useCallback((target: DecisionTarget) => {
    const { store } = runtime;
    void Promise.allSettled([store.loadTasks(target.channelId), store.loadThread(target.channelId, target.rootId), store.loadHistory(target.channelId)]);
  }, [runtime]);
  const answers = runtime.answers;
  const answerStates = useSyncExternalStore(
    useCallback((listener: () => void) => answers?.subscribe(listener) ?? (() => {}), [answers]),
    () => answers?.getSnapshot() ?? NO_ANSWERS,
  );
  const [resolved, setResolved] = useState<ReadonlyMap<string, DecisionCardState>>(() => new Map());
  const settle = useCallback((target: DecisionTarget, request: Promise<{ target: DecisionTarget } | null>) => {
    void request.then(receipt => {
      if (receipt) goTo(receipt.target);
      reread(receipt?.target ?? target);
    });
  }, [goTo, reread]);
  const decide = useMemo<DecisionHandlers>(() => ({
    answer(card, optionId, inputs) {
      const tasks = runtime.store.channel(channelId).tasks;
      const target = answers ? decisionTarget(tasks, card) : null;
      if (answers && target) {
        settle(target, answers.submit(card.occurrenceId, target, optionId, inputs));
        return;
      }
      // A legacy card (no target): the 0.7.3 approval path, or the Worker for more.
      const action = decisionAction(tasks, card.occurrenceId, optionId);
      if (!action) return;
      if (action.kind === 'open') { onOpenWorker(action.sessionId); return; }
      if (!onResolve) return;
      setResolved(current => new Map(current).set(card.occurrenceId, { status: 'answered', optionId, error: null }));
      onResolve(action);
    },
    takesInputs(card) {
      return answers !== null && decisionTarget(runtime.store.channel(channelId).tasks, card) !== null;
    },
    retry(occurrenceId) {
      const shown = answers?.getSnapshot().get(occurrenceId);
      if (answers && shown) settle(shown.target, answers.retry(occurrenceId));
    },
  }), [runtime, channelId, answers, settle, onOpenWorker, onResolve]);
  const decided = useMemo(() => {
    if (answerStates.size === 0) return resolved;
    const all = new Map<string, DecisionCardState>(resolved);
    for (const [id, state] of answerStates) all.set(id, { status: state.status, optionId: state.optionId, error: state.error });
    return all;
  }, [answerStates, resolved]);
  return { decide, decided };
}
