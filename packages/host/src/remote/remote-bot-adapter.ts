import {
  MAX_ATTACHMENT_BYTES,
  REMOTE_CHANNEL_CONTEXT_MAX_CHARS,
  REMOTE_CHANNEL_CONTEXT_MAX_MESSAGES,
  REMOTE_CHANNEL_MEMBER_FEATURE,
  REMOTE_CHANNEL_MEMBERS_MAX,
  REMOTE_CHANNEL_MESSAGE_MAX_CHARS,
  RemoteProtocolError,
  botsChannelAnswerResultSchema,
  botsChannelCancelResultSchema,
  botsChannelDispatchResultSchema,
  botsChannelEventNoticeSchema,
  botsChannelSyncResultSchema,
  botsListResultSchema,
  canonicalIdSchema,
  generateCanonicalId,
  isRemoteChannelHistoryTruncated,
  type BotsChannelDispatchParams,
  type BotsChannelEventNotice,
  type BotsChannelSyncResult,
  type RemoteBot,
  type RemoteChannelEvent,
  type RemoteMethod,
} from '@gian/remote-protocol';
import {
  remoteBotLinkResultSchema,
  remoteBotSummarySchema,
  remoteBotsListResultSchema,
  type ChannelDecisionAnswer,
  type ChannelDecisionReceipt,
  type ChannelDispatchAck,
  type ChannelDispatchEvent,
  type ChannelDispatchState,
  type ChannelMemberAdapter,
  type ChannelMemberDirectory,
  type ChannelMemberInfo,
  type ChannelMemberStatus,
  type ChannelRevocation,
  type ImIngress,
  type MemberPublishAuth,
  type RemoteBotSummary,
} from '@gian/shared';
import type { Db } from '../storage/db.js';
import { RemoteControllerContent } from './controller-content.js';
import type { RemoteControllerClient } from './controller-client.js';
import { withRateLimitBackoff, type RateLimitBackoffOptions } from './external-channel.js';
import { remoteStableUuid } from './projection.js';
import { createSerialQueue } from './serial-queue.js';

/** Maximum reconnect grace window before failing a remote bot dispatch fast
 *  with `offline` (owner decision 1 — never auto-queue). */
export const REMOTE_BOT_OFFLINE_GRACE_MS = 5_000;

export interface RemoteBotMemberRecord {
  id: string;
  environmentId: string;
  remoteBotId: string;
  name: string;
  icon: string;
  color: string;
  lastState: ChannelMemberStatus;
  lastSyncSeq: number;
  historyTruncatedAt: number | null;
  createdAt: number;
  updatedAt: number;
  unlinkedAt: number | null;
}

export interface RemoteChannelRevocationRecord {
  id: string;
  environmentId: string;
  remoteBotId: string;
  channelId: string;
  epoch: string;
  reason: ChannelRevocation['reason'];
  dispatchId: string | null;
  createdAt: number;
  ackedAt: number | null;
}

interface RemoteBotMemberRow {
  id: string;
  environment_id: string;
  remote_bot_id: string;
  name: string;
  icon: string;
  color: string;
  last_state: string;
  last_sync_seq: number;
  history_truncated_at: number | null;
  created_at: number;
  updated_at: number;
  unlinked_at: number | null;
}

interface RevocationRow {
  id: string;
  environment_id: string;
  remote_bot_id: string;
  channel_id: string;
  epoch: string;
  reason: ChannelRevocation['reason'];
  dispatch_id: string | null;
  created_at: number;
  acked_at: number | null;
}

interface EnvironmentMetaRow {
  id: string;
  name: string;
  removed_at: number | null;
}

export class RemoteBotMemberStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get(id: string): RemoteBotMemberRecord | null {
    const row = this.db.prepare('SELECT * FROM remote_bot_members WHERE id = ?')
      .get(id) as RemoteBotMemberRow | undefined;
    return row ? projectMember(row) : null;
  }

  findByRemote(environmentId: string, remoteBotId: string): RemoteBotMemberRecord | null {
    const row = this.db.prepare(
      'SELECT * FROM remote_bot_members WHERE environment_id = ? AND remote_bot_id = ?',
    ).get(environmentId, remoteBotId) as RemoteBotMemberRow | undefined;
    return row ? projectMember(row) : null;
  }

  list(options: { environmentId?: string; includeUnlinked?: boolean } = {}): RemoteBotMemberRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (options.environmentId) {
      clauses.push('environment_id = ?');
      params.push(options.environmentId);
    }
    if (!options.includeUnlinked) {
      clauses.push('unlinked_at IS NULL');
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(
      `SELECT * FROM remote_bot_members ${where} ORDER BY created_at ASC`,
    ).all(...params) as RemoteBotMemberRow[];
    return rows.map(projectMember);
  }

  upsert(input: {
    environmentId: string;
    remoteBotId: string;
    name: string;
    icon: string;
    color: string;
    lastState?: ChannelMemberStatus;
  }): RemoteBotMemberRecord {
    const now = this.now();
    const existing = this.findByRemote(input.environmentId, input.remoteBotId);
    if (existing) {
      this.db.prepare(
        `UPDATE remote_bot_members
            SET name = ?, icon = ?, color = ?, last_state = ?, updated_at = ?, unlinked_at = NULL
          WHERE id = ?`,
      ).run(
        input.name,
        input.icon,
        input.color,
        input.lastState ?? existing.lastState,
        now,
        existing.id,
      );
      return this.get(existing.id)!;
    }
    const id = generateCanonicalId();
    this.db.prepare(
      `INSERT INTO remote_bot_members
        (id, environment_id, remote_bot_id, name, icon, color, last_state, last_sync_seq, history_truncated_at, created_at, updated_at, unlinked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, NULL)`,
    ).run(
      id,
      input.environmentId,
      input.remoteBotId,
      input.name,
      input.icon,
      input.color,
      input.lastState ?? 'unknown',
      now,
      now,
    );
    return this.get(id)!;
  }

  updateState(id: string, state: ChannelMemberStatus): void {
    this.db.prepare(
      'UPDATE remote_bot_members SET last_state = ?, updated_at = ? WHERE id = ?',
    ).run(state, this.now(), id);
  }

  advanceSyncCursor(id: string, seq: number, truncatedAt?: number): void {
    const now = this.now();
    if (truncatedAt !== undefined) {
      this.db.prepare(
        `UPDATE remote_bot_members
            SET last_sync_seq = MAX(last_sync_seq, ?),
                history_truncated_at = COALESCE(?, history_truncated_at),
                updated_at = ?
          WHERE id = ?`,
      ).run(seq, truncatedAt, now, id);
    } else {
      this.db.prepare(
        `UPDATE remote_bot_members
            SET last_sync_seq = MAX(last_sync_seq, ?),
                updated_at = ?
          WHERE id = ?`,
      ).run(seq, now, id);
    }
  }

  unlink(id: string): boolean {
    const result = this.db.prepare(
      'UPDATE remote_bot_members SET unlinked_at = COALESCE(unlinked_at, ?), updated_at = ? WHERE id = ?',
    ).run(this.now(), this.now(), id);
    return Number(result.changes ?? 0) > 0;
  }

  markEnvironmentOffline(environmentId: string): void {
    this.db.prepare(
      `UPDATE remote_bot_members
          SET last_state = 'offline', updated_at = ?
        WHERE environment_id = ? AND unlinked_at IS NULL`,
    ).run(this.now(), environmentId);
  }

  hasActiveMembersForEnvironment(environmentId: string): boolean {
    const row = this.db.prepare(
      'SELECT 1 FROM remote_bot_members WHERE environment_id = ? AND unlinked_at IS NULL LIMIT 1',
    ).get(environmentId);
    return row !== undefined;
  }

  hasHistoryTruncation(memberIds: readonly string[]): boolean {
    if (memberIds.length === 0) return false;
    const placeholders = memberIds.map(() => '?').join(', ');
    const row = this.db.prepare(
      `SELECT 1 FROM remote_bot_members WHERE id IN (${placeholders}) AND history_truncated_at IS NOT NULL LIMIT 1`,
    ).get(...memberIds);
    return row !== undefined;
  }

  queueRevocation(input: {
    environmentId: string;
    remoteBotId: string;
    channelId: string;
    epoch: string;
    reason: ChannelRevocation['reason'];
    dispatchId?: string;
  }): RemoteChannelRevocationRecord {
    const id = generateCanonicalId();
    const now = this.now();
    this.db.prepare(
      `INSERT INTO pa_remote_channel_revocations
        (id, environment_id, remote_bot_id, channel_id, epoch, reason, dispatch_id, created_at, acked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(
      id,
      input.environmentId,
      input.remoteBotId,
      input.channelId,
      input.epoch,
      input.reason,
      input.dispatchId ?? null,
      now,
    );
    return projectRevocation(
      this.db.prepare('SELECT * FROM pa_remote_channel_revocations WHERE id = ?').get(id) as RevocationRow,
    );
  }

  listPendingRevocations(environmentId: string): RemoteChannelRevocationRecord[] {
    const rows = this.db.prepare(
      `SELECT * FROM pa_remote_channel_revocations
        WHERE environment_id = ? AND acked_at IS NULL
        ORDER BY created_at ASC`,
    ).all(environmentId) as RevocationRow[];
    return rows.map(projectRevocation);
  }

  ackRevocation(id: string): void {
    this.db.prepare(
      'UPDATE pa_remote_channel_revocations SET acked_at = COALESCE(acked_at, ?) WHERE id = ?',
    ).run(this.now(), id);
  }

  environmentMeta(environmentId: string): EnvironmentMetaRow | null {
    const row = this.db.prepare(
      'SELECT id, name, removed_at FROM remote_controller_environments WHERE id = ?',
    ).get(environmentId) as EnvironmentMetaRow | undefined;
    return row ?? null;
  }

  listActiveEnvironments(): EnvironmentMetaRow[] {
    return this.db.prepare(
      'SELECT id, name, removed_at FROM remote_controller_environments WHERE removed_at IS NULL ORDER BY created_at ASC',
    ).all() as EnvironmentMetaRow[];
  }

  /** Match a channel upload's stored path in `pa_group_attachments`. Returns null
   *  for arbitrary local disk paths so they stay path-forwarded and are never copied. */
  findUploadedChannelAttachment(
    channelId: string,
    epoch: string,
    refOrPath: string,
  ): { id: string; name: string; mime: string; size: number } | null {
    try {
      const row = this.db.prepare(
        `SELECT id, name, mime, size
           FROM pa_group_attachments
          WHERE channel_id = ? AND epoch = ? AND (id = ? OR storage_path = ?)
          LIMIT 1`,
      ).get(channelId, epoch, refOrPath, refOrPath) as { id: string; name: string; mime: string; size: number } | undefined;
      return row ?? null;
    } catch {
      return null;
    }
  }
}

export interface RemoteBotClientHandle {
  readonly connected: boolean;
  readonly refused: boolean;
  connect(options?: { user?: boolean }): Promise<void>;
  supports(feature: string): boolean;
  request(method: RemoteMethod, params: unknown, commandId?: string): Promise<unknown>;
  sendControl?(message: object): Promise<void>;
  sendContent?(message: object): Promise<void>;
  onControl?(listener: (message: Record<string, unknown>) => void | Promise<void>): () => void;
}

export interface RemoteBotHubBridge {
  client(environmentId: string): RemoteBotClientHandle;
  isConnected(environmentId: string): boolean;
  uploadAttachment?: (
    environmentId: string,
    targetId: string,
    name: string,
    mime: string,
    bytes: Uint8Array,
  ) => Promise<{ id: string }>;
}

export interface RemoteBotAdapterOptions {
  db: Db;
  hub: RemoteBotHubBridge;
  ingress?: ImIngress;
  readAttachmentBytes?: (ref: string) => Promise<{ bytes: Uint8Array; name?: string; mediaType?: string }>;
  offlineGraceMs?: number;
  backoff?: RateLimitBackoffOptions;
  now?: () => number;
  onHistoryTruncated?: (member: RemoteBotMemberRecord, gap: { afterSeq: number; oldestSeq: number }) => void;
  onDecisionResolved?: (member: RemoteBotMemberRecord, event: Extract<RemoteChannelEvent, { kind: 'decision_resolved' }>) => void;
}

/**
 * Controller Host (Host A) adapter bridging the IM layer (`ChannelMemberAdapter`
 * + `ChannelMemberDirectory`) to paired remote Gian Hosts over E2EE relay.
 */
export class RemoteBotMemberAdapter implements ChannelMemberAdapter, ChannelMemberDirectory {
  readonly kind = 'remote_bot' as const;
  readonly store: RemoteBotMemberStore;
  private ingress: ImIngress | null;
  private readonly now: () => number;
  private readonly offlineGraceMs: number;
  private readonly envQueues = new Map<string, ReturnType<typeof createSerialQueue>>();
  private readonly syncQueues = new Map<string, ReturnType<typeof createSerialQueue>>();
  private readonly busyMembers = new Set<string>();
  private readonly queuePositions = new Map<string, number>();
  private readonly activeDispatches = new Map<string, Set<string>>();
  private readonly dispatchStates = new Map<string, { state: ChannelDispatchState; queuePosition?: number | null; error?: string | null }>();
  private readonly seenEvents = new Map<string, Set<string>>();
  private readonly remoteOptInCache = new Map<string, boolean>();

  constructor(private readonly options: RemoteBotAdapterOptions) {
    this.now = options.now ?? (() => Date.now());
    this.offlineGraceMs = options.offlineGraceMs ?? REMOTE_BOT_OFFLINE_GRACE_MS;
    this.store = new RemoteBotMemberStore(options.db, this.now);
    this.ingress = options.ingress ?? null;
  }

  setIngress(ingress: ImIngress | null): void {
    this.ingress = ingress;
  }

  // ── ChannelMemberDirectory ─────────────────────────────────────────────

  exists(actorId: string): boolean {
    const member = this.store.get(actorId);
    return member !== null && member.unlinkedAt === null;
  }

  resolve(actorIds: readonly string[]): ChannelMemberInfo[] {
    const out: ChannelMemberInfo[] = [];
    for (const actorId of actorIds) {
      const member = this.store.get(actorId);
      if (!member) continue;
      const env = this.store.environmentMeta(member.environmentId);
      const connected = env?.removed_at === null && this.options.hub.isConnected(member.environmentId);
      out.push({
        id: member.id,
        kind: 'remote_bot',
        displayName: member.name,
        icon: member.icon,
        color: member.color,
        status: connected ? member.lastState : 'offline',
        allowExternalChannels: this.remoteOptInCache.get(member.id) ?? true,
        remote: {
          environmentId: member.environmentId,
          environmentName: env?.name ?? 'Remote Gian',
          remoteBotId: member.remoteBotId,
          connected,
        },
      });
    }
    return out;
  }

  listAssignableBots(): ChannelMemberInfo[] {
    return this.resolve(this.store.list().map(member => member.id));
  }

  // ── ChannelMemberAdapter ───────────────────────────────────────────────

  isBusy(memberId: string): boolean {
    return this.busyMembers.has(memberId);
  }

  queuePosition(memberId: string, dispatchId: string): number | null {
    return this.queuePositions.get(`${memberId}:${dispatchId}`) ?? null;
  }

  async dispatch(member: ChannelMemberInfo, event: ChannelDispatchEvent): Promise<ChannelDispatchAck> {
    const record = this.store.get(member.id)
      ?? (member.remote ? this.store.findByRemote(member.remote.environmentId, member.remote.remoteBotId) : null);
    if (!record || record.unlinkedAt !== null) {
      return this.failDispatch(event.dispatchId, 'failed', 'Remote bot member is not linked');
    }
    const env = this.store.environmentMeta(record.environmentId);
    if (!env || env.removed_at !== null) {
      this.store.updateState(record.id, 'offline');
      return this.failDispatch(event.dispatchId, 'failed', 'Remote environment was removed');
    }

    return this.envQueue(record.environmentId)(async () => {
      let client: RemoteBotClientHandle;
      try {
        client = await this.connectWithinGrace(record.environmentId);
      } catch (error) {
        return this.handleDispatchError(record, event.dispatchId, error);
      }

      if (!client.supports(REMOTE_CHANNEL_MEMBER_FEATURE)) {
        return this.failDispatch(
          event.dispatchId,
          'failed',
          'Remote Gian does not support remote channel members; update Gian or enable Allow remote channels',
        );
      }

      const attachmentsToRelay = [...event.attachments];
      const remainingLocalPaths: ChannelDispatchEvent['localPathNotices'] = [];
      for (const notice of event.localPathNotices) {
        const uploaded = this.options.readAttachmentBytes
          ? this.store.findUploadedChannelAttachment(event.channelId, event.epoch, notice.displayPath)
          : null;
        if (uploaded) {
          attachmentsToRelay.push({
            ref: uploaded.id,
            name: uploaded.name,
            mediaType: uploaded.mime,
            sizeBytes: uploaded.size,
            kind: uploaded.mime.startsWith('image/') ? 'image' : 'paste',
          });
        } else {
          remainingLocalPaths.push(notice);
        }
      }

      const wireAttachments: NonNullable<BotsChannelDispatchParams['message']['attachments']> = [];
      for (const att of attachmentsToRelay) {
        if (att.sizeBytes > MAX_ATTACHMENT_BYTES) {
          return this.failDispatch(event.dispatchId, 'failed', `Attachment ${att.name} exceeds 20 MiB`);
        }
        if (!this.options.readAttachmentBytes) {
          return this.failDispatch(event.dispatchId, 'failed', 'Channel attachment reader is unavailable');
        }
        try {
          const loaded = await this.options.readAttachmentBytes(att.ref);
          if (loaded.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
            return this.failDispatch(event.dispatchId, 'failed', `Attachment ${att.name} exceeds 20 MiB`);
          }
          const mediaType = loaded.mediaType ?? att.mediaType;
          const name = loaded.name ?? att.name;
          const uploaded = await withRateLimitBackoff(
            () => this.uploadAttachment(record.environmentId, client, record.remoteBotId, name, mediaType, loaded.bytes),
            this.options.backoff,
          );
          wireAttachments.push({
            upload_id: uploaded.id,
            name: name.slice(0, 256),
            media_type: mediaType,
            size_bytes: loaded.bytes.byteLength,
            kind: att.kind,
          });
        } catch (error) {
          return this.handleDispatchError(record, event.dispatchId, error);
        }
      }

      const params: BotsChannelDispatchParams = {
        bot_id: record.remoteBotId,
        dispatch_id: event.dispatchId,
        channel: {
          id: event.channelId,
          title: event.channelTitle.slice(0, 256),
          epoch: event.epoch,
          membership_generation: event.membershipGeneration,
        },
        root_id: event.rootId,
        trigger_entry_id: event.triggerEntryId,
        message: {
          id: event.triggerEntryId,
          author_kind: event.author.kind,
          author_id: wireActorId(event.author.id),
          author_name: event.author.name.slice(0, 256),
          text: event.text.slice(0, REMOTE_CHANNEL_MESSAGE_MAX_CHARS),
          created_at: event.createdAt,
          ...(wireAttachments.length > 0 ? { attachments: wireAttachments } : {}),
          ...(remainingLocalPaths.length > 0
            ? {
              local_path_notices: remainingLocalPaths.slice(0, 32).map(notice => ({
                display_path: notice.displayPath.slice(0, 1024),
                kind: notice.kind,
              })),
            }
            : {}),
        },
        ...(event.recentContext.length > 0 ? { recent_context: boundRecentContext(event.recentContext) } : {}),
        members: event.members.slice(0, REMOTE_CHANNEL_MEMBERS_MAX).map(entry => ({
          id: wireActorId(entry.id),
          name: entry.name.slice(0, 256),
          kind: entry.kind,
        })),
        ...(event.exchangeRemaining !== undefined ? { exchange_budget: { remaining: event.exchangeRemaining } } : {}),
      };

      try {
        const raw = await withRateLimitBackoff(
          () => client.request('bots.channel.dispatch', params),
          this.options.backoff,
        );
        const result = botsChannelDispatchResultSchema.parse(raw);
        if (result.status === 'paused') {
          this.store.updateState(record.id, 'paused');
          return this.failDispatch(event.dispatchId, 'paused', 'Remote bot is paused');
        }
        if (result.status === 'unavailable') {
          this.store.updateState(record.id, 'missing');
          return this.failDispatch(event.dispatchId, 'failed', 'Remote bot is unavailable');
        }
        const ackState: ChannelDispatchState = result.status === 'queued' ? 'queued' : 'accepted';
        const progressed = this.dispatchStates.get(event.dispatchId);
        if (progressed && dispatchStateRank(progressed.state) > dispatchStateRank(ackState)) {
          return {
            dispatchId: event.dispatchId,
            state: progressed.state,
            ...(progressed.queuePosition != null ? { queuePosition: progressed.queuePosition } : {}),
            ...(progressed.error ? { error: progressed.error } : {}),
          };
        }
        this.recordDispatchState(event.dispatchId, {
          state: ackState,
          queuePosition: result.queue_position ?? null,
          error: null,
        });
        this.markDispatchActive(record.id, event.dispatchId, result.queue_position);
        this.store.updateState(record.id, 'working');
        this.ingress?.updateDispatchState(event.dispatchId, {
          state: ackState,
          queuePosition: result.queue_position ?? null,
          error: null,
        });
        return {
          dispatchId: event.dispatchId,
          state: ackState,
          ...(result.queue_position !== undefined ? { queuePosition: result.queue_position } : {}),
        };
      } catch (error) {
        return this.handleDispatchError(record, event.dispatchId, error);
      }
    });
  }

  async cancel(member: ChannelMemberInfo, revocation: ChannelRevocation): Promise<void> {
    const record = this.store.get(member.id)
      ?? (member.remote ? this.store.findByRemote(member.remote.environmentId, member.remote.remoteBotId) : null);
    if (!record) return;

    const queued = this.store.queueRevocation({
      environmentId: record.environmentId,
      remoteBotId: record.remoteBotId,
      channelId: revocation.channelId,
      epoch: revocation.epoch,
      reason: revocation.reason,
      dispatchId: revocation.dispatchId,
    });

    if (revocation.dispatchId) {
      this.clearDispatchActive(record.id, revocation.dispatchId);
    } else {
      this.busyMembers.delete(record.id);
      this.activeDispatches.delete(record.id);
    }

    const env = this.store.environmentMeta(record.environmentId);
    if (!env || env.removed_at !== null) return;
    if (!this.options.hub.isConnected(record.environmentId)) return;

    try {
      const client = this.options.hub.client(record.environmentId);
      if (!client.connected || !client.supports(REMOTE_CHANNEL_MEMBER_FEATURE)) return;
      await this.flushSingleRevocation(client, queued);
    } catch {
      // Offline or rate-limited past max attempts: stays queued for next reconnect.
    }
  }

  async answerDecision(member: ChannelMemberInfo, request: ChannelDecisionAnswer): Promise<ChannelDecisionReceipt> {
    const record = this.store.get(member.id)
      ?? (member.remote ? this.store.findByRemote(member.remote.environmentId, member.remote.remoteBotId) : null);
    if (!record || record.unlinkedAt !== null) {
      throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'remote bot member is not linked');
    }
    const client = await this.connectWithinGrace(record.environmentId);
    if (!client.supports(REMOTE_CHANNEL_MEMBER_FEATURE)) {
      throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'remote Gian does not support remote channel decisions');
    }
    const raw = await withRateLimitBackoff(
      () => client.request('bots.channel.answer', {
        bot_id: record.remoteBotId,
        occurrence_id: request.occurrenceId,
        option_id: request.optionId,
        ...(Object.keys(request.inputs).length > 0 ? { inputs: request.inputs } : {}),
      }),
      this.options.backoff,
    );
    const parsed = botsChannelAnswerResultSchema.parse(raw);
    return { occurrenceId: parsed.occurrence_id, status: parsed.status };
  }

  // ── Live Event & Reconnect Sync ────────────────────────────────────────

  /** Handle a decrypted control message arriving from `environmentId`. */
  handleControlMessage(environmentId: string, message: Record<string, unknown>): void {
    if (message.type !== 'bots.channel.event') return;
    const parsed = botsChannelEventNoticeSchema.safeParse(message);
    if (!parsed.success) return;
    const notice: BotsChannelEventNotice = parsed.data;
    const member = this.store.findByRemote(environmentId, notice.bot_id);
    if (!member || member.unlinkedAt !== null) return;

    if (notice.event && notice.seq === member.lastSyncSeq + 1) {
      this.ingestEvent(member, notice.event);
      this.store.advanceSyncCursor(member.id, notice.seq);
      return;
    }
    if (notice.seq <= member.lastSyncSeq) return;
    void this.syncMember(member.id).catch(() => undefined);
  }

  /** Called by `RemoteControllerHub` whenever an environment connects or disconnects. */
  async onEnvironmentConnectionChanged(environmentId: string, connected: boolean): Promise<void> {
    if (!connected) {
      this.store.markEnvironmentOffline(environmentId);
      return;
    }
    const env = this.store.environmentMeta(environmentId);
    if (!env || env.removed_at !== null) return;
    const client = this.options.hub.client(environmentId);
    if (!client.connected || !client.supports(REMOTE_CHANNEL_MEMBER_FEATURE)) return;

    await this.flushPendingRevocations(environmentId, client);
    const members = this.store.list({ environmentId });
    for (const member of members) {
      await this.syncMember(member.id).catch(() => undefined);
    }
  }

  onEnvironmentRemoved(environmentId: string): void {
    this.store.markEnvironmentOffline(environmentId);
    for (const member of this.store.list({ environmentId })) {
      this.busyMembers.delete(member.id);
      this.activeDispatches.delete(member.id);
    }
  }

  async flushPendingRevocations(environmentId: string, existingClient?: RemoteBotClientHandle): Promise<number> {
    const pending = this.store.listPendingRevocations(environmentId);
    if (pending.length === 0) return 0;
    const client = existingClient ?? this.options.hub.client(environmentId);
    if (!client.connected || !client.supports(REMOTE_CHANNEL_MEMBER_FEATURE)) return 0;

    let flushed = 0;
    for (const row of pending) {
      try {
        await this.flushSingleRevocation(client, row);
        flushed += 1;
      } catch (error) {
        if (error instanceof RemoteProtocolError && ['RESOURCE_NOT_FOUND', 'REMOTE_CAPABILITY_DENIED', 'DEVICE_REVOKED'].includes(error.code)) {
          this.store.ackRevocation(row.id);
          continue;
        }
        break;
      }
    }
    return flushed;
  }

  /** Catch up one remote bot member via `bots.channel.sync(bot_id, last_sync_seq)`,
   *  detecting outbox retention gaps (`oldest_seq`) and ingesting events idempotently. */
  async syncMember(memberId: string): Promise<{ ingested: number; historyTruncated: boolean; lastSeq: number }> {
    return this.syncQueue(memberId)(async () => {
      const member = this.store.get(memberId);
      if (!member || member.unlinkedAt !== null) {
        return { ingested: 0, historyTruncated: false, lastSeq: member?.lastSyncSeq ?? 0 };
      }
      const env = this.store.environmentMeta(member.environmentId);
      if (!env || env.removed_at !== null) {
        return { ingested: 0, historyTruncated: false, lastSeq: member.lastSyncSeq };
      }
      const client = this.options.hub.client(member.environmentId);
      if (!client.connected || !client.supports(REMOTE_CHANNEL_MEMBER_FEATURE)) {
        return { ingested: 0, historyTruncated: false, lastSeq: member.lastSyncSeq };
      }

      let afterSeq = member.lastSyncSeq;
      let ingested = 0;
      let historyTruncated = false;

      for (let page = 0; page < 100; page += 1) {
        const raw = await withRateLimitBackoff(
          () => client.request('bots.channel.sync', {
            bot_id: member.remoteBotId,
            after_seq: afterSeq,
            limit: 100,
          }),
          this.options.backoff,
        );
        const result: BotsChannelSyncResult = botsChannelSyncResultSchema.parse(raw);

        if (isRemoteChannelHistoryTruncated(afterSeq, result.oldest_seq)) {
          historyTruncated = true;
          const truncatedAt = this.now();
          this.store.advanceSyncCursor(member.id, result.oldest_seq - 1, truncatedAt);
          this.options.onHistoryTruncated?.(this.store.get(member.id)!, {
            afterSeq,
            oldestSeq: result.oldest_seq,
          });
        }

        const currentMember = this.store.get(member.id)!;
        for (const event of result.events) {
          if (event.seq <= afterSeq) continue;
          this.ingestEvent(currentMember, event);
          afterSeq = event.seq;
          ingested += 1;
        }

        if (!result.has_more && result.next_seq > afterSeq) {
          afterSeq = result.next_seq;
        }
        this.store.advanceSyncCursor(member.id, afterSeq);
        if (result.bot_busy) {
          this.busyMembers.add(member.id);
          this.store.updateState(member.id, 'working');
        } else if (!this.activeDispatches.get(member.id)?.size) {
          this.busyMembers.delete(member.id);
          this.store.updateState(member.id, 'idle');
        }
        if (!result.has_more) break;
      }

      return { ingested, historyTruncated, lastSeq: afterSeq };
    });
  }

  // ── Controller HTTP DTOs (/api/pa/remote-bots & /api/pa/remote-bots/link) ──

  async listRemoteBots(): Promise<{ items: RemoteBotSummary[] }> {
    const items: RemoteBotSummary[] = [];
    const seen = new Set<string>();

    for (const env of this.store.listActiveEnvironments()) {
      const connected = this.options.hub.isConnected(env.id);
      if (connected) {
        try {
          const client = this.options.hub.client(env.id);
          if (client.connected && client.supports('wire.session_directory_v1') && client.supports('wire.bots_v1')) {
            const listed = botsListResultSchema.parse(await client.request('bots.list', {}));
            for (const bot of listed.bots) {
              const linked = this.store.findByRemote(env.id, bot.id);
              const allowExternalChannels = bot.allow_external_channels === true;
              if (linked && linked.unlinkedAt === null) {
                this.remoteOptInCache.set(linked.id, allowExternalChannels);
                this.store.upsert({
                  environmentId: env.id,
                  remoteBotId: bot.id,
                  name: bot.name,
                  icon: bot.icon,
                  color: bot.color,
                  lastState: mapRemoteBotStatus(bot.state),
                });
              }
              seen.add(`${env.id}:${bot.id}`);
              items.push(remoteBotSummarySchema.parse({
                memberId: linked && linked.unlinkedAt === null ? linked.id : null,
                environmentId: env.id,
                environmentName: env.name,
                remoteBotId: bot.id,
                name: bot.name,
                icon: bot.icon,
                color: bot.color,
                connected: true,
                allowExternalChannels,
                status: mapRemoteBotStatus(bot.state),
              }));
            }
          }
        } catch {
          // Fall back to cached members below.
        }
      }

      for (const cached of this.store.list({ environmentId: env.id })) {
        const key = `${env.id}:${cached.remoteBotId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(remoteBotSummarySchema.parse({
          memberId: cached.id,
          environmentId: env.id,
          environmentName: env.name,
          remoteBotId: cached.remoteBotId,
          name: cached.name,
          icon: cached.icon,
          color: cached.color,
          connected,
          allowExternalChannels: this.remoteOptInCache.get(cached.id) ?? true,
          status: connected ? cached.lastState : 'offline',
        }));
      }
    }

    return remoteBotsListResultSchema.parse({ items: items.slice(0, 256) });
  }

  async linkRemoteBot(environmentId: string, remoteBotId: string): Promise<{ memberId: string; bot: RemoteBotSummary }> {
    const env = this.store.environmentMeta(environmentId);
    if (!env || env.removed_at !== null) {
      throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'remote environment not found');
    }
    const client = await this.connectWithinGrace(environmentId);
    if (!client.supports('wire.session_directory_v1') || !client.supports('wire.bots_v1')) {
      throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'remote Gian does not support bots');
    }
    if (!client.supports(REMOTE_CHANNEL_MEMBER_FEATURE)) {
      throw new RemoteProtocolError(
        'REMOTE_CAPABILITY_DENIED',
        'remote Gian does not support remote channel members; update Gian or enable Allow remote channels',
      );
    }
    const listed = botsListResultSchema.parse(await client.request('bots.list', {}));
    const remoteBot: RemoteBot | undefined = listed.bots.find(bot => bot.id === remoteBotId);
    if (!remoteBot) {
      throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'remote bot not found');
    }
    if (remoteBot.allow_external_channels !== true) {
      throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'remote bot does not allow external channels');
    }
    const member = this.store.upsert({
      environmentId,
      remoteBotId: remoteBot.id,
      name: remoteBot.name,
      icon: remoteBot.icon,
      color: remoteBot.color,
      lastState: mapRemoteBotStatus(remoteBot.state),
    });
    this.remoteOptInCache.set(member.id, true);
    const bot = remoteBotSummarySchema.parse({
      memberId: member.id,
      environmentId: env.id,
      environmentName: env.name,
      remoteBotId: remoteBot.id,
      name: remoteBot.name,
      icon: remoteBot.icon,
      color: remoteBot.color,
      connected: true,
      allowExternalChannels: true,
      status: mapRemoteBotStatus(remoteBot.state),
    });
    return remoteBotLinkResultSchema.parse({ memberId: member.id, bot });
  }

  // ── Internals ──────────────────────────────────────────────────────────

  private ingestEvent(member: RemoteBotMemberRecord, event: RemoteChannelEvent): void {
    const seen = this.seenEvents.get(member.id) ?? new Set<string>();
    if (seen.has(event.event_id)) return;
    seen.add(event.event_id);
    if (seen.size > 2_000) {
      const oldest = seen.values().next().value;
      if (oldest) seen.delete(oldest);
    }
    this.seenEvents.set(member.id, seen);

    const auth: MemberPublishAuth = {
      channelId: event.channel_id,
      epoch: event.epoch,
      membershipGeneration: event.membership_generation,
      dispatchId: event.dispatch_id,
      memberId: member.id,
      rootId: event.root_id,
    };

    switch (event.kind) {
      case 'status': {
        const mappedState: ChannelDispatchState = event.state === 'idle' ? 'done' : event.state;
        const previous = this.dispatchStates.get(event.dispatch_id);
        if (previous && dispatchStateRank(previous.state) > dispatchStateRank(mappedState)) {
          break;
        }
        this.recordDispatchState(event.dispatch_id, {
          state: mappedState,
          queuePosition: event.queue_position ?? null,
          error: null,
        });
        if (event.state === 'queued' || event.state === 'working') {
          this.markDispatchActive(member.id, event.dispatch_id, event.queue_position ?? undefined);
          this.store.updateState(member.id, 'working');
        } else {
          this.clearDispatchActive(member.id, event.dispatch_id);
          this.store.updateState(member.id, event.state === 'paused' ? 'paused' : 'idle');
        }
        this.ingress?.updateDispatchState(event.dispatch_id, {
          state: mappedState,
          queuePosition: event.queue_position ?? null,
        });
        break;
      }
      case 'reply':
      case 'post': {
        try {
          this.ingress?.publishMemberMessage(auth, {
            clientKey: event.event_id,
            action: event.kind,
            text: event.text,
            alsoSend: event.kind === 'reply' ? (event.also_send ?? false) : false,
            mentionedMemberIds: event.mentioned_member_ids ?? [],
          });
        } catch {
          // Late reply rejected by ImIngress (e.g. stale membership_generation):
          // intentionally dropped without stalling sync cursor progression.
        }
        break;
      }
      case 'decision': {
        try {
          this.ingress?.publishMemberDecision(auth, {
            occurrenceId: event.occurrence_id,
            question: event.question,
            options: event.options,
            inputs: event.inputs ?? [],
            workerTitle: event.worker_title ?? null,
          });
        } catch {
          // Stale generation or removed member: drop safely.
        }
        break;
      }
      case 'decision_resolved': {
        this.options.onDecisionResolved?.(member, event);
        break;
      }
      case 'turn_end': {
        this.clearDispatchActive(member.id, event.dispatch_id);
        const state: ChannelDispatchState = event.status === 'completed'
          ? 'done'
          : event.status === 'cancelled'
            ? 'cancelled'
            : 'failed';
        this.recordDispatchState(event.dispatch_id, {
          state,
          queuePosition: null,
          error: event.error ?? null,
        });
        this.store.updateState(member.id, 'idle');
        this.ingress?.updateDispatchState(event.dispatch_id, {
          state,
          queuePosition: null,
          error: event.error ?? null,
        });
        break;
      }
    }
  }

  private async connectWithinGrace(environmentId: string): Promise<RemoteBotClientHandle> {
    const client = this.options.hub.client(environmentId);
    if (client.connected) return client;
    if (client.refused) {
      await client.connect({ user: true });
      return client;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        client.connect({ user: true }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new RemoteProtocolError('HOST_OFFLINE', 'Remote Gian did not reconnect within 5s', { reason: 'offline_grace' }));
          }, this.offlineGraceMs);
          timer.unref?.();
        }),
      ]);
      if (!client.connected) {
        throw new RemoteProtocolError('HOST_OFFLINE', 'Remote Gian is offline');
      }
      return client;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async uploadAttachment(
    environmentId: string,
    client: RemoteBotClientHandle,
    remoteBotId: string,
    name: string,
    mediaType: string,
    bytes: Uint8Array,
  ): Promise<{ id: string }> {
    if (this.options.hub.uploadAttachment) {
      return this.options.hub.uploadAttachment(environmentId, remoteBotId, name, mediaType, bytes);
    }
    const content = new RemoteControllerContent(client as unknown as RemoteControllerClient);
    return content.upload(remoteBotId, name, mediaType, bytes);
  }

  private async flushSingleRevocation(client: RemoteBotClientHandle, row: RemoteChannelRevocationRecord): Promise<void> {
    const raw = await withRateLimitBackoff(
      () => client.request('bots.channel.cancel', {
        bot_id: row.remoteBotId,
        channel_id: row.channelId,
        epoch: row.epoch,
        reason: row.reason,
        ...(row.dispatchId ? { dispatch_id: row.dispatchId } : {}),
      }),
      this.options.backoff,
    );
    botsChannelCancelResultSchema.parse(raw);
    this.store.ackRevocation(row.id);
  }

  private handleDispatchError(
    record: RemoteBotMemberRecord,
    dispatchId: string,
    error: unknown,
  ): ChannelDispatchAck {
    if (error instanceof RemoteProtocolError) {
      if (error.code === 'HOST_OFFLINE') {
        this.store.updateState(record.id, 'offline');
        return this.failDispatch(dispatchId, 'offline', error.message);
      }
      if (error.code === 'RESOURCE_NOT_FOUND') {
        this.store.updateState(record.id, 'missing');
        return this.failDispatch(dispatchId, 'failed', 'Remote bot was deleted or is unavailable');
      }
      if (error.code === 'DEVICE_REVOKED' || error.code === 'DEVICE_NOT_PAIRED' || error.code === 'CONTROLLER_REVOKED') {
        this.store.updateState(record.id, 'offline');
        return this.failDispatch(dispatchId, 'failed', error.message);
      }
      if (error.code === 'REMOTE_CAPABILITY_DENIED') {
        this.remoteOptInCache.set(record.id, false);
        return this.failDispatch(dispatchId, 'failed', error.message);
      }
      return this.failDispatch(dispatchId, 'failed', error.message);
    }
    return this.failDispatch(dispatchId, 'offline', error instanceof Error ? error.message : 'Remote Gian is offline');
  }

  private failDispatch(dispatchId: string, state: ChannelDispatchState, error: string): ChannelDispatchAck {
    this.recordDispatchState(dispatchId, { state, queuePosition: null, error });
    this.ingress?.updateDispatchState(dispatchId, { state, queuePosition: null, error });
    return { dispatchId, state, error };
  }

  private recordDispatchState(
    dispatchId: string,
    update: { state: ChannelDispatchState; queuePosition?: number | null; error?: string | null },
  ): void {
    this.dispatchStates.delete(dispatchId);
    this.dispatchStates.set(dispatchId, update);
    if (this.dispatchStates.size > 1_000) {
      const oldest = this.dispatchStates.keys().next().value;
      if (oldest) this.dispatchStates.delete(oldest);
    }
  }

  private markDispatchActive(memberId: string, dispatchId: string, queuePosition?: number): void {
    const set = this.activeDispatches.get(memberId) ?? new Set<string>();
    set.add(dispatchId);
    this.activeDispatches.set(memberId, set);
    this.busyMembers.add(memberId);
    if (queuePosition !== undefined) {
      this.queuePositions.set(`${memberId}:${dispatchId}`, queuePosition);
    } else {
      this.queuePositions.delete(`${memberId}:${dispatchId}`);
    }
  }

  private clearDispatchActive(memberId: string, dispatchId: string): void {
    const set = this.activeDispatches.get(memberId);
    if (set) {
      set.delete(dispatchId);
      if (set.size === 0) {
        this.activeDispatches.delete(memberId);
        this.busyMembers.delete(memberId);
      }
    }
    this.queuePositions.delete(`${memberId}:${dispatchId}`);
  }

  private envQueue(environmentId: string): ReturnType<typeof createSerialQueue> {
    let queue = this.envQueues.get(environmentId);
    if (!queue) {
      queue = createSerialQueue();
      this.envQueues.set(environmentId, queue);
    }
    return queue;
  }

  private syncQueue(memberId: string): ReturnType<typeof createSerialQueue> {
    let queue = this.syncQueues.get(memberId);
    if (!queue) {
      queue = createSerialQueue();
      this.syncQueues.set(memberId, queue);
    }
    return queue;
  }
}

function boundRecentContext(
  messages: ChannelDispatchEvent['recentContext'],
): NonNullable<BotsChannelDispatchParams['recent_context']> {
  const recent = messages.slice(-REMOTE_CHANNEL_CONTEXT_MAX_MESSAGES);
  const selected: NonNullable<BotsChannelDispatchParams['recent_context']> = [];
  let chars = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const msg = recent[i]!;
    const text = msg.text.slice(0, 8192);
    if (chars + text.length > REMOTE_CHANNEL_CONTEXT_MAX_CHARS) break;
    chars += text.length;
    selected.push({
      id: msg.id,
      author_kind: msg.authorKind,
      author_id: wireActorId(msg.authorId),
      author_name: msg.authorName.slice(0, 256),
      text,
      created_at: msg.createdAt,
    });
  }
  return selected.reverse();
}

function wireActorId(id: string): string {
  return canonicalIdSchema.safeParse(id).success ? id : remoteStableUuid('actor', id);
}

function dispatchStateRank(state: ChannelDispatchState): number {
  switch (state) {
    case 'accepted':
    case 'queued':
      return 1;
    case 'working':
      return 2;
    case 'done':
    case 'failed':
    case 'cancelled':
    case 'paused':
    case 'offline':
      return 3;
    default:
      return 0;
  }
}

function mapRemoteBotStatus(state: RemoteBot['state']): ChannelMemberStatus {
  if (state === 'working' || state === 'needs_you') return 'working';
  if (state === 'paused') return 'paused';
  if (state === 'not_ready') return 'unknown';
  return 'idle';
}

function projectMember(row: RemoteBotMemberRow): RemoteBotMemberRecord {
  const validStates = new Set<ChannelMemberStatus>(['online', 'idle', 'working', 'paused', 'offline', 'missing', 'unknown']);
  const lastState = validStates.has(row.last_state as ChannelMemberStatus)
    ? (row.last_state as ChannelMemberStatus)
    : 'unknown';
  return {
    id: row.id,
    environmentId: row.environment_id,
    remoteBotId: row.remote_bot_id,
    name: row.name,
    icon: row.icon,
    color: row.color,
    lastState,
    lastSyncSeq: row.last_sync_seq,
    historyTruncatedAt: row.history_truncated_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    unlinkedAt: row.unlinked_at,
  };
}

function projectRevocation(row: RevocationRow): RemoteChannelRevocationRecord {
  return {
    id: row.id,
    environmentId: row.environment_id,
    remoteBotId: row.remote_bot_id,
    channelId: row.channel_id,
    epoch: row.epoch,
    reason: row.reason,
    dispatchId: row.dispatch_id,
    createdAt: row.created_at,
    ackedAt: row.acked_at,
  };
}
