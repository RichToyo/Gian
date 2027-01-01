/**
 * The bots API (0.7 bots, docs/bots-design.md "Implementation notes"): a
 * bot has one conversation with the owner; owner messages go through the
 * bot's queue and report sent / seen / failed; Needs-you items (asks) are
 * answered here; `GET /api/pa/bots/:id` is everything the conversation and
 * its Summary show.
 */
import type { ComposerSendFields } from '../im-composer/model.js';
import type { BotAgentSupport, PaBotActivityView, Schedule } from '@gian/shared';
import type { PaAssignment, PaInteraction, PaJobStatus, PaTimer } from '../assistants/pa-client.js';
import type { IdentityLook } from '../identity/looks.js';
import { officialAgent } from '../agents/official-agents.js';
import { loadPaResource } from '../api.js';
import {
  runAnswerBotAsk, runCreateBot, runCreateBotConnector, runDeleteBot, runEnsureBotConversation,
  runPauseBot, runRotateBotConnector, runRevokeBotConnector, runSaveBotMemoryFile, runSendBotMessage, runSwitchBotAgent,
  runUpdateBotConnector, runUpdateBotDescription, runUpdateBotInstructions, runUpdateBotLook, runUpdateBotName, runUpdateBotWorkspace,
} from '../operations/bots.js';
import { hostTime } from '../utils/host-time.js';
import type { BotFront } from './quick-replies.js';

export type BotActivity = 'idle' | 'working' | 'needs_you' | 'paused';
export type BotDelivery = 'sent' | 'seen' | 'failed' | 'cancelled';

export interface BotView {
  id: string;
  name: string;
  instructions: string;
  agentId: string;
  /** Its next turn runs on another agent (`agentId` already), its conversation
   *  is still the one before's. A Host that can't switch omits it. */
  pendingAgentId?: string;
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
  /** Its quick first replies (v0.8.6); an older Host omits it. */
  front?: BotFront;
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

/** What a bot asks the owner. A Host says it in its own words: `hostAsk` reads them. */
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
}

/** An event a connector sent, without what was in it. */
export interface BotConnectorEvent {
  time: string;
  /** Empty when it could not be read. */
  kind: string;
  result: 'ok' | 'listed' | 'pending' | 'failed' | 'ambiguous' | 'repeated' | 'refused';
  reason?: string;
  /** The same thing so many times in a row. */
  count?: number;
}

/** One bot's side of a connector that sends events (docs/connectors-custom-api.md). */
export interface BotConnector {
  id: string;
  name: string;
  description?: string;
  icon?: string;
  /** Events are messages to the bot. Otherwise they are only listed. */
  wake: boolean;
  created_at?: string;
  lastHeartbeatAt?: string | null;
  /** Of the last event the Host took, heartbeats included. */
  lastEventAt?: string | null;
  /** The newest first. */
  recentEvents?: BotConnectorEvent[];
  /** Each reads one event from stdin and the token from its file. */
  send_command?: string;
  curl_command?: string;
  /** Where it ends by itself (v0.8.8), if it does, and how far it is. */
  expires_at?: string | null;
  max_events?: number | null;
  accepted_events?: number;
  remaining_events?: number | null;
  /** It ended: nothing starts it again. `revocation_reason` says by what. */
  revoked_at?: string | null;
  revocation_reason?: 'ttl_expired' | 'max_events_reached' | (string & {});
}

export interface BotConnectorList {
  bindings: BotConnector[];
  /** What the Host allows, and how much of it is used. Older Hosts say neither. */
  limits?: { connectors: number; connectors_per_bot: number; events_per_minute: number; event_bytes: number; data_bytes: number };
  usage?: { connectors: number; events_last_minute: number };
}

export interface BotConnectorChange { name?: string; description?: string; icon?: string; wake?: boolean }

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
  /** What it starts with. */
  defaults?: { model?: string };
  enabled?: boolean;
}

/** The Agents a Host lists for bots. It learns that one takes no tools from it
 *  when that Agent first runs; an official one is known before. */
export function botAgents(value: unknown): BotAgent[] {
  return list<BotAgent>(value).map(agent => (
    agent.canRunBots !== 'yes' && officialAgent(agent.pluginId ?? agent.proxy)?.noHostTools ? { ...agent, canRunBots: 'no' } : agent
  ));
}

export async function loadBots(signal?: AbortSignal): Promise<{ bots: BotView[]; agents: BotAgent[]; enabled: boolean }> {
  const body = await getJson<{ bots?: BotView[]; agents?: BotAgent[]; enabled?: boolean }>('/api/pa/bots', signal);
  return { bots: list<BotView>(body.bots), agents: botAgents(body.agents), enabled: body.enabled !== false };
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

/** A question on its way from a Host: one that still waits is `pending` or
 *  `open`, one nobody needs an answer to any more `cancelled` or `closed`; what
 *  is empty may be missing, and a moment is a number or a date in words. */
export type HostAsk = Pick<BotAsk, 'id' | 'botId' | 'question'> & { status: string; createdAt: number | string }
  & { [K in 'jobId' | 'sessionId' | 'interactionId' | 'answer']?: string | null } & { options?: string[] | null; answeredAt?: number | string | null };

export function hostAsk(raw: HostAsk): BotAsk {
  return {
    id: raw.id,
    botId: raw.botId,
    jobId: raw.jobId || null,
    question: raw.question ?? '',
    options: list<string>(raw.options),
    sessionId: raw.sessionId || null,
    interactionId: raw.interactionId || null,
    status: raw.status === 'open' || raw.status === 'pending' ? 'open' : raw.status === 'answered' ? 'answered' : 'closed',
    answer: raw.answer || null,
    createdAt: hostTime(raw.createdAt),
    answeredAt: hostTime(raw.answeredAt) || null,
  };
}

/** A bot's Worker on its way from a Host, with its moments as they come. */
type HostWorker = Omit<BotWorker, 'createdAt' | 'updatedAt'> & { createdAt: number | string; updatedAt: number | string };

export async function loadBot(botId: string, signal?: AbortSignal): Promise<BotDetail> {
  const body = await getJson<Omit<Partial<BotDetail>, 'asks' | 'workers'> & { asks?: HostAsk[]; workers?: HostWorker[] }>(botUrl(botId), signal);
  if (!body.bot) throw new Error('Bot not found');
  return {
    bot: body.bot,
    ...(body.executor ? { executor: body.executor } : {}),
    workItems: list<BotWorkItem>(body.workItems),
    workers: list<HostWorker>(body.workers).map(worker => ({ ...worker, createdAt: hostTime(worker.createdAt), updatedAt: hostTime(worker.updatedAt) })),
    followups: list<PaTimer>(body.followups),
    asks: list<HostAsk>(body.asks).map(hostAsk),
    interactions: list<PaInteraction>(body.interactions),
    events: list<BotEvent>(body.events),
    automations: list<Schedule>(body.automations),
    history: list<BotDetail['history'][number]>(body.history),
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

/** The owner's message, accepted at once (202) and delivered by the Host. */
export async function sendBotMessage(botId: string, text: string, key: string, fields: ComposerSendFields = {}): Promise<BotEvent> {
  const response: BotEvent | { event: BotEvent } = await runSendBotMessage({ botId, text, key, ...(Object.keys(fields).length ? { fields } : {}) });
  return 'event' in response ? response.event : response;
}

/** The Go Host answers with the question itself, the older one with `{ ask }`. */
export async function answerBotAsk(botId: string, askId: string, answer: string): Promise<BotAsk> {
  const response = await runAnswerBotAsk({ botId, askId, answer });
  return hostAsk('ask' in response ? response.ask : response);
}

export async function updateBotName(botId: string, name: string): Promise<BotView> {
  return (await runUpdateBotName({ botId, name })).bot;
}

/** From the bot's next turn on; a running one goes on with the agent it has. */
export async function switchBotAgent(botId: string, agentId: string): Promise<BotView> {
  return (await runSwitchBotAgent({ botId, agentId })).bot;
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

export async function loadBotConnectors(botId: string, signal?: AbortSignal): Promise<BotConnectorList> {
  const body = await getJson<Partial<BotConnectorList>>(`${botUrl(botId)}/connectors`, signal);
  return { ...body, bindings: list<BotConnector>(body.bindings) };
}

/** The token is given out here, once: whoever shows it is the only one who has it. */
export async function createBotConnector(
  botId: string, input: BotConnectorChange & { name: string; wake: boolean; ttl_seconds?: number; max_events?: number },
): Promise<{ binding: BotConnector; token: string | null }> {
  const { binding, token } = await runCreateBotConnector({ botId, ...input });
  return { binding, token: token.take() };
}

export async function updateBotConnector(botId: string, bindingId: string, change: BotConnectorChange): Promise<BotConnector> {
  return (await runUpdateBotConnector({ botId, bindingId, change })).binding;
}

export async function rotateBotConnector(botId: string, bindingId: string): Promise<{ binding: BotConnector; token: string | null }> {
  const { binding, token } = await runRotateBotConnector({ botId, bindingId });
  return { binding, token: token.take() };
}

export async function revokeBotConnector(botId: string, bindingId: string): Promise<boolean> {
  return (await runRevokeBotConnector({ botId, bindingId })).revoked === true;
}

/** What people read under the bot's name in Slack; the Host never says what
 *  stands there now. */
export async function updateBotDescription(botId: string, description: string): Promise<void> {
  await runUpdateBotDescription({ botId, description });
}

/** Deletes a bot. Its Task, conversation and Workers stay as history. With
 *  `withSlackApp` its app in Slack goes as well; the answer says whether. */
export function deleteBot(botId: string, withSlackApp = false): ReturnType<typeof runDeleteBot> {
  return runDeleteBot({ botId, withSlackApp });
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

/** Where the Host stopped reading a file: a long one comes in parts. */
type MemoryNext = { line: number; column: number } | null;

/** A memory file, whole: what is shown here is also what a save writes. */
export async function loadBotMemoryFile(botId: string, path: string, signal?: AbortSignal): Promise<{ content: string }> {
  const url = `${botUrl(botId)}/memory/file?path=${encodeURIComponent(path)}`;
  let content = '';
  let from: MemoryNext = null;
  do {
    const part: { content: string; next?: MemoryNext } = await getJson(from ? `${url}&line=${from.line}&column=${from.column}` : url, signal);
    const next = part.next ?? null;
    if (next && from && (next.line < from.line || (next.line === from.line && next.column <= from.column))) throw new Error(`${path} could not be read to its end`);
    content += part.content;
    from = next;
  } while (from);
  return { content };
}

export async function saveBotMemoryFile(botId: string, path: string, content: string): Promise<void> {
  await runSaveBotMemoryFile({ botId, path, content });
}
