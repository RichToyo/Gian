import { createHash } from 'node:crypto';
import {
  MAX_ARRAY_ITEMS,
  MAX_ATTACHMENT_BYTES,
  MAX_FILE_PREVIEW_BYTES,
  generateCanonicalId,
  redactRemoteText,
  redactRemoteConversationText,
  type RemoteAttention,
  type RemoteInteraction,
  type RemoteQueueEntry,
  type RemoteSentTranslation,
  type RemoteSession,
  type RemoteStateSnapshot,
  type RemoteTask,
  type RemoteTranscriptItem,
  type RemoteTranslation,
  type RemoteTranslationState,
} from '@gian/remote-protocol';
import {
  stripGianRolePrefix,
  stripManagerSystemPrefix,
  isTranslationConfigured,
  type EventEnvelope,
  type InputItem,
  type InteractionInput,
  type NativeApprovalOption,
  type MessageContextItem,
  type Session,
  type TranslationPreferences,
  type TranslationRecord,
  type UserAgent,
} from '@gian/shared';
import type { ApprovalRecord } from '../approval/manager.js';
import type { Db } from '../storage/db.js';
import type { SessionManager } from '../session/manager.js';
import type { TaskManager } from '../task/manager.js';
import type { EffectiveCapabilities } from '@gian/remote-protocol';
import type { QueueEntry } from '../queue/manager.js';
import { previewMimeForAttachment } from '../storage/attachments.js';
import { projectInteraction } from '../tool/projections.js';
import type { RemoteAttachmentService } from './attachment-stream.js';
import type { RemoteFileRefService } from './file-ref.js';

export const UNFILED_WORKSPACE_ID = '00000000-0000-4000-8000-000000000000';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Adds the wire.bots_v1 `bot` field to a user transcript item (RemoteBots.decorate). */
export type RemoteBotDecorator = (
  sessionId: string,
  item: Extract<RemoteTranscriptItem, { kind: 'user' }>,
  rawText: string,
) => Extract<RemoteTranscriptItem, { kind: 'user' }>;

/** Deterministic Remote DTO id for Host identifiers that are not already UUIDs. */
export function remoteStableUuid(kind: string, raw: string): string {
  if (UUID_RE.test(raw)) return raw;
  const digest = createHash('sha256').update(`gian.remote.${kind}:${raw}`).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const LEAK_KEYS = [
  'path',
  'worktree_path',
  'detected_worktree_path',
  'native_session_id',
  'runtime_profile',
  'runtime_profile_json',
  'cliPath',
  'token',
  'secret',
  'stderr',
  'stack',
];

export interface RemoteProjectionDeps {
  db: Db;
  sessions: SessionManager;
  tasks: TaskManager;
  host: { id: string; name: string; version: string };
  hostGeneration: string;
  listAgents?: () => Array<{
    id: string;
    name?: string;
    proxy?: string;
    /** Live identity; `proxy` above is only the legacy official-kind alias. */
    pluginId?: string;
    defaults?: { model?: string | null; thinking?: string | null };
  }>;
  attachments?: RemoteAttachmentService;
  fileRefs?: RemoteFileRefService;
  workspacePath?: (sessionId: string) => string | null;
  /** Canonical translation records, projected into minimal display DTOs for
   *  negotiated connections. Absent keeps every translation field off. */
  translations?: { list(sessionId: string): TranslationRecord[] };
}

/** Wire text bound shared by every conversation string on the Remote
 *  protocol. A translation is served inline ONLY when complete within it;
 *  larger results ship as descriptors paged through translation.result_text. */
export const REMOTE_TRANSLATION_INLINE_TEXT_LIMIT = 16_000;

/** Full-fidelity text payload: inline when complete, descriptor otherwise. */
function translationTextPayload(text: string): { text?: string; text_length: number; text_sha256: string } {
  const safe = redactRemoteConversationText(text);
  const payload = {
    text_length: safe.length,
    text_sha256: createHash('sha256').update(safe).digest('hex'),
  };
  return safe.length <= REMOTE_TRANSLATION_INLINE_TEXT_LIMIT ? { ...payload, text: safe } : payload;
}

/** Minimal display DTO for one canonical record: no Agent id, model,
 *  Composer document, or provider error crosses the relay. */
export function projectRemoteTranslation(record: TranslationRecord): RemoteTranslation {
  return {
    id: record.id,
    session_id: record.sessionId,
    purpose: record.purpose,
    ...(record.sourceId ? { source_id: record.sourceId } : {}),
    target_language: remoteName(record.targetLanguage),
    ...translationTextPayload(record.text),
    source_sha256: createHash('sha256').update(record.sourceText).digest('hex'),
  };
}

/** Inline send-translation summary for a user transcript item, from the
 *  canonical user event's receipt payload. */
export function projectRemoteSentTranslation(value: unknown): RemoteSentTranslation | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as { id?: unknown; text?: unknown; targetLanguage?: unknown };
  if (typeof record.text !== 'string' || !record.text
    || typeof record.targetLanguage !== 'string' || typeof record.id !== 'string') return null;
  return {
    id: record.id,
    ...translationTextPayload(record.text),
    target_language: remoteName(record.targetLanguage),
  };
}

/** Per-session small translation state (switch, Host-side configurability,
 *  languages, automatic progress). Shared by session.subscribe, the
 *  translation.state command, and translation.updated events. */
export function projectRemoteTranslationState(
  service: {
    enabled(sessionId: string): boolean;
    stateRevision?(sessionId: string): number;
    configRevision?(): number;
    automaticRevision?(sessionId: string): number;
    automatic: ReadonlyMap<string, { pending: boolean; error?: string }>;
    readonly automaticEpoch?: string;
  },
  sessionId: string,
  preferences: TranslationPreferences,
  configRevision = 0,
  configured = isTranslationConfigured(preferences),
): RemoteTranslationState {
  return {
    enabled: service.enabled(sessionId),
    configured,
    sending_language: preferences.sending_language,
    reading_language: preferences.reading_language,
    revision: service.stateRevision?.(sessionId) ?? 0,
    config_revision: configRevision,
    automatic_revision: service.automaticRevision?.(sessionId) ?? 0,
    automatic_epoch: service.automaticEpoch ?? 'unknown',
    automatic: [...service.automatic]
      .filter(([key]) => key.startsWith(`${sessionId}:`))
      .map(([key, value]) => ({
        source_id: key.slice(sessionId.length + 1),
        pending: value.pending,
        ...(value.error ? { error: redactRemoteText(value.error).slice(0, 16_000) } : {}),
      })),
  };
}

type TranslationReadiness = {
  previous?: { revision: number; preferences: string; configured: boolean };
  pending?: { revision: number; preferences: string; abort: AbortController; result: Promise<ReadinessResult> };
};
type ReadinessResult = { kind: 'checked'; configured: boolean } | { kind: 'superseded' };
const readyProjectionState = new WeakMap<import('../translation/service.js').TranslationService, TranslationReadiness>();
const READY_CHECK_TIMEOUT_MS = 6_000;
const READY_CHECK_MAX_ATTEMPTS = 5;

function readinessProbe(service: import('../translation/service.js').TranslationService,
  selected: TranslationPreferences, revision: number, signature: string, state: TranslationReadiness): Promise<ReadinessResult> {
  if (state.pending?.revision === revision && state.pending.preferences === signature) return state.pending.result;
  state.pending?.abort.abort();
  const abort = new AbortController();
  const result = new Promise<ReadinessResult>(resolve => {
    let settled = false;
    const finish = (value: ReadinessResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abort.signal.removeEventListener('abort', cancelled);
      resolve(value);
    };
    const cancelled = () => finish({ kind: 'superseded' });
    const timer = setTimeout(() => {
      finish({ kind: 'checked', configured: false });
      abort.abort();
    }, READY_CHECK_TIMEOUT_MS);
    timer.unref();
    abort.signal.addEventListener('abort', cancelled, { once: true });
    void Promise.resolve().then(() => {
      if (abort.signal.aborted) return false;
      return service.configured(selected, abort.signal);
    }).then(configured => finish({ kind: 'checked', configured }), () => finish({ kind: 'checked', configured: false }));
  });
  const pending = { revision, preferences: signature, abort, result };
  state.pending = pending;
  void result.then(() => { if (state.pending === pending) state.pending = undefined; });
  return result;
}

export async function projectReadyTranslationState(
  service: import('../translation/service.js').TranslationService,
  sessionId: string,
  preferences: () => TranslationPreferences,
): Promise<RemoteTranslationState> {
  let state = readyProjectionState.get(service);
  if (!state) { state = {}; readyProjectionState.set(service, state); }
  for (let attempt = 0; attempt < READY_CHECK_MAX_ATTEMPTS; attempt += 1) {
    let revision = service.configRevision();
    const selected = { ...preferences() };
    const signature = JSON.stringify(selected);
    const result = await readinessProbe(service, selected, revision, signature, state);
    if (result.kind === 'superseded' || revision !== service.configRevision()
      || signature !== JSON.stringify(preferences())) continue;
    const configured = result.configured;
    const previous = state.previous;
    // A fresh service has no remembered health: fence receipts from an older
    // Host instance even if settings and the persisted revision did not change.
    if (!previous || (previous.revision === revision
      && (previous.preferences !== signature || previous.configured !== configured))) {
      service.bumpConfigRevision();
      revision = service.configRevision();
    }
    state.previous = { revision, preferences: signature, configured };
    return projectRemoteTranslationState(service, sessionId, selected, revision, configured);
  }
  throw new Error('Translation settings changed during readiness check. Try again.');
}

/** Stable wire identity; Host and Provider records keep their original ids. */
export function remoteInteractionId(interactionId: string): string {
  return remoteStableUuid('interaction', interactionId);
}

export function remoteActionId(interactionId: string, key: string): string {
  return remoteStableUuid('action', `${interactionId}:${key}`);
}

/**
 * Client-addressable id for one host session's interaction occurrence.
 * `RemoteInteraction.id` and `interaction.respond.interaction_id` are the only
 * identity the existing protocol gives a card. They are canonical UUIDs and
 * are not required to equal the provider interaction id. Hashing the host
 * session, the authoritative Host turn id, and the original id keeps two
 * sessions that share a provider id on two cards, and keeps an unanswered
 * card from an earlier turn from acting on a new pending occurrence that
 * reuses the same provider id. The provider RPC still receives
 * `ApprovalRecord.id` unchanged.
 */
export function remoteInteractionResourceId(sessionId: string, turnId: string, interactionId: string): string {
  return remoteStableUuid(
    'interaction-scope',
    `${sessionId.length}:${sessionId}${turnId.length}:${turnId}${interactionId.length}:${interactionId}`,
  );
}

/**
 * Translate `interaction.respond` answer keys back to the Host question/input
 * ids. The projection hashes non-UUID question ids (AskUserQuestion rides the
 * full question text as its id) into wire UUIDs, so answers arrive keyed by
 * wire id while the Tool layer validates against the original ids. Keys that
 * match neither the wire nor the original id pass through untouched: dropping
 * them could silently lose an answer, and the Tool validator ignores unknown
 * keys anyway.
 */
export function resolveRemoteAnswerValues(
  record: ApprovalRecord,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const questions = projectInteraction(record).questions ?? [];
  if (questions.length === 0) return values;
  const resourceId = remoteInteractionResourceId(record.sessionId, record.turnId, record.id);
  const originalByWireId = new Map(questions.map((question) => [
    UUID_RE.test(question.id) ? question.id : remoteStableUuid('input', `${resourceId}:${question.id}`),
    question.id,
  ]));
  const resolved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    resolved[originalByWireId.get(key) ?? key] = value;
  }
  return resolved;
}

export function resolveRemoteAction(
  record: ApprovalRecord,
  actionId: string,
): { decision?: string; native_option_id?: string } | null {
  const projected = projectInteraction(record);
  const resourceId = remoteInteractionResourceId(record.sessionId, record.turnId, record.id);
  if (projected.native_options?.length) {
    const option = projected.native_options.find((item) => (
      remoteActionId(resourceId, `native:${item.optionId}`) === actionId
    ));
    return option ? { native_option_id: option.optionId } : null;
  }
  const decision = projected.allowed_decisions.find((item) => remoteActionId(resourceId, item) === actionId);
  return decision ? { decision } : null;
}

/** Labels for Gian's own decisions. Agent-supplied options keep their own
 *  labels; every client renders these verbatim. */
export const REMOTE_DECISION_LABELS: Readonly<Record<string, string>> = {
  allow_once: 'Allow once',
  allow_session: 'Allow for this session',
  decline: 'Decline',
  submit_answers: 'Submit',
  accept_with_auto: 'Accept, auto-approve edits',
  accept_with_ask: 'Accept, ask before edits',
  keep_planning: 'Keep planning',
};

/** The one native option a one-click approve/reject may pick: exactly one
 *  allow_once (approve) or reject_once (reject) option, as the local Inbox
 *  does; anything else has no honest mapping. */
function nativeIntent(options: readonly NativeApprovalOption[], option: NativeApprovalOption): 'approve' | 'reject' | undefined {
  for (const [kind, intent] of [['allow_once', 'approve'], ['reject_once', 'reject']] as const) {
    if (option.kind === kind && options.filter(item => item.kind === kind).length === 1) return intent;
  }
  return undefined;
}

export interface RemoteInteractionProjectionOptions {
  /** wire.interaction_detail_v1 was negotiated with the receiving peer. */
  detail?: boolean;
}

export function projectRemoteInteraction(
  record: ApprovalRecord,
  revision: string,
  options: RemoteInteractionProjectionOptions = {},
): RemoteInteraction {
  const tool = projectInteraction(record);
  const resourceId = remoteInteractionResourceId(record.sessionId, record.turnId, record.id);
  const valuesOptional = new Set(Array.isArray(record.payload?.['cancelInputOptionalActions'])
    ? (record.payload['cancelInputOptionalActions'] as unknown[]).filter((id): id is string => typeof id === 'string')
    : []);
  const protocolInputs = new Map((Array.isArray(record.payload?.['inputs'])
    ? record.payload['inputs'] as InteractionInput[]
    : []).map(input => [input.id, input]));
  const actions = tool.native_options?.length
    ? tool.native_options.map((option) => {
      const intent = options.detail ? nativeIntent(tool.native_options!, option) : undefined;
      return {
        id: remoteActionId(resourceId, `native:${option.optionId}`),
        label: option.label || option.optionId,
        tone: option.kind.startsWith('reject') ? 'danger' as const : 'default' as const,
        ...(options.detail && valuesOptional.has(option.optionId) ? { values_optional: true as const } : {}),
        ...(intent ? { intent } : {}),
      };
    })
    : tool.allowed_decisions.map((decision) => ({
      id: remoteActionId(resourceId, decision),
      label: REMOTE_DECISION_LABELS[decision] ?? decision,
      tone: decision === 'decline' || decision === 'keep_planning' ? 'danger' as const : 'default' as const,
      ...(options.detail && decision === 'allow_once' ? { intent: 'approve' as const } : {}),
      ...(options.detail && decision === 'decline' ? { intent: 'reject' as const } : {}),
    }));
  return {
    id: resourceId,
    revision,
    session_id: record.sessionId,
    turn_id: UUID_RE.test(record.turnId) ? record.turnId : remoteStableUuid('turn', record.turnId),
    kind: tool.kind,
    created_at: new Date(record.createdAt).toISOString(),
    presentation: {
      // The Agent's own title (e.g. "Allow file edit?"); older records fall back
      // to the subject (a path or command) or the category.
      title: (record.title?.trim() || tool.subject || tool.category).slice(0, 256),
      description: tool.description.slice(0, 16_000) || tool.category,
      risk: tool.risk,
      actions,
      ...(tool.subject ? { subject: tool.subject.slice(0, 16_000) } : {}),
      ...(tool.questions?.length ? {
        inputs: tool.questions.map((question) => ({
          id: UUID_RE.test(question.id) ? question.id : remoteStableUuid('input', `${resourceId}:${question.id}`),
          label: question.prompt.slice(0, 256),
          type: question.input_type ?? (question.multiple ? 'multi_select' as const : 'single_select' as const),
          ...(options.detail ? inputDetail(protocolInputs.get(question.id)) : {}),
          ...(question.options?.length ? {
            options: question.options.map((option) => ({
              value: option.value,
              label: option.label,
              ...(option.description ? { description: option.description } : {}),
            })),
          } : {}),
        })),
      } : {}),
    },
  };
}

/** wire.interaction_detail_v1 hints for one input. An AskUserQuestion
 *  question (no protocol input) must always be answered. */
function inputDetail(input: InteractionInput | undefined): {
  required: boolean;
  placeholder?: string;
  description?: string;
} {
  if (!input) return { required: true };
  const placeholder = input.placeholder?.trim().slice(0, 256);
  const description = input.description?.trim().slice(0, 16_000);
  return {
    required: input.required === true,
    ...(placeholder ? { placeholder } : {}),
    ...(description ? { description } : {}),
  };
}

/** Remote is intentionally a narrow Doing view, not a second full archive. */
export function isRemoteSessionVisible(db: Db, session: Session): boolean {
  if (session.archived === 1 || session.completed_at != null || !session.task_id) return false;
  const task = db.prepare('SELECT status FROM tasks WHERE id = ?')
    .get(session.task_id) as { status: string } | undefined;
  return task?.status === 'open';
}

export class RemoteProjector {
  constructor(private readonly deps: RemoteProjectionDeps) {}

  catalogRevision(): string {
    const workspaces = this.deps.db.prepare(
      'SELECT id, name FROM workspaces ORDER BY id',
    ).all() as Array<{ id: string; name: string }>;
    const agents = (this.deps.listAgents?.() ?? []).map((agent) => ({
      id: agent.id,
      name: agent.name ?? null,
      // `pluginId` is the live identity; `proxy` stays only as the legacy
      // official-kind alias for old remote clients.
      proxy: agent.proxy ?? null,
      pluginId: agent.pluginId ?? null,
      defaults: agent.defaults ?? null,
    }));
    const tasks = this.deps.tasks.listTasks()
      .filter((task) => task.status === 'open')
      .map((task) => ({ id: task.id, name: task.name }));
    return createHash('sha256').update(JSON.stringify({ workspaces, agents, tasks })).digest('hex').slice(0, 32);
  }

  revision(deviceId?: string): string {
    return this.stateRevision(this.visibleSessions(deviceId));
  }

  snapshot(input: {
    capabilities: EffectiveCapabilities;
    attention: RemoteAttention[];
    deviceId?: string;
    eventSequence?: number;
    /** Host UI locale; included only when the connection negotiated
     *  `wire.host_locale` (older clients parse the snapshot closed). */
    locale?: 'en' | 'zh-CN';
  }): RemoteStateSnapshot {
    const tasks = this.openTasks();
    const sessions = this.visibleSessions(input.deviceId);
    const visibleSessionIds = new Set(sessions.map((session) => session.id));
    return {
      type: 'state.snapshot',
      snapshot_id: generateCanonicalId(),
      host_generation: this.deps.hostGeneration,
      revision: this.stateRevision(sessions),
      event_sequence: input.eventSequence ?? 0,
      host: {
        id: this.deps.host.id,
        name: this.deps.host.name,
        online: true,
        version: this.deps.host.version,
        ...(input.locale ? { locale: input.locale } : {}),
      },
      workspaces: this.workspaces(sessions),
      tasks,
      sessions,
      interactions: this.pendingInteractions(visibleSessionIds),
      capabilities: input.capabilities,
      attention: input.attention.filter((item) => visibleSessionIds.has(item.session_id)),
      catalog_revision: this.catalogRevision(),
    };
  }

  isSessionVisible(session: Session): boolean {
    return isRemoteSessionVisible(this.deps.db, session);
  }

  isSessionIdVisible(sessionId: string): boolean {
    try {
      return this.isSessionVisible(this.deps.sessions.getSession(sessionId));
    } catch {
      return false;
    }
  }

  projectSession(session: Session, deviceId?: string): RemoteSession {
    const queue = this.deps.sessions.getQueue(session.id);
    const agent = {
      id: remoteStableUuid('agent', session.agent_id ?? session.executor),
      name: session.agent_name ?? session.executor,
      // The live identity string (pluginId); the wire field keeps its name
      // for remote-client compatibility.
      proxy: session.executor,
    };
    const active = this.deps.sessions.getActiveTurn(session.id);
    const projected: RemoteSession = {
      id: session.id,
      revision: this.deps.sessions.getResourceRevision(session.id),
      name: session.name,
      task_id: session.task_id,
      workspace_id: session.workspace_id ?? UNFILED_WORKSPACE_ID,
      agent,
      model: session.model,
      thinking: session.thinking_effort,
      service_tier: session.service_tier,
      approval_mode: session.approval_mode,
      context_tokens_used: session.context_tokens_used ?? null,
      context_window_tokens: session.context_window_tokens ?? null,
      context_usage_updated_at: session.context_usage_updated_at ?? null,
      status: session.status,
      unread: session.unread === 1,
      queue: {
        revision: this.deps.sessions.getQueueRevision(session.id),
        entries: queue.map(entry => this.projectQueueEntry(entry, deviceId)),
      },
      updated_at: session.updated_at,
      ...(active ? { active_turn: { id: active.id, turn_number: active.number } } : {}),
    };
    assertNoLeak(projected);
    return projected;
  }

  projectQueueEntry(entry: QueueEntry, deviceId?: string): RemoteQueueEntry {
    const items = this.projectQueueItems(entry, deviceId);
    const contextItems = this.projectQueueContext(entry.contextItems);
    const document = this.projectQueueDocument(entry.composerDocument);
    return {
      id: entry.id,
      session_id: entry.sessionId,
      text: entry.text,
      created_at: new Date(entry.createdAt).toISOString(),
      ...(items ? { items } : {}),
      ...(contextItems ? { context_items: contextItems } : {}),
      ...(document ? { composer_document: document } : {}),
    };
  }

  projectCatalog(raw: {
    workspaces: Array<{ id: string; name: string; path?: string }>;
    agents: Array<{
      id: string;
      name: string;
      proxy: string | null;
      pluginId?: string;
      ready?: boolean;
      defaults?: { model?: string | null; thinking?: string | null };
      models?: Array<{
        id: string;
        label: string;
        is_default: boolean;
        supported_thinking: string[];
      }>;
    }>;
    tasks?: Array<{ id: string; name: string; status?: string }>;
  }): {
    catalog_revision: string;
    workspaces: Array<{ id: string; name: string }>;
    agents: Array<{
      id: string;
      name: string;
      proxy: string;
      readiness: 'ready' | 'unavailable';
      defaults?: { model?: string; thinking?: string };
      models: Array<{
        id: string;
        label: string;
        is_default: boolean;
        supported_thinking: string[];
      }>;
    }>;
    tasks: Array<{ id: string; name: string }>;
  } {
    const projected = {
      catalog_revision: this.catalogRevision(),
      workspaces: raw.workspaces.map(workspace => ({ id: workspace.id, name: workspace.name })),
      agents: raw.agents.map(agent => ({
        id: remoteStableUuid('agent', agent.id),
        name: agent.name,
        // Wire field name kept for remote clients; the value is the live
        // pluginId and never gates readiness.
        proxy: agent.pluginId ?? agent.proxy ?? 'unknown',
        readiness: agent.ready === false ? 'unavailable' as const : 'ready' as const,
        ...(agent.defaults?.model || agent.defaults?.thinking ? {
          defaults: {
            ...(agent.defaults.model ? { model: agent.defaults.model } : {}),
            ...(agent.defaults.thinking ? { thinking: agent.defaults.thinking } : {}),
          },
        } : {}),
        models: (agent.models ?? []).slice(0, MAX_ARRAY_ITEMS).map(model => ({
          id: remoteName(model.id),
          label: remoteName(model.label),
          is_default: model.is_default,
          supported_thinking: model.supported_thinking.slice(0, 32).map(remoteName),
        })),
      })),
      tasks: (raw.tasks ?? []).filter(task => task.status === undefined || task.status === 'open')
        .map(task => ({ id: task.id, name: task.name })),
    };
    assertNoLeak(projected);
    return projected;
  }

  transcriptPage(sessionId: string, turns = 3, options: {
    cursor?: string;
    deviceId?: string;
    /** Negotiated wire.conversation_translation: attach sent translations on
     *  user items and the page's reading translations. */
    includeTranslations?: boolean;
    /** Effective wire.bots_v1: what bot deliveries carried (RemoteBots.decorate). */
    bot?: RemoteBotDecorator;
  } = {}): {
    session_id: string;
    cursor?: string;
    has_more: boolean;
    items: RemoteTranscriptItem[];
    translations?: RemoteTranslation[];
  } {
    const beforeTurn = options.cursor === undefined ? null : parseTranscriptCursor(options.cursor);
    const page = this.deps.sessions.listEventPage(sessionId, beforeTurn, turns);
    const projectedItems = page.events.flatMap((event) => {
      const projected = this.projectTranscriptEvent(event, options.deviceId, {
        translation: options.includeTranslations === true,
        ...(options.bot ? { bot: options.bot } : {}),
      });
      return projected ? [projected] : [];
    });
    const items = capRemoteTranscriptItems(foldRemoteTranscriptItems(projectedItems));
    let translations: RemoteTranslation[] | undefined;
    if (options.includeTranslations && this.deps.translations) {
      const turnKeys = new Set(page.events.map(event => `turn:${Number.isSafeInteger(event.turn) ? event.turn : 0}`));
      translations = this.deps.translations.list(sessionId)
        .filter(record => record.purpose === 'read' && record.sourceId !== undefined && turnKeys.has(record.sourceId))
        .map(record => projectRemoteTranslation(record))
        .slice(0, MAX_ARRAY_ITEMS);
    }
    assertNoLeak(items);
    if (translations?.length) assertNoLeak(translations);
    return fitRemoteTranscriptPage({
      session_id: sessionId,
      items,
      has_more: page.hasMore,
      ...(page.nextCursor !== null ? { cursor: String(page.nextCursor) } : {}),
      ...(translations?.length ? { translations } : {}),
    });
  }

  /**
   * Project one live or persisted Host event into the closed Remote transcript
   * vocabulary. Unknown and non-transcript display events are omitted instead
   * of being mislabeled as generic notices.
   */
  projectTranscriptEvent(event: EventEnvelope, deviceId?: string, features?: { translation?: boolean; bot?: RemoteBotDecorator }): RemoteTranscriptItem | null {
    const data = event.display?.data as unknown as Record<string, unknown> | undefined;
    const type = event.display?.type;
    const turn = Number.isSafeInteger(event.turn) && event.turn >= 0 ? event.turn : 0;
    const ts = Number.isSafeInteger(event.ts) && event.ts >= 0 ? event.ts : Date.now();
    const logicalEventId = typeof data?.itemId === 'string' && data.itemId
      ? data.itemId
      : event.call_id;
    const turnIdentity = type === 'state.turn-completed' && typeof data?.turnId === 'string'
      ? data.turnId
      : `${event.session_id}:${turn}`;
    const base = (kind: RemoteTranscriptItem['kind']) => ({
      id: remoteStableUuid('transcript', `${event.session_id}:${turn}:${logicalEventId}:${kind}`),
      turn_id: remoteStableUuid('turn', turnIdentity),
      turn,
      ts,
    });

    if ((event.event === 'user_message' || event.event === 'user.message')
        && typeof event.data.text === 'string') {
      const attachments = this.projectMessageAttachments(event, deviceId);
      const delivery = (typeof event.data.tool_request_id === 'string'
        ? this.deps.db.prepare('SELECT id FROM tool_deliveries WHERE request_id = ? AND session_id = ?')
          .get(event.data.tool_request_id, event.session_id)
        : this.deps.db.prepare(`SELECT d.id FROM turns t JOIN tool_deliveries d ON d.request_id = t.tool_request_id
          WHERE t.session_id = ? AND t.turn_number = ? LIMIT 1`).get(event.session_id, turn)) as { id: string } | undefined;
      const sentTranslation = features?.translation ? projectRemoteSentTranslation(event.data.translation) : null;
      const item: Extract<RemoteTranscriptItem, { kind: 'user' }> = {
        ...base('user'),
        kind: 'user',
        text: redactRemoteConversationText(stripGianRolePrefix(stripManagerSystemPrefix(event.data.text))).slice(0, 16_000),
        ...(delivery ? { delivery_id: delivery.id } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(sentTranslation ? { translation: sentTranslation } : {}),
      };
      return features?.bot ? features.bot(event.session_id, item, event.data.text) : item;
    }
    if (!type || !data) return null;

    switch (type) {
      case 'message': {
        if (typeof data.text !== 'string' || data.text.length === 0) return null;
        return {
          ...base('assistant'),
          kind: 'assistant',
          text: redactRemoteConversationText(data.text).slice(0, 16_000),
          delta: data.delta === true,
        };
      }
      case 'activity.command':
        return {
          ...base('command'),
          kind: 'command',
          status: commandStatus(data.status),
          ...(integerValue(data.exitCode) !== undefined ? { exit_code: integerValue(data.exitCode) } : {}),
        };
      case 'activity.file-change':
        return {
          ...base('file-change'),
          kind: 'file-change',
          file_count: Array.isArray(data.files) ? data.files.length : 0,
        };
      case 'activity.file-read':
        return { ...base('file-read'), kind: 'file-read' };
      case 'activity.file-search':
        return {
          ...base('file-search'),
          kind: 'file-search',
          search_kind: data.kind === 'glob' ? 'glob' : 'grep',
          ...(nonNegativeInteger(data.matchCount) !== undefined
            ? { match_count: nonNegativeInteger(data.matchCount) }
            : {}),
        };
      case 'activity.web-search':
        return {
          ...base('web-search'),
          kind: 'web-search',
          ...(nonNegativeInteger(data.resultCount) !== undefined
            ? { result_count: nonNegativeInteger(data.resultCount) }
            : {}),
        };
      case 'activity.tool': {
        const rawName = typeof data.title === 'string' && data.title !== 'Tool'
          ? data.title
          : typeof data.kind === 'string' ? data.kind : 'Tool';
        return {
          ...base('tool'),
          kind: 'tool',
          name: remoteName(rawName),
          status: toolStatus(data.status),
        };
      }
      case 'agent':
        return {
          ...base('agent'),
          kind: 'agent',
          status: data.status === 'done' || data.status === 'error' ? data.status : 'running',
          ...(typeof data.agentType === 'string' ? { agent_type: remoteName(data.agentType) } : {}),
          ...(typeof data.model === 'string' ? { model: remoteName(data.model) } : {}),
          ...(typeof data.background === 'boolean' ? { background: data.background } : {}),
          started_at: nonNegativeInteger(data.startedAt) ?? ts,
          ...(nonNegativeInteger(data.completedAt) !== undefined
            ? { completed_at: nonNegativeInteger(data.completedAt) }
            : {}),
        };
      case 'activity.notice': {
        const code = typeof data.code === 'string' && data.code ? remoteName(data.code) : undefined;
        if (!code) return null;
        return {
          ...base('notice'),
          kind: 'notice',
          severity: data.severity === 'error' || data.severity === 'warning' ? data.severity : 'info',
          code,
        };
      }
      case 'activity.classifier-denied':
        return {
          ...base('classifier-denied'),
          kind: 'classifier-denied',
          consecutive: nonNegativeInteger(data.consecutive) ?? 0,
          total: nonNegativeInteger(data.total) ?? 0,
        };
      case 'activity.circuit-breaker':
        return {
          ...base('circuit-breaker'),
          kind: 'circuit-breaker',
          trigger: data.trigger === 'total' ? 'total' : 'consecutive',
          consecutive: nonNegativeInteger(data.consecutive) ?? 0,
          total: nonNegativeInteger(data.total) ?? 0,
        };
      case 'state.turn-completed': {
        const status = String(data.status ?? '').toLowerCase();
        return {
          ...base('turn-end'),
          kind: 'turn-end',
          outcome: /interrupt|cancel|stopp/.test(status)
            ? 'stopped'
            : /fail|error/.test(status) ? 'failed' : 'worked',
          ...(typeof data.sourceTurnId === 'string' && data.sourceTurnId
            ? { source_turn_id: remoteText(data.sourceTurnId) }
            : {}),
        };
      }
      case 'state.error':
        return { ...base('error'), kind: 'error' };
      case 'activity.reasoning':
      case 'plan':
      case 'state.turn-started':
      case 'interaction.question':
      case 'interaction.approval':
      case 'interaction.resolved':
        return null;
    }
  }

  private projectMessageAttachments(event: EventEnvelope, deviceId?: string) {
    const fileRefs = this.deps.fileRefs;
    if (!deviceId || !fileRefs || !Array.isArray(event.data.attachments)) return [];
    return event.data.attachments.flatMap((value, index) => {
      if (!value || typeof value !== 'object') return [];
      const attachment = value as Record<string, unknown>;
      if (
        typeof attachment.name !== 'string'
        || typeof attachment.mime !== 'string'
        || typeof attachment.url !== 'string'
      ) return [];
      const prefix = `/api/sessions/${event.session_id}/attachments/`;
      if (!attachment.url.startsWith(prefix)) return [];
      let filename: string;
      try {
        filename = decodeURIComponent(attachment.url.slice(prefix.length));
      } catch {
        return [];
      }
      if (!filename || filename.includes('/')) return [];
      const record = fileRefs.issueSessionAttachment({
        deviceId,
        sessionId: event.session_id,
        filename,
        contentRevision: `${event.call_id}:${index}`,
      });
      const size = nonNegativeInteger(attachment.size);
      const mime = remoteName(previewMimeForAttachment(filename));
      return [{
        id: record.id,
        reference: 'attachment:' + filename,
        session_id: event.session_id,
        name: remoteName(attachment.name),
        mime,
        size: size ?? 0,
        revision: record.contentRevision,
        previewable: (mime.startsWith('image/') || mime !== 'application/octet-stream')
          && (size === undefined || size <= MAX_FILE_PREVIEW_BYTES),
        downloadable: size === undefined || size <= MAX_ATTACHMENT_BYTES,
        expires_at: record.expiresAt,
      }];
    });
  }

  private workspaces(sessions: RemoteSession[]): Array<{ id: string; name: string }> {
    const rows = (this.deps.db.prepare(
      'SELECT id, name FROM workspaces ORDER BY sort_order, created_at',
    ).all() as Array<{ id: string; name: string }>).map(row => ({ id: row.id, name: row.name }));
    if (sessions.some(session => session.workspace_id === UNFILED_WORKSPACE_ID)) {
      rows.push({ id: UNFILED_WORKSPACE_ID, name: 'Unfiled' });
    }
    return rows;
  }

  private openTasks(): RemoteTask[] {
    return this.deps.tasks.listTasks()
      .filter(task => task.status === 'open')
      .map(task => ({
        id: task.id,
        name: task.name,
        updated_at: task.updated_at,
        session_ids: this.deps.sessions.listSessions({ includeArchived: false })
          .filter(session => session.task_id === task.id && this.isSessionVisible(session))
          .map(session => session.id),
      }));
  }

  private visibleSessions(deviceId?: string): RemoteSession[] {
    return this.deps.sessions.listSessions({ includeArchived: false })
      .filter(session => this.isSessionVisible(session))
      .map(session => this.projectSession(session, deviceId));
  }

  private pendingInteractions(visibleSessionIds: Set<string>): RemoteInteraction[] {
    return this.deps.sessions.listPendingApprovals()
      .filter((record) => visibleSessionIds.has(record.sessionId))
      .map((record) => {
        const row = this.deps.db.prepare(
          'SELECT resource_revision FROM proxy_interactions WHERE session_id = ? AND interaction_id = ?',
        ).get(record.sessionId, record.id) as { resource_revision: number } | undefined;
        return projectRemoteInteraction(record, String(row?.resource_revision ?? 0));
      });
  }

  interactionsForSession(sessionId: string): RemoteInteraction[] {
    const interactions = this.pendingInteractions(new Set([sessionId]));
    if (interactions.length > MAX_ARRAY_ITEMS) throw new Error('too many pending conversation interactions');
    return interactions;
  }

  private projectQueueItems(entry: QueueEntry, deviceId?: string): RemoteQueueEntry['items'] {
    if (!entry.items?.length) return undefined;
    const projected = entry.items.flatMap((item) => this.projectInputItem(entry, item, deviceId));
    return projected.length > 0 ? projected : undefined;
  }

  private projectInputItem(
    entry: QueueEntry,
    item: InputItem,
    deviceId?: string,
  ): NonNullable<RemoteQueueEntry['items']> {
    if (item.type === 'text' && 'text' in item && typeof item.text === 'string') {
      if (item.text !== entry.text) return [];
      return [{ type: 'text', text: item.text }];
    }
    if ((item.type === 'localFile' || item.type === 'localImage') && 'path' in item && typeof item.path === 'string') {
      const handle = deviceId
        ? this.deps.attachments?.findHandle(deviceId, entry.sessionId, item.path)
        : null;
      return handle ? [{ type: 'attachment', attachment_id: handle }] : [];
    }
    return [];
  }

  private projectQueueContext(items?: MessageContextItem[]): RemoteQueueEntry['context_items'] {
    if (!items?.length) return undefined;
    const projected = items.flatMap((item) => {
      if (item.type === 'pastedText') {
        return [{ type: 'pasted_text' as const, text: item.text }];
      }
      return [];
    });
    return projected.length > 0 ? projected : undefined;
  }

  private projectQueueDocument(document?: QueueEntry['composerDocument']): RemoteQueueEntry['composer_document'] {
    if (!document?.segments?.length) return undefined;
    const nodes: Array<{ type: 'text'; text: string } | { type: 'reference'; handle_id: string }> = [];
    for (const segment of document.segments) {
      if (segment.type === 'text' && typeof segment.text === 'string') {
        nodes.push({ type: 'text', text: segment.text });
      } else if (segment.type === 'reference') {
        nodes.push({ type: 'reference', handle_id: segment.id });
      }
    }
    return nodes.length > 0 ? { type: 'document', nodes } : undefined;
  }

  private stateRevision(sessions: RemoteSession[]): string {
    return createHash('sha256').update(JSON.stringify(sessions.map(session => [
      session.id,
      session.revision,
      session.queue.revision,
    ]))).digest('hex').slice(0, 32);
  }
}

/**
 * One fragment or whole text of the Agent's reasoning, with the remote ids a
 * transcript item of its turn would get (wire.execution_activity_v1). Its
 * stretch keeps one id across fragments; `delta` appends, otherwise the text
 * replaces the stretch, as in the local transcript. The text is raw here:
 * the journal redacts and caps a whole stretch when it is synced.
 */
export function remoteReasoningFragment(event: EventEnvelope): {
  id: string; turn_id: string; turn: number; ts: number; variant: 'summary' | 'full'; text: string; delta: boolean;
} | null {
  if (event.display?.type !== 'activity.reasoning') return null;
  const data = event.display.data as unknown as Record<string, unknown>;
  if (typeof data.text !== 'string' || data.text.length === 0) return null;
  const turn = Number.isSafeInteger(event.turn) && event.turn >= 0 ? event.turn : 0;
  const variant = data.kind === 'summary' ? 'summary' : 'full';
  const logical = typeof data.itemId === 'string' && data.itemId ? data.itemId : event.call_id;
  return {
    id: remoteStableUuid('transcript', `${event.session_id}:${turn}:${logical}:reasoning:${variant}`),
    turn_id: remoteStableUuid('turn', `${event.session_id}:${turn}`),
    turn,
    ts: Number.isSafeInteger(event.ts) && event.ts >= 0 ? event.ts : Date.now(),
    variant,
    text: data.text,
    delta: data.delta !== false,
  };
}

export function assertNoLeak(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const key of LEAK_KEYS) {
    if (new RegExp(`"${key}"\\s*:`).test(serialized)) {
      throw new Error(`Remote projection leaked field ${key}`);
    }
  }
}

function parseTranscriptCursor(cursor: string): number {
  const value = Number(cursor);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('invalid transcript cursor');
  return value;
}

function integerValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  const number = integerValue(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

function remoteText(value: string): string {
  return redactRemoteText(value).slice(0, 16_000);
}

function remoteName(value: string): string {
  return remoteText(value).slice(0, 256) || 'Unknown';
}

function commandStatus(value: unknown): 'running' | 'success' | 'error' {
  return value === 'success' || value === 'error' ? value : 'running';
}

function toolStatus(value: unknown): 'pending' | 'running' | 'success' | 'error' {
  return value === 'pending' || value === 'success' || value === 'error' ? value : 'running';
}

/** Longest text one transcript item carries (the projection's own clamp). */
const TRANSCRIPT_ITEM_TEXT_CHARS = 16_000;

/**
 * Fold items that share an id the way clients hydrate a page: a later
 * non-delta item replaces the earlier state (keeping its first position and
 * time), and an assistant delta appends to it. Mirrored histories can repeat
 * one logical item many times; sending every copy only grows the frame. A
 * folded assistant text longer than one item goes out as a head plus delta
 * continuations under the same id, which clients fold back losslessly.
 */
export function foldRemoteTranscriptItems(items: RemoteTranscriptItem[]): RemoteTranscriptItem[] {
  const out: RemoteTranscriptItem[] = [];
  const positions = new Map<string, number>();
  for (const item of items) {
    const at = positions.get(item.id);
    if (at === undefined) {
      positions.set(item.id, out.length);
      out.push(item);
      continue;
    }
    const previous = out[at]!;
    out[at] = item.kind === 'assistant' && previous.kind === 'assistant' && item.delta
      ? { ...item, ts: previous.ts, text: previous.text + item.text, delta: previous.delta }
      : { ...item, ts: previous.ts };
  }
  return out.flatMap(item => {
    if (item.kind !== 'assistant' || item.text.length <= TRANSCRIPT_ITEM_TEXT_CHARS) return [item];
    const pieces: RemoteTranscriptItem[] = [];
    for (let offset = 0; offset < item.text.length;) {
      let end = Math.min(offset + TRANSCRIPT_ITEM_TEXT_CHARS, item.text.length);
      if (end < item.text.length && /[\uD800-\uDBFF]/.test(item.text[end - 1]!)) end -= 1;
      pieces.push({ ...item, text: item.text.slice(offset, end), delta: offset === 0 ? item.delta : true });
      offset = end;
    }
    return pieces;
  });
}

/** A session.page result stays far below one relay frame: sealing adds a
 *  tag and base64url grows it by a third (MAX_RELAY_PLAINTEXT_BYTES). */
export const TRANSCRIPT_PAGE_BYTES = 256 * 1024;

interface RemoteTranscriptPage {
  session_id: string;
  cursor?: string;
  has_more: boolean;
  items: RemoteTranscriptItem[];
  translations?: RemoteTranslation[];
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * Bound a page's serialized size. Over budget, the page first gives up its
 * oldest turns, moving `cursor` to the oldest turn it keeps so the next page
 * starts exactly where this one stopped (nothing is skipped). A single turn
 * still over budget sheds activity before conversation, oldest first, and
 * translations last; it always keeps at least its newest item.
 */
export function fitRemoteTranscriptPage(page: RemoteTranscriptPage, budget = TRANSCRIPT_PAGE_BYTES): RemoteTranscriptPage {
  const itemBytes = new Map(page.items.map(item => [item, jsonBytes(item) + 1]));
  const translationBytes = new Map((page.translations ?? []).map(item => [item, jsonBytes(item) + 1]));
  // Envelope plus room for a cursor that may be added below.
  const base = jsonBytes({ ...page, items: [], translations: [], cursor: '9'.repeat(20) });
  let items = page.items;
  let translations = page.translations ?? [];
  let total = base + items.reduce((sum, item) => sum + itemBytes.get(item)!, 0)
    + translations.reduce((sum, item) => sum + translationBytes.get(item)!, 0);
  if (total <= budget) return page;

  let hasMore = page.has_more;
  let cursor = page.cursor;
  const turns = [...new Set(items.map(item => item.turn))].sort((a, b) => a - b);
  while (total > budget && turns.length > 1) {
    const oldest = turns.shift()!;
    const turnKey = `turn:${oldest}`;
    for (const item of items) if (item.turn === oldest) total -= itemBytes.get(item)!;
    for (const item of translations) if (item.source_id === turnKey) total -= translationBytes.get(item)!;
    items = items.filter(item => item.turn !== oldest);
    translations = translations.filter(item => item.source_id !== turnKey);
    hasMore = true;
    cursor = String(turns[0]);
  }
  const essential = (item: RemoteTranscriptItem) => item.kind === 'user' || item.kind === 'assistant'
    || item.kind === 'turn-end' || item.kind === 'error';
  for (const keep of [(item: RemoteTranscriptItem) => essential(item), () => false]) {
    if (total <= budget) break;
    const kept: RemoteTranscriptItem[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      const last = index === items.length - 1;
      if (total > budget && !keep(item) && !last) {
        total -= itemBytes.get(item)!;
        continue;
      }
      kept.push(item);
    }
    items = kept;
  }
  while (total > budget && translations.length > 0) {
    total -= translationBytes.get(translations[0]!)!;
    translations = translations.slice(1);
  }
  return {
    session_id: page.session_id,
    items,
    has_more: hasMore,
    ...(cursor !== undefined ? { cursor } : {}),
    ...(translations.length ? { translations } : {}),
  };
}

/** Keep the conversational spine intact when one turn contains hundreds of
 * activity updates. The closed protocol caps a page at MAX_ARRAY_ITEMS; user
 * and assistant messages plus terminal state always win over activity rows. */
export function capRemoteTranscriptItems(
  items: RemoteTranscriptItem[],
  limit = MAX_ARRAY_ITEMS,
): RemoteTranscriptItem[] {
  if (items.length <= limit) return items;
  const essential = new Set<number>();
  for (let index = 0; index < items.length; index += 1) {
    const kind = items[index]?.kind;
    if (kind === 'user' || kind === 'assistant' || kind === 'turn-end' || kind === 'error') {
      essential.add(index);
    }
  }
  if (essential.size >= limit) {
    const retained = [...essential].slice(-limit);
    return retained.map(index => items[index]!).filter(Boolean);
  }
  let remaining = limit - essential.size;
  for (let index = items.length - 1; index >= 0 && remaining > 0; index -= 1) {
    if (essential.has(index)) continue;
    essential.add(index);
    remaining -= 1;
  }
  return items.filter((_item, index) => essential.has(index));
}

export type { UserAgent };
