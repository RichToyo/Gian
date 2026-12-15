import { ChannelError } from '../pa/channel-reader.js';
import {
  channelDirectoryResultSchema,
  followedThreadsWirePageSchema,
  channelReadMethods,
  botChannelParamsSchema,
  botThreadParamsSchema,
  MAX_RELAY_PLAINTEXT_BYTES,
  REMOTE_CHANNEL_MEMBER_FEATURE,
} from '@gian/remote-protocol';
import { channelPageSchema, threadPageSchema } from '@gian/shared/bot-channel';
import type { ChannelService } from '../pa/channel-service.js';
import { displayChannelText, remoteChannelPage, remoteConversationPage } from './channel-page.js';
import type { Db } from '../storage/db.js';
import {
  getBotAllowExternalChannels,
  setBotAllowExternalChannels,
  type ExternalChannelBotInfo,
  type PaChannelEngine,
} from './external-channel.js';
import { remoteGroupPage, type GroupPageHost } from './groups/page.js';
import {
  BOT_ASK_OPTIONS_MAX, BOT_ASKS_MAX, BOT_NOTES_MAX, BOT_PARTS_MAX, BOT_PENDING_MAX, BOT_TASKS_MAX, BOT_WORKERS_MAX,
  botManagementParams, type BotManagementMethod, BOTS_MAX, RemoteProtocolError, botsAnswerParamsSchema, botsListResultSchema, botsReadParamsSchema,
  botsReadResultSchema, redactRemoteConversationText, redactRemoteText,
  type BotsListResult, type BotsReadResult, type RemoteBot, type RemoteBotPart, type RemoteBotState,
  type RemoteTranscriptItem,
} from '@gian/remote-protocol';
import type { PaBotActivityView, Session } from '@gian/shared';
import type { SessionManager } from '../session/manager.js';
import type { PaActivity } from '../pa/activity.js';
import { paDelivery, type PaEngine } from '../pa/engine.js';
import type { PaBot, PaEvent, PaStore } from '../pa/store.js';
import { BOT_MANAGEMENT_GRANTS } from './grants.js';
import { botAppearance, createOwnerBot, checkBotAgent, type BotCreationDeps } from '../pa/manage-bots.js';
import type { PaMemory } from '../pa/memory.js';
import type { PaConnectors } from '../pa/connectors.js';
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
  channel?: ChannelService;
  groups?: GroupPageHost;
  /** Live check that shared channels are enabled (defaults to true when `groups` is injected directly). */
  groupsEnabled?: () => boolean;
  management?: BotCreationDeps & {
    sessions: Pick<SessionManager, 'getSession' | 'getResourceRevision'>;
    engine: Pick<PaEngine, 'setPaused' | 'deleteBot' | 'changeBotAgent' | 'wake'>;
    memory: PaMemory;
    connectors: PaConnectors | null;
  };
  /** The Host's assistants switch. */
  enabled: () => boolean;
  store: Pick<PaStore, 'listBots' | 'getBot' | 'getBotBySession' | 'assignmentsForSession' | 'events' | 'asks'
    | 'listAssignments' | 'workersAwaitingReply' | 'getJob' | 'getAsk' | 'eventsForDelivery' | 'latestEventAt'>;
  engine: Pick<PaEngine, 'view' | 'activity' | 'answerAsk'> & Partial<PaChannelEngine>;
  activity: Pick<PaActivity, 'activity'>;
  /** Agents as the Host knows them (for the bot's Agent name and proxy). */
  agents?: () => Array<{ id: string; name?: string; proxy?: string; pluginId?: string }>;
}

interface Deps {
  db?: Db;
  sessions: Pick<SessionManager, 'getSession'>;
  directory: Pick<RemoteDirectory, 'currentDevice' | 'canAccess' | 'activity' | 'assertWorkspace'>;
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
  private readonly editing = new Set<string>();

  constructor(private readonly deps: Deps) {}

  attach(source: RemoteBotsSource): void {
    this.source = source;
    this.invalidate();
  }

  get attached(): boolean { return this.source !== null; }
  get assistantsEnabled(): boolean { return this.live() !== null; }
  get revision(): string { return `${this.deps.hostGeneration}:${this.epoch}`; }
  invalidate(): void { this.epoch += 1; }

  externalChannelBot(botId: string, device: RemoteDeviceRecord): ExternalChannelBotInfo | null {
    const source = this.live();
    if (!source) return null;
    const bot = source.store.getBot(botId);
    if (!bot || bot.deletedAt !== null || !this.visible(bot, device)) return null;
    return {
      id: bot.id,
      pausedAt: bot.pausedAt,
      deletedAt: bot.deletedAt,
      allowExternalChannels: this.allowExternalChannels(bot.id),
    };
  }

  private allowExternalChannels(botId: string): boolean {
    return this.deps.db ? getBotAllowExternalChannels(this.deps.db, botId) : false;
  }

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

  private gate(features: readonly string[], device: RemoteDeviceRecord, grant: RemoteDeviceRecord['grants'][number]): RemoteDeviceRecord {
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
    const includeExternalChannels = features.includes(REMOTE_CHANNEL_MEMBER_FEATURE);
    const bots = source.store.listBots()
      .filter(bot => this.visible(bot, device))
      .map(bot => this.row(source, bot, undefined, includeExternalChannels))
      .filter((row): row is RemoteBot => row !== null)
      .sort((a, b) => (b.last_activity_at ?? 0) - (a.last_activity_at ?? 0) || a.name.localeCompare(b.name))
      .slice(0, BOTS_MAX);
    return botsListResultSchema.parse({ version: 1, enabled: true, revision, bots });
  }

  private hasGroups(source: RemoteBotsSource): boolean {
    if (!source.groups) return false;
    try {
      return source.groupsEnabled ? source.groupsEnabled() : true;
    } catch {
      return false;
    }
  }

  get channelAvailable(): boolean {
    const source = this.live();
    return source?.channel?.anyAvailable() === true || (source !== null && this.hasGroups(source));
  }

  channel(captured:RemoteDeviceRecord, method:'bots.channel'|'bots.thread', raw:unknown, features:readonly string[]) {
    const device = this.gate(features,captured,'session.read');
    if (!features.includes('wire.bot_channel_v1')) throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED','Channel unavailable');
    const source = this.requireLive();
    const query = (method==='bots.thread' ? botThreadParamsSchema : botChannelParamsSchema).parse(raw);
    const bot = this.visibleBot(source,query.bot_id,device);
    const service = source.channel;
    if (!bot.sessionId || !service?.available(bot.id)) throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED','Channel unavailable');
    const epoch = service.epoch(bot.id);
    const root = 'root_id' in query ? String(query.root_id) : null;
    let limit = query.limit ?? 50;
    while (limit >= 1) {
      const local = (() => {
        try { return service.page(epoch,'owner-local',root?'thread':'channel',root,{cursor:query.cursor,around:query.around,limit},false); }
        catch (error) {
          if (error instanceof ChannelError) throw new RemoteProtocolError(
            error.status===404?'RESOURCE_NOT_FOUND':error.status===409?'PRECONDITION_FAILED':'INVALID_FRAME',error.message);
          throw error;
        }
      })();
      const page = remoteChannelPage(bot.id,root ? threadPageSchema.parse(local) : channelPageSchema.parse(local),
        id=>this.canOpen(id,device));
      if (Buffer.byteLength(JSON.stringify(page)) < MAX_RELAY_PLAINTEXT_BYTES-8192) return page;
      limit = Math.floor(limit/2);
    }
    throw new RemoteProtocolError('INVALID_FRAME','Channel entry exceeds frame size');
  }

  followedRevision(device: RemoteDeviceRecord) {
    const source = this.live();
    if (!source?.channel || !device.grants.includes('session.read')) return;
    const visible = source.store.listBots().filter(b=>this.visible(b,device)).map(b=>b.id);
    return source.channel.followed.revision('device:'+device.id,new Set(visible));
  }

  conversationStamp(botId: string, device: RemoteDeviceRecord) {
    const source = this.live();
    const bot = source?.store.getBot(botId);
    if (!bot || !source?.channel?.available(botId) || !device.grants.includes('session.read') || !this.visible(bot,device)) return;
    return source.channel.dmStamp(botId);
  }

  conversation(captured: RemoteDeviceRecord, method: keyof typeof channelReadMethods, raw: unknown, features: readonly string[]) {
    const device = this.gate(features,captured,'session.read');
    const source = this.requireLive();
    const service = source.channel;
    const groupsReady = this.hasGroups(source);
    if (!features.includes('wire.channels_v1') || (!service?.anyAvailable() && !groupsReady))
      throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED','Conversation reads unavailable');
    if (method === 'channels.list') {
      if (!service?.anyAvailable()) throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED','Conversation reads unavailable');
      const q = channelReadMethods[method].params.parse(raw);
      const ids = new Set(source.store.listBots().filter(b => this.visible(b,device)).map(b => b.id));
      if ('view' in q) {
        const actor = (a: {kind:'owner'|'bot'|'human';id:string;name:string}) => ({kind:a.kind==='bot'?'bot':'owner',id:remoteStableUuid('actor',a.id),name:name(a.name,'Bot')});
        for (let limit=q.limit ?? 50; limit>=1; limit=Math.floor(limit/2)) {
          let page;
          try { page = service.followed.page('device:'+device.id,limit,q.cursor,ids); }
          catch (error) {
            if (error instanceof ChannelError) throw new RemoteProtocolError(error.status===409?'PRECONDITION_FAILED':'INVALID_FRAME','Followed cursor unavailable');
            throw error;
          }
          const wire = followedThreadsWirePageSchema.parse({version:1,view:'followed_threads',revision:page.revision,
            unread_thread_count:page.unreadThreadCount,next_cursor:page.nextCursor,items:page.items.map(row=>{
              const root=row.root, s=root.summary, last=s.latestReply;
              return {channel_id:row.channelId,epoch:row.epoch,channel_kind:row.channelKind,channel_title:name(row.channelTitle,'Bot'),
                root:{id:root.id,seq:root.seq,created_at:root.createdAt,author:actor(root.author),excerpt:displayChannelText(root.text,512)},
                reply_count:s.replyCount,unread_reply_count:s.unreadReplyCount,last_activity_at:row.lastActivityAt,followed_reason:row.followedReason,
                latest_reply:last && {id:last.id,at:last.at,author:actor(last.author),excerpt:displayChannelText(last.excerpt,512)} };
            })});
          if (Buffer.byteLength(JSON.stringify(wire)) < MAX_RELAY_PLAINTEXT_BYTES-8192) return wire;
        }
        throw new RemoteProtocolError('INVALID_FRAME','Followed entry exceeds frame size');
      }
      const result = service.listConversations(q.cursor,q.limit,ids);
      return channelDirectoryResultSchema.parse({ version: 1, next_cursor: result.nextCursor,
        items: result.items.map(r => ({ channel_id: r.channelId, epoch: r.epoch, revision: r.revision,
          title: name(r.title,'Bot'), kind: r.kind, members: r.members.map(a => ({ kind: a.kind, id: remoteStableUuid('actor',a.id), name: name(a.name,'Bot') })),
          unread: r.unread, needs_you: r.needsYou })) });
    }
    const q = channelReadMethods[method].params.parse(raw);
    let dm: ReturnType<ChannelService['dm']> | null = null;
    if (service) {
      try {
        dm = service.dm(q.channel_id);
      } catch (error) {
        if (!(error instanceof ChannelError && error.status === 404)) {
          if (error instanceof ChannelError) throw new RemoteProtocolError(error.status === 409 ? 'PRECONDITION_FAILED' : 'INVALID_FRAME', 'Conversation page unavailable');
          throw error;
        }
      }
    }
    if (!dm) {
      if (groupsReady && source.groups) {
        return remoteGroupPage(
          source.groups,
          () => {
            const current = this.deps.directory.currentDevice(device);
            return { id: current.id, readGrant: current.grants.includes('session.read') };
          },
          features,
          method,
          raw,
        );
      }
      throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'Conversation page unavailable');
    }
    try {
      this.visibleBot(source,dm.botId,device);
      if (!service!.available(dm.botId)) throw new ChannelError(404,'Conversation unavailable');
      for (let limit=q.limit ?? 50; limit>=1; limit=Math.floor(limit/2)) {
        const wire = remoteConversationPage(service!.conversationPage(dm.channelId, 'root_id' in q ? String(q.root_id) : null,
          { around:q.around, cursor:q.cursor, limit }, false));
        if (Buffer.byteLength(JSON.stringify(wire)) < MAX_RELAY_PLAINTEXT_BYTES-8192) return wire;
      }
      throw new RemoteProtocolError('INVALID_FRAME','Conversation entry exceeds frame size');
    } catch (error) {
      if (error instanceof ChannelError) throw new RemoteProtocolError(error.status === 404 ? 'RESOURCE_NOT_FOUND' :
        error.status === 409 ? 'PRECONDITION_FAILED' : 'INVALID_FRAME','Conversation page unavailable');
      throw error;
    }
  }

  read(captured: RemoteDeviceRecord, raw: unknown, features: readonly string[]): BotsReadResult {
    const device = this.gate(features, captured, 'session.read');
    const source = this.requireLive();
    const { bot_id: botId } = botsReadParamsSchema.parse(raw);
    const bot = this.visibleBot(source, botId, device);
    const activity = this.activityView(source, bot);
    const row = this.row(source, bot, activity, features.includes(REMOTE_CHANNEL_MEMBER_FEATURE));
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

  authorizeReceipt(device: RemoteDeviceRecord, method: BotManagementMethod, features: readonly string[], botId: string) {
    if (!features.includes('wire.bot_management_v1')) throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'bot management unavailable');
    const current = this.gate(features, device, BOT_MANAGEMENT_GRANTS[method]);
    const source = this.requireLive();
    if (method === 'bots.delete' && !source.store.getBot(botId)) return;
    this.visibleBot(source, botId, current);
  }

  async manage(device: RemoteDeviceRecord, method: BotManagementMethod, raw: unknown, features: readonly string[],
    updateSession: (params: Record<string, unknown>) => Promise<unknown>) {
    if (!features.includes('wire.bot_management_v1')) throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'bot management unavailable');
    const authorize = () => this.gate(features, device, BOT_MANAGEMENT_GRANTS[method]);
    authorize();
    const source = this.requireLive();
    const deps = source.management;
    if (!deps) throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'bot management unavailable');
    const agent = (id: string) => {
      const match = deps.listAgents().find(a => remoteStableUuid('agent', a.id) === id);
      if (!match) throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'Agent unavailable');
      return match.id;
    };
    if (method === 'bots.create') {
      const p = botManagementParams[method].parse(raw);
      if (p.allow_external_channels === true) {
        throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'new bots default to external channels disabled; opt in existing bots explicitly');
      }
      const recheck = () => {
        authorize();
        this.requireLive();
        if (p.workspace_id) this.deps.directory.assertWorkspace(p.workspace_id);
      };
      const look = botAppearance(p);
      if ('error' in look) throw new RemoteProtocolError('INVALID_FRAME', look.error);
      const { bot } = await createOwnerBot(deps, { ...look, name: p.name, instructions: p.instructions ?? '',
        agentId: agent(p.agent_id), modelId: p.model_id ?? null, effort: p.effort ?? null,
        workspaceId: p.workspace_id ?? null }, recheck);
      return { bot_id: bot.id, conversation_ready: bot.sessionId !== null };
    }
    const { bot_id } = botManagementParams[method].parse(raw);
    const visible = () => this.visibleBot(this.requireLive(), bot_id, authorize());
    const bot = visible();
    if ((method === 'bots.update' || method === 'bots.delete') && (this.editing.has(bot_id) || deps.conversations?.creating(bot_id)))
      throw new RemoteProtocolError('PRECONDITION_FAILED', 'another bot change is in progress');
    switch (method) {
      case 'bots.work': {
        const { offset = 0, work_id } = botManagementParams[method].parse(raw);
        const jobs = work_id ? [deps.store.getJob(work_id)].filter(job => job?.botId === bot_id) : deps.store.listJobs(bot_id);
        if (work_id && !jobs.length) throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'work item unavailable');
        const items = jobs.slice(offset, offset + 16).flatMap(job => job ? [{
          id: job.id, title: name(job.title, 'Task'), goal: redactRemoteConversationText(job.goal).slice(0, 2048),
          status: job.status, updated_at: job.updatedAt, outcome: job.outcome ? name(job.outcome, 'Done') : null,
          workers: [...new Set(deps.store.listAssignments(bot_id, job.id).map(a => a.sessionId))]
            .filter(id => uuid(id) && this.canOpen(id, device)).slice(0, BOT_WORKERS_MAX),
        }] : []);
        return { items, next_offset: offset + items.length < jobs.length ? offset + items.length : null };
      }
      case 'bots.settings': {
        let workspace = bot.workspaceId;
        if (workspace) {
          try { this.deps.directory.assertWorkspace(workspace); } catch { workspace = null; }
        }
        return { name: bot.name, instructions: bot.instructions, agent_id: remoteStableUuid('agent', bot.agentId),
          model_id: bot.modelId, effort: bot.effort, workspace_id: workspace, icon: bot.icon, color: bot.color,
          ...(features.includes(REMOTE_CHANNEL_MEMBER_FEATURE)
            ? { allow_external_channels: this.allowExternalChannels(bot.id) } : {}) };
      }
      case 'bots.update': {
        const parsedUpdate = botManagementParams[method].parse(raw);
        if (parsedUpdate.allow_external_channels === true && !features.includes(REMOTE_CHANNEL_MEMBER_FEATURE)) {
          throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'remote channel member capability required to enable external channels');
        }
        this.editing.add(bot_id);
        try {
          const result = await this.updateBot(deps, parsedUpdate, visible, agent, updateSession);
          if (parsedUpdate.allow_external_channels !== undefined && this.deps.db) {
            setBotAllowExternalChannels(this.deps.db, bot_id, parsedUpdate.allow_external_channels);
          }
          return result;
        } finally {
          this.editing.delete(bot_id);
        }
      }
      case 'bots.pause': deps.engine.setPaused(bot_id, botManagementParams[method].parse(raw).paused); break;
      case 'bots.delete': deps.engine.deleteBot(bot_id); break;
      case 'bots.memory.list': {
        const { offset = 0 } = botManagementParams[method].parse(raw);
        deps.memory.ensure(bot_id, bot.name);
        const files = deps.memory.list(bot_id);
        return { files: files.slice(offset, offset + 64).map(f => f.path),
          next_offset: offset + 64 < files.length ? offset + 64 : null };
      }
      case 'bots.memory.read': {
        const { file, offset = 0 } = botManagementParams[method].parse(raw);
        const text = deps.memory.read(bot_id, file).content;
        const end = offset + 16000;
        return { content: text.slice(offset, end), next_offset: end < text.length ? end : null };
      }
      case 'bots.memory.write': {
        const p = botManagementParams[method].parse(raw);
        deps.memory.write(bot_id, bot.name, p.file, p.content);
        break;
      }
      case 'bots.connectors.list': {
        const { offset = 0 } = botManagementParams[method].parse(raw);
        const bindings = deps.connectors?.list(bot_id) ?? [];
        return { bindings: bindings.slice(offset, offset + 64).map(({ id, name, wake }) => ({ id, name, wake })),
          next_offset: offset + 64 < bindings.length ? offset + 64 : null };
      }
      case 'bots.connectors.create': {
        const p = botManagementParams[method].parse(raw);
        if (!deps.connectors) throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'connectors unavailable');
        return { binding_id: deps.connectors.register(bot_id, p.name, p.wake, p.credential_digest).id };
      }
      case 'bots.connectors.revoke':
        if (!deps.connectors?.revoke(bot_id, botManagementParams[method].parse(raw).binding_id))
          throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'connector unavailable');
        break;
    }
    return { bot_id };
  }

  private async updateBot(deps: NonNullable<RemoteBotsSource['management']>,
    p: ReturnType<(typeof botManagementParams)['bots.update']['parse']>, visible: () => PaBot,
    agent: (id: string) => string, updateSession: (params: Record<string, unknown>) => Promise<unknown>) {
    const { bot_id } = p;
    const agentId = p.agent_id ? agent(p.agent_id) : undefined;
    if (agentId) await checkBotAgent(deps, agentId);
    const current = visible();
    if (p.conversation && (p.conversation.id !== current.sessionId ||
      p.conversation.revision !== deps.sessions.getResourceRevision(p.conversation.id)))
      throw new RemoteProtocolError('PRECONDITION_FAILED', 'bot conversation changed');
    const look = botAppearance(p);
    if ('error' in look) throw new RemoteProtocolError('INVALID_FRAME', look.error);
    if (p.workspace_id) this.deps.directory.assertWorkspace(p.workspace_id);
    const changes = { ...look, ...(p.workspace_id && { workspaceId: p.workspace_id }), ...(p.name !== undefined && { name: p.name }), ...(p.instructions !== undefined && { instructions: p.instructions }),
      ...(agentId && { agentId }), ...(p.model_id !== undefined && { modelId: p.model_id }), ...(p.effort !== undefined && { effort: p.effort }) };
    if (agentId && agentId !== current.agentId) {
      deps.engine.changeBotAgent(bot_id, { modelId: null, effort: null, ...changes });
      // The settings are committed. A provider startup failure is
      // recorded on the bot, just as it is for desktop creation.
      try { await deps.conversations?.ensure(bot_id); }
      catch { return { bot_id, conversation_ready: false }; }
    } else {
      if (current.sessionId && (p.name || p.model_id !== undefined || p.effort !== undefined)) {
        const config = { ...(p.model_id !== undefined && { model: p.model_id }),
          ...(p.effort !== undefined && { thinking_effort: p.effort }) };
        await updateSession({ session_id: current.sessionId, expected_session_revision: deps.sessions.getResourceRevision(current.sessionId),
          ...(p.name && { name: p.name }), ...(Object.keys(config).length && { config }) });
        if (deps.store.getBot(bot_id)?.sessionId !== current.sessionId) throw new RemoteProtocolError('PRECONDITION_FAILED', 'bot conversation changed');
        const session = deps.sessions.getSession(current.sessionId);
        changes.modelId = session.model;
        changes.effort = session.thinking_effort;
      }
      if (p.workspace_id) this.deps.directory.assertWorkspace(p.workspace_id);
      deps.store.configureBot(bot_id, changes);
      if (p.workspace_id) deps.engine.wake();
    }
    return { bot_id, conversation_ready: deps.store.requireBot(bot_id).sessionId !== null };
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
    if (bot.sessionId) return this.canOpen(bot.sessionId, device);
    const workspace = bot.workspaceId ?? bot.homeWorkspaceId;
    if (workspace) {
      try { this.deps.directory.assertWorkspace(workspace); }
      catch { return false; }
    }
    return true;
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

  private row(source: RemoteBotsSource, bot: PaBot, known?: PaBotActivityView | null, includeExternalChannels = false): RemoteBot | null {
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
      ...(includeExternalChannels ? { allow_external_channels: this.allowExternalChannels(bot.id) } : {}),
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
