import {
  MAX_RELAY_PLAINTEXT_BYTES,
  REMOTE_CHANNEL_MEMBER_FEATURE,
  RemoteProtocolError,
  botsChannelAnswerParamsSchema,
  botsChannelAnswerResultSchema,
  botsChannelCancelParamsSchema,
  botsChannelCancelResultSchema,
  botsChannelDispatchParamsSchema,
  botsChannelDispatchResultSchema,
  botsChannelEventNoticeSchema,
  botsChannelSyncParamsSchema,
  botsChannelSyncResultSchema,
  canonicalIdSchema,
  generateCanonicalId,
  redactRemoteText,
  remoteChannelEventSchema,
  remoteChannelMemberMethods,
  remoteChannelMemberMethodsForPeer,
  type BotsChannelAnswerParams,
  type BotsChannelAnswerResult,
  type BotsChannelCancelParams,
  type BotsChannelCancelResult,
  type BotsChannelDispatchParams,
  type BotsChannelDispatchResult,
  type BotsChannelEventNotice,
  type BotsChannelSyncResult,
  type RemoteChannelEvent,
  type RemoteChannelMemberMethod,
} from '@gian/remote-protocol';
import type {
  ChannelDecisionAnswer,
  ChannelDecisionReceipt,
  ChannelDispatchAck,
  ChannelDispatchEvent,
  ChannelOutputSink,
  ChannelPublishReceipt,
  ChannelRevocation,
  InputItem,
  MemberDecisionInput,
  MemberMessageInput,
} from '@gian/shared';
import { ChannelError } from '../pa/channel-reader.js';
import type { Db } from '../storage/db.js';
import type { RemoteAttachmentService } from './attachment-stream.js';
import type { RemoteDeviceRecord } from './device-store.js';
import { remoteStableUuid } from './projection.js';

export const EXTERNAL_CHANNEL_OUTBOX_MAX_ROWS = 5_000;
export const EXTERNAL_CHANNEL_OUTBOX_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const RATE_LIMIT_BACKOFF_INITIAL_MS = 250;
export const RATE_LIMIT_BACKOFF_MAX_MS = 5_000;
export const RATE_LIMIT_BACKOFF_MAX_ATTEMPTS = 5;

const FRAME_HEADROOM_BYTES = 8_192;

export interface RateLimitBackoffOptions {
  maxAttempts?: number;
  initialMs?: number;
  maxMs?: number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, delayMs: number, error: RemoteProtocolError) => void;
}

/** Retry a relay operation on `RATE_LIMITED`, honoring `retryAfterSeconds` when
 *  present and otherwise using jittered exponential backoff (250 ms → 5 s). */
export async function withRateLimitBackoff<T>(
  operation: () => Promise<T>,
  options: RateLimitBackoffOptions = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? RATE_LIMIT_BACKOFF_MAX_ATTEMPTS;
  const initialMs = options.initialMs ?? RATE_LIMIT_BACKOFF_INITIAL_MS;
  const maxMs = options.maxMs ?? RATE_LIMIT_BACKOFF_MAX_MS;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  }));

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof RemoteProtocolError) || error.code !== 'RATE_LIMITED' || attempt >= maxAttempts) {
        throw error;
      }
      const rawRetryAfter = Number(error.details?.retryAfterSeconds);
      const serverMs = Number.isFinite(rawRetryAfter) && rawRetryAfter > 0 ? rawRetryAfter * 1000 : 0;
      const exp = Math.min(maxMs, initialMs * (2 ** (attempt - 1)));
      const jittered = Math.max(1, Math.round(exp * (0.5 + random() * 0.5)));
      const delayMs = serverMs > 0 ? Math.min(Math.max(serverMs, jittered), 60_000) : jittered;
      options.onRetry?.(attempt, delayMs, error);
      await sleep(delayMs);
    }
  }
}

export function getBotAllowExternalChannels(db: Db, botId: string): boolean {
  const row = db.prepare(
    'SELECT allow_external_channels FROM pa_bots WHERE id = ? AND deleted_at IS NULL',
  ).get(botId) as { allow_external_channels?: number } | undefined;
  return row?.allow_external_channels === 1;
}

export function setBotAllowExternalChannels(db: Db, botId: string, allow: boolean): boolean {
  const result = db.prepare(
    'UPDATE pa_bots SET allow_external_channels = ? WHERE id = ? AND deleted_at IS NULL',
  ).run(allow ? 1 : 0, botId);
  return Number(result.changes ?? 0) > 0;
}

export function isRemoteChannelMemberMethod(method: string): method is RemoteChannelMemberMethod {
  return Object.hasOwn(remoteChannelMemberMethods, method);
}

export const REMOTE_CHANNEL_MEMBER_GRANTS: Record<RemoteChannelMemberMethod, 'session.send' | 'session.read'> = {
  'bots.channel.dispatch': 'session.send',
  'bots.channel.sync': 'session.read',
  'bots.channel.cancel': 'session.send',
  'bots.channel.answer': 'session.send',
};

export interface ExternalChannelDispatchContext {
  deviceId: string;
  botId: string;
  channelId: string;
  epoch: string;
  membershipGeneration: number;
  dispatchId: string;
  rootId: string;
}

export interface ExternalChannelResolvedAttachment {
  uploadId: string;
  name: string;
  mediaType: string;
  sizeBytes: number;
  kind: 'image' | 'paste';
  item: InputItem;
}

export interface ExternalChannelDispatchInput {
  deviceId: string;
  params: BotsChannelDispatchParams;
  resolvedAttachments: ExternalChannelResolvedAttachment[];
  sink: ExternalChannelSink;
  /** Workers spawned during a remote-channel turn MUST obey Host B's normal
   *  approval policy and are NEVER auto-approved (SPEC v2 §7.3 & §9). */
  readonly neverAutoApproveWorkers: true;
}

export interface ExternalChannelDispatchOutcome {
  status: 'accepted' | 'queued' | 'paused' | 'unavailable';
  queuePosition?: number;
  turnId?: string | null;
}

export interface ExternalChannelExecutor {
  dispatch(input: ExternalChannelDispatchInput): Promise<ExternalChannelDispatchOutcome>;
  cancel(input: {
    deviceId: string;
    botId: string;
    channelId: string;
    epoch: string;
    reason: BotsChannelCancelParams['reason'];
    dispatchIds: readonly string[];
  }): Promise<void>;
  answerDecision(input: {
    deviceId: string;
    botId: string;
    occurrenceId: string;
    optionId: string;
    inputs?: BotsChannelAnswerParams['inputs'];
  }): Promise<void>;
  queueState(botId: string): { busy: boolean; queuePosition: number | null };
}

/** Structural subset of `PaEngine` used by plain IM passthrough on Host B. */
export interface PaChannelEngine {
  dispatchChannelTurn(
    botId: string,
    event: ChannelDispatchEvent,
    sink: ChannelOutputSink,
    hooks?: {
      scopeKind?: 'group' | 'external_group';
      onStateChange?: (update: {
        state: ChannelDispatchAck['state'];
        queuePosition?: number | null;
        error?: string | null;
      }) => void;
    },
  ): Promise<ChannelDispatchAck>;
  cancelChannelTurn(botId: string, revocation: ChannelRevocation): Promise<void>;
  answerChannelDecision(botId: string, request: ChannelDecisionAnswer): Promise<ChannelDecisionReceipt>;
  isBusy(botId: string): boolean;
  queuePosition(botId: string, dispatchId: string): number | null;
}

export function isPaChannelEngine(value: unknown): value is PaChannelEngine {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.dispatchChannelTurn === 'function'
    && typeof candidate.cancelChannelTurn === 'function'
    && typeof candidate.answerChannelDecision === 'function'
    && typeof candidate.isBusy === 'function'
    && typeof candidate.queuePosition === 'function'
  );
}

/**
 * Plain IM passthrough executor bridging Host B's `ExternalChannelRuntime`
 * into `PaEngine`'s shared FIFO queue and normal bot session (`bot.sessionId`).
 */
export function createPaExternalChannelExecutor(engine: PaChannelEngine): ExternalChannelExecutor {
  return {
    async dispatch(input) {
      const { params, resolvedAttachments, sink } = input;
      const event: ChannelDispatchEvent = {
        dispatchId: params.dispatch_id,
        channelId: params.channel.id,
        channelTitle: params.channel.title,
        epoch: params.channel.epoch,
        membershipGeneration: params.channel.membership_generation,
        rootId: params.root_id,
        triggerEntryId: params.trigger_entry_id,
        author: {
          kind: params.message.author_kind,
          id: params.message.author_id,
          name: params.message.author_name,
        },
        text: params.message.text,
        createdAt: params.message.created_at,
        attachments: resolvedAttachments.map(att => ({
          ref: att.uploadId,
          name: att.name,
          mediaType: att.mediaType,
          sizeBytes: att.sizeBytes,
          kind: att.kind,
        })),
        localPathNotices: (params.message.local_path_notices ?? []).map(notice => ({
          displayPath: notice.display_path,
          kind: notice.kind,
        })),
        recentContext: (params.recent_context ?? []).map(msg => ({
          id: msg.id,
          authorKind: msg.author_kind,
          authorId: msg.author_id,
          authorName: msg.author_name,
          text: msg.text,
          createdAt: msg.created_at,
        })),
        members: params.members.map(member => ({
          id: member.id,
          name: member.name,
          kind: member.kind,
        })),
        ...(params.exchange_budget ? { exchangeRemaining: params.exchange_budget.remaining } : {}),
      };

      const ack = await engine.dispatchChannelTurn(params.bot_id, event, sink, {
        scopeKind: 'external_group',
        onStateChange: update => {
          switch (update.state) {
            case 'queued':
              sink.emitStatus('queued', update.queuePosition ?? null);
              break;
            case 'working':
              sink.emitStatus('working', null);
              break;
            case 'done':
              sink.emitTurnEnd('completed');
              break;
            case 'failed':
              sink.emitTurnEnd('failed', update.error ?? undefined);
              break;
            case 'cancelled':
              sink.emitTurnEnd('cancelled');
              break;
            case 'paused':
              sink.emitStatus('paused', null);
              break;
            default:
              break;
          }
        },
      });

      if (ack.state === 'paused') return { status: 'paused' };
      if (ack.state === 'failed') return { status: 'unavailable' };
      if (ack.state === 'queued') {
        return {
          status: 'queued',
          ...(ack.queuePosition !== undefined ? { queuePosition: ack.queuePosition } : {}),
        };
      }
      return { status: 'accepted' };
    },

    async cancel(input) {
      if (input.dispatchIds.length > 0) {
        for (const dispatchId of input.dispatchIds) {
          await engine.cancelChannelTurn(input.botId, {
            channelId: input.channelId,
            epoch: input.epoch,
            membershipGeneration: 0,
            reason: input.reason,
            dispatchId,
          });
        }
        return;
      }
      await engine.cancelChannelTurn(input.botId, {
        channelId: input.channelId,
        epoch: input.epoch,
        membershipGeneration: 0,
        reason: input.reason,
      });
    },

    async answerDecision(input) {
      try {
        await engine.answerChannelDecision(input.botId, {
          occurrenceId: input.occurrenceId,
          optionId: input.optionId,
          inputs: input.inputs ?? {},
        });
      } catch (error) {
        if (error instanceof ChannelError) {
          throw new RemoteProtocolError(
            error.status === 404 ? 'RESOURCE_NOT_FOUND' : 'PRECONDITION_FAILED',
            error.message,
          );
        }
        throw error;
      }
    },

    queueState(botId) {
      return {
        busy: engine.isBusy(botId),
        queuePosition: null,
      };
    },
  };
}

export interface ExternalChannelBotInfo {
  id: string;
  pausedAt: number | null;
  deletedAt: number | null;
  allowExternalChannels: boolean;
}

export interface ExternalChannelRuntimeDeps {
  db: Db;
  hostGeneration: string;
  /** Live check that Assistants are enabled on Host B. */
  assistantsEnabled: () => boolean;
  /** Live check that `device` is an active Host-identity controller with
   *  `allow_channel_controller = 1`. */
  resolveAuthorizedDevice: (device: RemoteDeviceRecord) => { device: RemoteDeviceRecord; hostControllerAllowed: boolean };
  /** Live check by deviceId + botId used before forwarding asynchronous
   *  Worker/bot decision notices out of Host B. */
  isDispatchAuthorized?: (deviceId: string, botId: string) => boolean;
  /** Bot visibility & state check on Host B. */
  getBot?: (botId: string, device: RemoteDeviceRecord) => ExternalChannelBotInfo | null;
  attachments?: Pick<RemoteAttachmentService, 'resolveHandle' | 'pin'>;
  pushNotice?: (deviceId: string, notice: BotsChannelEventNotice) => Promise<void>;
  now?: () => number;
  backoff?: RateLimitBackoffOptions;
  outboxLimits?: { maxRows?: number; maxAgeMs?: number };
}

/**
 * Output sink injected into Host B's bot runtime (`PaEngine` in Step 2, or
 * mock executor in Step 1) for external remote-channel turns. Persists every
 * outbound event into `pa_remote_channel_deliveries` and pushes live-only
 * `bots.channel.event` control notices (or pull-hints when oversized).
 */
export class ExternalChannelSink implements ChannelOutputSink {
  readonly kind = 'external_group' as const;

  constructor(
    private readonly runtime: ExternalChannelRuntime,
    readonly context: ExternalChannelDispatchContext,
  ) {}

  publish(input: MemberMessageInput): ChannelPublishReceipt {
    const eventId = remoteStableUuid('remote-channel-event', `${this.context.dispatchId}:${input.clientKey}`);
    const event = this.runtime.appendEvent(this.context, input.action === 'reply'
      ? {
        event_id: eventId,
        kind: 'reply',
        text: input.text.slice(0, 32_768),
        ...(input.alsoSend ? { also_send: true } : {}),
        ...(input.mentionedMemberIds.length > 0 ? { mentioned_member_ids: input.mentionedMemberIds.slice(0, 64) } : {}),
      }
      : {
        event_id: eventId,
        kind: 'post',
        text: input.text.slice(0, 32_768),
        ...(input.mentionedMemberIds.length > 0 ? { mentioned_member_ids: input.mentionedMemberIds.slice(0, 64) } : {}),
      });
    return {
      channelId: this.context.channelId,
      epoch: this.context.epoch,
      revision: event.seq,
      entryId: event.event_id,
      rootId: this.context.rootId,
    };
  }

  publishDecision(decision: MemberDecisionInput): void {
    this.emitDecision(decision);
  }

  /**
   * Persist a minimal, privacy-safe notify-only decision event.
   * Never forwards commands, file paths, Worker titles, raw prompts, or
   * provider option text across Host B's boundary; approving/answering stays
   * with the bot's owner on Host B.
   */
  emitDecision(
    decision: Pick<MemberDecisionInput, 'occurrenceId'> & { kind?: 'approval' | 'question' },
  ): RemoteChannelEvent {
    const occurrenceId = canonicalIdSchema.safeParse(decision.occurrenceId).success
      ? decision.occurrenceId
      : remoteStableUuid('decision-occurrence', decision.occurrenceId);
    const eventId = remoteStableUuid('remote-channel-decision', `${this.context.dispatchId}:${occurrenceId}`);
    const question = decision.kind === 'question'
      ? 'Waiting for owner answer on remote Gian.'
      : 'Waiting for owner approval on remote Gian.';
    return this.runtime.appendEvent(this.context, {
      event_id: eventId,
      kind: 'decision',
      occurrence_id: occurrenceId,
      question,
      options: [{ id: 'remote_owner_only', label: 'Handled by owner on remote Gian', intent: 'neutral' }],
    });
  }

  emitStatus(state: 'queued' | 'working' | 'idle' | 'paused', queuePosition?: number | null): RemoteChannelEvent {
    const dispatchStatus = state === 'idle' ? 'completed' : state;
    this.runtime.updateDispatchStatus(this.context.dispatchId, dispatchStatus);
    return this.runtime.appendEvent(this.context, {
      event_id: generateCanonicalId(),
      kind: 'status',
      state,
      ...(queuePosition !== undefined ? { queue_position: queuePosition } : {}),
    });
  }

  emitDecisionResolved(occurrenceId: string, status: 'answered' | 'cancelled' | 'expired'): RemoteChannelEvent {
    const normalizedId = canonicalIdSchema.safeParse(occurrenceId).success
      ? occurrenceId
      : remoteStableUuid('decision-occurrence', occurrenceId);
    const eventId = remoteStableUuid('remote-channel-decision-resolved', `${this.context.dispatchId}:${normalizedId}:${status}`);
    return this.runtime.appendEvent(this.context, {
      event_id: eventId,
      kind: 'decision_resolved',
      occurrence_id: normalizedId,
      status,
    });
  }

  emitTurnEnd(status: 'completed' | 'failed' | 'interrupted' | 'cancelled', error?: string): RemoteChannelEvent {
    this.runtime.updateDispatchStatus(this.context.dispatchId, status);
    const eventId = remoteStableUuid('remote-channel-turn-end', `${this.context.dispatchId}:${status}`);
    return this.runtime.appendEvent(this.context, {
      event_id: eventId,
      kind: 'turn_end',
      status,
      ...(error ? { error: redactRemoteText(error).slice(0, 16_000) } : {}),
    });
  }
}

type OutboxEventInput =
  | { event_id?: string; kind: 'status'; state: 'queued' | 'working' | 'idle' | 'paused'; queue_position?: number | null }
  | { event_id?: string; kind: 'reply'; text: string; also_send?: boolean; mentioned_member_ids?: string[] }
  | { event_id?: string; kind: 'post'; text: string; mentioned_member_ids?: string[] }
  | {
    event_id?: string;
    kind: 'decision';
    occurrence_id: string;
    question: string;
    options: Array<{ id: string; label: string; intent?: 'approve' | 'reject' | 'neutral' }>;
    inputs?: Array<{
      id: string;
      label: string;
      type: 'text' | 'boolean' | 'select' | 'multi_select';
      required?: boolean;
      placeholder?: string;
      choices?: Array<{ value: string; label: string }>;
    }>;
    worker_title?: string | null;
  }
  | { event_id?: string; kind: 'decision_resolved'; occurrence_id: string; status: 'answered' | 'cancelled' | 'expired' }
  | { event_id?: string; kind: 'turn_end'; status: 'completed' | 'failed' | 'interrupted' | 'cancelled'; error?: string };

interface DispatchRow {
  dispatch_id: string;
  device_id: string;
  bot_id: string;
  channel_id: string;
  epoch: string;
  membership_generation: number;
  root_id: string;
  trigger_entry_id: string;
  session_id: string | null;
  status: string;
  turn_id: string | null;
  created_at: number;
  updated_at: number;
}

interface DeliveryRow {
  seq: number;
  event_id: string;
  device_id: string;
  bot_id: string;
  channel_id: string;
  epoch: string;
  dispatch_id: string;
  root_id: string;
  kind: string;
  payload_json: string;
  created_at: number;
}

/**
 * Execution Host (Host B) runtime for `wire.remote_channel_member_v1`.
 * Enforces the `allow_channel_controller` device gate, the per-bot
 * `allow_external_channels` opt-in, idempotent dispatch tracking, durable
 * outbox retention with `oldest_seq` gap preservation, and crash recovery.
 */
export class ExternalChannelRuntime {
  private executor: ExternalChannelExecutor | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: ExternalChannelRuntimeDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  attachExecutor(executor: ExternalChannelExecutor | null): void {
    this.executor = executor;
    if (executor) this.reconcileInterruptedDispatches();
  }

  get ready(): boolean {
    try {
      return this.executor !== null && this.deps.assistantsEnabled();
    } catch {
      return false;
    }
  }

  createSink(context: ExternalChannelDispatchContext): ExternalChannelSink {
    return new ExternalChannelSink(this, context);
  }

  /** Whether an authorized Host-identity controller may upload a channel
   *  attachment targeting `botId` on Host B. */
  canAcceptUploadTarget(device: RemoteDeviceRecord, botId: string): boolean {
    if (!this.ready) return false;
    try {
      const { device: live, hostControllerAllowed } = this.deps.resolveAuthorizedDevice(device);
      if (!hostControllerAllowed || !live.grants.includes('session.send')) return false;
      const bot = this.lookupBot(botId, live);
      return bot !== null && bot.deletedAt === null && bot.allowExternalChannels;
    } catch {
      return false;
    }
  }

  authorizeReceipt(device: RemoteDeviceRecord, method: RemoteChannelMemberMethod, features: readonly string[]): void {
    this.gate(device, method, features);
  }

  async dispatch(
    captured: RemoteDeviceRecord,
    raw: unknown,
    features: readonly string[],
  ): Promise<BotsChannelDispatchResult> {
    const device = this.gate(captured, 'bots.channel.dispatch', features);
    const params = botsChannelDispatchParamsSchema.parse(raw);
    const bot = this.requireBot(params.bot_id, device);
    if (!bot.allowExternalChannels) {
      throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'bot does not allow external channels');
    }

    const existing = this.deps.db.prepare(
      'SELECT * FROM pa_remote_channel_dispatches WHERE dispatch_id = ?',
    ).get(params.dispatch_id) as DispatchRow | undefined;
    if (existing) {
      if (existing.device_id !== device.id || existing.bot_id !== params.bot_id || existing.channel_id !== params.channel.id) {
        throw new RemoteProtocolError('IDEMPOTENCY_CONFLICT', 'dispatch_id already used for a different channel or bot');
      }
      return botsChannelDispatchResultSchema.parse({
        dispatch_id: existing.dispatch_id,
        status: mapStoredDispatchStatus(existing.status),
        sync_seq: this.maxSeq(device.id, params.bot_id),
      });
    }

    if (bot.pausedAt !== null) {
      return botsChannelDispatchResultSchema.parse({
        dispatch_id: params.dispatch_id,
        status: 'paused',
        sync_seq: this.maxSeq(device.id, params.bot_id),
      });
    }

    const resolvedAttachments: ExternalChannelResolvedAttachment[] = [];
    for (const att of params.message.attachments ?? []) {
      const item = this.deps.attachments?.resolveHandle(device.id, att.upload_id, params.bot_id) ?? null;
      if (!item) {
        throw new RemoteProtocolError('ATTACHMENT_NOT_FOUND', `relayed attachment ${att.upload_id} is unavailable`);
      }
      this.deps.attachments?.pin(att.upload_id);
      resolvedAttachments.push({
        uploadId: att.upload_id,
        name: att.name,
        mediaType: att.media_type,
        sizeBytes: att.size_bytes,
        kind: att.kind,
        item,
      });
    }

    const now = this.now();
    this.deps.db.prepare(
      `INSERT INTO pa_remote_channel_dispatches
        (dispatch_id, device_id, bot_id, channel_id, epoch, membership_generation, root_id, trigger_entry_id, session_id, status, turn_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'accepted', NULL, ?, ?)`,
    ).run(
      params.dispatch_id,
      device.id,
      params.bot_id,
      params.channel.id,
      params.channel.epoch,
      params.channel.membership_generation,
      params.root_id,
      params.trigger_entry_id,
      now,
      now,
    );

    const sink = this.createSink({
      deviceId: device.id,
      botId: params.bot_id,
      channelId: params.channel.id,
      epoch: params.channel.epoch,
      membershipGeneration: params.channel.membership_generation,
      dispatchId: params.dispatch_id,
      rootId: params.root_id,
    });

    const outcome = await this.executor!.dispatch({
      deviceId: device.id,
      params,
      resolvedAttachments,
      sink,
      neverAutoApproveWorkers: true,
    });

    // Plain IM passthrough runs in the bot's normal session (bot.sessionId);
    // pa_remote_channel_dispatches.session_id stays nullable and unused.
    // Guard against fast turns whose sink already progressed status past 'accepted'.
    this.deps.db.prepare(
      `UPDATE pa_remote_channel_dispatches
          SET status = CASE WHEN status = 'accepted' THEN ? ELSE status END,
              turn_id = COALESCE(?, turn_id),
              updated_at = ?
        WHERE dispatch_id = ?`,
    ).run(outcome.status, outcome.turnId ?? null, this.now(), params.dispatch_id);

    return botsChannelDispatchResultSchema.parse({
      dispatch_id: params.dispatch_id,
      status: outcome.status,
      ...(outcome.queuePosition !== undefined ? { queue_position: outcome.queuePosition } : {}),
      sync_seq: this.maxSeq(device.id, params.bot_id),
    });
  }

  sync(
    captured: RemoteDeviceRecord,
    raw: unknown,
    features: readonly string[],
  ): BotsChannelSyncResult {
    const device = this.gate(captured, 'bots.channel.sync', features);
    const params = botsChannelSyncParamsSchema.parse(raw);
    this.requireBot(params.bot_id, device);

    this.pruneOutbox(device.id, params.bot_id);
    const queue = this.executor?.queueState(params.bot_id) ?? { busy: false, queuePosition: null };
    const { oldestSeq, maxSeq } = this.outboxBounds(device.id, params.bot_id);
    const requestedLimit = params.limit ?? 50;

    for (let limit = requestedLimit; limit >= 1; limit = Math.floor(limit / 2)) {
      const rows = (params.channel_id
        ? this.deps.db.prepare(
          `SELECT * FROM pa_remote_channel_deliveries
            WHERE device_id = ? AND bot_id = ? AND channel_id = ? AND seq > ?
            ORDER BY seq ASC LIMIT ?`,
        ).all(device.id, params.bot_id, params.channel_id, params.after_seq, limit + 1)
        : this.deps.db.prepare(
          `SELECT * FROM pa_remote_channel_deliveries
            WHERE device_id = ? AND bot_id = ? AND seq > ?
            ORDER BY seq ASC LIMIT ?`,
        ).all(device.id, params.bot_id, params.after_seq, limit + 1)) as DeliveryRow[];

      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      const events = slice.map(row => remoteChannelEventSchema.parse(JSON.parse(row.payload_json)));
      const nextSeq = hasMore && events.length > 0
        ? events.at(-1)!.seq
        : Math.max(maxSeq, events.at(-1)?.seq ?? 0);
      const boundedOldest = oldestSeq > 0 ? Math.min(oldestSeq, nextSeq) : 0;

      const result = botsChannelSyncResultSchema.parse({
        version: 1,
        bot_id: params.bot_id,
        oldest_seq: boundedOldest,
        next_seq: nextSeq,
        has_more: hasMore,
        bot_busy: queue.busy,
        queue_position: queue.queuePosition,
        events,
      });
      if (Buffer.byteLength(JSON.stringify(result)) <= MAX_RELAY_PLAINTEXT_BYTES - FRAME_HEADROOM_BYTES || limit === 1) {
        return result;
      }
    }
    throw new RemoteProtocolError('FRAME_TOO_LARGE', 'remote channel sync entry exceeds relay frame size');
  }

  async cancel(
    captured: RemoteDeviceRecord,
    raw: unknown,
    features: readonly string[],
  ): Promise<BotsChannelCancelResult> {
    const device = this.gate(captured, 'bots.channel.cancel', features);
    const params = botsChannelCancelParamsSchema.parse(raw);
    this.requireBot(params.bot_id, device);

    const active = (params.dispatch_id
      ? this.deps.db.prepare(
        `SELECT * FROM pa_remote_channel_dispatches
          WHERE device_id = ? AND bot_id = ? AND channel_id = ? AND epoch = ? AND dispatch_id = ?
            AND status IN ('accepted', 'queued', 'working')`,
      ).all(device.id, params.bot_id, params.channel_id, params.epoch, params.dispatch_id)
      : this.deps.db.prepare(
        `SELECT * FROM pa_remote_channel_dispatches
          WHERE device_id = ? AND bot_id = ? AND channel_id = ? AND epoch = ?
            AND status IN ('accepted', 'queued', 'working')`,
      ).all(device.id, params.bot_id, params.channel_id, params.epoch)) as DispatchRow[];

    const dispatchIds = active.map(row => row.dispatch_id);
    if (dispatchIds.length > 0) {
      const now = this.now();
      const update = this.deps.db.prepare(
        `UPDATE pa_remote_channel_dispatches SET status = 'cancelled', updated_at = ? WHERE dispatch_id = ?`,
      );
      this.deps.db.transaction(() => {
        for (const id of dispatchIds) update.run(now, id);
      })();
    }

    await this.executor!.cancel({
      deviceId: device.id,
      botId: params.bot_id,
      channelId: params.channel_id,
      epoch: params.epoch,
      reason: params.reason,
      dispatchIds,
    });

    for (const row of active) {
      const sink = this.createSink({
        deviceId: row.device_id,
        botId: row.bot_id,
        channelId: row.channel_id,
        epoch: row.epoch,
        membershipGeneration: row.membership_generation,
        dispatchId: row.dispatch_id,
        rootId: row.root_id,
      });
      sink.emitTurnEnd('cancelled');
    }

    return botsChannelCancelResultSchema.parse({ cancelled: dispatchIds.length });
  }

  async answer(
    captured: RemoteDeviceRecord,
    raw: unknown,
    features: readonly string[],
  ): Promise<BotsChannelAnswerResult> {
    const device = this.gate(captured, 'bots.channel.answer', features);
    const params = botsChannelAnswerParamsSchema.parse(raw);
    this.requireBot(params.bot_id, device);

    await this.executor!.answerDecision({
      deviceId: device.id,
      botId: params.bot_id,
      occurrenceId: params.occurrence_id,
      optionId: params.option_id,
      ...(params.inputs ? { inputs: params.inputs } : {}),
    });

    const delivery = this.deps.db.prepare(
      `SELECT channel_id, epoch, dispatch_id, root_id, payload_json
         FROM pa_remote_channel_deliveries
        WHERE device_id = ? AND bot_id = ? AND kind = 'decision'
        ORDER BY seq DESC`,
    ).all(device.id, params.bot_id) as Array<{
      channel_id: string;
      epoch: string;
      dispatch_id: string;
      root_id: string;
      payload_json: string;
    }>;
    const match = delivery.find(row => {
      try {
        const parsed = JSON.parse(row.payload_json) as { occurrence_id?: string };
        return parsed.occurrence_id === params.occurrence_id;
      } catch {
        return false;
      }
    });
    if (match) {
      const dispatchRow = this.deps.db.prepare(
        'SELECT membership_generation FROM pa_remote_channel_dispatches WHERE dispatch_id = ?',
      ).get(match.dispatch_id) as { membership_generation: number } | undefined;
      this.createSink({
        deviceId: device.id,
        botId: params.bot_id,
        channelId: match.channel_id,
        epoch: match.epoch,
        membershipGeneration: dispatchRow?.membership_generation ?? 0,
        dispatchId: match.dispatch_id,
        rootId: match.root_id,
      }).emitDecisionResolved(params.occurrence_id, 'answered');
    }

    return botsChannelAnswerResultSchema.parse({
      occurrence_id: params.occurrence_id,
      status: 'answered',
    });
  }

  /** Forward live Worker approvals/questions on Host B ONLY for an opted-in
   *  bot's currently in-progress (`status = 'working'`) external-channel
   *  dispatch. Emits a minimal notify-only status (zero commands, paths,
   *  Worker titles, or private text); approving/answering stays on Host B. */
  observeApproval(
    approval: {
      id: string;
      session_id?: string | null;
      category?: string;
      description?: string;
      status?: string;
      resolved_by?: string | null;
      native_options?: Array<{ optionId: string; label: string; kind?: string }>;
    },
    updated: boolean,
  ): RemoteChannelEvent | null {
    if (!approval.session_id || !this.ready) return null;
    if (updated) {
      if (!approval.status || approval.status === 'pending') return null;
      const prior = this.findForwardedDecisionDispatch(approval.id);
      if (!prior || !this.isAuthorizedForDispatch(prior.device_id, prior.bot_id)) return null;
      const sink = this.createSink({
        deviceId: prior.device_id,
        botId: prior.bot_id,
        channelId: prior.channel_id,
        epoch: prior.epoch,
        membershipGeneration: prior.membership_generation,
        dispatchId: prior.dispatch_id,
        rootId: prior.root_id,
      });
      const resolvedStatus = approval.status === 'declined' && approval.resolved_by === 'auto'
        ? 'cancelled'
        : 'answered';
      return sink.emitDecisionResolved(approval.id, resolvedStatus);
    }

    if (approval.status !== 'pending') return null;
    const dispatch = this.findInProgressDispatchForSession(approval.session_id);
    if (!dispatch || !this.isAuthorizedForDispatch(dispatch.device_id, dispatch.bot_id)) return null;
    const sink = this.createSink({
      deviceId: dispatch.device_id,
      botId: dispatch.bot_id,
      channelId: dispatch.channel_id,
      epoch: dispatch.epoch,
      membershipGeneration: dispatch.membership_generation,
      dispatchId: dispatch.dispatch_id,
      rootId: dispatch.root_id,
    });
    return sink.emitDecision({
      occurrenceId: approval.id,
      kind: approval.category === 'question' ? 'question' : 'approval',
    });
  }

  /** Forward an open ask (`pa_asks`) ONLY for an opted-in bot's currently
   *  in-progress (`status = 'working'`) external-channel dispatch. Emits the
   *  same minimal notify-only payload with zero private text. */
  observeAsk(askId: string): RemoteChannelEvent | null {
    if (!this.ready) return null;
    let ask: { id: string; bot_id: string; session_id: string | null; status: string } | undefined;
    try {
      ask = this.deps.db.prepare(
        'SELECT id, bot_id, session_id, status FROM pa_asks WHERE id = ?',
      ).get(askId) as typeof ask;
    } catch {
      return null;
    }
    if (!ask || ask.status !== 'open') return null;
    let dispatch: DispatchRow | null = null;
    if (ask.session_id) {
      // Never fall back to bot_id when session_id is set (prevents leaking DM Worker asks).
      const matched = this.findInProgressDispatchForSession(ask.session_id);
      if (matched && matched.bot_id === ask.bot_id) dispatch = matched;
    } else {
      dispatch = this.findWorkingDispatchForBot(ask.bot_id);
    }
    if (!dispatch || !this.isAuthorizedForDispatch(dispatch.device_id, dispatch.bot_id)) return null;
    const sink = this.createSink({
      deviceId: dispatch.device_id,
      botId: dispatch.bot_id,
      channelId: dispatch.channel_id,
      epoch: dispatch.epoch,
      membershipGeneration: dispatch.membership_generation,
      dispatchId: dispatch.dispatch_id,
      rootId: dispatch.root_id,
    });
    return sink.emitDecision({
      occurrenceId: ask.id,
      kind: 'question',
    });
  }

  private isAuthorizedForDispatch(deviceId: string, botId: string): boolean {
    if (this.deps.isDispatchAuthorized) {
      try {
        return this.deps.isDispatchAuthorized(deviceId, botId);
      } catch {
        return false;
      }
    }
    try {
      const device = this.deps.db.prepare(
        'SELECT allow_channel_controller, revoked_at FROM remote_devices WHERE id = ?',
      ).get(deviceId) as { allow_channel_controller: number; revoked_at: string | null } | undefined;
      if (!device || device.revoked_at !== null || device.allow_channel_controller !== 1) return false;
      const bot = this.deps.db.prepare(
        'SELECT allow_external_channels, deleted_at FROM pa_bots WHERE id = ?',
      ).get(botId) as { allow_external_channels: number; deleted_at: number | null } | undefined;
      return bot !== undefined && bot.deleted_at === null && bot.allow_external_channels === 1;
    } catch {
      return false;
    }
  }

  /** Strict dispatch lookup:
   *  - Worker sessions MUST have an active `pa_assignments` row whose
   *    `pa_assignment_origins.origin.dispatchId` matches a currently-working
   *    (`status = 'working'`) `pa_remote_channel_dispatches` row for that bot.
   *    No fallback to bot-level active dispatch (prevents private DM Worker leaks).
   *  - A bot's own `bot.sessionId` matches ONLY while that bot has a
   *    `pa_remote_channel_dispatches` row strictly in `status = 'working'`. */
  private findInProgressDispatchForSession(sessionId: string): DispatchRow | null {
    try {
      const assignment = this.deps.db.prepare(
        `SELECT id, bot_id
           FROM pa_assignments
          WHERE session_id = ? AND status = 'active'
          ORDER BY created_at DESC
          LIMIT 1`,
      ).get(sessionId) as { id: string; bot_id: string } | undefined;
      if (assignment) {
        const originRow = this.deps.db.prepare(
          'SELECT origin FROM pa_assignment_origins WHERE assignment_id = ?',
        ).get(assignment.id) as { origin: string } | undefined;
        if (!originRow) return null;
        try {
          const parsed = JSON.parse(originRow.origin) as { dispatchId?: string };
          if (!parsed.dispatchId) return null;
          const bound = this.deps.db.prepare(
            `SELECT * FROM pa_remote_channel_dispatches
              WHERE dispatch_id = ? AND bot_id = ? AND status = 'working'`,
          ).get(parsed.dispatchId, assignment.bot_id) as DispatchRow | undefined;
          return bound ?? null;
        } catch {
          return null;
        }
      }

      const bot = this.deps.db.prepare(
        'SELECT id FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL AND allow_external_channels = 1',
      ).get(sessionId) as { id: string } | undefined;
      if (bot) {
        return this.findWorkingDispatchForBot(bot.id);
      }
    } catch {
      return null;
    }
    return null;
  }

  private findWorkingDispatchForBot(botId: string): DispatchRow | null {
    const row = this.deps.db.prepare(
      `SELECT * FROM pa_remote_channel_dispatches
        WHERE bot_id = ? AND status = 'working'
        ORDER BY updated_at DESC
        LIMIT 1`,
    ).get(botId) as DispatchRow | undefined;
    return row ?? null;
  }

  /** Match a previously emitted `kind='decision'` row by `occurrence_id` so
   *  `approval:updated` only emits `decision_resolved` for decisions that were
   *  actually forwarded to Host A. */
  private findForwardedDecisionDispatch(rawOccurrenceId: string): DispatchRow | null {
    const occurrenceId = canonicalIdSchema.safeParse(rawOccurrenceId).success
      ? rawOccurrenceId
      : remoteStableUuid('decision-occurrence', rawOccurrenceId);
    try {
      const rows = this.deps.db.prepare(
        `SELECT dispatch_id, payload_json
           FROM pa_remote_channel_deliveries
          WHERE kind = 'decision'
          ORDER BY seq DESC
          LIMIT 200`,
      ).all() as Array<{ dispatch_id: string; payload_json: string }>;
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.payload_json) as { occurrence_id?: string };
          if (parsed.occurrence_id === occurrenceId) {
            const dispatch = this.deps.db.prepare(
              'SELECT * FROM pa_remote_channel_dispatches WHERE dispatch_id = ?',
            ).get(row.dispatch_id) as DispatchRow | undefined;
            return dispatch ?? null;
          }
        } catch {
          continue;
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  /** On startup, reconcile unfinished `pa_remote_channel_dispatches` as
   *  `interrupted` and write `turn_end(status='interrupted')` into the outbox
   *  so Host A clears the busy spinner on sync (SPEC v2 §10). */
  reconcileInterruptedDispatches(): number {
    const rows = this.deps.db.prepare(
      `SELECT * FROM pa_remote_channel_dispatches WHERE status IN ('accepted', 'queued', 'working')`,
    ).all() as DispatchRow[];
    if (rows.length === 0) return 0;
    const now = this.now();
    const update = this.deps.db.prepare(
      `UPDATE pa_remote_channel_dispatches SET status = 'interrupted', updated_at = ? WHERE dispatch_id = ?`,
    );
    this.deps.db.transaction(() => {
      for (const row of rows) update.run(now, row.dispatch_id);
    })();
    for (const row of rows) {
      this.createSink({
        deviceId: row.device_id,
        botId: row.bot_id,
        channelId: row.channel_id,
        epoch: row.epoch,
        membershipGeneration: row.membership_generation,
        dispatchId: row.dispatch_id,
        rootId: row.root_id,
      }).emitTurnEnd('interrupted', 'Remote Gian restarted during turn');
    }
    return rows.length;
  }

  /** Persist an event into `pa_remote_channel_deliveries` and push a live-only
   *  `bots.channel.event` control notice (with `RATE_LIMITED` backoff). */
  appendEvent(context: ExternalChannelDispatchContext, input: OutboxEventInput): RemoteChannelEvent {
    const eventId = input.event_id ?? generateCanonicalId();
    const createdAt = this.now();

    const persisted = this.deps.db.transaction(() => {
      const existing = this.deps.db.prepare(
        'SELECT payload_json FROM pa_remote_channel_deliveries WHERE event_id = ?',
      ).get(eventId) as { payload_json: string } | undefined;
      if (existing) {
        return { event: remoteChannelEventSchema.parse(JSON.parse(existing.payload_json)), inserted: false };
      }
      const inserted = this.deps.db.prepare(
        `INSERT INTO pa_remote_channel_deliveries
          (event_id, device_id, bot_id, channel_id, epoch, dispatch_id, root_id, kind, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?)`,
      ).run(
        eventId,
        context.deviceId,
        context.botId,
        context.channelId,
        context.epoch,
        context.dispatchId,
        context.rootId,
        input.kind,
        createdAt,
      );
      const seq = Number(inserted.lastInsertRowid);
      const fullEvent = remoteChannelEventSchema.parse({
        ...input,
        event_id: eventId,
        seq,
        bot_id: context.botId,
        channel_id: context.channelId,
        epoch: context.epoch,
        membership_generation: context.membershipGeneration,
        dispatch_id: context.dispatchId,
        root_id: context.rootId,
        created_at: createdAt,
      });
      this.deps.db.prepare(
        'UPDATE pa_remote_channel_deliveries SET payload_json = ? WHERE seq = ?',
      ).run(JSON.stringify(fullEvent), seq);
      this.pruneOutbox(context.deviceId, context.botId, createdAt);
      return { event: fullEvent, inserted: true };
    })();

    if (persisted.inserted && this.deps.pushNotice) {
      const notice = buildEventNotice(this.deps.hostGeneration, persisted.event);
      void withRateLimitBackoff(
        () => this.deps.pushNotice!(context.deviceId, notice),
        this.deps.backoff,
      ).catch(() => undefined);
    }
    return persisted.event;
  }

  updateDispatchStatus(dispatchId: string, status: string): void {
    this.deps.db.prepare(
      'UPDATE pa_remote_channel_dispatches SET status = ?, updated_at = ? WHERE dispatch_id = ?',
    ).run(status, this.now(), dispatchId);
  }

  /** Prune outbox rows older than 14 days or exceeding 5,000 rows per
   *  `(device_id, bot_id)`. Remaining rows keep their monotonic `seq` so
   *  `MIN(seq)` exposes retention gaps via `oldest_seq`. */
  pruneOutbox(
    deviceId: string,
    botId: string,
    now = this.now(),
    limits: { maxRows?: number; maxAgeMs?: number } = {},
  ): number {
    const maxRows = limits.maxRows ?? this.deps.outboxLimits?.maxRows ?? EXTERNAL_CHANNEL_OUTBOX_MAX_ROWS;
    const maxAgeMs = limits.maxAgeMs ?? this.deps.outboxLimits?.maxAgeMs ?? EXTERNAL_CHANNEL_OUTBOX_RETENTION_MS;
    const cutoff = now - maxAgeMs;

    return this.deps.db.transaction(() => {
      let pruned = 0;

      const expired = this.deps.db.prepare(
        'DELETE FROM pa_remote_channel_deliveries WHERE device_id = ? AND bot_id = ? AND created_at < ?',
      ).run(deviceId, botId, cutoff);
      pruned += Number(expired.changes ?? 0);

      const countRow = this.deps.db.prepare(
        'SELECT COUNT(*) AS cnt FROM pa_remote_channel_deliveries WHERE device_id = ? AND bot_id = ?',
      ).get(deviceId, botId) as { cnt: number };
      if (countRow.cnt > maxRows) {
        const excess = countRow.cnt - maxRows;
        const overflow = this.deps.db.prepare(
          `SELECT seq FROM pa_remote_channel_deliveries
            WHERE device_id = ? AND bot_id = ?
            ORDER BY seq ASC LIMIT ?`,
        ).all(deviceId, botId, excess) as Array<{ seq: number }>;
        if (overflow.length > 0) {
          const cutSeq = overflow.at(-1)!.seq;
          const del = this.deps.db.prepare(
            'DELETE FROM pa_remote_channel_deliveries WHERE device_id = ? AND bot_id = ? AND seq <= ?',
          ).run(deviceId, botId, cutSeq);
          pruned += Number(del.changes ?? 0);
        }
      }

      return pruned;
    })();
  }

  private gate(
    captured: RemoteDeviceRecord,
    method: RemoteChannelMemberMethod,
    features: readonly string[],
  ): RemoteDeviceRecord {
    const { device, hostControllerAllowed } = this.deps.resolveAuthorizedDevice(captured);
    const allowedMethods = remoteChannelMemberMethodsForPeer(features, {
      ready: this.ready,
      hostControllerAllowed,
    });
    if (!(method in allowedMethods)) {
      throw new RemoteProtocolError(
        'REMOTE_CAPABILITY_DENIED',
        hostControllerAllowed
          ? `${REMOTE_CHANNEL_MEMBER_FEATURE} is not negotiated or runtime is unavailable`
          : 'device is not an authorized channel controller',
      );
    }
    const grant = REMOTE_CHANNEL_MEMBER_GRANTS[method];
    if (!device.grants.includes(grant)) {
      throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'device grant missing');
    }
    return device;
  }

  private lookupBot(botId: string, device: RemoteDeviceRecord): ExternalChannelBotInfo | null {
    if (this.deps.getBot) return this.deps.getBot(botId, device);
    const row = this.deps.db.prepare(
      'SELECT id, paused_at, deleted_at, allow_external_channels FROM pa_bots WHERE id = ?',
    ).get(botId) as { id: string; paused_at: number | null; deleted_at: number | null; allow_external_channels: number } | undefined;
    if (!row || row.deleted_at !== null) return null;
    return {
      id: row.id,
      pausedAt: row.paused_at,
      deletedAt: row.deleted_at,
      allowExternalChannels: row.allow_external_channels === 1,
    };
  }

  private requireBot(botId: string, device: RemoteDeviceRecord): ExternalChannelBotInfo {
    const bot = this.lookupBot(botId, device);
    if (!bot || bot.deletedAt !== null) {
      throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'bot not found');
    }
    return bot;
  }

  private maxSeq(deviceId: string, botId: string): number {
    return this.outboxBounds(deviceId, botId).maxSeq;
  }

  private outboxBounds(deviceId: string, botId: string): { oldestSeq: number; maxSeq: number } {
    const agg = this.deps.db.prepare(
      `SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq
         FROM pa_remote_channel_deliveries
        WHERE device_id = ? AND bot_id = ?`,
    ).get(deviceId, botId) as { min_seq: number | null; max_seq: number | null };
    return {
      oldestSeq: agg.min_seq ?? 0,
      maxSeq: agg.max_seq ?? 0,
    };
  }
}

export function buildEventNotice(hostGeneration: string, event: RemoteChannelEvent): BotsChannelEventNotice {
  const inlineNotice = {
    type: 'bots.channel.event' as const,
    version: 1 as const,
    host_generation: hostGeneration,
    bot_id: event.bot_id,
    seq: event.seq,
    event,
  };
  if (Buffer.byteLength(JSON.stringify(inlineNotice)) <= MAX_RELAY_PLAINTEXT_BYTES - FRAME_HEADROOM_BYTES) {
    return botsChannelEventNoticeSchema.parse(inlineNotice);
  }
  return botsChannelEventNoticeSchema.parse({
    type: 'bots.channel.event',
    version: 1,
    host_generation: hostGeneration,
    bot_id: event.bot_id,
    seq: event.seq,
  });
}

function mapStoredDispatchStatus(status: string): BotsChannelDispatchResult['status'] {
  if (status === 'queued') return 'queued';
  if (status === 'paused') return 'paused';
  if (status === 'unavailable') return 'unavailable';
  return 'accepted';
}
