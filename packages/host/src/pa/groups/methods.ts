import { groupMethodsForHost, groupOperationResults } from '@gian/shared';
import type { Actor } from './adapter.js';
import type { createGroupAdapter } from './index.js';
import type { GroupInteractions } from './interactions.js';

type Page = Parameters<GroupInteractions['readHints']>[1];

// Core constructs these per authenticated request. Paired clients receive only
// sanitized read projections through the negotiated Remote handler.
export function groupMethods(adapter: ReturnType<typeof createGroupAdapter>, actor: Actor, authorizedPage: Page) {
  if (!adapter) return {};
  const operations = groupMethodsForHost(true);
  const { management, interactions } = adapter;
  function handle(method: keyof typeof groupOperationResults, body: unknown) {
    switch (method) {
      case 'readHints':
        return interactions.readHints(body, authorizedPage);
      case 'selectHint':
        return interactions.select(actor, body);
      case 'dismissHint':
        return interactions.dismiss(actor, body);
      case 'retryDispatch':
        return management.execute(actor, 'retryDispatch', body);
      default:
        return management.execute(actor, method, body);
    }
  }
  const entries = (Object.keys(operations) as (keyof typeof groupOperationResults)[])
    .filter((key) =>
      actor.kind === 'owner' ? key !== 'requestInvite' : key === 'create' || key === 'requestInvite',
    )
    .map((key) => [key, (body: unknown) => groupOperationResults[key].parse(handle(key, body))]);
  return Object.fromEntries(entries) as Partial<
    Record<keyof typeof groupOperationResults, (body: unknown) => unknown>
  >;
}
