/**
 * Lets a question in a message be answered where it is shown outside its
 * conversation (Threads): through its channel's handlers, and the page
 * stays where it is. The question goes once the Host has the answer.
 */
import type { ReactNode } from 'react';
import { DecideContext, DecidedContext } from './ConversationMessages.js';
import type { DecisionAction } from './decision-actions.js';
import type { DecisionTarget } from './decision-answers.js';
import { useChannelDecisions, type DecisionsRuntime } from './use-channel-decisions.js';

const stay = (_target: DecisionTarget): void => undefined;

export interface AnswerActions {
  /** A question that only its Worker's conversation can take. */
  onOpenWorker: (sessionId: string) => void;
  /** Answers a request of an older Host, which names no place for it. */
  onResolve?: (action: Extract<DecisionAction, { kind: 'resolve' }>) => void;
}

export function AnswerHere({ runtime, channelId, actions, children }: {
  runtime: DecisionsRuntime;
  channelId: string;
  actions: AnswerActions;
  children: ReactNode;
}) {
  const { decide, decided } = useChannelDecisions(runtime, channelId, {
    onOpenWorker: actions.onOpenWorker, ...(actions.onResolve ? { onResolve: actions.onResolve } : {}), goTo: stay,
  });
  return (
    <DecideContext.Provider value={decide}>
      <DecidedContext.Provider value={decided}>{children}</DecidedContext.Provider>
    </DecideContext.Provider>
  );
}
