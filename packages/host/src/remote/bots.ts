import {
  BOT_ASK_OPTIONS_MAX, BOT_ASKS_MAX, BOT_NOTES_MAX, BOT_PARTS_MAX, BOT_PENDING_MAX, BOT_TASKS_MAX, BOT_WORKERS_MAX,
  BOTS_MAX, RemoteProtocolError, botsAnswerParamsSchema, botsListResultSchema, botsReadParamsSchema,
  botsReadResultSchema, redactRemoteConversationText, redactRemoteText,
  type BotsListResult, type BotsReadResult, type RemoteBot, type RemoteBotPart, type RemoteBotState,
  type RemoteTranscriptItem,
} from '@gian/remote-protocol';
import type { PaBotActivityView, Session } from '@gian/shared';
import type { SessionManager } from '../session/manager.js';
import type { PaActivity } from '../pa/activity.js';
import { paDelivery, type PaEngine } from '../pa/engine.js';
import type { PaBot, PaEvent, PaStore } from '../pa/store.js';
import type { RemoteDeviceRecord } from './device-store.js';
import type { RemoteDirectory } from './directory.js';
import { BOT_QUIET_EVENT_KINDS, BOT_TASK_START_KINDS, botEventTag, describeBotEvent, workerTaskText } from './bot-lines.js';
import { remoteStableUuid } from './projection.js';

/**
 * Remote bots (wire.bots_v1, docs/remote-bots.md): the Host's bots as a
 * paired device lists them, one bot's conversation state for its IM chat,
 * answers to its open questions, and what a delivery into its conversation
 * carried. Reads go through the same directory access rules as any
 * conversation; the bots engine is attached once it exists.
 */

/** What the bots engine offers Remote. */
export interface RemoteBotsSource {
  /** The Host's assistants switch. */
  enabled: () => boolean;
  store: Pick<PaStore, 'listBots' | 'getBot' | 'getBotBySession' | 'assignmentsForSession' | 'events' | 'asks'
    | 'listAssignments' | 'workersAwaitingReply' | 'getJob' | 'getAsk' | 'eventsForDelivery' | 'latestEventAt'>;
  engine: Pick<PaEngine, 'view' | 'activity' | 'answerAsk'>;
  activity: Pick<PaActivity, 'activity'>;
  /** Agents as the Host knows them (for the bot's Agent name and proxy). */
  agents?: () => Array<{ id: string; name?: string; proxy?: string; pluginId?: string }>;
}

interface Deps {
  sessions: Pick<SessionManager, 'getSession'>;
  directory: Pick<RemoteDirectory, 'currentDevice' | 'canAccess' | 'activity'>;
  hostGeneration: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Recent bot events read for pending messages, "Seen" and notes (as
 *  desktop's bot detail reads them). */
const RECENT_EVENTS = 300;
const TEXT_CHARS = 16_000;

export const BOTS_FEATURE = 'wire.bots_v1';

/** wire.bots_v1 counts only together with the session directory. */
export function botsEffective(features: readonly string[] | undefined): boolean {
  return !!features?.includes(BOTS_FEATURE) && features.includes('wire.session_directory_v1');
}

function uuid(value: unknown): string | undefined {
  return typeof value === 'string' && UUID_RE.test(value) ? value : undefined;
}

function name(value: string, fallback: string): string {
  return redactRemoteText(value).trim().slice(0, 256) || fallback;
}

function line(value: string, fallback = ' '): string {
  return redactRemoteText(value).slice(0, TEXT_CHARS) || fallback;
}

export class RemoteBots {
  private source: RemoteBotsSource | null = null;
  private epoch = 0;

  constructor(private readonly deps: Deps) {}

  attach(source: RemoteBotsSource): void {
    this.source = source;
    this.invalidate();
  }

  get attached(): boolean { return this.source !== null; }
  get revision(): string { return `${this.deps.hostGeneration}:${this.epoch}`; }
  invalidate(): void { this.epoch += 1; }

  /** Bots are on: the engine is attached and the assistants switch is on. */
  private live(): RemoteBotsSource | null {
    const source = this.source;
    if (!source) return null;
    try {
      return source.enabled() ? source : null;
    } catch {
      return null;
    }
  }

  private gate(features: readonly string[], device: RemoteDeviceRecord, grant: 'session.read' | 'session.send'): RemoteDeviceRecord {
    if (!botsEffective(features)) {
      throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'bots v1 was not negotiated with the session directory');
    }
    const current = this.deps.directory.currentDevice(device);
    if (!current.grants.includes(grant)) throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'device grant missing');
    return current;
  }

  private requireLive(): RemoteBotsSource {
    const source = this.live();
    if (!source) throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'Assistants are turned off');
    return source;
  }

  // ── reads ───────────────────────────────────────────────────────────────

  list(captured: RemoteDeviceRecord, features: readonly string[]): BotsListResult {
    const device = this.gate(features, captured, 'session.read');
    const source = this.live();
    const revision = this.revision;
    if (!source) return botsListResultSchema.parse({ version: 1, enabled: false, revision, bots: [] });
    const bots = source.store.listBots()
      .filter(bot => this.visible(bot, device))
      .map(bot => this.row(source, bot))
      .filter((row): row is RemoteBot => row !== null)
      .sort((a, b) => (b.last_activity_at ?? 0) - (a.last_activity_at ?? 0) || a.name.localeCompare(b.name))
      .slice(0, BOTS_MAX);
    return botsListResultSchema.parse({ version: 1, enabled: true, revision, bots });
  }

  read(captured: RemoteDeviceRecord, raw: unknown, features: readonly string[]): BotsReadResult {
    const device = this.gate(features, captured, 'session.read');
    const source = this.requireLive();
    const { bot_id: botId } = botsReadParamsSchema.parse(raw);
    const bot = this.visibleBot(source, botId, device);
    const activity = this.activityView(source, bot);
    const row = this.row(source, bot, activity);
    if (!row) throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'bot not found');
    const events = source.store.events(bot.id, { limit: RECENT_EVENTS });
    const session = this.session(bot);
    let lastSeen: number | null = null;
    for (const event of events) {
      if (event.source === 'user' && event.kind === 'message' && event.seenAt !== null) {
        lastSeen = Math.max(lastSeen ?? 0, event.seenAt);
      }
    }
    const pending = events
      .filter(event => event.source === 'user' && event.kind === 'message' && paDelivery(event) !== 'seen' && uuid(event.id))
      .slice(-BOT_PENDING_MAX)
      .map(event => {
        const delivery = paDelivery(event);
        const text = typeof event.payload.text === 'string' ? event.payload.text : '';
        return {
          id: event.id,
          text: redactRemoteConversationText(text).slice(0, TEXT_CHARS) || ' ',
          created_at: event.createdAt,
          state: delivery === 'failed' ? 'failed' as const : delivery === 'cancelled' ? 'cancelled' as const : 'sent' as const,
          ...(event.error ? { error: line(event.error) } : {}),
        };
      });
    const workerName = this.workerNames(source, bot);
    const notes = events
      .filter(event => event.source !== 'user' && !BOT_QUIET_EVENT_KINDS.has(event.kind)
        && (event.source === 'bot' || paDelivery(event) !== 'seen'))
      .map(event => ({ at: event.createdAt, part: this.part(event, workerName, device) }))
      .filter((note): note is { at: number; part: RemoteBotPart } => note.part !== null && note.part.type !== 'owner')
      .slice(-BOT_NOTES_MAX);
    const asks = source.store.asks(bot.id, 'open')
      .filter(ask => uuid(ask.id))
      .slice(0, BOT_ASKS_MAX)
      .map(ask => ({
        id: ask.id,
        question: line(ask.question, 'Question'),
        options: ask.options.filter(option => typeof option === 'string' && option.trim())
          .slice(0, BOT_ASK_OPTIONS_MAX).map(option => name(option, 'Option')),
        task_title: ask.jobId ? this.jobTitle(source, ask.jobId) : null,
        session_id: ask.sessionId && uuid(ask.sessionId) && this.canOpen(ask.sessionId, device) ? ask.sessionId : null,
        created_at: ask.createdAt,
      }));
    const tasks = (activity?.working ?? [])
      .filter(task => uuid(task.id) && (task.state === 'working' || task.state === 'needs_you' || task.state === 'waiting'))
      .slice(0, BOT_TASKS_MAX)
      .map(task => ({
        id: task.id,
        title: name(task.title, 'Task'),
        state: task.state as 'working' | 'needs_you' | 'waiting',
        step: task.currentStep && task.currentStep.index >= 1 && task.currentStep.total >= task.currentStep.index
          ? { index: task.currentStep.index, total: task.currentStep.total, title: name(task.currentStep.title, 'Step') }
          : null,
        workers: { active: task.workers.active, total: task.workers.total },
        updated_at: task.updatedAt,
      }));
    return botsReadResultSchema.parse({
      version: 1,
      bot: row,
      working: activity?.activity === 'working' || session?.status === 'running',
      last_seen_at: lastSeen,
      pending,
      asks,
      tasks,
      workers: this.workers(source, bot, device),
      notes,
    });
  }

  async answer(captured: RemoteDeviceRecord, raw: unknown, features: readonly string[]): Promise<{ ask_id: string; status: 'answered' }> {
    const device = this.gate(features, captured, 'session.send');
    const source = this.requireLive();
    const params = botsAnswerParamsSchema.parse(raw);
    const bot = this.visibleBot(source, params.bot_id, device);
    const ask = source.store.getAsk(params.ask_id);
    if (!ask || ask.botId !== bot.id) throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'question not found');
    try {
      source.engine.answerAsk(bot.id, ask.id, params.answer);
    } catch (error) {
      throw new RemoteProtocolError('PRECONDITION_FAILED', error instanceof Error ? error.message : 'question is not open');
    }
    return { ask_id: ask.id, status: 'answered' };
  }

  // ── transcript ──────────────────────────────────────────────────────────

  /**
   * The `bot` field of a user transcript item: what a delivery into a bot's
   * conversation carried, or a bot's task at the top of a Worker's
   * conversation (its text without Gian's boilerplate). Null when the item
   * is neither, or bots are off.
   */
  decorate(sessionId: string, item: Extract<RemoteTranscriptItem, { kind: 'user' }>, rawText: string,
    device?: RemoteDeviceRecord): Extract<RemoteTranscriptItem, { kind: 'user' }> {
    const source = this.live();
    if (!source) return item;
    try {
      const bot = source.store.getBotBySession(sessionId);
      if (bot) {
        if (!item.delivery_id || !uuid(bot.id)) return item;
        const events = source.store.eventsForDelivery(bot.id, item.delivery_id);
        if (!events.length) return item;
        const workerName = this.workerNames(source, bot);
        const parts = events.map(event => this.part(event, workerName, device))
          .filter((part): part is RemoteBotPart => part !== null)
          .slice(0, BOT_PARTS_MAX);
        const fallback = parts.map(part => (part.type === 'task' ? `Task started: ${part.title}` : part.text))
          .filter(text => text.trim()).join('\n').slice(0, TEXT_CHARS);
        return { ...item, text: fallback || ' ', bot: { bot_id: bot.id, parts } };
      }
      const task = workerTaskText(rawText);
      if (!task) return item;
      const owner = source.store.assignmentsForSession(sessionId).at(-1);
      const ownerBot = owner ? source.store.getBot(owner.botId) : null;
      if (!ownerBot || !uuid(ownerBot.id)) return item;
      return { ...item, text: redactRemoteConversationText(task).slice(0, TEXT_CHARS) || ' ', bot: { bot_id: ownerBot.id } };
    } catch {
      return item;
    }
  }

  /** The bot whose conversation this is, while bots are on. */
  botForSession(sessionId: string): PaBot | null {
    const source = this.live();
    if (!source) return null;
    try {
      return source.store.getBotBySession(sessionId);
    } catch {
      return null;
    }
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private visible(bot: PaBot, device: RemoteDeviceRecord): boolean {
    if (!uuid(bot.id)) return false;
    return bot.sessionId === null || this.canOpen(bot.sessionId, device);
  }

  private visibleBot(source: RemoteBotsSource, botId: string, device: RemoteDeviceRecord): PaBot {
    const bot = source.store.getBot(botId);
    if (!bot || !this.visible(bot, device)) throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'bot not found');
    return bot;
  }

  private canOpen(sessionId: string, device: RemoteDeviceRecord): boolean {
    try {
      return this.deps.directory.canAccess(sessionId, device);
    } catch (error) {
      if (error instanceof RemoteProtocolError && (error.code === 'DEVICE_REVOKED' || error.code === 'DEVICE_NOT_PAIRED')) throw error;
      return false;
    }
  }

  private session(bot: PaBot): Session | null {
    if (!bot.sessionId) return null;
    try {
      return this.deps.sessions.getSession(bot.sessionId);
    } catch {
      return null;
    }
  }

  private activityView(source: RemoteBotsSource, bot: PaBot): PaBotActivityView | null {
    try {
      return source.activity.activity(bot.id);
    } catch {
      return null;
    }
  }

  private row(source: RemoteBotsSource, bot: PaBot, known?: PaBotActivityView | null): RemoteBot | null {
    const session = this.session(bot);
    const sessionId = session && uuid(session.id) ? session.id : null;
    const activity = known === undefined ? this.activityView(source, bot) : known;
    const view = source.engine.view(bot);
    const agent = this.agent(source, bot, session);
    let lastActivity: number | null = null;
    try {
      const conversation = sessionId ? this.deps.directory.activity(sessionId) : null;
      const event = source.store.latestEventAt(bot.id);
      lastActivity = Math.max(conversation ?? 0, event ?? 0) || null;
    } catch {
      lastActivity = null;
    }
    const state = botState(bot, sessionId !== null, view.activity, session);
    return {
      id: bot.id,
      name: name(bot.name, 'Bot'),
      icon: bot.icon,
      color: bot.color,
      agent,
      session_id: sessionId,
      state,
      counts: {
        working: activity?.counts.working ?? 0,
        needs_you: activity?.counts.needsYou ?? 0,
        watching: activity?.counts.watching ?? 0,
      },
      unread: session?.unread === 1,
      unseen_messages: view.unseenMessages,
      active_workers: view.activeWorkers,
      last_activity_at: lastActivity,
    };
  }

  private agent(source: RemoteBotsSource, bot: PaBot, session: Session | null): RemoteBot['agent'] {
    const known = source.agents?.().find(agent => agent.id === bot.agentId);
    if (known) {
      return {
        id: remoteStableUuid('agent', known.id),
        name: name(known.name ?? known.id, 'Agent'),
        proxy: name(known.pluginId ?? known.proxy ?? 'unknown', 'unknown'),
      };
    }
    if (session) {
      return {
        id: remoteStableUuid('agent', session.agent_id ?? session.executor),
        name: name(session.agent_name ?? session.executor, 'Agent'),
        proxy: name(session.executor, 'unknown'),
      };
    }
    return null;
  }

  private jobTitle(source: RemoteBotsSource, jobId: string): string | null {
    const job = source.store.getJob(jobId);
    return job ? name(job.title, 'Task') : null;
  }

  /** A Worker's title by its conversation: the bot's latest assignment for
   *  it, else the conversation's own name. */
  private workerNames(source: RemoteBotsSource, bot: PaBot): (sessionId: string) => string | undefined {
    const titles = new Map<string, string>();
    for (const assignment of source.store.listAssignments(bot.id)) titles.set(assignment.sessionId, assignment.title);
    return sessionId => titles.get(sessionId) ?? (() => {
      try {
        return this.deps.sessions.getSession(sessionId).name ?? undefined;
      } catch {
        return undefined;
      }
    })();
  }

  /** One event as a part, or null when the conversation shows nothing for it. */
  private part(event: PaEvent, workerName: (sessionId: string) => string | undefined, device?: RemoteDeviceRecord): RemoteBotPart | null {
    if (!uuid(event.id)) return null;
    if (BOT_QUIET_EVENT_KINDS.has(event.kind)) return null;
    const payload = event.payload as Record<string, unknown>;
    if (event.source === 'user' && event.kind === 'message') {
      const text = typeof payload.text === 'string' ? payload.text : '';
      return { type: 'owner', id: event.id, text: redactRemoteConversationText(text).slice(0, TEXT_CHARS) };
    }
    if (BOT_TASK_START_KINDS.has(event.kind)) {
      const title = typeof payload.title === 'string' ? payload.title : '';
      const taskId = uuid(event.jobId);
      return { type: 'task', id: event.id, title: name(title, 'Task'), ...(taskId ? { task_id: taskId } : {}) };
    }
    const tag = botEventTag(event.source, event.kind);
    const sessionId = uuid(payload.sessionId);
    const linked = sessionId && (tag === 'worker' || tag === 'approval' || tag === 'needs_you')
      && (!device || this.canOpen(sessionId, device)) ? sessionId : undefined;
    return {
      type: 'note',
      id: event.id,
      tag,
      text: line(describeBotEvent(event.source, event.kind, payload, workerName), 'Update'),
      ...(linked ? { session_id: linked } : {}),
    };
  }

  private workers(source: RemoteBotsSource, bot: PaBot, device: RemoteDeviceRecord): BotsReadResult['workers'] {
    const awaiting = new Set(source.store.workersAwaitingReply(bot.id).map(assignment => assignment.id));
    const latest = new Map<string, ReturnType<RemoteBotsSource['store']['listAssignments']>[number]>();
    for (const assignment of source.store.listAssignments(bot.id)) latest.set(assignment.sessionId, assignment);
    return [...latest.values()]
      .filter(assignment => uuid(assignment.sessionId) && this.canOpen(assignment.sessionId, device))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, BOT_WORKERS_MAX)
      .map(assignment => ({
        session_id: assignment.sessionId,
        title: name(assignment.title, 'Worker'),
        status: assignment.status,
        awaiting_reply: awaiting.has(assignment.id),
        updated_at: assignment.updatedAt,
      }));
  }
}

/** The row's status word, as desktop Messages shows it. */
export function botState(
  bot: Pick<PaBot, 'pausedAt'>,
  hasConversation: boolean,
  activity: 'idle' | 'working' | 'needs_you' | 'paused',
  session: Pick<Session, 'status' | 'unread'> | null,
): RemoteBotState {
  if (bot.pausedAt !== null || activity === 'paused') return 'paused';
  if (!hasConversation) return 'not_ready';
  if (activity === 'needs_you' || session?.status === 'pending') return 'needs_you';
  if (activity === 'working' || session?.status === 'running') return 'working';
  if (session?.status === 'error') return 'failed';
  if (session?.status === 'done' && session.unread === 1) return 'done';
  return 'idle';
}
