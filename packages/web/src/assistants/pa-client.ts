/** Read side of the Personal Assistants API (`/api/pa/*`), typed for the
 *  surfaces that show an assistant's work outside its own page. */
import type { BotAgentSupport } from '@gian/shared';
import { loadPaResource } from '../api.js';
import { botAgents, type BotAgent } from '../bots/bots-client.js';
import { runCancelPaJob } from '../operations/bots.js';

export type PaJobStatus = 'open' | 'working' | 'waiting' | 'needs_user' | 'done' | 'cancelled';
export type PaAssignmentStatus = 'active' | 'pending' | 'completed' | 'failed' | 'stopped' | 'unknown';

export interface PaJobSummary {
  id: string;
  botId: string;
  title: string;
  goal: string;
  sessionId: string;
  status: PaJobStatus;
  outcome?: string;
  summary?: string;
  createdAt: number;
  updatedAt: number;
}

export interface PaAssignment {
  id: string;
  jobId: string;
  sessionId: string;
  title: string;
  agentId: string | null;
  modelId: string | null;
  /** Current Host field; older projections used modelId. */
  model?: string | null;
  effort: string | null;
  reason: string | null;
  status: PaAssignmentStatus;
  outcome?: string | null;
  report?: string | null;
  /** Why its message was set aside: it stays in the Worker's queue until
   *  somebody sends or removes it. */
  waitingForDecision?: string;
  createdAt: number;
  updatedAt: number;
}

export interface PaTimer {
  id: string;
  key: string;
  dueAt: number;
  note: string;
  assignmentId: string | null;
  status: 'scheduled' | 'fired' | 'cancelled';
}

/** A request waiting on the owner in an assistant's job: a Worker's (or
 *  the assistant's own) approval or question. */
export interface PaInteraction {
  id: string;
  sessionId: string;
  turnId: string;
  description: string;
  title?: string;
  /** The exact command or target, "Tool\n{json}" or plain text. */
  subject?: string;
  category?: string;
  toolName?: string;
  /** A question needs answers, not Allow/Deny: it is answered in its chat. */
  question?: boolean;
  interactionKind?: string;
  nativeOptions?: Array<{ optionId: string; label: string; kind: string }>;
}

/** One thing that happened in a job: an owner message, a Worker report or
 *  progress note, a follow-up, a connector delivery. */
export interface PaJobEvent {
  id: string;
  /** "settled:<assignment id>" for a Worker's final report. */
  key?: string;
  source: string;
  kind: string;
  payload: Record<string, unknown>;
  state: string;
  createdAt: number;
}

export interface PaJobDetail {
  job: PaJobSummary;
  assignments: PaAssignment[];
  timers: PaTimer[];
  /** Older Hosts omit it. */
  interactions?: PaInteraction[];
  events?: PaJobEvent[];
}

function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  return loadPaResource<T>(path, signal);
}

export async function loadPaJobs(signal?: AbortSignal): Promise<PaJobSummary[]> {
  const body = await getJson<{ jobs?: PaJobSummary[] }>('/api/pa/jobs', signal);
  return Array.isArray(body.jobs) ? body.jobs : [];
}

export async function loadPaJob(jobId: string, signal?: AbortSignal): Promise<PaJobDetail> {
  const body = await getJson<Partial<PaJobDetail>>(`/api/pa/jobs/${encodeURIComponent(jobId)}`, signal);
  if (!body.job) throw new Error('Job not found');
  return {
    job: body.job,
    assignments: Array.isArray(body.assignments) ? body.assignments : [],
    timers: Array.isArray(body.timers) ? body.timers : [],
    // The owner's pending decisions and what happened: the Needs-you card
    // and the Summary read them.
    interactions: Array.isArray(body.interactions) ? body.interactions : [],
    events: Array.isArray(body.events) ? body.events : [],
  };
}

export interface PaBotSummary {
  id: string;
  name: string;
  agentId: string;
  /** `no` when the bot's Agent can't run bots (older Hosts omit it). */
  agentCanRunBots?: BotAgentSupport;
  /** The owner's pick for its tile. */
  icon?: string;
  color?: string;
}

export interface PaBotDetail extends PaBotSummary {
  instructions: string;
}

/** Assistants plus the Agents an assistant may run on, each saying whether
 *  it can run bots. */
export async function loadPaDirectory(signal?: AbortSignal): Promise<{
  bots: PaBotDetail[];
  agents: BotAgent[];
  /** False while the Assistants preview is turned off on this Host. */
  enabled: boolean;
}> {
  const body = await getJson<{ bots?: PaBotDetail[]; agents?: BotAgent[]; enabled?: boolean }>(
    '/api/pa/bots', signal);
  return {
    bots: Array.isArray(body.bots) ? body.bots : [],
    agents: botAgents(body.agents),
    enabled: body.enabled !== false,
  };
}

/** Stops an assistant's work and its Workers. */
export async function cancelPaJob(jobId: string): Promise<{ stopErrors: string[] }> {
  const result = await runCancelPaJob({ jobId });
  return { stopErrors: Array.isArray(result.stopErrors) ? result.stopErrors : [] };
}

/** Closes a task only while nobody works on it and nothing has happened for a
 *  while (v0.8.8): it never stops a Worker. False: somebody has begun since,
 *  and it stays as it is. */
export async function cancelOldPaJob(jobId: string): Promise<boolean> {
  return (await runCancelPaJob({ jobId, onlyIfOld: true })).stays !== true;
}

export interface PaConnectorBinding {
  id: string;
  name: string;
  wake: boolean;
}

export async function loadPaConnectors(jobId: string, signal?: AbortSignal): Promise<{
  available: boolean;
  bindings: PaConnectorBinding[];
}> {
  const body = await getJson<{ available?: boolean; bindings?: PaConnectorBinding[] }>(
    `/api/pa/jobs/${encodeURIComponent(jobId)}/connectors`, signal);
  return { available: body.available === true, bindings: Array.isArray(body.bindings) ? body.bindings : [] };
}
