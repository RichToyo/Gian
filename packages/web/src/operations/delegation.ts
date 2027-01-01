/**
 * UI Operation Layer: how the bots pick an agent (v0.8.8). A save sends the
 * whole profile, so it is read anew right before: what somebody saved
 * elsewhere meanwhile stays, except for what was changed here. The saves of
 * one agent come one after another (settings/delegation/profiles.ts).
 */
import { loadRoutingProfiles, resetRoutingProfile, RoutingRequestError, saveRoutingProfile, type RoutingProfile, type RoutingProfileFields } from '../api.js';
import { fieldsOf, isKnownShape, UnknownProfileError } from '../settings/delegation/model.js';
import { define } from './bots.js';
import type { OperationName } from './types.js';

/** The page asks what was refused, and the run keeps only the sentence. */
function defineTelling<I extends { agentId: string }, R>(name: OperationName, execute: (input: I) => Promise<R>): (input: I) => Promise<R> {
  const why = new WeakMap<I, unknown>();
  const run = define<I, R>(name, ({ agentId }) => `delegation:${agentId}`, input => execute(input).catch((failure: unknown) => { why.set(input, failure); throw failure; }));
  return input => run(input).catch((failure: unknown) => { throw why.get(input) ?? failure; });
}

export const runSaveDelegation = defineTelling('delegation.save', async ({ agentId, changes }: { agentId: string; changes: Partial<RoutingProfileFields> }): Promise<RoutingProfile> => {
  const now = (await loadRoutingProfiles()).find(profile => profile.agentId === agentId);
  if (!now) throw new RoutingRequestError(404, 'agent not found');
  if (!isKnownShape(now)) throw new UnknownProfileError();
  return saveRoutingProfile(agentId, { ...fieldsOf(now), ...changes });
});

export const runResetDelegation = defineTelling('delegation.reset', ({ agentId }: { agentId: string }) => resetRoutingProfile(agentId));
