/**
 * Answers a channel's decision cards (moved out of HostConversationTab so
 * Home answers in place through the same path): a targeted card through the
 * owner answer route (decision-answers.ts), a legacy card through the 0.7.3
 * approval path or by opening its Worker (decision-actions.ts).
 */
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { paneToast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { answerWords, type DecisionCardState, type DecisionHandlers } from './ConversationMessages.js';
import type { DecisionAnswerState, DecisionTarget } from './decision-answers.js';
import { decisionAction, decisionTarget, type DecisionAction } from './decision-actions.js';
import type { HostConversationsRuntime } from './HostConversations.js';
import type { ConversationDecision } from './shared-types.js';

const NO_ANSWERS: ReadonlyMap<string, DecisionAnswerState> = new Map();

/** What it reads and answers through. */
export type DecisionsRuntime = Pick<HostConversationsRuntime, 'store' | 'answers'>;

export interface ChannelDecisionOptions {
  onOpenWorker: (sessionId: string) => void;
  /** Answers a legacy (untargeted) decision through the existing approval path. */
  onResolve?: (action: Extract<DecisionAction, { kind: 'resolve' }>) => void;
  /** Shows the message after an answer (in its thread), if it is still there. */
  goTo: (target: DecisionTarget) => void;
}

/**
 * After the answer, whether the question's message is still there. A Host that
 * keeps no message without a question (before #181) drops it with the answer:
 * the thread is read, and has neither the message nor older ones.
 */
async function stands({ store }: DecisionsRuntime, { channelId, rootId, entryId }: DecisionTarget): Promise<boolean> {
  const thread = await store.loadThread(channelId, rootId).catch((error: unknown) => (/\(404\)$/.test(String(error)) ? 'gone' as const : null));
  if (thread === null) return true;
  return thread !== 'gone' && (thread.nextCursor !== null || thread.root.id === entryId || thread.items.some(item => item.id === entryId));
}

export function useChannelDecisions(runtime: DecisionsRuntime, channelId: string, { onOpenWorker, onResolve, goTo }: ChannelDecisionOptions): {
  decide: DecisionHandlers;
  decided: ReadonlyMap<string, DecisionCardState>;
} {
  // The card's room again: its thread, its tasks and how many questions wait
  // there (after an answer, or a stale/revoked one).
  const reread = useCallback((target: DecisionTarget) => {
    const { store } = runtime;
    void Promise.allSettled([store.loadTasks(target.channelId), store.loadHistory(target.channelId), store.loadDirectory()]);
    return stands(runtime, target);
  }, [runtime]);
  const t = useT();
  /** The questions answered here, by occurrence: what was asked is said with the answer. */
  const asked = useRef(new Map<string, ConversationDecision>());
  const answers = runtime.answers;
  const answerStates = useSyncExternalStore(
    useCallback((listener: () => void) => answers?.subscribe(listener) ?? (() => {}), [answers]),
    () => answers?.getSnapshot() ?? NO_ANSWERS,
  );
  const [resolved, setResolved] = useState<ReadonlyMap<string, DecisionCardState>>(() => new Map());
  const settle = useCallback((occurrenceId: string, target: DecisionTarget, request: Promise<{ target: DecisionTarget } | null>) => {
    void request.then(async receipt => {
      const there = await reread(receipt?.target ?? target);
      if (!receipt) return;
      if (there) { goTo(receipt.target); return; }
      // Nothing to go to: the page stays where it is, and says what was answered.
      const card = asked.current.get(occurrenceId), state = answers?.getSnapshot().get(occurrenceId);
      if (card && state) paneToast({ where: channelId, message: t('conversations.decision.answered').replace('{choice}', () => answerWords(card, state)), testId: 'answered-toast' });
    });
  }, [goTo, reread, answers, channelId, t]);
  const decide = useMemo<DecisionHandlers>(() => ({
    answer(card, optionId, inputs) {
      const tasks = runtime.store.channel(channelId).tasks;
      const target = answers ? decisionTarget(tasks, card) : null;
      if (answers && target) {
        asked.current.set(card.occurrenceId, card);
        settle(card.occurrenceId, target, answers.submit(card.occurrenceId, target, optionId, inputs));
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
      if (answers && shown) settle(occurrenceId, shown.target, answers.retry(occurrenceId));
    },
  }), [runtime, channelId, answers, settle, onOpenWorker, onResolve]);
  const decided = useMemo(() => {
    if (answerStates.size === 0) return resolved;
    const all = new Map<string, DecisionCardState>(resolved);
    for (const [id, state] of answerStates) all.set(id, { status: state.status, optionId: state.optionId, error: state.error, inputs: state.inputs });
    return all;
  }, [answerStates, resolved]);
  return { decide, decided };
}
