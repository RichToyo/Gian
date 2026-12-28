import type { Schedule, ScheduleMisfirePolicy, ScheduleTrigger, Session } from '@gian/shared';
import type { BotView } from '../bots/bots-client.js';
import { runCreateSchedule, runDeleteSchedule } from '../operations/schedule.js';

/**
 * Automations for the 0.8 UI (M6): a thin layer over today's schedule API
 * (`GET/PATCH /api/schedules`, `POST /api/schedules/:id/{run,pause,resume,archive}`)
 * plus the two calls the Host does not have yet (Create, permanent Delete),
 * behind `AutomationsApi` and its capabilities. See README.md.
 */

/** The target an automation sends into (Q9): a bot's own conversation, or a Session. */
export type AutomationTarget =
  | { kind: 'bot'; bot: BotView; sessionId: string }
  | { kind: 'session'; session: Session | null; sessionId: string };

export function automationTarget(schedule: Schedule, bots: readonly BotView[], sessions: readonly Session[]): AutomationTarget {
  const bot = bots.find(candidate => candidate.sessionId === schedule.control_session_id) ?? null;
  if (bot) return { kind: 'bot', bot, sessionId: schedule.control_session_id };
  return {
    kind: 'session',
    session: sessions.find(session => session.id === schedule.control_session_id) ?? null,
    sessionId: schedule.control_session_id,
  };
}

/** The name of the bot or session that made it, where the Host says it and it
 *  is still there. The Go Host says it in `created_by`: the ID of a bot or of
 *  a session, or a word ("owner"). */
export function automationCreator(schedule: Schedule & { created_by?: string }, bots: readonly BotView[], sessions: readonly Session[]): string | null {
  const id = (schedule.creator_actor_id ?? schedule.created_by)?.replace(/^(bot|internal):/, '');
  if (!id) return null;
  return bots.find(bot => bot.id === id || bot.sessionId === id)?.name ?? sessions.find(session => session.id === id)?.name ?? null;
}

/** A bot's automations: the ones bound to its conversation. */
export function botAutomations(schedules: readonly Schedule[], bot: BotView): Schedule[] {
  return bot.sessionId ? schedules.filter(schedule => schedule.control_session_id === bot.sessionId) : [];
}

export class EndpointMissingError extends Error {
  readonly endpoint: string;
  constructor(endpoint: string) {
    super(`Not available yet: the Host has no ${endpoint}.`);
    this.name = 'EndpointMissingError';
    this.endpoint = endpoint;
  }
}

export interface NewAutomationInput {
  name: string;
  prompt: string;
  trigger: ScheduleTrigger;
  timezone: string;
  misfirePolicy: ScheduleMisfirePolicy;
  /** The bot conversation or Session it sends into (the bot's own conversation for a bot). */
  target: { kind: 'bot'; botId: string; sessionId: string } | { kind: 'session'; sessionId: string };
}

/** What the adapter can really do. The UI hides or disables what is false. */
export interface AutomationCapabilities {
  /** Owner-created automations (`POST /api/schedules`, Q9). */
  create: boolean;
  /** Permanent delete, distinct from Archive (`DELETE /api/schedules/:id`, C6). */
  delete: boolean;
}

/**
 * The owner-side automation calls the Host does not have yet (M6.H). The
 * list, detail, edit, run, pause, resume and archive stay on the existing
 * schedule routes and operations; only Create and Delete go through here.
 */
export interface AutomationsApi {
  readonly capabilities: AutomationCapabilities;
  create(input: NewAutomationInput): Promise<Schedule>;
  /** Removes the automation for good. Resolves only after the Host confirms. */
  remove(scheduleId: string, expectedRevision: number): Promise<void>;
}

/** Production Host adapter backed by Go Host's POST /api/schedules & DELETE /api/schedules/:id. */
export function createHostAutomationsApi(): AutomationsApi {
  return {
    capabilities: { create: true, delete: true },
    async create(input) {
      const idempotencyKey = globalThis.crypto?.randomUUID?.()
        ?? `sched-create-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      return runCreateSchedule({
        idempotencyKey,
        name: input.name,
        prompt: input.prompt,
        trigger: input.trigger,
        timezone: input.timezone,
        misfirePolicy: input.misfirePolicy,
        controlSessionId: input.target.sessionId,
        target: input.target.kind === 'bot'
          ? { kind: 'bot', botId: input.target.botId, sessionId: input.target.sessionId }
          : { kind: 'session', sessionId: input.target.sessionId },
      });
    },
    async remove(scheduleId) {
      const idempotencyKey = globalThis.crypto?.randomUUID?.()
        ?? `sched-delete-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await runDeleteSchedule({ scheduleId, idempotencyKey });
    },
  };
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

let configured: AutomationsApi | null = null;

/** Replace the app-wide implementation (harness, tests). `null` restores the Host. */
export function configureAutomationsApi(api: AutomationsApi | null): void { configured = api; }

/** The app-wide implementation: the configured one, else today's Host. */
export function automationsApi(): AutomationsApi {
  configured ??= createHostAutomationsApi();
  return configured;
}

export function __resetAutomationsAdapterForTests(): void {
  configured = null;
  // 0.8 lane 2 hid "deleted" (archived) ids here; C6 drops that stand-in.
  try { localStorage.removeItem('gian.v08.deletedAutomations'); } catch { /* ignore */ }
}

// C5: time zone. The Host stores `timezone` on every schedule and PATCH
// takes it; 0.7.7 always pinned the system zone. The 0.8 forms pick one.

const FALLBACK_ZONES = [
  'UTC', 'America/Los_Angeles', 'America/Denver', 'America/Chicago', 'America/New_York', 'America/Sao_Paulo',
  'Europe/London', 'Europe/Lisbon', 'Europe/Paris', 'Europe/Berlin', 'Africa/Johannesburg', 'Asia/Dubai',
  'Asia/Kolkata', 'Asia/Singapore', 'Asia/Shanghai', 'Asia/Tokyo', 'Australia/Sydney', 'Pacific/Auckland',
];

export function systemTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

export function timeZones(current?: string | null): string[] {
  let zones: string[];
  try {
    const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    zones = supported ? supported('timeZone') : FALLBACK_ZONES;
  } catch {
    zones = FALLBACK_ZONES;
  }
  const extra = Array.from(
    new Set([current, systemTimeZone()].filter((zone): zone is string => !!zone && !zones.includes(zone))),
  );
  return [...extra, ...zones];
}

/** "Europe/Lisbon (UTC+0)". */
export function timeZoneLabel(zone: string, at: Date = new Date()): string {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'shortOffset' })
      .formatToParts(at)
      .find(entry => entry.type === 'timeZoneName')?.value;
    const offset = !part || part === 'GMT' ? 'UTC+0' : part.replace('GMT', 'UTC');
    return `${zone} (${offset})`;
  } catch {
    return zone;
  }
}
