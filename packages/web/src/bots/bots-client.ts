/**
 * The bots API (0.7 bots, docs/bots-design.md "Implementation notes"): a
 * bot has one conversation with the owner; owner messages go through the
 * bot's queue and report sent / seen / failed; Needs-you items (asks) are
 * answered here; `GET /api/pa/bots/:id` is everything the conversation and
 * its Summary show.
 */
import type { ComposerSendFields } from '../im-composer/model.js';
import type { BotAgentSupport, PaBotActivityView, PaTaskDetail, Schedule } from '@gian/shared';
import type { BotChannelCapabilities } from '@gian/shared/bot-channel';
import type { PaAssignment, PaInteraction, PaJobStatus, PaTimer } from '../assistants/pa-client.js';
import type { IdentityLook } from '../identity/looks.js';
import { loadPaResource } from '../api.js';
import {
  runAnswerBotAsk, runCreateBot, runCreateBotConnector, runDeleteBot, runEnsureBotConversation, runOpenBotWork,
  runPauseBot, runRotateBotConnector, runRevokeBotConnector, runSaveBotMemoryFile, runSaveBotSettings, runSendBotMessage,
  runUpdateBotInstructions, runUpdateBotLook, runUpdateBotName, runUpdateBotWorkspace,
} from '../operations/bots.js';

export type BotActivity = 'idle' | 'working' | 'needs_you' | 'paused';
export type BotDelivery = 'sent' | 'seen' | 'failed' | 'cancelled';

export interface BotView {
  id: string;
  name: string;
  instructions: string;
  agentId: string;
  modelId: string | null;
  effort: string | null;
  createdAt: number;
  /** The bot's one conversation; null until the Host could create it. */
  sessionId: string | null;
  workspaceId: string | null;
  taskId: string | null;
  /** Why the conversation could not be created yet. */
  conversationError: string | null;
  /** Whether the bot's Agent can run bots: `no` when its Proxy doesn't give
   *  it the Gian tools. Older Hosts omit it. */
  agentCanRunBots?: BotAgentSupport;
  homeWorkspaceId: string | null;
  pausedAt: number | null;
  deletedAt: number | null;
  activity: BotActivity;
  /** Owner messages Gian accepted that the bot has not received yet. */
  unseenMessages: number;
  activeWorkers: number;
  /** Workers whose last turn ended by asking something. */
  workersAwaitingReply?: number;
  /** May join channels on the owner's other Gians (0.7.7; default off;
   *  `/api/pa/bots` sends it). An older Host omits it: the toggle stays hidden. */
  allowExternalChannels?: boolean;
  mcpOptOuts?: string[];
  openAsks: number;
  openWorkItems: number;
  /** Why the bot's native session will be started fresh next. */
  rotateReason?: string | null;
  /** The nightly memory review Automation. */
  reviewScheduleId?: string | null;
  /** The bot's memory folder (MEMORY.md, journal/, notes/). */
  memoryDir?: string | null;
  memoryUpdatedAt?: number | null;
  /** The owner's pick for its tile (`@gian/shared` bot-appearance sets). */
  icon?: string;
  color?: string;
  look?: IdentityLook | null;
}

export interface BotEvent {
  id: string;
  botId: string;
  jobId: string | null;
  source: 'worker' | 'timer' | 'connector' | 'user' | 'bot' | string;
  kind: string;
  key: string;
  payload: Record<string, unknown>;
  wake: boolean;
  state: string;
  error: string | null;
  createdAt: number;
  /** When the bot's conversation received it. */
  seenAt: number | null;
  delivery: BotDelivery;
}

export interface BotAsk {
  id: string;
  botId: string;
  jobId: string | null;
  question: string;
  options: string[];
  /** The Worker request the question is about, if any. */
  sessionId: string | null;
  interactionId: string | null;
  status: 'open' | 'answered' | 'closed';
  answer: string | null;
  createdAt: number;
  answeredAt: number | null;
}

export interface BotWorkItem {
  id: string;
  botId: string;
  title: string;
  goal: string;
  status: PaJobStatus;
  outcome?: string;
  summary?: string;
  sessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface BotWorker extends PaAssignment {
  botId?: string;
}

export interface BotDetail {
  bot: BotView;
  executor?: string;
  workItems: BotWorkItem[];
  workers: BotWorker[];
  followups: PaTimer[];
  asks: BotAsk[];
  interactions: PaInteraction[];
  events: BotEvent[];
  automations: Schedule[];
  /** Pre-0.7 job chats, read-only. */
  history: Array<{ jobId: string; title: string; sessionId: string }>;
  /** `channelVersion: 1` once the Host projects this bot's conversation as
   *  a channel with threads (0.7.3). Absent: the flat conversation. */
  capabilities?: BotChannelCapabilities;
}

export interface BotConnector {
  managed?: boolean;
  send_command?: string;
  description?: string;
  creatorBotId?: string | null;
  createdAt?: number;
  lastEventAt?: number | null;
  id: string;
  name: string;
  wake: boolean;
}

export function connectorSummary(binding: BotConnector, botName: string, t: ReturnType<typeof import('../i18n/index.js').useT>): string {
  return [
    t('connectors.addedBy').replace('{bot}', botName),
    binding.description,
    binding.createdAt == null ? '' : t('connectors.createdAt').replace('{time}', new Date(binding.createdAt).toLocaleString()),
    t(binding.lastEventAt == null ? 'connectors.awaiting' : 'connectors.receiving'),
    binding.lastEventAt == null ? '' : t('connectors.lastEvent').replace('{time}', new Date(binding.lastEventAt).toLocaleString()),
  ].filter(Boolean).join(' · ');
}

function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  return loadPaResource<T>(path, signal);
}

const botUrl = (botId: string) => `/api/pa/bots/${encodeURIComponent(botId)}`;
const list = <T>(value: unknown): T[] => (Array.isArray(value) ? value as T[] : []);

export interface BotAgent {
  id: string;
  name: string;
  pluginId?: string;
  proxy?: string | null;
  /** Whether a bot can run on it (older Hosts omit it: not known). */
  canRunBots?: BotAgentSupport;
}

export async function loadBots(signal?: AbortSignal): Promise<{ bots: BotView[]; agents: BotAgent[]; enabled: boolean }> {
  const body = await getJson<{ bots?: BotView[]; agents?: BotAgent[]; enabled?: boolean }>('/api/pa/bots', signal);
  return { bots: list<BotView>(body.bots), agents: list<BotAgent>(body.agents), enabled: body.enabled !== false };
}

/** A bot's pre-0.7 job chat, kept as read-only history. */
export interface BotHistoryChat {
  botId: string;
  jobId: string;
  title: string;
  sessionId: string;
}

/** Every bot's pre-0.7 job chats (the work items that have their own chat). */
export async function loadBotHistory(signal?: AbortSignal): Promise<BotHistoryChat[]> {
  const body = await getJson<{ jobs?: Array<{ id: string; botId: string; title: string; historySessionId?: string | null }> }>('/api/pa/jobs', signal);
  return list<{ id: string; botId: string; title: string; historySessionId?: string | null }>(body.jobs)
    .filter(job => typeof job.historySessionId === 'string' && job.historySessionId.length > 0)
    .map(job => ({ botId: job.botId, jobId: job.id, title: job.title, sessionId: job.historySessionId! }));
}

/** A new bot; the Host gives it its one conversation right away (or says
 *  why it could not yet). */
export async function createBot(input: { name: string; agentId: string; instructions: string; workspaceId?: string; icon?: string; color?: string }): Promise<{ bot: BotView; conversationError?: string }> {
  return await runCreateBot(input);
}

/** Creates the bot's conversation when it has none yet. */
export async function ensureBotConversation(botId: string): Promise<BotView> {
  return (await runEnsureBotConversation({ botId })).bot;
}

export async function loadBot(botId: string, signal?: AbortSignal): Promise<BotDetail> {
  const body = await getJson<Partial<BotDetail>>(botUrl(botId), signal);
  if (!body.bot) throw new Error('Bot not found');
  return {
    bot: body.bot,
    ...(body.executor ? { executor: body.executor } : {}),
    workItems: list<BotWorkItem>(body.workItems),
    workers: list<BotWorker>(body.workers),
    followups: list<PaTimer>(body.followups),
    asks: list<BotAsk>(body.asks),
    interactions: list<PaInteraction>(body.interactions),
    events: list<BotEvent>(body.events),
    automations: list<Schedule>(body.automations),
    history: list<BotDetail['history'][number]>(body.history),
    ...(body.capabilities?.channelVersion === 1 ? { capabilities: { channelVersion: 1 as const } } : {}),
  };
}

/** The bot's Activity, organised by task (`GET /api/pa/bots/:id/activity`).
 *  Lists a Host leaves out read as empty. */
export async function loadBotActivity(botId: string, signal?: AbortSignal): Promise<PaBotActivityView> {
  const body = await getJson<Partial<PaBotActivityView>>(`${botUrl(botId)}/activity`, signal);
  return {
    botId: body.botId ?? botId,
    activity: body.activity ?? 'idle',
    counts: {
      working: body.counts?.working ?? 0,
      needsYou: body.counts?.needsYou ?? 0,
      watching: body.counts?.watching ?? 0,
    },
    needsYou: list(body.needsYou),
    working: list(body.working),
    watching: list(body.watching),
    done: list(body.done),
    memoryUpdatedAt: body.memoryUpdatedAt ?? null,
    context: body.context ?? null,
  };
}

/** One task of the bot: its summary, the bot Agent's plan and its timeline. */
export async function loadBotTask(botId: string, taskId: string, signal?: AbortSignal): Promise<PaTaskDetail> {
  const body = await getJson<Partial<PaTaskDetail>>(`${botUrl(botId)}/tasks/${encodeURIComponent(taskId)}`, signal);
  if (!body.task) throw new Error('Task not found');
  return { task: body.task, plan: body.plan ?? null, entries: list(body.entries) };
}

/** The owner's message, accepted at once (202) and delivered by the Host. */
export async function sendBotMessage(botId: string, text: string, key: string, fields: ComposerSendFields = {}): Promise<BotEvent> {
  const response: BotEvent | { event: BotEvent } = await runSendBotMessage({ botId, text, key, ...(Object.keys(fields).length ? { fields } : {}) });
  return 'event' in response ? response.event : response;
}

export async function answerBotAsk(botId: string, askId: string, answer: string): Promise<BotAsk> {
  return (await runAnswerBotAsk({ botId, askId, answer })).ask;
}

export async function updateBotName(botId: string, name: string): Promise<BotView> {
  return (await runUpdateBotName({ botId, name })).bot;
}

export async function updateBotInstructions(botId: string, instructions: string): Promise<BotView> {
  return (await runUpdateBotInstructions({ botId, instructions })).bot;
}

/** The bot's icon and colour. */
export async function updateBotLook(botId: string, look: { icon: string; color: string }): Promise<BotView> {
  return (await runUpdateBotLook({ botId, icon: look.icon, color: look.color })).bot;
}

/** Moves the bot (and its conversation on the next turn) to a workspace, or null for Bot home. */
export async function updateBotWorkspace(botId: string, workspaceId: string | null): Promise<BotView> {
  return (await runUpdateBotWorkspace({ botId, workspaceId })).bot;
}

/** Updates a bot's name, workspace, instructions, or look via PATCH /api/pa/bots/:id. */
export async function updateBot(
  botId: string,
  change: { name?: string; workspaceId?: string | null; instructions?: string; icon?: string; color?: string },
): Promise<BotView> {
  if (typeof change.name === 'string') {
    return updateBotName(botId, change.name);
  }
  if ('workspaceId' in change) {
    return updateBotWorkspace(botId, change.workspaceId ?? null);
  }
  if (typeof change.instructions === 'string') {
    return updateBotInstructions(botId, change.instructions);
  }
  if (typeof change.icon === 'string' && typeof change.color === 'string') {
    return updateBotLook(botId, { icon: change.icon, color: change.color });
  }
  throw new Error('No supported bot fields to update');
}

export async function pauseBot(botId: string, paused: boolean): Promise<BotView> {
  return (await runPauseBot({ botId, paused })).bot;
}

export async function loadBotConnectors(botId: string, signal?: AbortSignal): Promise<{ available: boolean; bindings: BotConnector[] }> {
  const body = await getJson<{ available?: boolean; bindings?: BotConnector[] }>(`${botUrl(botId)}/connectors`, signal);
  return { available: body.available === true, bindings: list<BotConnector>(body.bindings) };
}

export async function createBotConnector(botId: string, name: string, wake: boolean): Promise<{ binding: BotConnector; token: string }> {
  return await runCreateBotConnector({ botId, name, wake });
}

export function rotateBotConnector(botId: string, bindingId: string, wake: boolean) {
  return runRotateBotConnector({ botId, bindingId, wake });
}

export async function revokeBotConnector(botId: string, bindingId: string): Promise<boolean> {
  return (await runRevokeBotConnector({ botId, bindingId })).revoked === true;
}

/** Opens a work item in the bot. */
export async function openBotWork(botId: string, input: { title: string; goal: string; key: string }): Promise<BotWorkItem> {
  return (await runOpenBotWork({ botId, ...input })).job;
}

/** Deletes a bot. Its Task, conversation and Workers stay as history. */
export async function deleteBot(botId: string): Promise<void> {
  await runDeleteBot({ botId });
}

export interface BotMemoryFile {
  /** Relative to the memory folder, with `/` separators. */
  path: string;
  size: number;
  modifiedAt: number;
}

/** The bot's memory files: MEMORY.md, journal/YYYY-MM-DD.md, notes/. */
export async function loadBotMemory(botId: string, signal?: AbortSignal): Promise<{ dir: string; files: BotMemoryFile[] }> {
  const body = await getJson<{ dir?: string; files?: BotMemoryFile[] }>(`${botUrl(botId)}/memory`, signal);
  return { dir: body.dir ?? '', files: list<BotMemoryFile>(body.files) };
}

export async function loadBotMemoryFile(botId: string, path: string, signal?: AbortSignal): Promise<{ path: string; content: string; modifiedAt: number }> {
  return await getJson(`${botUrl(botId)}/memory/file?path=${encodeURIComponent(path)}`, signal);
}

export async function saveBotMemoryFile(botId: string, path: string, content: string): Promise<BotMemoryFile> {
  return await runSaveBotMemoryFile({ botId, path, content });
}

/** Bot settings: minutes without Worker output before its bot is told. */
export async function loadBotSettings(signal?: AbortSignal): Promise<{ workerStallMinutes: number }> {
  return await getJson<{ workerStallMinutes: number }>('/api/pa/settings', signal);
}

export async function saveBotSettings(input: { workerStallMinutes: number }): Promise<{ workerStallMinutes: number }> {
  return await runSaveBotSettings(input);
}
