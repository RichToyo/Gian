import type { Schedule } from '@gian/shared';
import type { AutomationCapabilities, AutomationsApi } from '../../src/automations8/automations-adapter.js';

export class EndpointMissingError extends Error {
  readonly endpoint: string;
  constructor(endpoint: string) {
    super(`Not available yet: the Host has no ${endpoint}.`);
    this.name = 'EndpointMissingError';
    this.endpoint = endpoint;
  }
}

/**
 * Fixture adapter (harness and tests): creates into and deletes from
 * `store.schedules`, the same array the fixture Host serves on
 * `GET /api/schedules`, so the real list shows the result after a refresh.
 */
export function createMockAutomationsApi(store: { schedules: Schedule[] }, options: {
  capabilities?: Partial<AutomationCapabilities>;
  /** Reject the next calls with this message (error states). */
  fail?: string;
  now?: () => Date;
} = {}): AutomationsApi {
  const capabilities = { create: true, delete: true, ...options.capabilities };
  const now = options.now ?? (() => new Date());
  let seq = 0;
  return {
    capabilities,
    async create(input) {
      if (!capabilities.create) throw new EndpointMissingError('POST /api/schedules');
      if (options.fail) throw new Error(options.fail);
      seq += 1;
      const at = now().toISOString();
      const base = input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'automation';
      const schedule: Schedule = {
        id: `${base}-${seq}`, name: input.name, status: 'active', status_reason: null,
        control_session_id: input.target.sessionId, control_session_title: null,
        agent_id: null, agent_name: null, workspace_id: null, workspace_name: null,
        prompt: input.prompt, trigger: input.trigger, timezone: input.timezone,
        overlap_policy: 'skip', misfire_policy: input.misfirePolicy,
        next_run_at: null, last_run_at: null, creator_kind: 'internal_session', creator_actor_id: null,
        created_at: at, updated_at: at, archived_at: null, revision: 1,
      };
      store.schedules.push(schedule);
      return schedule;
    },
    async remove(scheduleId, expectedRevision) {
      if (!capabilities.delete) throw new EndpointMissingError('DELETE /api/schedules/:id');
      if (options.fail) throw new Error(options.fail);
      const index = store.schedules.findIndex(entry => entry.id === scheduleId);
      if (index < 0) throw new Error('Not found');
      if (store.schedules[index]!.revision !== expectedRevision) throw new Error('It changed elsewhere. Reload and try again.');
      store.schedules.splice(index, 1);
    },
  };
}
