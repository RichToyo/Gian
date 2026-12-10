import { ChannelError } from '../../pa/channel-reader.js';
import { botExternalChannelSettingSchema } from '@gian/shared';
import { threadReplyRequestSchema } from '@gian/shared/bot-channel';
import { ZodError } from 'zod';
import { registerChannelRoutes } from './pa-channel.js';
import type { ChannelService } from '../../pa/channel-service.js';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { SessionManager } from '../../session/manager.js';
import { paDelivery, type PaEngine } from '../../pa/engine.js';
import type { PaJob, PaStore } from '../../pa/store.js';
import { PaConnectorError, type PaConnectors } from '../../pa/connectors.js';
import { PaConversationConflict, PaNeedsWorkspace, type PaBotConversations } from '../../pa/bot-conversation.js';
import type { WsBroadcaster } from '../ws-broadcast.js';
import { PaMemoryError, type PaMemory } from '../../pa/memory.js';
import type { PaActivity } from '../../pa/activity.js';
import { botAppearance, createOwnerBot } from '../../pa/manage-bots.js';
import { botAgentOption, type BotAgentTools } from '../../pa/bot-agents.js';

function field(body: Record<string, unknown>, key: string, limit: number, optional = false): string {
  const value = body[key];
  if (optional && value == null) return '';
  if (typeof value !== 'string' || (!optional && !value.trim()) || value.length > limit)
    throw new Error(`Invalid ${key}`);
  return value.trim();
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** The bot list waits this long for Agents never checked before. A later
 *  answer reaches the bots on that Agent as `pa:changed`. */
const AGENT_CHECK_WAIT_MS = 2_500;


/**
 * Bots (docs/bots-design.md). The owner talks to a bot in its one
 * conversation; `/api/pa/bots/*` is the bot-centric API. The pre-0.7
 * `/api/pa/jobs/*` routes keep working on work items: a job has no chat of its
 * own any more, its messages go to its bot, and `sessionId` reports the old
 * job chat (read-only history) or else the bot's conversation.
 */
export function registerPaRoutes(
  app: Hono,
  deps: {
    channel?: ChannelService;
    groupOperations?: import('./pa-channel.js').OwnerGroupOperations;
    store: PaStore;
    engine: PaEngine;
    sessions: SessionManager;
    broadcaster: WsBroadcaster;
    listAgents: () => { id: string; name: string }[];
    connectors: PaConnectors | null;
    /** Creates a bot's conversation and Task; absent in minimal tests. */
    conversations?: PaBotConversations | null;
    /** Assistants are a preview: while off, reads are empty and writes refused. */
    enabled?: () => boolean;
    /** Known workspace ids; a bot's conversation lives in one. */
    workspaceExists?: (id: string) => boolean;
    /** The bots' memory files (the Memory tab). */
    memory?: PaMemory | null;
    /** A bot's Activity, by task. */
    activity?: PaActivity | null;
    /** Whether each Agent can run bots (its Proxy gives it the Gian tools).
     *  Without it every Agent reads `unknown`. */
    agentTools?: Pick<BotAgentTools, 'support' | 'check'> | null;
    /** How long the bot list waits for Agents never checked before (ms). */
    agentCheckWaitMs?: number;
  },
): void {
  const { store, engine } = deps;
  const defaultBodyLimit = bodyLimit({ maxSize: 128 * 1024 });
  const ownerMessageBodyLimit = bodyLimit({ maxSize: 2 * 1024 * 1024 });
  const channelAttachmentBodyLimit = bodyLimit({ maxSize: 25 * 1024 * 1024 });
  const ownerMessageRoute = /^\/api\/pa\/(?:channels\/[^/]+\/messages|bots\/[^/]+\/(?:messages|threads\/[^/]+\/replies))$/;
  const channelAttachmentRoute = /^\/api\/pa\/channels\/[^/]+\/attachments$/;
  app.use('/api/pa/*', (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (c.req.method === 'POST' && channelAttachmentRoute.test(path)) {
      return channelAttachmentBodyLimit(c, next);
    }
    return c.req.method === 'POST' && ownerMessageRoute.test(path)
      ? ownerMessageBodyLimit(c, next)
      : defaultBodyLimit(c, next);
  });
  app.use('/api/pa/*', async (c, next) => {
    const path = new URL(c.req.url).pathname;
    const contentType = c.req.header('Content-Type')?.split(';')[0]?.trim();
    const isAttachmentUpload = c.req.method === 'POST' && channelAttachmentRoute.test(path);
    if (
      c.req.method !== 'GET' &&
      (c.req.header('Sec-Fetch-Site') === 'cross-site' ||
        (isAttachmentUpload
          ? contentType !== 'multipart/form-data'
          : contentType !== 'application/json'))
    )
      return c.json({ error: 'Expected a local JSON request' }, 403);
    await next();
  });
  app.use('/api/pa/*', async (c, next) => {
    if (!deps.enabled || deps.enabled()) {
      await next();
      return;
    }
    const path = new URL(c.req.url).pathname;
    if (c.req.method === 'GET' && path === '/api/pa/bots') return c.json({ bots: [], agents: [], enabled: false });
    if (c.req.method === 'GET' && path === '/api/pa/jobs') return c.json({ jobs: [], enabled: false });
    return c.json({ error: 'Assistants are turned off' }, 409);
  });

  if (deps.channel) registerChannelRoutes(app, deps.channel,deps.groupOperations);

  const workspace = (body: Record<string, unknown>): string | null => {
    const id = field(body, 'workspaceId', 256, true);
    if (!id) return null;
    if (deps.workspaceExists && !deps.workspaceExists(id)) throw new Error('Unknown workspace');
    return id;
  };
  /** Creates the conversation now when it can; a failure is reported on the
   *  bot (conversationError) and retried by the engine. */
  const converse = async (botId: string): Promise<string | null> => {
    if (!deps.conversations) return null;
    try {
      await deps.conversations.ensure(botId);
      return null;
    } catch (error) {
      return errorText(error);
    }
  };
  const job = (j: PaJob) => ({
    ...j,
    /** The old job chat (read-only history), else the bot's conversation. */
    sessionId: j.sessionId ?? store.getBotRecord(j.botId)?.sessionId ?? null,
    historySessionId: j.sessionId,
  });

  // ── bots ──────────────────────────────────────────────────────────────────

  app.get('/api/pa/bots', async (c) => {
    const agents = deps.listAgents();
    const support = deps.agentTools
      ? await deps.agentTools.support(agents.map((a) => a.id), deps.agentCheckWaitMs ?? AGENT_CHECK_WAIT_MS)
      : null;
    return c.json({
      bots: store.listBots().map((b) => engine.view(b)),
      agents: agents.map((a) => botAgentOption(a, support?.get(a.id) ?? 'unknown')),
      settings: { workerStallMinutes: engine.workerStallMinutes() },
    });
  });
  /** Assistant settings: minutes without Worker output before its bot is told. */
  app.get('/api/pa/settings', (c) => c.json({ workerStallMinutes: engine.workerStallMinutes() }));
  app.put('/api/pa/settings', async (c) => {
    try {
      const body = await c.req.json<Record<string, unknown>>();
      return c.json({ workerStallMinutes: engine.setWorkerStallMinutes(Number(body.workerStallMinutes)) });
    } catch (e) {
      return c.json({ error: errorText(e) }, 400);
    }
  });
  app.post('/api/pa/bots', async (c) => {
    try {
      const body = await c.req.json<Record<string, unknown>>();
      const agentId = field(body, 'agentId', 256);
      const look = botAppearance(body);
      if ('error' in look) return c.json({ error: look.error }, 400);
      const { bot, conversationError } = await createOwnerBot(deps, {
        agentId,
        name: field(body, 'name', 120),
        instructions: field(body, 'instructions', 8000, true),
        modelId: field(body, 'modelId', 256, true) || null,
        effort: field(body, 'effort', 128, true) || null,
        workspaceId: workspace(body),
        ...look,
      });
      return c.json(
        { bot: engine.view(bot), ...(conversationError ? { conversationError } : {}) },
        201,
      );
    } catch (e) {
      return c.json({ error: errorText(e) }, 400);
    }
  });
  app.get('/api/pa/bots/:id', (c) => {
    if (!store.getBot(c.req.param('id'))) return c.json({ error: 'Bot not found' }, 404);
    const limit = Number(c.req.query('limit') ?? '') || undefined;
    const detail = engine.detail(c.req.param('id'), { ...(limit ? { limit: Math.min(limit, 2000) } : {}) });
    return c.json(deps.channel?.available(c.req.param('id')) ? {...detail, capabilities:{channelVersion:1}} : detail);
  });
  app.patch('/api/pa/bots/:id', async (c) => {
    try {
      const body = await c.req.json<Record<string, unknown>>();
      const id = c.req.param('id');
      if (!store.getBot(id)) return c.json({ error: 'Assistant not found' }, 404);
      const look = botAppearance(body);
      if ('error' in look) return c.json({ error: look.error }, 400);
      if (typeof body.instructions !== 'string' && typeof body.workspaceId !== 'string' && !look.icon && !look.color)
        return c.json({ error: 'Expected instructions, workspaceId, icon or color' }, 400);
      if (typeof body.instructions === 'string')
        store.updateBotInstructions(id, field(body, 'instructions', 8000, true));
      if (look.icon || look.color) store.setBotAppearance(id, look);
      if (typeof body.workspaceId === 'string') {
        // The conversation follows to the new workspace on its next turn.
        store.setBotWorkspace(id, workspace(body) ?? field(body, 'workspaceId', 256));
        engine.wake();
        const conversationError = await converse(id);
        if (conversationError) return c.json({ bot: engine.view(store.requireBot(id)), conversationError });
      }
      return c.json({ bot: engine.view(store.requireBot(id)) });
    } catch (e) {
      return c.json({ error: errorText(e) }, 400);
    }
  });
  /** Pause (`{paused: true}`) or resume a bot. */
  app.post('/api/pa/bots/:id/pause', async (c) => {
    const id = c.req.param('id');
    if (!store.getBot(id)) return c.json({ error: 'Bot not found' }, 404);
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    if (typeof body.paused !== 'boolean') return c.json({ error: 'Expected paused' }, 400);
    return c.json({ bot: engine.view(engine.setPaused(id, body.paused)) });
  });
  /** Owner-local opt-in allowing this bot to join channels on the owner's other Gians (0.7.7). */
  app.put('/api/pa/bots/:botId/external-channels', async (c) => {
    const botId = c.req.param('botId');
    if (!store.getBot(botId)) return c.json({ error: 'Bot not found' }, 404);
    try {
      const parsed = botExternalChannelSettingSchema.parse(await c.req.json());
      const updated = store.setBotAllowExternalChannels(botId, parsed.allowExternalChannels);
      deps.broadcaster.broadcast?.({ type: 'pa:changed', bot_id: botId });
      return c.json(
        botExternalChannelSettingSchema.parse({ allowExternalChannels: updated.allowExternalChannels }),
      );
    } catch (e) {
      if (e instanceof ZodError || e instanceof SyntaxError) {
        return c.json({ error: 'Invalid external channel setting' }, 400);
      }
      return c.json({ error: errorText(e) }, 400);
    }
  });
  /** Deletes a bot. Its Task, conversation and Workers stay as history. */
  app.delete('/api/pa/bots/:id', (c) => {
    const id = c.req.param('id');
    if (!store.getBot(id)) return c.json({ error: 'Bot not found' }, 404);
    engine.deleteBot(id);
    return c.json({ deleted: true });
  });
  /** Creates the bot's conversation if it has none yet (for example after
   *  its Agent was not ready). */
  app.post('/api/pa/bots/:id/conversation', async (c) => {
    const id = c.req.param('id');
    if (!store.getBot(id)) return c.json({ error: 'Bot not found' }, 404);
    if (!deps.conversations) return c.json({ error: 'Bot conversations are unavailable' }, 409);
    try {
      const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
      const ws = workspace(body);
      if (ws) store.setBotWorkspace(id, ws);
      const bot = await deps.conversations.ensure(id);
      engine.wake();
      return c.json({ bot: engine.view(bot) });
    } catch (e) {
      const status = e instanceof PaNeedsWorkspace || e instanceof PaConversationConflict ? 409 : 400;
      return c.json({ error: errorText(e), bot: engine.view(store.requireBot(id)) }, status);
    }
  });
  /** IM: the owner's message is accepted at once, never refused as busy. */
  app.post('/api/pa/bots/:id/messages', async (c) => {
    const bot = store.getBot(c.req.param('id'));
    if (!bot) return c.json({ error: 'Bot not found' }, 404);
    try {
      const body = await c.req.json<Record<string, unknown>>();
      const jobId = field(body, 'jobId', 256, true) || null;
      const key=field(body,'key',192);
      const input = threadReplyRequestSchema.parse({
        clientKey: key, text: body.text ?? '', items: body.items, contextItems: body.contextItems,
        context_items: body.context_items, composer_document: body.composer_document,
      });
      const event = engine.sendUser(bot.id, input.text, key, jobId, { ...input, localOwner: true });
      return c.json({ event: { ...event, delivery: paDelivery(event) } }, 202);
    } catch (e) {
      if (e instanceof ChannelError) return c.json({ error: e.message }, e.status);
      return c.json({ error: errorText(e) }, deps.channel?.available(bot.id) && /idempotency key/.test(errorText(e)) ? 409 : 400);
    }
  });
  app.get('/api/pa/bots/:id/events', (c) => {
    const bot = store.getBot(c.req.param('id'));
    if (!bot) return c.json({ error: 'Bot not found' }, 404);
    const limit = Math.min(Number(c.req.query('limit') ?? '') || 300, 2000);
    const jobId = c.req.query('jobId');
    return c.json({
      events: store
        .events(bot.id, { limit, ...(jobId ? { jobId } : {}) })
        .map((e) => ({ ...e, delivery: paDelivery(e) })),
    });
  });
  /** The owner answers a Needs-you item; the answer goes back to the bot. */
  app.post('/api/pa/bots/:id/asks/:askId/answer', async (c) => {
    const bot = store.getBot(c.req.param('id'));
    if (!bot) return c.json({ error: 'Bot not found' }, 404);
    try {
      const body = await c.req.json<Record<string, unknown>>();
      if ('answer' in body && 'optionId' in body) return c.json({ error: 'Choose one answer or optionId' }, 400);
      const { ask, event } = 'optionId' in body
        ? engine.answerAskOption(bot.id, c.req.param('askId'), field(body, 'optionId', 512))
        : engine.answerAsk(bot.id, c.req.param('askId'), field(body, 'answer', 8000));
      return c.json({ ask, event: { ...event, delivery: paDelivery(event) } });
    } catch (e) {
      return c.json({ error: errorText(e) }, 409);
    }
  });
  /** Opens a work item in the bot. */
  app.post('/api/pa/bots/:id/work', async (c) => {
    const bot = store.getBot(c.req.param('id'));
    if (!bot) return c.json({ error: 'Bot not found' }, 404);
    try {
      const body = await c.req.json<Record<string, unknown>>();
      const title = field(body, 'title', 240);
      const key = body.key === undefined ? undefined : field(body, 'key', 192);
      const { job: opened, created } = engine.openWork(bot.id, {
        title,
        goal: field(body, 'goal', 8000, true) || title,
        ...(key ? { key } : {}),
      });
      return c.json({ job: job(opened) }, created ? 201 : 200);
    } catch (e) {
      return c.json({ error: errorText(e) }, 400);
    }
  });
  // ── Activity, by task ───────────────────────────────────────────────────
  app.get('/api/pa/bots/:id/activity', (c) => {
    if (!store.getBot(c.req.param('id'))) return c.json({ error: 'Bot not found' }, 404);
    if (!deps.activity) return c.json({ error: 'Bot activity is unavailable' }, 409);
    return c.json(deps.activity.activity(c.req.param('id')));
  });
  app.get('/api/pa/bots/:id/tasks/:taskId', (c) => {
    if (!store.getBot(c.req.param('id'))) return c.json({ error: 'Bot not found' }, 404);
    if (!deps.activity) return c.json({ error: 'Bot activity is unavailable' }, 409);
    const detail = deps.activity.task(c.req.param('id'), c.req.param('taskId'));
    return detail ? c.json(detail) : c.json({ error: 'Task not found' }, 404);
  });

  // ── memory (the Memory tab) ──────────────────────────────────────────────
  app.get('/api/pa/bots/:id/memory', (c) => {
    const bot = store.getBot(c.req.param('id'));
    if (!bot) return c.json({ error: 'Bot not found' }, 404);
    if (!deps.memory) return c.json({ error: 'Bot memory is unavailable' }, 409);
    deps.memory.ensure(bot.id, bot.name);
    return c.json({ dir: deps.memory.dir(bot.id), files: deps.memory.list(bot.id) });
  });
  app.get('/api/pa/bots/:id/memory/file', (c) => {
    const bot = store.getBot(c.req.param('id'));
    if (!bot) return c.json({ error: 'Bot not found' }, 404);
    if (!deps.memory) return c.json({ error: 'Bot memory is unavailable' }, 409);
    try {
      return c.json(deps.memory.read(bot.id, c.req.query('path') ?? ''));
    } catch (e) {
      return c.json({ error: errorText(e) }, e instanceof PaMemoryError && /not found/.test(errorText(e)) ? 404 : 400);
    }
  });
  app.put('/api/pa/bots/:id/memory/file', async (c) => {
    const bot = store.getBot(c.req.param('id'));
    if (!bot) return c.json({ error: 'Bot not found' }, 404);
    if (!deps.memory) return c.json({ error: 'Bot memory is unavailable' }, 409);
    try {
      const body = await c.req.json<Record<string, unknown>>();
      if (typeof body.path !== 'string' || typeof body.content !== 'string')
        return c.json({ error: 'Expected path and content' }, 400);
      const file = deps.memory.write(bot.id, bot.name, body.path, body.content);
      deps.broadcaster.broadcast?.({ type: 'pa:changed', bot_id: bot.id });
      return c.json(file);
    } catch (e) {
      return c.json({ error: errorText(e) }, 400);
    }
  });
  app.get('/api/pa/bots/:id/connectors', (c) =>
    c.json({ available: !!deps.connectors, bindings: deps.connectors?.listForBot(c.req.param('id')) ?? [] }),
  );
  app.post('/api/pa/bots/:id/connectors', async (c) => {
    if (!deps.connectors) return c.json({ error: 'Requires a loopback Host' }, 403);
    try {
      const body = await c.req.json<Record<string, unknown>>();
      if (body.wake !== undefined && typeof body.wake !== 'boolean')
        return c.json({ error: 'Invalid wake policy' }, 400);
      c.header('Cache-Control', 'no-store');
      return c.json(deps.connectors.create(c.req.param('id'), field(body, 'name', 120), body.wake === true), 201);
    } catch (e) {
      return c.json({ error: errorText(e) }, e instanceof PaConnectorError ? e.status : 400);
    }
  });
  app.post('/api/pa/bots/:id/connectors/:binding/rotate', async c => {
    if (!deps.connectors) return c.json({ error: 'Requires a loopback Host' }, 403);
    try {
      const body = await c.req.json<Record<string, unknown>>();
      if (typeof body.wake !== 'boolean') return c.json({ error: 'Invalid wake policy' }, 400);
      c.header('Cache-Control', 'no-store');
      return c.json(deps.connectors.rotateAsOwner(c.req.param('id'), c.req.param('binding'), body.wake));
    } catch (e) {
      return c.json({ error: errorText(e) }, e instanceof PaConnectorError ? e.status : 400);
    }
  });
  app.post('/api/pa/bots/:id/connectors/:binding/revoke', (c) =>
    c.json({ revoked: deps.connectors?.revoke(c.req.param('id'), c.req.param('binding')) ?? false }),
  );

  // ── work items (the pre-0.7 job API) ──────────────────────────────────────

  app.get('/api/pa/jobs', (c) => c.json({ jobs: store.listJobs(c.req.query('botId')).map(job) }));
  /** Opens a work item; with `workspaceId`, a bot without a conversation
   *  gets one there. The work item has no chat of its own. */
  app.post('/api/pa/jobs', async (c) => {
    try {
      const body = await c.req.json<Record<string, unknown>>();
      const bot = store.getBot(field(body, 'botId', 256));
      if (!bot) return c.json({ error: 'Assistant not found' }, 404);
      const title = field(body, 'title', 240);
      const goal = field(body, 'goal', 8000, true) || title;
      const ws = workspace(body);
      // The first project chosen for a bot becomes its workspace.
      if (ws && !bot.workspaceId) store.setBotWorkspace(bot.id, ws);
      const key = body.key === undefined ? undefined : field(body, 'key', 192);
      const { job: opened, created } = engine.openWork(bot.id, { title, goal, ...(key ? { key } : {}) });
      const conversationError = store.requireBot(bot.id).sessionId ? null : await converse(bot.id);
      return c.json(
        { job: job(store.requireJob(opened.id)), ...(conversationError ? { conversationError } : {}) },
        created ? 201 : 200,
      );
    } catch (e) {
      return c.json({ error: errorText(e) }, 400);
    }
  });
  app.get('/api/pa/jobs/:id', (c) => {
    const found = store.getJob(c.req.param('id'));
    if (!found) return c.json({ error: 'Job not found' }, 404);
    const bot = store.getBotRecord(found.botId)!;
    let executor;
    try {
      executor = deps.sessions.getSession(found.sessionId ?? bot.sessionId ?? '').executor;
    } catch {
      /* Preserve audit for removed sessions. */
    }
    return c.json({
      job: job(found),
      executor,
      turnAnchors: store.turnAnchors(bot.id),
      interactions: engine.interactions(bot.id),
      assignments: store.listAssignments(bot.id, found.id),
      timers: store.timers(bot.id, found.id),
      events: store.events(bot.id, { jobId: found.id }).map((e) => ({ ...e, delivery: paDelivery(e) })),
    });
  });
  app.post('/api/pa/jobs/:id/messages', async (c) => {
    const found = store.getJob(c.req.param('id'));
    if (!found) return c.json({ error: 'Job not found' }, 404);
    if (found.status === 'done' || found.status === 'cancelled') return c.json({ error: 'Job is closed' }, 409);
    try {
      const body = await c.req.json<Record<string, unknown>>();
      const event = engine.sendUser(found.botId, field(body, 'text', 32000), field(body, 'key', 192), found.id);
      return c.json({ event: { ...event, delivery: paDelivery(event) } }, 202);
    } catch (e) {
      return c.json({ error: errorText(e) }, 400);
    }
  });
  // Connectors belong to the bot; the job routes reach the job's bot.
  app.get('/api/pa/jobs/:id/connectors', (c) => {
    const found = store.getJob(c.req.param('id'));
    return c.json({
      available: !!deps.connectors,
      bindings: found ? (deps.connectors?.list(found.botId) ?? []) : [],
    });
  });
  app.post('/api/pa/jobs/:id/connectors', async (c) => {
    if (!deps.connectors) return c.json({ error: 'Requires a loopback Host' }, 403);
    const found = store.getJob(c.req.param('id'));
    if (!found) return c.json({ error: 'Job not found' }, 404);
    try {
      const body = await c.req.json<Record<string, unknown>>();
      if (body.wake !== undefined && typeof body.wake !== 'boolean')
        return c.json({ error: 'Invalid wake policy' }, 400);
      c.header('Cache-Control', 'no-store');
      return c.json(
        deps.connectors.create(found.botId, field(body, 'name', 120), body.wake === true, found.id),
        201,
      );
    } catch (e) {
      return c.json({ error: errorText(e) }, e instanceof PaConnectorError ? e.status : 400);
    }
  });
  app.post('/api/pa/jobs/:id/connectors/:binding/revoke', (c) => {
    const found = store.getJob(c.req.param('id'));
    return c.json({
      revoked: found ? (deps.connectors?.revoke(found.botId, c.req.param('binding')) ?? false) : false,
    });
  });
  /** Stops a work item and its Workers; the bot keeps running. */
  app.post('/api/pa/jobs/:id/cancel', async (c) => {
    const found = store.getJob(c.req.param('id'));
    if (!found) return c.json({ error: 'Job not found' }, 404);
    if (found.status === 'done') return c.json({ error: 'Job already completed' }, 409);
    const result = await engine.cancelJob(found.id);
    return c.json({ ...result, job: job(result.job) });
  });
}
