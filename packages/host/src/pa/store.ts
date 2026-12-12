import { ChannelMigration } from './channel-migration.js';
import { conversationOriginSchema } from '@gian/shared';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_BOT_ICON, defaultBotColor, type BotColor, type BotIcon } from '@gian/shared';
import { ChannelProjection } from './channel-projection.js';
import { connectorThreadSourceKeyFromPayload, findChannelRootBySourceKey } from './dm-dispatch.js';
import type { Db } from '../storage/db.js';

/** A bot owns one conversation with the owner, the Worker conversations it
 *  starts, its events, follow-ups, connectors and Needs-you items
 *  (docs/bots-design.md). Jobs are work items inside the bot. */
export type PaJobStatus = 'open' | 'working' | 'waiting' | 'needs_user' | 'done' | 'cancelled';
/** `bot`: something the bot itself did (an approval it gave, a question it
 *  asked); recorded in its conversation, never a wake. */
export type PaSource = 'worker' | 'timer' | 'connector' | 'user' | 'bot';
export type PaEventState = 'pending' | 'claimed' | 'dispatched' | 'handled' | 'suppressed' | 'failed';
export type PaAssignmentResult = 'completed' | 'failed' | 'stopped' | 'unknown';
export type PaAskStatus = 'open' | 'answered' | 'closed';
type Payload = Record<string, unknown>;
export interface PaBot {
  id: string;
  name: string;
  instructions: string;
  agentId: string;
  modelId: string | null;
  effort: string | null;
  createdAt: number;
  /** The bot's one conversation with the owner. Null until the Host could
   *  create it (it needs the bot's workspace and a ready Agent). */
  sessionId: string | null;
  workspaceId: string | null;
  /** The Task holding the bot's conversation and its Workers. */
  taskId: string | null;
  /** Why the conversation could not be created yet, if it could not. */
  conversationError: string | null;
  /** The bot's own home folder workspace, used while it has no project
   *  workspace (`workspaceId`). */
  homeWorkspaceId: string | null;
  /** Why a fresh native session is due for its conversation, if one is. */
  rotateReason: string | null;
  rotateFromNative: string | null;
  /** Paused: accepts messages and results, takes no turn. */
  pausedAt: number | null;
  deletedAt: number | null;
  /** The bot's nightly memory review Automation. */
  reviewScheduleId: string | null;
  /** The native session of its conversation Gian last saw, and since when. */
  nativeSessionSeen: string | null;
  nativeStartedAt: number | null;
  /** The task the bot worked on last. */
  currentJobId: string | null;
  /** Last conversation turn whose plan and memory changes are recorded. */
  scannedTurn: number | null;
  /** The owner's pick for its tile (`@gian/shared` bot-appearance sets). */
  icon: BotIcon;
  color: BotColor;
  /** Whether this bot is opted into joining channels on the owner's other Gians (migration 118, default false). */
  allowExternalChannels: boolean;
}
export interface PaJob {
  id: string;
  botId: string;
  title: string;
  goal: string;
  /** Pre-0.7 job chat, kept as read-only history. Null for work items. */
  sessionId: string | null;
  status: PaJobStatus;
  createdAt: number;
  updatedAt: number;
  /** owner | automation | connector | bot (see PaTaskStarter). */
  startedBy: string;
  /** The event or Automation that started it. */
  triggerRef: string | null;
  finishedAt: number | null;
  /** succeeded | failed, once done. */
  outcome: string | null;
  /** The bot Agent's latest native plan for it (JSON of PaTaskPlan). */
  planJson: string | null;
}
export interface PaAssignment {
  id: string;
  botId: string;
  /** Work item the Worker belongs to, if the bot grouped it into one. */
  jobId: string | null;
  sessionId: string;
  deliveryId: string;
  title: string;
  agentId: string | null;
  modelId: string | null;
  effort: string | null;
  reason: string | null;
  status: 'active' | PaAssignmentResult;
  createdAt: number;
  updatedAt: number;
  /** Plan step (0-based) the bot placed the Worker under, if any. */
  stepIndex: number | null;
  /** The checkout at the start of the delivery (JSON), if measured. */
  baselineJson: string | null;
}
export interface PaEvent {
  id: string;
  botId: string;
  jobId: string | null;
  source: PaSource;
  kind: string;
  key: string;
  payload: Payload;
  wake: boolean;
  state: PaEventState;
  deliveryId: string | null;
  error: string | null;
  createdAt: number;
  /** Tool idempotency key of the delivery attempt that claimed it. */
  attemptKey: string | null;
  /** Delivery attempts that failed before reaching the Provider. */
  attempts: number;
  /** When the bot's conversation received it. */
  seenAt: number | null;
}
export interface PaTimer {
  id: string;
  botId: string;
  jobId: string | null;
  key: string;
  dueAt: number;
  note: string;
  assignmentId: string | null;
  /** The one-shot Automation carrying the follow-up; null for a pre-0.7
   *  timer that the assistant engine still fires itself. */
  scheduleId: string | null;
  status: 'scheduled' | 'fired' | 'cancelled';
  createdAt: number;
}
export interface PaAsk {
  id: string;
  botId: string;
  jobId: string | null;
  key: string;
  question: string;
  options: string[];
  /** The Worker request the question is about, if any. */
  sessionId: string | null;
  interactionId: string | null;
  status: PaAskStatus;
  answer: string | null;
  createdAt: number;
  answeredAt: number | null;
}
export type PaChannelRoute = { epoch: string; scope: 'channel'; rootId: null }
  | { epoch: string; scope: 'background'; rootId: null }
  | { epoch: string; scope: 'thread'; rootId: string };

export interface PaEventInput {
  route?: PaChannelRoute;
  alsoSendToChannel?: boolean;
  botId: string;
  jobId?: string | null;
  source: PaSource;
  kind: string;
  key: string;
  payload: Payload;
  wake: boolean;
}
export interface PaTimerInput {
  botId: string;
  jobId?: string | null;
  key: string;
  dueAt: number;
  note: string;
  assignmentId?: string | null;
  scheduleId?: string | null;
}

const botsBase =
  'SELECT id,name,instructions,agent_id AS agentId,model_id AS modelId,effort,created_at AS createdAt,session_id AS sessionId,workspace_id AS workspaceId,task_id AS taskId,conversation_error AS conversationError,home_workspace_id AS homeWorkspaceId,rotate_reason AS rotateReason,rotate_from_native AS rotateFromNative,paused_at AS pausedAt,deleted_at AS deletedAt,review_schedule_id AS reviewScheduleId,native_session_seen AS nativeSessionSeen,native_started_at AS nativeStartedAt,current_job_id AS currentJobId,scanned_turn AS scannedTurn,COALESCE(icon,\'bot\') AS icon,COALESCE(color,\'plum\') AS color';
const botsWithExternal = botsBase + ',COALESCE(allow_external_channels,0) AS allowExternalChannels FROM pa_bots';
const botsLegacy = botsBase + ',0 AS allowExternalChannels FROM pa_bots';
type RawBot = Omit<PaBot, 'allowExternalChannels'> & { allowExternalChannels: number };
const parseBot = (r: RawBot): PaBot => ({ ...r, allowExternalChannels: Boolean(r.allowExternalChannels) });
const jobs =
  "SELECT id,bot_id AS botId,title,goal,session_id AS sessionId,status,created_at AS createdAt,updated_at AS updatedAt,COALESCE(started_by,'owner') AS startedBy,trigger_ref AS triggerRef,finished_at AS finishedAt,outcome,plan_json AS planJson FROM pa_jobs";
const assignments =
  'SELECT id,bot_id AS botId,job_id AS jobId,session_id AS sessionId,delivery_id AS deliveryId,title,agent_id AS agentId,model_id AS modelId,effort,reason,status,created_at AS createdAt,updated_at AS updatedAt,step_index AS stepIndex,baseline_json AS baselineJson FROM pa_assignments';
const events =
  'SELECT id,bot_id AS botId,job_id AS jobId,source,kind,event_key AS key,payload,wake,state,delivery_id AS deliveryId,error,created_at AS createdAt,attempt_key AS attemptKey,attempts,seen_at AS seenAt FROM pa_events';
const timers =
  'SELECT id,bot_id AS botId,job_id AS jobId,timer_key AS key,due_at AS dueAt,note,assignment_id AS assignmentId,schedule_id AS scheduleId,status,created_at AS createdAt FROM pa_timers';
const asks =
  'SELECT id,bot_id AS botId,job_id AS jobId,ask_key AS key,question,options,session_id AS sessionId,interaction_id AS interactionId,status,answer,created_at AS createdAt,answered_at AS answeredAt FROM pa_asks';
type RawEvent = Omit<PaEvent, 'wake' | 'payload'> & { wake: number; payload: string };
type RawAsk = Omit<PaAsk, 'options'> & { options: string };
const parseEvent = (r: RawEvent): PaEvent => ({
  ...r,
  wake: !!r.wake,
  payload: JSON.parse(r.payload) as Payload,
});
const parseAsk = (r: RawAsk): PaAsk => ({ ...r, options: JSON.parse(r.options) as string[] });
export const closedJob = (status: PaJobStatus): boolean => status === 'done' || status === 'cancelled';
const required = (s: string, name: string): string => {
  if (!s?.trim()) throw new Error('PA ' + name + ' is required');
  return s;
};
class BatchLost extends Error {}

export class PaStore {
  private listeners = new Set<(botId: string) => void>();
  private eventListeners = new Set<(event: PaEvent) => void>();
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
    private readonly channelEnabled: () => boolean = () => false,
  ) {}

  /** Change hint for live clients. Called inside the writing transaction:
   *  a listener must only schedule work (a rolled-back write merely causes
   *  one extra refetch). */
  onChange(listener: (botId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** Every newly recorded event (inside the writing transaction; schedule
   *  work and re-read it). */
  onEvent(listener: (event: PaEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }
  touch(botId: string | null | undefined): void {
    if (!botId) return;
    for (const listener of this.listeners) listener(botId);
  }

  // ── bots ──────────────────────────────────────────────────────────────────

  createBot(input: {
    name: string;
    instructions?: string;
    agentId: string;
    modelId?: string | null;
    effort?: string | null;
    workspaceId?: string | null;
    icon?: BotIcon | null;
    color?: BotColor | null;
  }): PaBot {
    const id = randomUUID();
    this.db
      .prepare(
        'INSERT INTO pa_bots (id,name,instructions,agent_id,model_id,effort,created_at,workspace_id,icon,color) VALUES (?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        id,
        required(input.name, 'bot name'),
        input.instructions ?? '',
        required(input.agentId, 'agent'),
        input.modelId ?? null,
        input.effort ?? null,
        this.now(),
        input.workspaceId ?? null,
        input.icon ?? DEFAULT_BOT_ICON,
        input.color ?? defaultBotColor(id),
      );
    this.touch(id);
    return this.getBot(id)!;
  }
  private hasAllowExternalChannels = false;

  private hasAllowExternalChannelsColumn(): boolean {
    if (this.hasAllowExternalChannels) return true;
    const cols = this.db.prepare<[], { name: string }>('PRAGMA table_info(pa_bots)').all();
    if (cols.some((c) => c.name === 'allow_external_channels')) {
      this.hasAllowExternalChannels = true;
      return true;
    }
    return false;
  }

  private botsQuery(): string {
    return this.hasAllowExternalChannelsColumn() ? botsWithExternal : botsLegacy;
  }

  /** A live bot; a deleted one no longer exists (see `getBotRecord`). */
  getBot(id: string): PaBot | null {
    const row = this.db.prepare<[string], RawBot>(this.botsQuery() + ' WHERE id=? AND deleted_at IS NULL').get(id);
    return row ? parseBot(row) : null;
  }
  /** Also a deleted bot, for its history. */
  getBotRecord(id: string): PaBot | null {
    const row = this.db.prepare<[string], RawBot>(this.botsQuery() + ' WHERE id=?').get(id);
    return row ? parseBot(row) : null;
  }
  requireBot(id: string): PaBot {
    const bot = this.getBot(id);
    if (!bot) throw new Error('Unknown bot: ' + id);
    return bot;
  }
  listBots(): PaBot[] {
    return this.db.prepare<[], RawBot>(this.botsQuery() + ' WHERE deleted_at IS NULL ORDER BY created_at,rowid').all().map(parseBot);
  }
  /** The live bot whose one conversation this is. */
  getBotBySession(sessionId: string): PaBot | null {
    const row = this.db.prepare<[string], RawBot>(this.botsQuery() + ' WHERE session_id=? AND deleted_at IS NULL').get(sessionId);
    return row ? parseBot(row) : null;
  }
  /** The live bot of a conversation, also while its id is only reserved
   *  (the conversation is being created). */
  getBotByConversation(sessionId: string): PaBot | null {
    const direct = this.getBotBySession(sessionId);
    if (direct) return direct;
    const row = this.db
      .prepare<[string], RawBot>(
        this.botsQuery() +
          " b WHERE b.deleted_at IS NULL AND EXISTS (SELECT 1 FROM pa_create_requests r WHERE r.request_key='bot:'||b.id AND r.session_id=?)",
      )
      .get(sessionId);
    return row ? parseBot(row) : null;
  }
  setBotPaused(id: string, paused: boolean): PaBot {
    this.requireBot(id);
    this.db.prepare('UPDATE pa_bots SET paused_at=? WHERE id=?').run(paused ? this.now() : null, id);
    this.touch(id);
    return this.requireBot(id);
  }
  setBotAllowExternalChannels(id: string, allow: boolean): PaBot {
    this.requireBot(id);
    if (!this.hasAllowExternalChannelsColumn()) {
      throw new Error('External channel opt-in is unavailable before migration 118');
    }
    this.db.prepare('UPDATE pa_bots SET allow_external_channels=? WHERE id=?').run(allow ? 1 : 0, id);
    this.touch(id);
    return this.requireBot(id);
  }
  /** The bot stops existing. Its conversation, Task and Workers stay as
   *  ordinary history and its records stay for audit; what would still act
   *  for it is switched off here. Returns its follow-up Automations, which
   *  the caller archives. */
  deleteBot(id: string): { followupScheduleIds: string[] } {
    return this.db.transaction(() => {
      this.requireBot(id);
      const now = this.now();
      this.db.prepare('UPDATE pa_bots SET deleted_at=? WHERE id=?').run(now, id);
      this.db.prepare(`INSERT INTO pa_connector_audit(binding_id,bot_id,operation,actor,at)
        SELECT id,bot_id,'revoke','owner',? FROM pa_connectors WHERE bot_id=? AND revoked_at IS NULL`).run(now, id);
      this.db.prepare('UPDATE pa_connectors SET revoked_at=? WHERE bot_id=? AND revoked_at IS NULL').run(now, id);
      this.db
        .prepare("UPDATE pa_events SET state='suppressed' WHERE bot_id=? AND state IN ('pending','claimed')")
        .run(id);
      this.db.prepare("UPDATE pa_asks SET status='closed' WHERE bot_id=? AND status='open'").run(id);
      const followupScheduleIds = this.db
        .prepare<[string], string>(
          "SELECT schedule_id FROM pa_timers WHERE bot_id=? AND status='scheduled' AND schedule_id IS NOT NULL",
        )
        .pluck()
        .all(id);
      this.db.prepare("UPDATE pa_timers SET status='cancelled' WHERE bot_id=? AND status='scheduled'").run(id);
      const review = this.db.prepare<[string], string | null>('SELECT review_schedule_id FROM pa_bots WHERE id=?').pluck().get(id);
      if (review) followupScheduleIds.push(review);
      this.touch(id);
      return { followupScheduleIds };
    })();
  }
  /** The owner's icon and colour for the bot's tile. */
  setBotAppearance(id: string, change: { icon?: BotIcon; color?: BotColor }): PaBot | null {
    if (change.icon) this.db.prepare('UPDATE pa_bots SET icon=? WHERE id=?').run(change.icon, id);
    if (change.color) this.db.prepare('UPDATE pa_bots SET color=? WHERE id=?').run(change.color, id);
    this.touch(id);
    return this.getBot(id);
  }
  configureBot(id: string, changes: Partial<Pick<PaBot, 'name' | 'instructions' | 'agentId' | 'modelId' | 'effort' | 'icon' | 'color' | 'workspaceId'>>) {
    const bot = { ...this.requireBot(id), ...changes };
    this.db.prepare('UPDATE pa_bots SET name=?, instructions=?, agent_id=?, model_id=?, effort=?, icon=?, color=?, workspace_id=? WHERE id=?')
      .run(bot.name, bot.instructions, bot.agentId, bot.modelId, bot.effort, bot.icon, bot.color, bot.workspaceId, id);
    this.touch(id);
  }
  updateBotInstructions(id: string, instructions: string): PaBot | null {
    this.db.prepare('UPDATE pa_bots SET instructions=? WHERE id=?').run(instructions, id);
    this.touch(id);
    return this.getBot(id);
  }
  /** The bot's project workspace. Its conversation follows on its next
   *  native session (the engine moves it once the bot is idle). */
  setBotWorkspace(id: string, workspaceId: string): PaBot {
    this.requireBot(id);
    this.db.prepare('UPDATE pa_bots SET workspace_id=? WHERE id=?').run(workspaceId, id);
    this.touch(id);
    return this.requireBot(id);
  }
  setBotHome(id: string, workspaceId: string): void {
    this.db.prepare('UPDATE pa_bots SET home_workspace_id=? WHERE id=?').run(workspaceId, id);
    this.touch(id);
  }
  /** Where the bot's conversation should run: its project, else its home. */
  conversationWorkspace(bot: PaBot): string | null {
    return bot.workspaceId ?? bot.homeWorkspaceId;
  }
  requestRotation(id: string, reason: string, fromNative: string | null): void {
    this.db
      .prepare('UPDATE pa_bots SET rotate_reason=?,rotate_from_native=? WHERE id=? AND rotate_reason IS NULL')
      .run(reason, fromNative, id);
    this.touch(id);
  }
  clearRotation(id: string): void {
    this.db.prepare('UPDATE pa_bots SET rotate_reason=NULL,rotate_from_native=NULL WHERE id=?').run(id);
    this.touch(id);
  }
  setNativeSeen(id: string, nativeSessionId: string | null, at = this.now()): void {
    this.db.prepare('UPDATE pa_bots SET native_session_seen=?,native_started_at=? WHERE id=?').run(nativeSessionId, at, id);
  }
  /** Bots whose conversation has turns Gian has not read yet. */
  botsWithUnscannedTurns(): PaBot[] {
    return this.db
      .prepare<[], RawBot>(
        this.botsQuery() +
          " b WHERE b.session_id IS NOT NULL AND b.deleted_at IS NULL AND EXISTS (SELECT 1 FROM turns t WHERE t.session_id=b.session_id AND t.turn_number > COALESCE(b.scanned_turn,-1))",
      )
      .all()
      .map(parseBot);
  }
  /** Bots whose conversation was deleted from under them. */
  botsWithMissingConversation(): PaBot[] {
    return this.db
      .prepare<[], RawBot>(
        this.botsQuery() +
          ' b WHERE b.session_id IS NOT NULL AND b.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id=b.session_id)',
      )
      .all()
      .map(parseBot);
  }
  /** Forget a deleted conversation so a new one is created. Follow-ups that
   *  were Automations on it fire as Gian timers instead; returns the
   *  Automations (follow-ups and the nightly review) to archive. */
  forgetConversation(id: string): { scheduleIds: string[] } {
    return this.db.transaction(() => {
      const bot = this.requireBot(id);
      if (bot.sessionId) {
        for (const [source,table] of [['jobs','pa_jobs'],['events','pa_events'],['asks','pa_asks']]) {
          this.db.prepare(`INSERT INTO pa_channel_import_floors(bot_id,source,floor) SELECT ?,?,coalesce(max(rowid),0)
            FROM ${table} WHERE bot_id=? ON CONFLICT(bot_id,source) DO UPDATE SET floor=max(floor,excluded.floor)`).run(id,source,id);
        }
        this.db.prepare('DELETE FROM pa_channel_epochs WHERE bot_id=? AND session_id=?').run(id,bot.sessionId);
      }
      const scheduleIds = this.db
        .prepare<[string], string>(
          "SELECT schedule_id FROM pa_timers WHERE bot_id=? AND status='scheduled' AND schedule_id IS NOT NULL",
        )
        .pluck()
        .all(id);
      if (bot.reviewScheduleId) scheduleIds.push(bot.reviewScheduleId);
      this.db
        .prepare("UPDATE pa_timers SET schedule_id=NULL WHERE bot_id=? AND status='scheduled' AND schedule_id IS NOT NULL")
        .run(id);
      this.db
        .prepare(
          'UPDATE pa_bots SET session_id=NULL,review_schedule_id=NULL,rotate_reason=NULL,rotate_from_native=NULL,native_session_seen=NULL,native_started_at=NULL,scanned_turn=NULL WHERE id=?',
        )
        .run(id);
      this.db
        .prepare("UPDATE pa_events SET state='pending',attempt_key=NULL,delivery_id=NULL WHERE bot_id=? AND state='claimed'")
        .run(id);
      this.touch(id);
      return { scheduleIds };
    })();
  }
  setBotReviewSchedule(id: string, scheduleId: string): void {
    this.db.prepare('UPDATE pa_bots SET review_schedule_id=? WHERE id=?').run(scheduleId, id);
    this.touch(id);
  }
  setBotTask(id: string, taskId: string): void {
    this.db.prepare('UPDATE pa_bots SET task_id=? WHERE id=?').run(taskId, id);
    this.touch(id);
  }
  setBotConversation(id: string, sessionId: string): PaBot {
    return this.db.transaction(() => {
      const bot = this.requireBot(id);
      if (bot.sessionId && bot.sessionId !== sessionId) throw new Error('The bot already has a conversation');
      if (this.getJobBySession(sessionId) || this.isWorker(sessionId))
        throw new Error('A job chat or a Worker cannot be a bot conversation');
      // A new conversation: every turn of it is read for plans and memory.
      this.db
        .prepare('UPDATE pa_bots SET session_id=?,conversation_error=NULL,scanned_turn=COALESCE(scanned_turn,0) WHERE id=?')
        .run(sessionId, id);
      this.touch(id);
      return this.requireBot(id);
    })();
  }
  setBotConversationError(id: string, message: string | null): void {
    this.db.prepare('UPDATE pa_bots SET conversation_error=? WHERE id=?').run(message, id);
    this.touch(id);
  }
  /** Bots without a conversation yet (new or migrated). */
  botsWithoutConversation(): PaBot[] {
    return this.db
      .prepare<[], RawBot>(this.botsQuery() + ' WHERE session_id IS NULL AND deleted_at IS NULL ORDER BY created_at')
      .all()
      .map(parseBot);
  }
  /** Bots that talk but have no nightly memory review yet. */
  botsWithoutReview(): PaBot[] {
    return this.db
      .prepare<[], RawBot>(this.botsQuery() + ' WHERE session_id IS NOT NULL AND review_schedule_id IS NULL AND deleted_at IS NULL')
      .all()
      .map(parseBot);
  }
  /** Bots whose conversation must move or start a fresh native session. */
  botsDueForSessionChange(): PaBot[] {
    return this.db
      .prepare<[], RawBot>(
        this.botsQuery() +
          ` b WHERE b.session_id IS NOT NULL AND b.deleted_at IS NULL AND (b.rotate_reason IS NOT NULL OR EXISTS (
            SELECT 1 FROM sessions s WHERE s.id=b.session_id
              AND s.workspace_id IS NOT COALESCE(b.workspace_id,b.home_workspace_id)))`,
      )
      .all()
      .map(parseBot);
  }

  // ── work items ────────────────────────────────────────────────────────────

  /** A work item: a record inside the bot, not a chat. Idempotent by key. */
  createJob(input: {
    botId: string;
    title: string;
    goal?: string;
    key?: string;
    startedBy?: 'owner' | 'automation' | 'connector' | 'bot';
    triggerRef?: string | null;
  }): { job: PaJob; created: boolean } {
    return this.db.transaction(() => {
      const goal = input.goal?.trim() ? input.goal : input.title;
      if (input.key) {
        const prior = this.db.prepare<[string], PaJob>(jobs + ' WHERE request_key=?').get(input.key);
        if (prior) {
          if (prior.botId !== input.botId || prior.title !== input.title || prior.goal !== goal)
            throw new Error('Work request key was reused with different input');
          return { job: prior, created: false };
        }
      }
      this.requireBot(input.botId);
      const id = randomUUID(),
        now = this.now();
      this.db
        .prepare(
          "INSERT INTO pa_jobs (id,bot_id,title,goal,session_id,status,request_key,created_at,updated_at,started_by,trigger_ref) VALUES (?,?,?,?,NULL,'open',?,?,?,?,?)",
        )
        .run(
          id,
          input.botId,
          required(input.title, 'title'),
          goal,
          input.key ?? null,
          now,
          now,
          input.startedBy ?? 'owner',
          input.triggerRef ?? null,
        );
      this.touch(input.botId);
      const job = this.requireJob(id);
      const epoch = this.readyEpoch(job.botId);
      if (epoch) new ChannelProjection(this.db).job(epoch, job);
      return { job, created: true };
    })();
  }
  getJob(id: string): PaJob | null {
    return this.db.prepare<[string], PaJob>(jobs + ' WHERE id=?').get(id) ?? null;
  }
  /** The work item whose pre-0.7 chat this is (read-only history). */
  getJobBySession(id: string): PaJob | null {
    return this.db.prepare<[string], PaJob>(jobs + ' WHERE session_id=?').get(id) ?? null;
  }
  requireJob(id: string): PaJob {
    const job = this.getJob(id);
    if (!job) throw new Error('Unknown PA job: ' + id);
    return job;
  }
  listJobs(botId?: string): PaJob[] {
    if (botId !== undefined)
      return this.db
        .prepare<[string], PaJob>(jobs + ' WHERE bot_id=? ORDER BY updated_at DESC,rowid DESC')
        .all(botId);
    return this.db.prepare<[], PaJob>(jobs + ' ORDER BY updated_at DESC,rowid DESC').all();
  }
  openJobs(botId: string): PaJob[] {
    return this.db
      .prepare<[string], PaJob>(
        jobs + " WHERE bot_id=? AND status NOT IN ('done','cancelled') ORDER BY created_at,rowid",
      )
      .all(botId);
  }
  setJobStatus(id: string, status: PaJobStatus, outcome?: 'succeeded' | 'failed', summary?: string): PaJob {
    return this.db.transaction(() => {
      const job = this.requireJob(id);
      if (job.status === status) return job;
      if (closedJob(job.status)) throw new Error('PA job is already closed');
      const now = this.now();
      this.db.prepare('UPDATE pa_jobs SET status=?,updated_at=? WHERE id=?').run(status, now, id);
      if (closedJob(status)) {
        this.db
          .prepare('UPDATE pa_jobs SET finished_at=?,outcome=? WHERE id=?')
          .run(now, status === 'done' ? (outcome ?? 'succeeded') : null, id);
        this.db.prepare('UPDATE pa_bots SET current_job_id=NULL WHERE current_job_id=?').run(id);
        this.db
          .prepare(
            "UPDATE pa_timers SET status='cancelled' WHERE job_id=? AND status='scheduled' AND schedule_id IS NULL",
          )
          .run(id);
        // A late Worker report or reminder for closed work cannot reopen it.
        // The owner's own messages go to the bot, not to the work item.
        this.db
          .prepare(
            "UPDATE pa_events SET state='suppressed' WHERE job_id=? AND source!='user' AND state IN ('pending','claimed')",
          )
          .run(id);
        this.db.prepare("UPDATE pa_asks SET status='closed' WHERE job_id=? AND status='open'").run(id);
      }
      const updated = this.requireJob(id);
      const epoch = this.readyEpoch(job.botId);
      if (epoch) new ChannelProjection(this.db).job(epoch, updated, summary);
      this.touch(job.botId);
      return updated;
    })();
  }
  cancelJob(id: string): PaJob {
    return this.setJobStatus(id, 'cancelled');
  }
  /** Status follows the work: Workers running → working; an open question
   *  to the owner → needs_user; otherwise waiting once it has started. */
  refreshJobStatus(id: string | null): void {
    if (!id) return;
    const job = this.getJob(id);
    if (!job || closedJob(job.status)) return;
    const active = this.db
      .prepare("SELECT 1 FROM pa_assignments WHERE job_id=? AND status='active' LIMIT 1")
      .get(id);
    const asking = this.db.prepare("SELECT 1 FROM pa_asks WHERE job_id=? AND status='open' LIMIT 1").get(id);
    const next: PaJobStatus = active
      ? 'working'
      : asking
        ? 'needs_user'
        : job.status === 'open'
          ? 'open'
          : 'waiting';
    if (next !== job.status) this.setJobStatus(id, next);
  }
  /** The task unattributed work belongs to: the one the bot worked on last,
   *  while it is open. */
  currentJob(botId: string): PaJob | null {
    const id = this.db.prepare<[string], string | null>('SELECT current_job_id FROM pa_bots WHERE id=?').pluck().get(botId);
    const job = id ? this.getJob(id) : null;
    return job && !closedJob(job.status) ? job : null;
  }
  setCurrentJob(botId: string, jobId: string | null): void {
    this.db.prepare('UPDATE pa_bots SET current_job_id=? WHERE id=?').run(jobId, botId);
  }
  setJobPlan(id: string, planJson: string, at = this.now()): void {
    const job = this.getJob(id);
    if (!job) return;
    this.db.prepare('UPDATE pa_jobs SET plan_json=?,plan_updated_at=? WHERE id=?').run(planJson, at, id);
    this.touch(job.botId);
  }
  setScannedTurn(botId: string, turn: number): void {
    this.db.prepare('UPDATE pa_bots SET scanned_turn=? WHERE id=?').run(turn, botId);
  }
  setAssignmentPlacement(id: string, stepIndex: number | null, baselineJson: string | null): void {
    this.db.prepare('UPDATE pa_assignments SET step_index=COALESCE(?,step_index),baseline_json=COALESCE(?,baseline_json) WHERE id=?')
      .run(stepIndex, baselineJson, id);
  }
  /** An open work item of the bot, or null. */
  requireOpenJobOrNull(botId: string, jobId: string): PaJob | null {
    const job = this.getJob(jobId);
    return job && job.botId === botId && !closedJob(job.status) ? job : null;
  }
  /** Validates an optional work-item reference from the bot. */
  requireOpenJob(botId: string, jobId: string | null | undefined): PaJob | null {
    if (!jobId) return null;
    const job = this.getJob(jobId);
    if (!job || job.botId !== botId) throw new Error('Unknown work item for this bot: ' + jobId);
    if (closedJob(job.status)) throw new Error('Work item is closed: ' + jobId);
    return job;
  }

  // ── Workers ───────────────────────────────────────────────────────────────

  addAssignment(input: {
    botId: string;
    jobId?: string | null;
    sessionId: string;
    deliveryId: string;
    title?: string;
    agentId?: string | null;
    modelId?: string | null;
    effort?: string | null;
    reason?: string | null;
  }): PaAssignment {
    return this.db.transaction(() => {
      const existing = this.db
        .prepare<[string], PaAssignment>(assignments + ' WHERE delivery_id=?')
        .get(input.deliveryId);
      if (existing) {
        if (existing.botId !== input.botId || existing.sessionId !== input.sessionId)
          throw new Error('Delivery already assigned to a different worker or bot');
        return existing;
      }
      this.requireBot(input.botId);
      this.requireOpenJob(input.botId, input.jobId);
      if (this.getBotBySession(input.sessionId)) throw new Error('A bot conversation cannot be a worker');
      if (this.getJobBySession(input.sessionId)) throw new Error('A PA job chat cannot be a worker');
      if (
        this.db
          .prepare('SELECT 1 FROM pa_assignments WHERE session_id=? AND bot_id!=? LIMIT 1')
          .get(input.sessionId, input.botId)
      ) {
        throw new Error('Worker session belongs to another bot');
      }
      const id = randomUUID(),
        now = this.now();
      this.db
        .prepare(
          "INSERT INTO pa_assignments (id,bot_id,job_id,session_id,delivery_id,title,agent_id,model_id,effort,reason,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'active',?,?)",
        )
        .run(
          id,
          input.botId,
          input.jobId ?? null,
          required(input.sessionId, 'worker session'),
          required(input.deliveryId, 'delivery'),
          input.title ?? '',
          input.agentId ?? null,
          input.modelId ?? null,
          input.effort ?? null,
          input.reason ?? null,
          now,
          now,
        );
      this.refreshJobStatus(input.jobId ?? null);
      this.touch(input.botId);
      return this.getAssignment(id)!;
    })();
  }
  getAssignment(id: string): PaAssignment | null {
    return this.db.prepare<[string], PaAssignment>(assignments + ' WHERE id=?').get(id) ?? null;
  }
  listAssignments(botId: string, jobId?: string): PaAssignment[] {
    if (jobId)
      return this.db
        .prepare<[string, string], PaAssignment>(
          assignments + ' WHERE bot_id=? AND job_id=? ORDER BY created_at,rowid',
        )
        .all(botId, jobId);
    return this.db
      .prepare<[string], PaAssignment>(assignments + ' WHERE bot_id=? ORDER BY created_at,rowid')
      .all(botId);
  }
  /** Every dispatch to one Worker session, oldest first. */
  assignmentsForSession(sessionId: string): PaAssignment[] {
    return this.db
      .prepare<[string], PaAssignment>(assignments + ' WHERE session_id=? ORDER BY created_at,rowid')
      .all(sessionId);
  }
  activeAssignments(botId?: string, jobId?: string): PaAssignment[] {
    const live = assignments + " WHERE status='active'";
    if (botId && jobId)
      return this.db
        .prepare<[string, string], PaAssignment>(live + ' AND bot_id=? AND job_id=? ORDER BY created_at,rowid')
        .all(botId, jobId);
    if (botId)
      return this.db
        .prepare<[string], PaAssignment>(live + ' AND bot_id=? ORDER BY created_at,rowid')
        .all(botId);
    return this.db.prepare<[], PaAssignment>(live + ' ORDER BY created_at,rowid').all();
  }
  /** Workers whose latest turn ended by asking something (awaitingReply)
   *  and that got no follow-up since. */
  workersAwaitingReply(botId: string, jobId?: string): PaAssignment[] {
    return this.db
      .prepare<[string], PaAssignment>(
        'SELECT a.id,a.bot_id AS botId,a.job_id AS jobId,a.session_id AS sessionId,a.delivery_id AS deliveryId,a.title,a.agent_id AS agentId,a.model_id AS modelId,a.effort,a.reason,a.status,a.created_at AS createdAt,a.updated_at AS updatedAt,a.step_index AS stepIndex,a.baseline_json AS baselineJson FROM pa_assignments a' +
          ` JOIN pa_events e ON e.bot_id=a.bot_id AND e.source='worker' AND e.event_key='settled:'||a.id
          WHERE a.bot_id=? AND a.status='completed' AND json_extract(e.payload,'$.awaitingReply')=1
            AND NOT EXISTS (SELECT 1 FROM pa_assignments b WHERE b.session_id=a.session_id AND b.rowid>a.rowid)
          ORDER BY a.created_at,a.rowid`,
      )
      .all(botId)
      .filter((a) => !jobId || a.jobId === jobId);
  }
  isWorker(sessionId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM pa_assignments WHERE session_id=? LIMIT 1').get(sessionId);
  }
  /** A Worker is owned by the bot that dispatched it, for good. */
  ownsWorker(botId: string, sessionId: string): boolean {
    return !!this.db
      .prepare('SELECT 1 FROM pa_assignments WHERE bot_id=? AND session_id=? LIMIT 1')
      .get(botId, sessionId);
  }
  /** Bots with something to deliver, observe or reconcile. */
  workBotIds(): string[] {
    return this.db
      .prepare<[], string>(
        "SELECT bot_id FROM (SELECT bot_id FROM pa_events WHERE state IN ('pending','claimed','dispatched') UNION SELECT bot_id FROM pa_assignments WHERE status='active' UNION SELECT bot_id FROM pa_asks WHERE status='open' AND interaction_id IS NOT NULL UNION SELECT bot_id FROM pa_timers WHERE status='scheduled' AND schedule_id IS NOT NULL) w WHERE EXISTS (SELECT 1 FROM pa_bots b WHERE b.id=w.bot_id AND b.deleted_at IS NULL)",
      )
      .pluck()
      .all();
  }
  settleAssignment(id: string, status: PaAssignmentResult, payload: Payload = {}): PaEvent {
    return this.db.transaction(() => {
      const assignment = this.getAssignment(id);
      if (!assignment) throw new Error('Unknown PA assignment: ' + id);
      const key = 'settled:' + id;
      if (assignment.status !== 'active') {
        if (assignment.status !== status) throw new Error('Conflicting PA assignment result');
        return this.findEvent(assignment.botId, 'worker', key)!;
      }
      this.db
        .prepare('UPDATE pa_assignments SET status=?,updated_at=? WHERE id=?')
        .run(status, this.now(), id);
      this.db
        .prepare(
          "UPDATE pa_timers SET status='cancelled' WHERE assignment_id=? AND status='scheduled' AND schedule_id IS NULL",
        )
        .run(id);
      // A pre-0.7 timer might have posted its reminder while the bot was
      // busy. The real result supersedes reminders not yet delivered.
      this.db
        .prepare(
          "UPDATE pa_events SET state='suppressed' WHERE bot_id=? AND source='timer' AND state IN ('pending','claimed') AND event_key IN (SELECT id FROM pa_timers WHERE assignment_id=?)",
        )
        .run(assignment.botId, id);
      // Several steered deliveries may be bound to one real Worker turn. Audit
      // every delivery, waking the bot once for that turn only.
      const earlier =
        typeof payload.turnId === 'string' && payload.turnId
          ? this.db
              .prepare(
                "SELECT 1 FROM pa_events WHERE bot_id=? AND source='worker' AND kind=? AND wake=1 AND json_extract(payload,'$.turnId')=? AND json_extract(payload,'$.sessionId')=? LIMIT 1",
              )
              .get(assignment.botId, 'worker.' + status, payload.turnId, assignment.sessionId)
          : null;
      const event = this.enqueue({
        botId: assignment.botId,
        jobId: assignment.jobId,
        source: 'worker',
        kind: 'worker.' + status,
        key,
        wake: !earlier,
        payload: {
          ...payload,
          assignmentId: id,
          sessionId: assignment.sessionId,
          deliveryId: assignment.deliveryId,
          status,
        },
      });
      this.refreshJobStatus(assignment.jobId);
      return event;
    })();
  }

  // ── events ────────────────────────────────────────────────────────────────

  findEvent(botId: string, source: PaSource, key: string): PaEvent | null {
    const row = this.db
      .prepare<[string, PaSource, string], RawEvent>(events + ' WHERE bot_id=? AND source=? AND event_key=?')
      .get(botId, source, key);
    return row ? parseEvent(row) : null;
  }
  getEvent(id: string): PaEvent | null {
    const row = this.db.prepare<[string], RawEvent>(events + ' WHERE id=?').get(id);
    return row ? parseEvent(row) : null;
  }
  /** The events one delivery carried into the bot's conversation, in the
   *  order the delivery listed them. */
  eventsForDelivery(botId: string, deliveryId: string): PaEvent[] {
    return this.db
      .prepare<[string, string], RawEvent>(events + ' WHERE bot_id=? AND delivery_id=? ORDER BY created_at,rowid')
      .all(botId, deliveryId)
      .map(parseEvent);
  }
  /** When the bot's newest event was recorded. */
  latestEventAt(botId: string): number | null {
    return this.db.prepare<[string], number | null>('SELECT max(created_at) FROM pa_events WHERE bot_id=?').pluck().get(botId) ?? null;
  }
  eventRoute(eventId: string): PaChannelRoute | undefined {
    return this.db.prepare<[string], PaChannelRoute>(
      'SELECT epoch,scope,root_id rootId FROM pa_channel_event_routes WHERE event_id=?',
    ).get(eventId);
  }

  ownerEntryRoute(eventId: string): PaChannelRoute | undefined {
    return this.db.prepare<[string], PaChannelRoute>(`
      SELECT epoch,scope,root_id rootId FROM pa_channel_entries WHERE source_key='owner:'||?
    `).get(eventId);
  }

  readyEpoch(botId: string): string | undefined {
    if (!this.channelEnabled()) return undefined;
    return this.db.prepare<[string], string>(`
      SELECT p.epoch FROM pa_channel_epochs p JOIN pa_bots b
        ON b.id=p.bot_id AND b.session_id=p.session_id WHERE b.id=? AND p.ready=1 AND b.deleted_at IS NULL
    `).pluck().get(botId);
  }

  routesFor(ids: string[]): Map<string,PaChannelRoute> {
    const rows = this.db.prepare<[string],PaChannelRoute & {id:string}>(`SELECT event_id id,epoch,scope,root_id rootId
      FROM pa_channel_event_routes WHERE event_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
    return new Map(rows.map(r=>[r.id,r]));
  }

  turnRoute(botId:string, turnId:string): PaChannelRoute | undefined {
    const persisted = this.db.prepare<[string,string],PaChannelRoute>(`SELECT r.epoch,r.scope,r.root_id rootId FROM pa_channel_turn_routes r
      JOIN pa_channel_epochs p USING(epoch) WHERE p.bot_id=? AND r.turn_id=?`).get(botId,turnId);
    if (persisted) return persisted;
    return this.db.prepare<[string,string],PaChannelRoute>(`SELECT DISTINCT r.epoch,r.scope,r.root_id rootId
      FROM turns t JOIN tool_deliveries d ON d.session_id=t.session_id AND (d.turn_id=t.id OR d.request_id=t.tool_request_id)
      JOIN pa_events e ON e.delivery_id=d.id JOIN pa_channel_event_routes r ON r.event_id=e.id
      JOIN pa_channel_epochs p ON p.epoch=r.epoch AND p.session_id=t.session_id WHERE e.bot_id=? AND t.id=? LIMIT 1`).get(botId,turnId);
  }

  channelFocus(botId:string, sourceKey:string): import('@gian/shared/bot-channel').ChannelFocus | undefined {
    const epoch = this.readyEpoch(botId);
    if (!epoch) return undefined;
    const row = this.db.prepare<[string,string],{id:string;root_id:string|null;kind:string;root_kind:string|null}>(`
      SELECT e.id,e.root_id,e.kind,r.kind root_kind FROM pa_channel_entries e LEFT JOIN pa_channel_entries r ON r.id=e.root_id
      WHERE e.epoch=? AND e.source_key=?`).get(epoch,sourceKey);
    if (!row) return undefined;
    if (row.kind==='job') return {kind:'job' as const,botId,rootId:row.id};
    if (row.kind!=='question') return undefined;
    if (!row.root_id) return {kind:'channel_question' as const,botId,entryId:row.id};
    return {kind:row.root_kind==='job'?'job_question' as const:'message_question' as const,botId,rootId:row.root_id,questionEntryId:row.id};
  }

  assignmentOrigin(id: string) {
    const row = this.db.prepare<[string],string>('SELECT origin FROM pa_assignment_origins WHERE assignment_id=?').pluck().get(id);
    return row ? conversationOriginSchema.parse(JSON.parse(row)) : null;
  }

  liveAssignmentOrigin(id: string) {
    const o = this.assignmentOrigin(id);
    return o && this.readyEpoch(o.botId) === o.epoch && this.db.prepare(`
      SELECT 1 FROM pa_conversation_members WHERE channel_id=? AND actor_kind='bot' AND actor_id=?
        AND generation=? AND active=1
    `).get(o.channelId,o.botId,o.membershipGeneration) ? o : null;
  }

  private routeInput(input: PaEventInput, eventId: string): void {
    let epoch = this.readyEpoch(input.botId);
    if (!epoch && this.channelEnabled() && input.source === 'user' && input.kind === 'message' && !input.route) {
      const bot = this.requireBot(input.botId);
      if (bot.sessionId && this.db.prepare('SELECT 1 FROM sessions WHERE id=?').get(bot.sessionId))
        epoch = new ChannelMigration(this.db,this).ensureEpoch(bot).epoch;
    }
    if (input.route && input.route.epoch !== epoch) throw new Error('Channel epoch unavailable');
    if (!epoch) return;
    let route = input.route;
    if (input.source === 'worker' && typeof input.payload.assignmentId === 'string') {
      const origin = this.liveAssignmentOrigin(input.payload.assignmentId);
      route = { epoch, scope: 'background', rootId: null };
      if (origin && origin.botId === input.botId && input.wake) {
        this.db.prepare('INSERT INTO pa_dm_dispatches(event_id,channel_id,trigger_id,generation) VALUES(?,?,?,?)')
          .run(eventId,origin.channelId,origin.triggerId,origin.membershipGeneration);
        route = { epoch, scope: 'thread', rootId: origin.rootId };
      } else if (this.assignmentOrigin(input.payload.assignmentId) && !origin) {
        this.db.prepare("UPDATE pa_events SET state='suppressed' WHERE id=?").run(eventId);
      }
    }
    if (!route && input.source === 'connector') {
      const threadSourceKey = connectorThreadSourceKeyFromPayload(input.payload);
      const existingRoot = threadSourceKey ? findChannelRootBySourceKey(this.db, epoch, threadSourceKey) : null;
      if (existingRoot) {
        if (input.wake) {
          const receipt = this.db.prepare(`
            INSERT OR IGNORE INTO pa_dm_dispatches(event_id,channel_id,trigger_id,generation)
            SELECT ?,d.channel_id,?,m.generation FROM pa_dm_lifetimes d
            JOIN pa_channel_epochs p USING(bot_id,session_id)
            JOIN pa_conversation_members m ON m.channel_id=d.channel_id AND m.actor_kind='bot' AND m.actor_id=d.bot_id
            WHERE p.epoch=? AND d.bot_id=? AND m.active=1
          `).run(eventId, existingRoot, epoch, input.botId);
          if (receipt.changes) route = { epoch, scope: 'thread', rootId: existingRoot };
        } else {
          route = { epoch, scope: 'thread', rootId: existingRoot };
        }
      }
    }
    if (!route && input.jobId && input.source !== 'user' && input.source !== 'connector' && input.source !== 'timer') {
      const root = this.db.prepare<[string,string],string>(
        "SELECT id FROM pa_channel_entries WHERE epoch=? AND kind='job' AND source_key=?",
      ).pluck().get(epoch, 'job:' + input.jobId);
      if (root) route = { epoch, scope: 'thread', rootId: root };
    }
    const destination = route ?? (input.source === 'user' ? {epoch,scope:'channel' as const,rootId:null}
      : {epoch,scope:'background' as const,rootId:null});
    let effective = destination;
    if (input.source === 'user' && input.kind === 'message') {
      const trigger = new ChannelProjection(this.db).owner(this.getEvent(eventId)!, destination, !!input.alsoSendToChannel);
      const receipt = this.db.prepare(`
        INSERT INTO pa_dm_dispatches(event_id,channel_id,trigger_id,generation)
        SELECT ?,d.channel_id,?,m.generation FROM pa_dm_lifetimes d
        JOIN pa_channel_epochs p USING(bot_id,session_id)
        JOIN pa_conversation_members m ON m.channel_id=d.channel_id AND m.actor_kind='bot' AND m.actor_id=d.bot_id
        WHERE p.epoch=? AND d.bot_id=? AND m.active=1
      `).run(eventId, trigger, epoch, input.botId);
      if (!receipt.changes) throw new Error('Conversation membership unavailable');
      effective = { epoch, scope: 'thread', rootId: destination.rootId ?? trigger };
    } else if (input.source === 'user' && input.kind === 'reaction.added' && typeof input.payload.entryId === 'string') {
      this.db.prepare(`
        INSERT INTO pa_dm_dispatches(event_id,channel_id,trigger_id,generation)
        SELECT ?,d.channel_id,?,m.generation FROM pa_dm_lifetimes d
        JOIN pa_channel_epochs p USING(bot_id,session_id)
        JOIN pa_conversation_members m ON m.channel_id=d.channel_id AND m.actor_kind='bot' AND m.actor_id=d.bot_id
        WHERE p.epoch=? AND d.bot_id=? AND m.active=1
      `).run(eventId, input.payload.entryId, epoch, input.botId);
    }
    this.db.prepare('INSERT INTO pa_channel_event_routes(event_id,epoch,scope,root_id) VALUES(?,?,?,?)')
      .run(eventId, epoch, effective.scope, effective.rootId);
  }

  enqueue(input: PaEventInput): PaEvent {
    return this.db.transaction(() => {
      if (input.source === 'user' && input.kind === 'message' && this.db.prepare(`SELECT 1 FROM pa_channel_send_keys k
          JOIN pa_channel_epochs p USING(epoch) JOIN pa_bots b ON b.id=p.bot_id AND b.session_id=p.session_id
          WHERE b.id=? AND k.client_key=?`).get(input.botId,input.key)) throw new Error('Conflicting PA event idempotency key');
      const prior = this.findEvent(input.botId, input.source, input.key);
      if (prior) {
        if (
          (input.route && !!input.alsoSendToChannel !== !!this.db.prepare(
            'SELECT 1 FROM pa_channel_entries WHERE epoch=? AND source_key=?',
          ).get(input.route.epoch,'mirror:' + prior.id)) ||
          (input.route && !isDeepStrictEqual(this.ownerEntryRoute(prior.id) ?? this.eventRoute(prior.id), input.route)) ||
          (!input.route && input.source === 'user' && this.ownerEntryRoute(prior.id)?.scope === 'thread') ||
          prior.kind !== input.kind ||
          prior.wake !== input.wake ||
          (!input.route && (prior.jobId ?? null) !== (input.jobId ?? null)) ||
          !isDeepStrictEqual(prior.payload, JSON.parse(JSON.stringify(input.payload)))
        )
          throw new Error('Conflicting PA event idempotency key');
        return prior;
      }
      this.requireBot(input.botId);
      const job = input.jobId ? this.requireJob(input.jobId) : null;
      if (job && job.botId !== input.botId) throw new Error('Work item belongs to another bot');
      const id = randomUUID(),
        now = this.now();
      // Facts about closed work stay on record but never wake the bot. The
      // owner's own words always reach the bot.
      const state: PaEventState =
        job && closedJob(job.status) && input.source !== 'user'
          ? 'suppressed'
          : input.wake
            ? 'pending'
            : 'handled';
      this.db
        .prepare(
          'INSERT INTO pa_events (id,bot_id,job_id,source,kind,event_key,payload,wake,state,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          id,
          input.botId,
          input.jobId ?? null,
          input.source,
          required(input.kind, 'event kind'),
          required(input.key, 'event key'),
          JSON.stringify(input.payload),
          Number(input.wake),
          state,
          now,
        );
      this.routeInput(input, id);
      if (job) this.db.prepare('UPDATE pa_jobs SET updated_at=? WHERE id=?').run(now, job.id);
      this.touch(input.botId);
      const event = this.getEvent(id)!;
      for (const listener of this.eventListeners) listener(event);
      return event;
    })();
  }
  /** Oldest first. With `limit`, the newest `limit` events. */
  events(botId: string, options: { jobId?: string; limit?: number } = {}): PaEvent[] {
    const where = options.jobId ? ' WHERE bot_id=? AND job_id=?' : ' WHERE bot_id=?';
    const args: unknown[] = options.jobId ? [botId, options.jobId] : [botId];
    const sql = options.limit
      ? events +
        where +
        ' AND rowid IN (SELECT rowid FROM pa_events' +
        where +
        ' ORDER BY created_at DESC,rowid DESC LIMIT ?) ORDER BY created_at,rowid'
      : events + where + ' ORDER BY created_at,rowid';
    const params = options.limit ? [...args, ...args, options.limit] : args;
    return this.db
      .prepare<unknown[], RawEvent>(sql)
      .all(...params)
      .map(parseEvent);
  }
  /** Provider timestamps may use a different clock from the Host. Link visible
   * replies to the actual delivered turn instead of guessing from wall time. */
  turnAnchors(botId: string): Record<number, number> {
    const rows = this.db
      .prepare<[string], { n: number; at: number }>(
        `
      SELECT t.turn_number AS n, MAX(e.created_at) AS at
      FROM pa_events e JOIN pa_bots b ON b.id=e.bot_id
      JOIN tool_deliveries d ON d.id=e.delivery_id AND d.session_id=b.session_id
      JOIN turns t ON t.session_id=d.session_id AND
        (t.id=d.turn_id OR (d.turn_id IS NULL AND t.tool_request_id=d.request_id))
      WHERE e.bot_id=? GROUP BY t.turn_number
    `,
      )
      .all(botId);
    return Object.fromEntries(rows.map((row) => [row.n, row.at]));
  }
  pending(botId?: string, filter?: 'undelivered' | 'dispatched'): PaEvent[] {
    const live =
      filter === 'undelivered'
        ? "state IN ('pending','claimed')"
        : filter === 'dispatched'
          ? "state='dispatched'"
          : "state IN ('pending','claimed','dispatched')";
    const sql =
      events +
      ' WHERE ' +
      live +
      (botId ? ' AND bot_id=?' : '') +
      (botId && filter === 'undelivered' && this.readyEpoch(botId)
        ? ' ORDER BY created_at,rowid'
        : " ORDER BY CASE WHEN source='user' THEN 0 ELSE 1 END,created_at,rowid");
    return this.db
      .prepare<string[], RawEvent>(sql)
      .all(...(botId ? [botId] : []))
      .map(parseEvent);
  }
  /** Claims a whole delivery batch under one Tool idempotency key, or none. */
  dispatchAuthorized(eventId: string, importing = false): boolean {
    const dispatch = this.db.prepare('SELECT 1 FROM pa_dm_dispatches WHERE event_id=?').get(eventId);
    if (!dispatch) return true;
    return !!this.db.prepare(`SELECT 1 FROM pa_dm_dispatches x JOIN pa_events e ON e.id=x.event_id
      JOIN pa_channel_event_routes r ON r.event_id=e.id JOIN pa_channel_epochs p ON r.epoch=p.epoch
      JOIN pa_dm_lifetimes l ON x.channel_id=l.channel_id AND p.bot_id=l.bot_id AND p.session_id=l.session_id
      JOIN pa_bots b ON b.id=l.bot_id AND b.session_id=l.session_id JOIN pa_conversation_members m
      ON m.channel_id=x.channel_id AND m.actor_kind='bot' AND m.actor_id=b.id WHERE e.id=?
      AND (p.ready=1 OR ?=1) AND b.deleted_at IS NULL AND (b.paused_at IS NULL OR ?=1) AND m.active=1 AND m.generation=x.generation`).get(eventId,Number(importing),Number(importing));
  }

  private reconcileConnectorThreadRoutes(ids: string[]): void {
    const rows = this.db
      .prepare<[string], { id: string; bot_id: string; payload: string; wake: number; epoch: string }>(
        `SELECT e.id, e.bot_id, e.payload, e.wake, r.epoch
         FROM pa_events e
         JOIN pa_channel_event_routes r ON r.event_id = e.id
         WHERE e.id IN (SELECT value FROM json_each(?))
           AND e.source = 'connector'
           AND e.state = 'pending'
           AND r.scope = 'background'`,
      )
      .all(JSON.stringify(ids));
    for (const row of rows) {
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload);
      } catch {
        continue;
      }
      const threadSourceKey = connectorThreadSourceKeyFromPayload(payload);
      if (!threadSourceKey) continue;
      const existingRoot = findChannelRootBySourceKey(this.db, row.epoch, threadSourceKey);
      if (!existingRoot) continue;
      if (row.wake) {
        const receipt = this.db
          .prepare(
            `INSERT OR IGNORE INTO pa_dm_dispatches(event_id,channel_id,trigger_id,generation)
             SELECT ?,d.channel_id,?,m.generation FROM pa_dm_lifetimes d
             JOIN pa_channel_epochs p USING(bot_id,session_id)
             JOIN pa_conversation_members m ON m.channel_id=d.channel_id AND m.actor_kind='bot' AND m.actor_id=d.bot_id
             WHERE p.epoch=? AND d.bot_id=? AND m.active=1`,
          )
          .run(row.id, existingRoot, row.epoch, row.bot_id);
        if (!receipt.changes) continue;
      }
      this.db
        .prepare("UPDATE pa_channel_event_routes SET scope='thread', root_id=? WHERE event_id=? AND epoch=? AND scope='background'")
        .run(existingRoot, row.id, row.epoch);
    }
  }

  claimBatch(ids: string[], attemptKey: string): boolean {
    if (!ids.length) return false;
    try {
      return this.db
        .transaction(() => {
          this.reconcileConnectorThreadRoutes(ids);
          if (ids.length > 1) {
            const routes = this.db.prepare(`SELECT DISTINCT e.bot_id,r.epoch,r.scope,r.root_id,CASE WHEN r.scope='thread' THEN e.id END trigger_id FROM pa_events e
              LEFT JOIN pa_channel_event_routes r ON r.event_id=e.id WHERE e.id IN (SELECT value FROM json_each(?)) LIMIT 2`)
              .all(JSON.stringify(ids));
            if (routes.length !== 1) throw new BatchLost();
          }
          const claim = this.db.prepare(
            "UPDATE pa_events SET state='claimed',attempt_key=? WHERE id=? AND state='pending' RETURNING bot_id",
          );
          let botId: string | undefined;
          for (const id of ids) {
            const row = claim.get(required(attemptKey, 'attempt key'), id) as { bot_id: string } | undefined;
            if (!row || !this.dispatchAuthorized(id)) throw new BatchLost();
            botId = row.bot_id;
          }
          this.touch(botId);
          return true;
        })
        .immediate();
    } catch (error) {
      if (error instanceof BatchLost) return false;
      throw error;
    }
  }
  claim(id: string): boolean {
    return this.claimBatch([id], 'claim:' + id);
  }
  /** Back to pending; `countAttempt` when a delivery attempt really failed. */
  release(id: string, countAttempt = false): boolean {
    const row = this.db
      .prepare(
        "UPDATE pa_events SET state='pending',attempt_key=NULL,attempts=attempts+? WHERE id=? AND state='claimed' RETURNING bot_id",
      )
      .get(countAttempt ? 1 : 0, id) as { bot_id: string } | undefined;
    this.touch(row?.bot_id);
    return !!row;
  }
  markDispatched(id: string, deliveryId: string): boolean {
    const row = this.db
      .prepare(
        "UPDATE pa_events SET state='dispatched',delivery_id=? WHERE id=? AND (state='claimed' OR (state='dispatched' AND delivery_id=?)) RETURNING bot_id",
      )
      .get(required(deliveryId, 'delivery'), id, deliveryId) as { bot_id: string } | undefined;
    this.touch(row?.bot_id);
    return !!row;
  }
  /** The bot's conversation received the event: a turn started with it or
   *  it was steered into the running turn. */
  markSeen(id: string, at = this.now()): boolean {
    const row = this.db
      .prepare(
        "UPDATE pa_events SET seen_at=? WHERE id=? AND seen_at IS NULL AND state IN ('dispatched','handled') RETURNING bot_id",
      )
      .get(at, id) as { bot_id: string } | undefined;
    this.touch(row?.bot_id);
    return !!row;
  }
  ack(id: string): boolean {
    const row = this.db
      .prepare(
        "UPDATE pa_events SET state='handled',seen_at=COALESCE(seen_at,?) WHERE id=? AND state IN ('dispatched','claimed') RETURNING bot_id",
      )
      .get(this.now(), id) as { bot_id: string } | undefined;
    this.touch(row?.bot_id);
    return !!row;
  }
  markEventFailed(id: string, message: string): boolean {
    const row = this.db
      .prepare(
        "UPDATE pa_events SET state='failed', error=? WHERE id=? AND state IN ('pending','claimed','dispatched') RETURNING bot_id",
      )
      .get(message, id) as { bot_id: string } | undefined;
    this.touch(row?.bot_id);
    return !!row;
  }

  // ── follow-ups ────────────────────────────────────────────────────────────

  addTimer(input: PaTimerInput): PaTimer {
    return this.db.transaction(() => {
      const prior = this.timerByKey(input.botId, input.key);
      if (prior) {
        if (
          prior.dueAt !== input.dueAt ||
          prior.note !== input.note ||
          prior.assignmentId !== (input.assignmentId ?? null) ||
          prior.jobId !== (input.jobId ?? null)
        )
          throw new Error('Conflicting PA timer idempotency key');
        return prior;
      }
      this.requireBot(input.botId);
      this.requireOpenJob(input.botId, input.jobId);
      if (!Number.isSafeInteger(input.dueAt) || input.dueAt < 0) throw new Error('Invalid PA timer deadline');
      if (input.assignmentId != null) {
        const a = this.getAssignment(input.assignmentId);
        if (!a || a.botId !== input.botId || a.status !== 'active')
          throw new Error('Timer requires an active assignment of the same bot');
      }
      const id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO pa_timers (id,bot_id,job_id,timer_key,due_at,note,assignment_id,schedule_id,status,created_at) VALUES (?,?,?,?,?,?,?,?,'scheduled',?)",
        )
        .run(
          id,
          input.botId,
          input.jobId ?? null,
          required(input.key, 'timer key'),
          input.dueAt,
          required(input.note, 'timer note'),
          input.assignmentId ?? null,
          input.scheduleId ?? null,
          this.now(),
        );
      this.touch(input.botId);
      return this.db.prepare<[string], PaTimer>(timers + ' WHERE id=?').get(id)!;
    })();
  }
  timerByKey(botId: string, key: string): PaTimer | null {
    return (
      this.db.prepare<[string, string], PaTimer>(timers + ' WHERE bot_id=? AND timer_key=?').get(botId, key) ??
      null
    );
  }
  timers(botId: string, jobId?: string): PaTimer[] {
    if (jobId)
      return this.db
        .prepare<[string, string], PaTimer>(timers + ' WHERE bot_id=? AND job_id=? ORDER BY due_at,rowid')
        .all(botId, jobId);
    return this.db.prepare<[string], PaTimer>(timers + ' WHERE bot_id=? ORDER BY due_at,rowid').all(botId);
  }
  /** Follow-ups carried by an Automation that have not run yet. */
  scheduledFollowups(botId: string, filter: { assignmentId?: string; jobId?: string } = {}): PaTimer[] {
    return this.db
      .prepare<[string], PaTimer>(
        timers + " WHERE bot_id=? AND status='scheduled' AND schedule_id IS NOT NULL ORDER BY due_at,rowid",
      )
      .all(botId)
      .filter(
        (t) =>
          (!filter.assignmentId || t.assignmentId === filter.assignmentId) &&
          (!filter.jobId || t.jobId === filter.jobId),
      );
  }
  setTimerStatus(id: string, status: 'fired' | 'cancelled'): boolean {
    const row = this.db
      .prepare("UPDATE pa_timers SET status=? WHERE id=? AND status='scheduled' RETURNING bot_id")
      .get(status, id) as { bot_id: string } | undefined;
    this.touch(row?.bot_id);
    return !!row;
  }
  cancelTimer(id: string): boolean {
    return this.db.transaction(() => {
      const changed = this.setTimerStatus(id, 'cancelled');
      const pending = this.db
        .prepare(
          "UPDATE pa_events SET state='suppressed' WHERE source='timer' AND event_key=? AND state IN ('pending','claimed')",
        )
        .run(id).changes;
      return !!(changed || pending);
    })();
  }
  /** Pre-0.7 timers keep firing as events; newer follow-ups are Automations. */
  fireTimers(now = this.now()): PaEvent[] {
    return this.db.transaction(() => {
      const due = this.db
        .prepare<
          [number],
          PaTimer
        >(timers + " WHERE status='scheduled' AND schedule_id IS NULL AND due_at<=? ORDER BY due_at,rowid LIMIT 100")
        .all(now);
      return due.map((timer) => {
        this.db.prepare("UPDATE pa_timers SET status='fired' WHERE id=?").run(timer.id);
        return this.enqueue({
          botId: timer.botId,
          jobId: timer.jobId,
          source: 'timer',
          kind: 'timer.due',
          key: timer.id,
          wake: true,
          payload: {
            timerId: timer.id,
            assignmentId: timer.assignmentId,
            note: timer.note,
            dueAt: timer.dueAt,
            firedAt: now,
          },
        });
      });
    })();
  }

  // ── Needs-you items ───────────────────────────────────────────────────────

  createAsk(input: {
    botId: string;
    key: string;
    question: string;
    options?: string[];
    jobId?: string | null;
    sessionId?: string | null;
    interactionId?: string | null;
    rootId?: string;
    originTurnId?: string;
  }): { ask: PaAsk; created: boolean } {
    return this.db.transaction(() => {
      const options = input.options ?? [];
      const prior = this.db
        .prepare<[string, string], RawAsk>(asks + ' WHERE bot_id=? AND ask_key=?')
        .get(input.botId, input.key);
      if (prior) {
        const ask = parseAsk(prior);
        if (
          ask.question !== input.question ||
          !isDeepStrictEqual(ask.options, options) ||
          ask.jobId !== (input.jobId ?? null) ||
          ask.sessionId !== (input.sessionId ?? null) ||
          ask.interactionId !== (input.interactionId ?? null)
        )
          throw new Error('Conflicting PA question idempotency key');
        return { ask, created: false };
      }
      this.requireBot(input.botId);
      this.requireOpenJob(input.botId, input.jobId);
      if (input.sessionId && !this.ownsWorker(input.botId, input.sessionId))
        throw new Error('The question can only refer to a Worker of this bot');
      const id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO pa_asks (id,bot_id,job_id,ask_key,question,options,session_id,interaction_id,status,created_at) VALUES (?,?,?,?,?,?,?,?,'open',?)",
        )
        .run(
          id,
          input.botId,
          input.jobId ?? null,
          required(input.key, 'question key'),
          required(input.question, 'question'),
          JSON.stringify(options),
          input.sessionId ?? null,
          input.interactionId ?? null,
          this.now(),
        );
      this.refreshJobStatus(input.jobId ?? null);
      this.touch(input.botId);
      const ask = this.getAsk(id)!;
      const epoch = this.readyEpoch(input.botId);
      if (epoch) {
        new ChannelProjection(this.db).question(epoch,ask,ask.createdAt,false,input.rootId);
        if (input.originTurnId) this.db.prepare(`INSERT INTO pa_channel_ask_turns(ask_id,turn_id)
          SELECT ?,t.id FROM turns t JOIN pa_channel_epochs p ON p.session_id=t.session_id WHERE p.epoch=? AND t.id=?`)
          .run(id,epoch,input.originTurnId);
      }
      return { ask, created: true };
    })();
  }
  getAsk(id: string): PaAsk | null {
    const row = this.db.prepare<[string], RawAsk>(asks + ' WHERE id=?').get(id);
    return row ? parseAsk(row) : null;
  }
  asks(botId: string, status?: PaAskStatus): PaAsk[] {
    const rows = status
      ? this.db
          .prepare<[string, string], RawAsk>(asks + ' WHERE bot_id=? AND status=? ORDER BY created_at,rowid')
          .all(botId, status)
      : this.db.prepare<[string], RawAsk>(asks + ' WHERE bot_id=? ORDER BY created_at,rowid').all(botId);
    return rows.map(parseAsk);
  }
  /** The owner's answer goes back to the bot as an owner message. Retrying
   *  the same answer is a no-op; a different second answer is refused. */
  answerAsk(id: string, answer: string, optionId?: string): { ask: PaAsk; event: PaEvent } {
    return this.db.transaction(() => {
      const ask = this.getAsk(id);
      if (!ask) throw new Error('Unknown question: ' + id);
      if (!answer.trim()) throw new Error('An answer is required');
      if (ask.status === 'answered') {
        const prior = this.findEvent(ask.botId, 'user', 'ask:' + id);
        if (ask.answer !== answer || (optionId !== undefined && prior?.payload.optionId !== optionId))
          throw new Error('This question already has a different answer');
        if (prior) return { ask, event: prior };
      } else if (ask.status !== 'open') throw new Error('This question is closed');
      else
        this.db
          .prepare("UPDATE pa_asks SET status='answered',answer=?,answered_at=? WHERE id=? AND status='open'")
          .run(answer, this.now(), id);
      const job = ask.jobId ? this.getJob(ask.jobId) : null;
      const focus = this.channelFocus(ask.botId,'ask:'+id);
      const epoch = this.readyEpoch(ask.botId);
      const route = epoch && focus && 'rootId' in focus ? {epoch,scope:'thread' as const,rootId:focus.rootId} : undefined;
      const event = this.enqueue({
        route,
        botId: ask.botId,
        jobId: job && !closedJob(job.status) ? job.id : null,
        source: 'user',
        kind: 'ask.answered',
        key: 'ask:' + id,
        wake: true,
        payload: {
          askId: id,
          ...(optionId === undefined ? {} : { optionId }),
          question: ask.question,
          answer,
          ...(ask.sessionId ? { sessionId: ask.sessionId } : {}),
          ...(ask.interactionId ? { interactionId: ask.interactionId } : {}),
        },
      });
      this.refreshJobStatus(ask.jobId);
      const updated = this.getAsk(id)!;
      if (epoch) new ChannelProjection(this.db).question(epoch,updated,this.now(),false,route?.rootId);
      return { ask: updated, event };
    })();
  }
  closeAsk(id: string): boolean {
    return this.db.transaction(() => {
      const row = this.db
        .prepare("UPDATE pa_asks SET status='closed' WHERE id=? AND status='open' RETURNING bot_id,job_id")
        .get(id) as { bot_id: string; job_id: string | null } | undefined;
      if (!row) return false;
      this.refreshJobStatus(row.job_id);
      this.touch(row.bot_id);
      return true;
    })();
  }
}
