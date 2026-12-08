import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { Session, Task } from '@gian/shared';
import type { SessionManager } from '../session/manager.js';
import type { Db } from '../storage/db.js';
import type { TaskManager } from '../task/manager.js';
import type { FullAccessConfig } from './full-access.js';
import type { PaBot, PaStore } from './store.js';
import { botHomeDir } from './bot-files.js';

/** The bot has no workspace yet, so its conversation cannot be created. */
export class PaNeedsWorkspace extends Error {}
export class PaConversationConflict extends Error {}

type Sessions = Pick<SessionManager, 'createSession' | 'getSession' | 'assignTask'>;
type Tasks = Pick<TaskManager, 'createTask' | 'getTask'>;

/** Reservation key of a bot's conversation in `pa_create_requests`. A
 *  reserved id already receives the bot's tool grants while the native
 *  session is being created (see session-tools.ts). */
export const botConversationKey = (botId: string): string => 'bot:' + botId;

export interface PaBotConversationDeps {
  /** Host data directory; a bot without a project workspace gets its home
   *  folder there. Without it such a bot waits for a workspace. */
  dataDir?: string;
  sessions: Sessions;
  tasks: Tasks;
  /** The mode a bot's conversation starts in (Full access when its Agent
   *  offers it); null keeps the Agent's saved default. */
  modeConfigFor?: (agentId: string) => Promise<FullAccessConfig | null>;
  onTaskCreated?: (task: Task) => void;
  onSessionCreated?: (session: Session) => void;
}

/**
 * Each bot has exactly one conversation with the owner, created with the bot
 * (or, for bots from before 0.7, by the Host when it first runs). The
 * conversation lives in the bot's own Task together with every Worker it
 * starts. The Host session id is reserved before the Provider is called, so
 * a retry adopts the conversation instead of creating a second one.
 */
export class PaBotConversations {
  private readonly running = new Map<string, Promise<PaBot>>();
  constructor(
    private readonly db: Db,
    private readonly store: PaStore,
    private readonly deps: PaBotConversationDeps,
  ) {}

  creating(botId: string): boolean { return this.running.has(botId); }

  ensure(botId: string): Promise<PaBot> {
    const bot = this.store.requireBot(botId);
    if (bot.sessionId) return Promise.resolve(bot);
    const active = this.running.get(botId);
    if (active) return active;
    const work = this.create(botId).finally(() => this.running.delete(botId));
    this.running.set(botId, work);
    return work;
  }

  private async create(botId: string): Promise<PaBot> {
    let bot = this.store.requireBot(botId);
    if (bot.sessionId) return bot;
    if (!bot.workspaceId && !this.deps.dataDir)
      throw new PaNeedsWorkspace('Choose a workspace for the bot before it can talk');
    try {
      const workspaceId = bot.workspaceId ?? this.ensureHome(bot);
      bot = this.store.requireBot(botId);
      const taskId = this.ensureTask(bot);
      let session = this.adoptReserved(bot);
      if (!session) {
        const id = this.reserve(bot.id);
        const mode = (await this.deps.modeConfigFor?.(bot.agentId).catch(() => null)) ?? null;
        session = await this.deps.sessions.createSession({
          id,
          name: bot.name,
          workspace_id: workspaceId,
          agent_id: bot.agentId,
          model: bot.modelId,
          thinking_effort: bot.effort,
          type: 'subtask',
          task_id: taskId,
          ...(mode?.session ? { session_config: mode.session } : {}),
          ...(mode?.turn ? { turn_config: mode.turn } : {}),
        });
        this.deps.onSessionCreated?.(session);
      }
      // A conversation adopted after a crash may still sit in the bot's home
      // while a project was chosen; the engine moves it on its next session.
      if (
        session.agent_id !== bot.agentId ||
        (session.workspace_id !== bot.workspaceId && session.workspace_id !== bot.homeWorkspaceId)
      )
        throw new PaConversationConflict('Reserved bot conversation does not match the bot');
      bot = this.store.setBotConversation(bot.id, session.id);
      this.adoptWorkers(bot);
      return bot;
    } catch (error) {
      this.store.setBotConversationError(bot.id, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** The bot's home folder, registered as a workspace (once). */
  private ensureHome(bot: PaBot): string {
    const path = botHomeDir(this.deps.dataDir!, bot.id);
    mkdirSync(path, { recursive: true });
    const known = bot.homeWorkspaceId
      ? this.db.prepare<[string], { id: string; path: string }>('SELECT id,path FROM workspaces WHERE id=?').get(bot.homeWorkspaceId)
      : undefined;
    if (known && known.path === path) return known.id;
    const byPath = this.db.prepare<[string], { id: string }>('SELECT id FROM workspaces WHERE path=?').get(path);
    const id = byPath?.id ?? randomUUID();
    if (!byPath)
      this.db.prepare('INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)').run(id, bot.name + ' (bot home)', path);
    this.store.setBotHome(bot.id, id);
    return id;
  }

  private ensureTask(bot: PaBot): string {
    const current = bot.taskId ? this.deps.tasks.getTask(bot.taskId) : undefined;
    if (current && current.status === 'open') return current.id;
    const task = this.deps.tasks.createTask({
      name: bot.name,
      description: 'The conversation of the bot and the Worker conversations it starts.',
    });
    this.store.setBotTask(bot.id, task.id);
    this.deps.onTaskCreated?.(task);
    return task.id;
  }

  /** A reservation whose Host session exists is the bot's conversation. */
  private adoptReserved(bot: PaBot): Session | null {
    const row = this.db
      .prepare<[string], { session_id: string }>('SELECT session_id FROM pa_create_requests WHERE request_key=?')
      .get(botConversationKey(bot.id));
    if (!row) return null;
    try {
      return this.deps.sessions.getSession(row.session_id);
    } catch {
      return null;
    }
  }

  /** Reserve a fresh id. A previous reservation without a Host session never
   *  produced a conversation (the row is written only after the Provider
   *  accepted it), so nothing refers to its id and it is replaced. */
  private reserve(botId: string): string {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO pa_create_requests(request_key,request_hash,session_id,created_at) VALUES(?,?,?,?)
         ON CONFLICT(request_key) DO UPDATE SET session_id=excluded.session_id,created_at=excluded.created_at`,
      )
      .run(botConversationKey(botId), 'bot-conversation', id, Date.now());
    return id;
  }

  /** Workers the bot started before it had a Task join it (best effort). */
  private adoptWorkers(bot: PaBot): void {
    if (!bot.taskId) return;
    const ids = this.db
      .prepare<[string], string>(
        `SELECT DISTINCT a.session_id FROM pa_assignments a JOIN sessions s ON s.id=a.session_id
         WHERE a.bot_id=? AND s.task_id IS NULL AND s.type='coding' AND s.archived=0`,
      )
      .pluck()
      .all(bot.id);
    for (const id of ids) {
      try {
        this.deps.sessions.assignTask(id, bot.taskId);
      } catch (error) {
        console.warn('[pa] Worker ' + id + ' could not join the bot Task:', (error as Error).message);
      }
    }
  }
}
