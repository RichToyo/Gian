/**
 * UI Operation Layer: a bot's facts (v0.8.8). A correction and a new fact are
 * the same write; forgetting takes the whole chain of versions.
 */
import { forgetPaBotFact, savePaBotFact, type ForgottenClaims, type MemoryClaimInput } from '../api.js';
import { define } from './bots.js';
import type { OperationName } from './types.js';

/** The page asks what was refused (409), and the run keeps only the sentence. */
function defineTelling<I extends object, R>(name: OperationName, entity: (input: I) => string, execute: (input: I) => Promise<R>): (input: I) => Promise<R> {
  const why = new WeakMap<I, unknown>();
  const run = define<I, R>(name, entity, input => execute(input).catch((failure: unknown) => { why.set(input, failure); throw failure; }));
  return input => run(input).catch((failure: unknown) => { throw why.get(input) ?? failure; });
}

let saves = 0;

/** Every save is its own: two of them never join. */
export const runSaveFact = defineTelling('bot.saveFact', ({ botId }: { botId: string; fact: MemoryClaimInput }) => `bot-fact:${botId}:save:${saves += 1}`,
  ({ botId, fact }): Promise<void> => savePaBotFact(botId, fact));

export const runForgetFact = defineTelling('bot.forgetFact', ({ botId, factId }: { botId: string; factId: string }) => `bot-fact:${botId}:${factId}`,
  ({ botId, factId }): Promise<ForgottenClaims> => forgetPaBotFact(botId, factId));
