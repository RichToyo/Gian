/**
 * Owner answers to rich decision cards (SPEC "Owner answers and navigation for
 * rich decision cards"; OWNERSHIP "Occurrence-addressed answers", Client UI).
 *
 * A card is answered through the registered owner operation
 * (`conversationLocalMethods.answerDecision`) with the rendered option ID —
 * the exact advertised `optionId` for ask and native choices, the decision
 * code for a decision-only choice — and the typed input values keyed by the
 * advertised field ID. No Worker or approval IDs: the Host derives the
 * backing ask or interaction from the current occurrence.
 *
 * One idempotency key per answer: a retry of the same option and inputs
 * (after a failure, or while the first is still in flight) reuses it, so the
 * Host returns the original receipt; a different option or different inputs
 * is a new answer with a new key. Once answered, the card stays answered.
 */
import { nextClientKey } from './scope-memory.js';
import type {
  ConversationDecision,
  DecisionAnswerEnvelope,
  DecisionAnswerInputs,
  DecisionAnswerReceipt,
  DecisionChoice,
} from './shared-types.js';

export type DecisionTarget = NonNullable<ConversationDecision['target']>;

export interface DecisionAnswerState {
  status: 'sending' | 'failed' | 'answered';
  optionId: string;
  /** What was typed with it. */
  inputs: DecisionAnswerInputs;
  /** Where the card was answered (the request's target). */
  target: DecisionTarget;
  /** The Host's reason when the answer failed. */
  error: string | null;
  receipt: DecisionAnswerReceipt | null;
}

/** The option ID a card submits for a choice. */
export const answerOptionId = (choice: DecisionChoice): string => choice.kind === 'decision' ? choice.decision : choice.optionId;

interface Attempt {
  key: string;
  envelope: DecisionAnswerEnvelope;
  fingerprint: string;
  inFlight: Promise<DecisionAnswerReceipt | null> | null;
}

const fingerprint = (optionId: string, inputs: DecisionAnswerInputs, target: DecisionTarget) =>
  JSON.stringify([optionId, Object.keys(inputs).sort().map(key => [key, inputs[key]]), target]);

export class DecisionAnswers {
  private attempts = new Map<string, Attempt>();
  private states: ReadonlyMap<string, DecisionAnswerState> = new Map();
  private listeners = new Set<() => void>();

  constructor(private readonly answer: (envelope: DecisionAnswerEnvelope) => Promise<DecisionAnswerReceipt>) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): ReadonlyMap<string, DecisionAnswerState> => this.states;

  private set(occurrenceId: string, state: DecisionAnswerState): void {
    this.states = new Map(this.states).set(occurrenceId, state);
    for (const listener of this.listeners) listener();
  }

  /** Answers `occurrenceId` at `target` with `optionId` and `inputs`. Resolves
   *  to the receipt, or null when it failed (the state carries the reason). */
  submit(occurrenceId: string, target: DecisionTarget, optionId: string, inputs: DecisionAnswerInputs): Promise<DecisionAnswerReceipt | null> {
    const shown = this.states.get(occurrenceId);
    if (shown?.status === 'answered') return Promise.resolve(shown.receipt);
    const print = fingerprint(optionId, inputs, target);
    let attempt = this.attempts.get(occurrenceId);
    if (attempt?.inFlight) {
      // One answer at a time per card: the same answer joins it, another waits its turn.
      if (attempt.fingerprint === print) return attempt.inFlight;
      return attempt.inFlight.then(() => this.submit(occurrenceId, target, optionId, inputs));
    }
    if (!attempt || attempt.fingerprint !== print) {
      attempt = {
        key: nextClientKey(),
        envelope: { idempotency_key: '', params: { occurrenceId, target, optionId, inputs } },
        fingerprint: print,
        inFlight: null,
      };
      attempt.envelope = { ...attempt.envelope, idempotency_key: attempt.key };
      this.attempts.set(occurrenceId, attempt);
    }
    return this.run(occurrenceId, attempt);
  }

  /** Sends the failed answer again with the same key. */
  retry(occurrenceId: string): Promise<DecisionAnswerReceipt | null> {
    const attempt = this.attempts.get(occurrenceId);
    if (!attempt) return Promise.resolve(null);
    if (attempt.inFlight) return attempt.inFlight;
    return this.run(occurrenceId, attempt);
  }

  private run(occurrenceId: string, attempt: Attempt): Promise<DecisionAnswerReceipt | null> {
    const { optionId, target, inputs } = attempt.envelope.params;
    this.set(occurrenceId, { status: 'sending', optionId, inputs, target, error: null, receipt: null });
    attempt.inFlight = this.answer(attempt.envelope).then(
      receipt => {
        attempt.inFlight = null;
        this.set(occurrenceId, { status: 'answered', optionId, inputs, target, error: null, receipt });
        return receipt;
      },
      (error: unknown) => {
        attempt.inFlight = null;
        this.set(occurrenceId, { status: 'failed', optionId, inputs, target, error: error instanceof Error ? error.message : String(error), receipt: null });
        return null;
      },
    );
    return attempt.inFlight;
  }
}
