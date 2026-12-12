import type { z } from 'zod';
import {
  conversationDirectorySchema,
  conversationReceiptSchema,
  taskProjectionSchema,
  type ApprovalUpdatedMessage,
  type ChannelMemberAdapter,
  type ChannelOutputSink,
  type conversationSocketSchemas,
} from '@gian/shared';
import { TaskActivity } from './task-activity.js';
import { OwnerDecisions } from './owner-decisions.js';
import { FollowedThreads } from './followed-threads.js';
import { ChannelProjection } from './channel-projection.js';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type {
  BotChannelChanged,
  BotChannelSubscribe,
  ThreadReplyRequest,
  ChannelReaction,
} from '@gian/shared/bot-channel';
import { lstat, realpath } from 'node:fs/promises';
import type { Db } from '../storage/db.js';
import {
  FALLBACK_ATTACHMENT_MIME,
  MAX_ATTACHMENT_BYTES,
  isOwnedAttachment,
  mimeForAttachment,
  readAttachment,
  resolveAttachmentPath,
} from '../storage/attachments.js';
import { fileReadFailure, readBoundedFile } from '../workspace/bounded-file.js';
import type { PaStore } from './store.js';
import { assertNotForeignAttachmentStore, ownerPathItemRef } from './composer.js';
import type { PaEngine } from './engine.js';
import { DmReader } from './dm-reader.js';
import { ChannelError } from './channel-reader.js';
import type { ImHub, MemberDirectorySource } from '../im/index.js';

export const localViewer = 'owner-local';

export class ChannelService extends DmReader {
  readonly taskActivity:TaskActivity;
  readonly decisions:OwnerDecisions;
  readonly followed: FollowedThreads;
  private readonly followedListeners = new Set<() => void>();
  private im?: ImHub;
  private dataDir?: string;

  constructor(
    database: Db,
    private readonly store: PaStore,
    private readonly engine: PaEngine,
    private readonly enabled: () => boolean,
    private readonly invalidate?: (botId: string) => void,
    notifyUnread?: (sessionId: string, unread: 0 | 1) => void,
    dataDir?: string,
  ) {
    super(database, notifyUnread);
    this.dataDir = dataDir;
    this.taskActivity = new TaskActivity(database,this.secret,enabled);
    this.decisions = new OwnerDecisions(database,store,engine,enabled);
    this.followed = new FollowedThreads(database,this.secret);
    store.onChange((id) => this.changed(id, false));
  }

  attachIm(hub: ImHub, dataDir?: string): void {
    this.im = hub;
    if (dataDir) this.dataDir = dataDir;
    this.followed.attachGroups(hub.groups.followed, () => this.enabled() && hub.isEnabled());
    hub.onChannelChange(() => {
      for (const emit of this.followedListeners) emit();
    });
  }

  getIm(): ImHub | undefined {
    return this.im;
  }

  registerMemberAdapter(adapter: ChannelMemberAdapter, source?: MemberDirectorySource): () => void {
    if (!this.im) throw new Error('IM hub is not attached');
    return this.im.registerMemberAdapter(adapter, source);
  }

  registerChannelOutputSink(key: string, sink: ChannelOutputSink): () => void {
    const offEngine = this.engine.registerChannelOutputSink(key, sink);
    const offIm = this.im?.registerChannelOutputSink(key, sink);
    return () => {
      offEngine();
      offIm?.();
    };
  }

  isGroupChannel(channelId: string): boolean {
    return Boolean(this.im?.isEnabled() && this.im.isGroupChannel(channelId));
  }

  unreadGroupCount(): number {
    if (!this.enabled() || !this.im?.isEnabled()) return 0;
    try {
      const hasTable = Boolean(
        this.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pa_group_rooms'").get(),
      );
      if (!hasTable) return 0;
      const rooms = this.database
        .prepare<[], { channel_id: string; epoch: string }>('SELECT channel_id, epoch FROM pa_group_rooms')
        .all();
      let unreadChannels = 0;
      for (const r of rooms) {
        const counts = this.im.groups.timeline.attention(
          { channelId: r.channel_id, epoch: r.epoch },
          { kind: 'owner' },
        );
        if (counts.unread > 0) unreadChannels++;
      }
      return unreadChannels;
    } catch {
      return 0;
    }
  }

  override page(epoch:string,actor:string,scope:Parameters<DmReader['page']>[2],rootId:string|null,
    query:Parameters<DmReader['page']>[4],issueFence=true) {
    return super.page(epoch,actor,scope,rootId,query,issueFence,true);
  }

  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly dirty = new Map<string, boolean>();

  private readonly latestHint = new Map<string, string>();
  changed(botId: string, legacyHint = true) {
    if (!this.followedListeners.size && !this.listeners.has(botId) && !(legacyHint && this.invalidate)) return;
    const queued = this.dirty.get(botId);
    this.dirty.set(botId, legacyHint || queued === true);
    if (queued !== undefined) return;
    queueMicrotask(() => {
      const invalidateLegacy = this.dirty.get(botId);
      this.dirty.delete(botId);
      if (invalidateLegacy && this.invalidate && this.available(botId)) {
        const epoch = this.epoch(botId);
        const revision = this.database
          .prepare<[string], number>('SELECT revision FROM pa_channel_epochs WHERE epoch=?')
          .pluck()
          .get(epoch);
        const key = epoch + ':' + revision;
        if (this.latestHint.get(botId) !== key) {
          this.latestHint.set(botId, key);
          this.invalidate(botId);
        }
      }
      for (const emit of this.listeners.get(botId) ?? []) emit();
      for (const emit of this.followedListeners) emit();
    });
  }

  subscribeFollowed(lastRevision:number,send:(revision:number)=>void) {
    const emit = () => {
      const revision = this.followed.revision('owner',this.enabled() ? undefined : new Set());
      if (lastRevision!==revision) { lastRevision=revision; send(revision); }
    };
    this.followedListeners.add(emit);
    emit();
    return () => { this.followedListeners.delete(emit); };
  }

  subscribeConversation(
    input: z.infer<typeof conversationSocketSchemas['channels.subscribe']>,
    send: (hint: z.infer<typeof conversationSocketSchemas['channels.changed']>) => void,
  ) {
    const { channelId, epoch, rootId } = input;
    if (this.enabled() && this.isGroupChannel(channelId) && this.im) {
      let currentPos;
      try {
        currentPos = this.im.groups.rooms.position({ channelId, epoch });
      } catch {
        return;
      }
      let revision = input.lastRevision;
      const frame = { type: 'channels.changed', version: 1, channelId, epoch } as const;
      const emitCurrent = (reason: 'messages' | 'attention' | 'membership' | 'revoked' | 'hints') => {
        if (!this.enabled() || !this.im?.isEnabled()) {
          stop();
          send({ ...frame, revision, reason: 'revoked' });
          return;
        }
        let pos;
        try {
          pos = this.im.groups.rooms.position({ channelId, epoch });
        } catch {
          stop();
          send({ ...frame, revision, reason: 'revoked' });
          return;
        }
        if (pos.revision === revision && reason !== 'revoked') return;
        revision = pos.revision;
        send({ ...frame, revision, reason, ...(rootId ? { rootId } : {}) });
      };
      const stop = this.im.onChannelChange((pos, reason) => {
        if (pos.channelId !== channelId) return;
        if (pos.epoch !== epoch) {
          stop();
          send({ ...frame, revision, reason: 'revoked' });
          return;
        }
        emitCurrent(reason);
      });
      if (currentPos.revision !== revision) {
        revision = currentPos.revision;
        send({ ...frame, revision, reason: 'messages', ...(rootId ? { rootId } : {}) });
      }
      return stop;
    }
    const initial = this.enabled() && this.visibleDm(channelId);
    if (!initial || initial.epoch !== epoch) return;
    let revision = input.lastRevision;
    const frame = { type: 'channels.changed', version: 1, channelId, epoch } as const;
    const emit = () => {
      const current = this.enabled() && this.visibleDm(channelId);
      if (!current || current.epoch !== epoch || current.ownerGeneration !== initial.ownerGeneration ||
          current.botGeneration !== initial.botGeneration) {
        stop();
        send({ ...frame, revision, reason: 'revoked' });
        return;
      }
      if (current.revision === revision) return;
      const previous = revision;
      revision = current.revision;
      if (this.tasksChangedSince(epoch, previous)) send({ ...frame, revision, reason: 'tasks' });
      send({ ...frame, revision, reason: 'messages', ...(rootId ? { rootId } : {}) });
    };
    const stop = this.listen(initial.botId, emit);
    emit();
    return stop;
  }

  subscribe(input: BotChannelSubscribe, send: (hint: BotChannelChanged) => void): () => void {
    const botId = input.botId;
    let previousEpoch = input.epoch,
      previousRevision = input.lastRevision;
    const emit = () => {
      if (!this.available(botId)) return;
      const epoch = this.epoch(botId);
      const revision = this.database
        .prepare<[string], number>('SELECT revision FROM pa_channel_epochs WHERE epoch=?')
        .pluck()
        .get(epoch)!;
      if (epoch === previousEpoch && revision === previousRevision) return;
      const rows = this.database
        .prepare<
          [string, number],
          { id: string; scope: 'channel' | 'thread' | 'background'; root_id: string | null; kind: string }
        >('SELECT id,scope,root_id,kind FROM pa_channel_entries WHERE epoch=? AND revision>? ORDER BY revision LIMIT 101')
        .all(epoch, previousRevision);
      const reads = this.database
        .prepare<
          [string, number],
          { scope_key: string }
        >('SELECT scope_key FROM pa_channel_reads WHERE epoch=? AND changed_revision>? LIMIT 101')
        .all(epoch, previousRevision);
      const readRoots = reads.map((r) => r.scope_key).filter((key) => key !== 'channel');
      const reset =
        reads.length > 100 ||
        new Set([...rows.map((r) => r.root_id ?? r.id), ...readRoots]).size > 100 ||
        epoch !== previousEpoch ||
        previousRevision > revision ||
        rows.length > 100;
      const delta = reset ? [] : rows;
      send({
        type: 'bot.channel.changed',
        version: 1,
        botId,
        epoch,
        baseRevision: previousRevision,
        revision,
        reset,
        changedEntryIds: delta.map((r) => r.id),
        rootIds: [
          ...new Set([
            ...(reset ? [] : readRoots),
            ...delta.flatMap((r) =>
              r.root_id
                ? [r.root_id]
                : r.scope === 'channel' && ['message', 'job', 'question'].includes(r.kind)
                  ? [r.id]
                  : [],
            ),
          ]),
        ],
        scopes: [
          ...new Set([
            ...delta.map((r) => r.scope),
            ...(reset
              ? []
              : reads.map((r) => (r.scope_key === 'channel' ? ('channel' as const) : ('thread' as const)))),
          ]),
        ],
      });
      previousRevision = revision;
      previousEpoch = epoch;
    };
    this.epoch(botId);
    const stop = this.listen(botId, emit);
    emit();
    return stop;
  }

  private listen(botId: string, emit: () => void) {
    const set = this.listeners.get(botId) ?? new Set<() => void>();
    set.add(emit);
    this.listeners.set(botId, set);
    return () => {
      if (!set.delete(emit)) return;
      if (!set.size) this.listeners.delete(botId);
    };
  }

  pendingApprovals(botId: string) {
    if (!this.available(botId)) return;
    const epoch = this.epoch(botId);
    const p = new ChannelProjection(this.database);
    this.database.transaction(() => {
      for (const request of this.engine.interactions(botId)) {
        if (request.handledBy !== 'owner' || !request.response) continue;
        const route = request.turnId ? this.store.turnRoute(botId, request.turnId) : undefined;
        p.approval(
          epoch,
          botId,
          request.sessionId,
          request.id,
          Date.now(),
          route?.rootId ?? null,
          {
            text: [request.description, request.subject].filter(Boolean).join('\n'),
            response: request.response,
            freeText: false,
          },
          null, request.turnId ?? undefined,
        );
      }
    })();
    this.changed(botId);
  }

  workerDecision(a: import('./store.js').PaAssignment, origin: import('@gian/shared').ConversationOrigin,
    interaction: import('@gian/shared').GianToolInteraction, response: import('@gian/shared/bot-channel').QuestionResponse) {
    this.database.transaction(() => {
      if (this.store.liveAssignmentOrigin(a.id)?.dispatchId !== origin.dispatchId) return;
      new ChannelProjection(this.database).approval(origin.epoch, a.botId, a.sessionId, interaction.id,
        Date.parse(interaction.created_at), origin.rootId, { text: interaction.description, response, freeText:false },
        null, interaction.turn_id, a.title);
    })();
    this.changed(a.botId);
  }

  resolveApproval(approval: ApprovalUpdatedMessage['approval']) {
    if (!approval.session_id) return;
    const bot = this.store.getBotBySession(approval.session_id);
    {
      const rows = this.database.prepare<[string,string],{epoch:string;bot_id:string;turn_id:string}>(`
        SELECT e.epoch,p.bot_id,json_extract(e.body,'$.workerTurnId') turn_id
        FROM pa_channel_entries e JOIN pa_channel_epochs p USING(epoch)
        WHERE e.kind='question' AND json_extract(e.body,'$.target.sessionId')=?
          AND json_extract(e.body,'$.target.interactionId')=? AND json_extract(e.body,'$.resolution') IS NULL
      `).all(approval.session_id, approval.id);
      for (const row of rows) {
        if (!row.turn_id || !this.available(row.bot_id) || !this.database.prepare(
          'SELECT 1 FROM turns WHERE id=? AND session_id=? AND turn_number=?'
        ).get(row.turn_id,approval.session_id,approval.turn_number ?? -1)) continue;
        this.database.transaction(() => new ChannelProjection(this.database).approval(row.epoch,row.bot_id,
          approval.session_id!,approval.id,Date.parse(approval.resolved_at),null,null,approval.decision ?? approval.status,row.turn_id))();
        this.changed(row.bot_id);
      }
      if (rows.length || !bot) return;
    }
    if (!this.available(bot.id)) return;
    const p = new ChannelProjection(this.database);
    this.database.transaction(() =>
      p.approval(
        this.epoch(bot.id),
        bot.id,
        approval.session_id!,
        approval.id,
        Date.parse(approval.resolved_at),
        null,
        null,
        approval.decision ?? approval.status,
      ),
    )();
    this.changed(bot.id);
  }

  anyAvailable() {
    if (!this.enabled()) return false;
    const dmReady = !!this.database
      .prepare(
        `SELECT 1 FROM pa_channel_epochs p JOIN pa_bots b
      ON b.id=p.bot_id AND b.session_id=p.session_id WHERE p.ready=1 AND b.deleted_at IS NULL LIMIT 1`,
      )
      .get();
    if (dmReady) return true;
    return Boolean(
      this.im?.isEnabled()
      && this.database.prepare('SELECT 1 FROM pa_group_rooms LIMIT 1').get(),
    );
  }

  available(id: string) {
    return this.enabled() && !!this.store.readyEpoch(id);
  }

  epoch(id: string): string {
    if (this.enabled() && !this.store.getBot(id)) throw new ChannelError(404, 'Bot unavailable');
    const epoch = this.enabled() && this.store.readyEpoch(id);
    if (!epoch) throw new ChannelError(409, 'Channel unavailable');
    return epoch;
  }

  ownerDecisionFor(botId:string,sourceKey:string) {
    const epoch=this.store.readyEpoch(botId);
    if (!epoch) return;
    const id=this.database.prepare<[string,string],string>(
      "SELECT id FROM pa_channel_entries WHERE epoch=? AND source_key=?").pluck().get(epoch,sourceKey);
    return id ? this.decisions.card(id) : undefined;
  }

  tasksChangedSince(epoch:string,revision:number) {
    return !!this.database.prepare('SELECT 1 FROM pa_task_activity_revisions WHERE epoch=? AND last_revision>?').get(epoch,revision);
  }

  taskProjection(botId: string, jobId: string) {
    const job = this.store.getJob(jobId);
    if (!job || job.botId !== botId || !this.store.getBot(botId)) throw new ChannelError(404,'Task unavailable');
    const activity=this.available(botId) ? this.taskActivity.page(botId,jobId) : undefined;
    const visible=activity && new Set(this.database.prepare<[string,string],string>(
      `SELECT id FROM pa_authorized_task_assignments WHERE bot_id=? AND job_id=?`).pluck().all(botId,jobId));
    const workers = this.store.listAssignments(botId,jobId).map(a => {
      const note = this.database.prepare<[string,string],{note:string;at:number}>(`
        SELECT json_extract(payload,'$.note') note,created_at at FROM pa_events
        WHERE bot_id=? AND kind='worker.progress' AND json_extract(payload,'$.assignmentId')=? ORDER BY created_at DESC,rowid DESC LIMIT 1
      `).get(botId,a.id);
      return { assignmentId:a.id,sessionId:a.sessionId,botId,origin:this.store.assignmentOrigin(a.id),detailId:a.id,
        title:a.title,status:a.status,readOnly:true,latestProgress:(!visible || visible.has(a.id)) && note?.note || null,
        progressAt:(!visible || visible.has(a.id)) && note ? note.at : null };
    });
    const first = workers.find(w => w.origin)?.origin ?? null;
    const decision = this.database.prepare<[string,string],{id:string;body:string}>(`
      SELECT e.id,e.body FROM pa_channel_entries e JOIN pa_channel_epochs p USING(epoch)
      JOIN pa_assignments a ON a.session_id=json_extract(e.body,'$.target.sessionId')
      JOIN tool_deliveries d ON d.id=a.delivery_id JOIN turns t ON t.id=json_extract(e.body,'$.workerTurnId')
        AND (t.id=d.turn_id OR t.tool_request_id=d.request_id)
      JOIN proxy_interactions i ON i.session_id=t.session_id AND i.turn_id=t.id
        AND i.interaction_id=json_extract(e.body,'$.target.interactionId') AND i.resolved_at IS NULL
      WHERE a.job_id=? AND p.bot_id=? AND e.kind='question' AND json_extract(e.body,'$.resolution') IS NULL
      ORDER BY e.seq LIMIT 1`).get(jobId,botId);
    const body = decision && JSON.parse(decision.body);
    return taskProjectionSchema.parse({ taskId:job.id,title:job.title,status:job.status,workers,activity,
      origin:first && workers.every(w=>w.origin?.dispatchId===first.dispatchId) ? first : null,
      ownerDecision:this.decisions.forTask(botId,jobId),
      decision:decision ? {occurrenceId:decision.id,sessionId:body.target.sessionId,interactionId:body.target.interactionId,response:body.response} : null,
      ownerResolution:workers.some(w=>w.origin && !this.store.liveAssignmentOrigin(w.assignmentId)) ? 'cancel_or_reassign' : null });
  }

  taskProjections(botId: string,cursor?: string) {
    if (!this.store.getBot(botId)) throw new ChannelError(404,'Bot unavailable');
    const ids = this.database.prepare<[string,string],string>('SELECT id FROM pa_jobs WHERE bot_id=? AND id>? ORDER BY id LIMIT 101')
      .pluck().all(botId,cursor ?? '');
    return { items: ids.slice(0,100).map(id=>this.taskProjection(botId,id)),nextCursor:ids.length>100 ? ids[99]! : null };
  }

  listConversations(cursor?: string, limit = 50, allowed?: ReadonlySet<string>) {
    if (!this.enabled()) return { items: [], nextCursor: null };
    const dmPage = this.directory(cursor, limit, id => this.engine.busy(id), allowed);
    if (!this.im?.isEnabled() || allowed !== undefined) return dmPage;
    const groupPage = this.im.groups.directory.page({ kind: 'owner' }, cursor, limit, {
      busy: (botId) => this.im!.isMemberBusy(botId) || this.engine.busy(botId),
      visibleOpenAsk: (askId) => this.store.getAsk(askId)?.status === 'open',
    });
    if (!groupPage.items.length) return dmPage;
    const merged = [...dmPage.items, ...groupPage.items].sort((a, b) =>
      a.channelId < b.channelId ? -1 : a.channelId > b.channelId ? 1 : 0,
    );
    const items = merged.slice(0, limit);
    const hasMore = merged.length > limit || dmPage.nextCursor !== null || groupPage.nextCursor !== null;
    return conversationDirectorySchema.parse({
      items,
      nextCursor: hasMore && items.length ? items.at(-1)!.channelId : null,
    });
  }

  readConversationPage(
    channelId: string,
    rootId: string | null,
    query: { cursor?: string; around?: string; limit?: number },
  ) {
    if (this.isGroupChannel(channelId) && this.im) {
      return this.im.groups.reader.page(
        { kind: 'owner' },
        { channelId, ...(rootId ? { rootId } : {}), ...query },
      );
    }
    this.epoch(this.dm(channelId).botId);
    return this.conversationPage(channelId, rootId, query);
  }

  acknowledgeAnyConversation(
    channelId: string,
    epoch: string,
    rootId: string | null,
    visibleFence: string,
    throughSeq: number,
  ) {
    if (this.isGroupChannel(channelId) && this.im) {
      return this.im.groups.reader.acknowledge(
        { kind: 'owner' },
        { channelId, epoch, rootId, visibleFence, throughSeq },
      );
    }
    const bot = this.dm(channelId).botId;
    this.epoch(bot);
    const receipt = this.acknowledgeConversation(channelId, epoch, rootId, visibleFence, throughSeq);
    this.changed(bot);
    return receipt;
  }

  async answerDecision(request: z.infer<typeof import('@gian/shared').conversationLocalMethods['answerDecision']['params']>) {
    if (this.isGroupChannel(request.params.target.channelId) && this.im) {
      return this.im.answerGroupDecision(request);
    }
    const receipt = await this.decisions.answer(request);
    this.changed(this.dm(receipt.target.channelId).botId);
    return receipt;
  }

  sendConversation(input: import('zod').infer<typeof import('@gian/shared').conversationOwnerSendSchema>) {
    if (this.isGroupChannel(input.channelId) && this.im) {
      const receipt = this.im.groups.publication.ownerSend({ kind: 'owner', id: localViewer }, input);
      void this.im.flushDispatches();
      return receipt;
    }
    return this.database.transaction(() => {
      const dm = this.dm(input.channelId);
      if (this.epoch(dm.botId) !== input.epoch) throw new ChannelError(409,'Epoch expired');
      if (input.mentionedBotIds.length) throw new ChannelError(400,'DMs do not accept channel mentions');
      if (input.action === 'reply' && !this.database.prepare(
        'SELECT 1 FROM pa_dm_messages WHERE id=? AND epoch=? AND root_id IS NULL').get(input.rootId, input.epoch))
        throw new ChannelError(404,'Thread unavailable');
      const event = this.engine.sendUser(dm.botId, input.text, input.clientKey, null, {
        ...input,
        localOwner: true,
        ...(input.action === 'reply' ? { route: { epoch: input.epoch, scope: 'thread', rootId: input.rootId }, alsoSendToChannel: input.alsoSend } : {}),
      });
      const original = this.database.prepare<[string, string], string>(
        'SELECT receipt FROM pa_dm_owner_receipts WHERE event_id=? AND epoch=?',
      ).pluck().get(event.id, dm.epoch);
      if (original) return conversationReceiptSchema.parse(JSON.parse(original));
      const entry = this.database.prepare<[string,string],{entryId:string;rootId:string;revision:number}>(
        'SELECT id entryId,coalesce(root_id,id) rootId,revision FROM pa_channel_entries WHERE epoch=? AND source_key=?'
      ).get(dm.epoch,'owner:' + event.id)!;
      const receipt = conversationReceiptSchema.parse({ channelId: dm.channelId, epoch: dm.epoch, ...entry });
      this.database.prepare('INSERT INTO pa_dm_owner_receipts(event_id,epoch,receipt) VALUES(?,?,?)')
        .run(event.id, dm.epoch, JSON.stringify(receipt));
      return receipt;
    }).immediate();
  }

  reply(botId: string, rootId: string, input: ThreadReplyRequest) {
    return this.database.transaction(() => {
      const epoch = this.epoch(botId);
      const root = this.database
        .prepare<[string, string], { jobId: string | null }>(
          `SELECT json_extract(body,'$.jobId') jobId
        FROM pa_channel_entries WHERE epoch=? AND id=? AND scope='channel' AND kind IN ('message','job','question')`,
        )
        .get(epoch, rootId);
      if (!root) throw new ChannelError(404, 'Thread root unavailable');
      const event = this.engine.sendUser(botId, input.text, input.clientKey, root.jobId, {
        ...input,
        localOwner: true,
        alsoSendToChannel: input.alsoSendToChannel,
        route: { epoch, scope: 'thread', rootId },
      });
      const keys = ['owner:' + event.id, 'mirror:' + event.id];
      const ids = this.database
        .prepare<
          [string, string, string],
          string
        >('SELECT id FROM pa_channel_entries WHERE epoch=? AND source_key IN (?,?) ORDER BY seq')
        .pluck()
        .all(epoch, keys[0]!, keys[1]!);
      const [entry, mirror] = this.entries(epoch, ids).items;
      return { version: 1, entry, mirror: mirror ?? null, deliveryId: event.id };
    })();
  }

  async storeGroupAttachment(
    channelId: string,
    input: { bytes: Buffer; mime: string; name: string },
  ): Promise<{ id: string; ref: string; path: string; name: string; size: number; mime: string }> {
    if (!this.isGroupChannel(channelId) || !this.im) {
      throw new ChannelError(404, 'Channel not found');
    }
    if (input.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new ChannelError(413, `File too large: ${input.bytes.byteLength} bytes`);
    }
    const room = this.database
      .prepare<[string], { epoch: string }>('SELECT epoch FROM pa_group_rooms WHERE channel_id=?')
      .get(channelId);
    if (!room) throw new ChannelError(404, 'Channel not found');
    const rootDir = this.dataDir;
    if (!rootDir) throw new ChannelError(409, 'Channel attachment storage unavailable');
    const id = randomUUID();
    const safeExt = extname(input.name).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 16);
    const dir = join(rootDir, 'attachments', 'channels', channelId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const storagePath = join(dir, `${id}${safeExt}`);
    await writeFile(storagePath, input.bytes, { mode: 0o600 });
    const mime = input.mime.trim() || mimeForAttachment(input.name) || FALLBACK_ATTACHMENT_MIME;
    this.database
      .prepare(
        `INSERT INTO pa_group_attachments(id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
         VALUES (?,?,?,NULL,?,?,?,?,?)`,
      )
      .run(id, channelId, room.epoch, storagePath, mime, input.bytes.byteLength, input.name || id, Date.now());
    return {
      id,
      ref: id,
      path: storagePath,
      name: input.name || id,
      size: input.bytes.byteLength,
      mime,
    };
  }

  async readEntryAttachment(
    scope: { channelId: string } | { botId: string },
    entryId: string,
    ref: string,
  ): Promise<{ bytes: Buffer; mime: string; cacheControl: string; download: boolean }> {
    if ('channelId' in scope && this.isGroupChannel(scope.channelId)) {
      const msg = this.database
        .prepare<[string, string], { epoch: string; attachments: string }>(
          'SELECT epoch, attachments FROM pa_group_messages WHERE channel_id=? AND id=?',
        )
        .get(scope.channelId, entryId);
      if (!msg) throw new ChannelError(404, 'Attachment not found');
      const attachments = JSON.parse(msg.attachments) as Array<{ ref: string; name: string; kind: 'image' | 'file' }>;
      const recorded = attachments.find((a) => a.ref === ref);
      if (!recorded) throw new ChannelError(404, 'Attachment not found');

      if (!ref.startsWith('path:')) {
        const stored = this.database
          .prepare<[string, string], { storage_path: string; mime: string }>(
            'SELECT storage_path, mime FROM pa_group_attachments WHERE id=? AND channel_id=?',
          )
          .get(ref, scope.channelId);
        if (!stored) throw new ChannelError(404, 'Attachment not found');
        const stat = await lstat(stored.storage_path).catch(() => null);
        if (!stat?.isFile()) throw new ChannelError(404, 'Attachment not found');
        const bytes = await readBoundedFile(stored.storage_path, MAX_ATTACHMENT_BYTES, stat);
        return {
          bytes,
          mime: stored.mime || FALLBACK_ATTACHMENT_MIME,
          cacheControl: 'private, max-age=31536000, immutable',
          download: (stored.mime || FALLBACK_ATTACHMENT_MIME) === FALLBACK_ATTACHMENT_MIME,
        };
      }

      // Path-forwarded local image in a group channel: stream directly without copying!
      const rawPath = ref.slice('path:'.length);
      if (recorded.kind !== 'image') {
        throw new ChannelError(415, 'Only image attachments can be read from disk paths');
      }
      const declaredMime = mimeForAttachment(rawPath);
      if (declaredMime === FALLBACK_ATTACHMENT_MIME) {
        throw new ChannelError(415, 'Only image attachments can be read from disk paths');
      }
      let realPath: string;
      try {
        realPath = await realpath(rawPath);
      } catch {
        throw new ChannelError(404, 'Attachment not found');
      }
      const mime = mimeForAttachment(realPath);
      if (mime === FALLBACK_ATTACHMENT_MIME) {
        throw new ChannelError(415, 'Only image attachments can be read from disk paths');
      }
      const stat = await lstat(realPath).catch(() => null);
      if (!stat?.isFile()) throw new ChannelError(404, 'Attachment not found');
      const bytes = await readBoundedFile(realPath, MAX_ATTACHMENT_BYTES, stat);
      return {
        bytes,
        mime,
        cacheControl: 'private, no-store',
        download: false,
      };
    }
    const botId = 'channelId' in scope ? this.dm(scope.channelId).botId : scope.botId;
    const epoch = this.epoch(botId);
    const sessionId = this.database
      .prepare<[string], string>('SELECT session_id FROM pa_channel_epochs WHERE epoch=?')
      .pluck()
      .get(epoch);
    if (!sessionId) throw new ChannelError(404, 'Attachment not found');
    const row = 'channelId' in scope
      ? this.database
          .prepare<[string, string], { sourceKey: string; body: string }>(
            'SELECT source_key sourceKey, body FROM pa_dm_messages WHERE epoch=? AND id=?',
          )
          .get(epoch, entryId)
      : this.database
          .prepare<[string, string], { sourceKey: string; body: string }>(
            `SELECT source_key sourceKey, body FROM pa_channel_entries
             WHERE epoch=? AND id=? AND kind IN ('message','reply','mirror')`,
          )
          .get(epoch, entryId);
    if (!row) throw new ChannelError(404, 'Attachment not found');
    const body = JSON.parse(row.body) as {
      author?: string;
      attachments?: Array<{ ref: string; name: string; kind: 'image' | 'file' }>;
    };
    if (body.author !== 'owner') throw new ChannelError(404, 'Attachment not found');
    const prefix = row.sourceKey.startsWith('owner:')
      ? 'owner:'
      : row.sourceKey.startsWith('mirror:')
        ? 'mirror:'
        : null;
    if (!prefix) throw new ChannelError(404, 'Attachment not found');
    const recorded = body.attachments?.find((a) => a.ref === ref);
    if (!recorded) throw new ChannelError(404, 'Attachment not found');

    // Upload-store item (clipboard image or uploaded file): serve identically to /api/sessions/:id/attachments/:filename
    if (!ref.startsWith('path-')) {
      const storePath = resolveAttachmentPath(sessionId, ref);
      if (!storePath || !isOwnedAttachment(sessionId, storePath)) {
        throw new ChannelError(404, 'Attachment not found');
      }
      const bytes = await readAttachment(sessionId, ref);
      if (!bytes) throw new ChannelError(404, 'Attachment not found');
      const mime = mimeForAttachment(ref);
      return {
        bytes,
        mime,
        cacheControl: 'private, max-age=31536000, immutable',
        download: mime === FALLBACK_ATTACHMENT_MIME,
      };
    }

    // Path-forwarded item: stream images only from original disk path without copying
    const eventId = row.sourceKey.slice(prefix.length);
    const event = this.store.getEvent(eventId);
    if (!event || event.botId !== botId || event.source !== 'user' || event.kind !== 'message') {
      throw new ChannelError(404, 'Attachment not found');
    }
    const items = Array.isArray(event.payload.items) ? event.payload.items : [];
    const matched = items.find(
      (item, index): item is { type: string; path: string; name?: string } =>
        !!item &&
        typeof item === 'object' &&
        (item.type === 'localImage' || item.type === 'localFile') &&
        typeof item.path === 'string' &&
        ownerPathItemRef(index, item.path) === ref,
    );
    if (!matched) throw new ChannelError(404, 'Attachment not found');
    if (recorded.kind !== 'image' || matched.type !== 'localImage') {
      throw new ChannelError(415, 'Only image attachments can be read from disk paths');
    }
    const declaredMime = mimeForAttachment(matched.path);
    if (declaredMime === FALLBACK_ATTACHMENT_MIME) {
      throw new ChannelError(415, 'Only image attachments can be read from disk paths');
    }
    let realPath: string;
    try {
      realPath = await realpath(matched.path);
    } catch {
      throw new ChannelError(404, 'Attachment not found');
    }
    try {
      assertNotForeignAttachmentStore(sessionId, realPath);
    } catch {
      throw new ChannelError(404, 'Attachment not found');
    }
    const mime = mimeForAttachment(realPath);
    if (mime === FALLBACK_ATTACHMENT_MIME) {
      throw new ChannelError(415, 'Only image attachments can be read from disk paths');
    }
    try {
      const stat = await lstat(realPath);
      if (!stat.isFile()) throw new ChannelError(404, 'Attachment not found');
      const bytes = await readBoundedFile(realPath, MAX_ATTACHMENT_BYTES, stat);
      return {
        bytes,
        mime,
        cacheControl: 'private, no-store',
        download: false,
      };
    } catch (error) {
      if (error instanceof ChannelError) throw error;
      if (fileReadFailure(error).status === 413) throw new ChannelError(413, 'File too large');
      throw new ChannelError(404, 'Attachment not found');
    }
  }

  channelReaction(channelId: string, entryId: string, reaction: ChannelReaction, add: boolean) {
    if (!this.enabled()) throw new ChannelError(409, 'Channel unavailable');
    if (this.isGroupChannel(channelId) && this.im) {
      return this.im.groups.timeline.reaction(channelId, entryId, reaction, add);
    }
    throw new ChannelError(404, 'Group scope unavailable');
  }

  reaction(botId: string, entryId: string, reaction: ChannelReaction, add: boolean) {
    let wake = false;
    const result = this.database.transaction(() => {
      const epoch = this.epoch(botId);
      const target = this.database
        .prepare<[string, string], { id: string }>(
          `SELECT coalesce(origin_id,id) id FROM pa_channel_entries
        WHERE epoch=? AND id=? AND kind IN ('message','reply','mirror')`,
        )
        .get(epoch, entryId);
      if (!target) throw new ChannelError(404, 'Message unavailable');
      const origin = this.entries(epoch, [target.id]).items[0];
      const reactions: ChannelReaction[] = origin.reactions;
      const i = reactions.findIndex((r) => r.actorId === reaction.actorId && r.emoji === reaction.emoji);
      let revision = origin.revision;
      if (add !== i >= 0) {
        if (add) reactions.push(reaction);
        else reactions.splice(i, 1);
        this.changed(botId);
        revision = this.database
          .prepare('UPDATE pa_channel_epochs SET revision=revision+1 WHERE epoch=? RETURNING revision')
          .pluck()
          .get(epoch);
        this.database
          .prepare(
            `UPDATE pa_channel_entries SET revision=?,body=json_set(body,'$.reactions',json(?))
          WHERE epoch=? AND (id=? OR origin_id=?)`,
          )
          .run(revision, JSON.stringify(reactions), epoch, target.id, target.id);
        if (add && reaction.actorId !== botId && origin.author === 'bot') {
          const rootId = origin.destination.scope === 'thread' ? origin.destination.rootId : target.id;
          const rawJobId = this.database
            .prepare<[string, string], string | null>(
              `SELECT json_extract(body,'$.jobId') FROM pa_channel_entries WHERE epoch=? AND id=?`,
            )
            .pluck()
            .get(epoch, rootId);
          const jobId = rawJobId && this.store.getJob(rawJobId)?.botId === botId ? rawJobId : null;
          this.store.enqueue({
            botId,
            jobId,
            source: 'user',
            kind: 'reaction.added',
            key: `reaction:${target.id}:${reaction.emoji}:${revision}`,
            route: { epoch, scope: 'thread', rootId },
            payload: {
              entryId: target.id,
              rootId,
              emoji: reaction.emoji,
              actorId: reaction.actorId,
              text: origin.text,
            },
            wake: true,
          });
          wake = true;
        }
      }
      return { version: 1 as const, entryId: target.id, revision, reactions };
    })();
    if (wake) this.engine.wake?.();
    return result;
  }

  retry(botId: string, entryId: string, key: string, expectedRevision: number) {
    const result = this.database.transaction(() => {
      const epoch = this.epoch(botId);
      const prior = this.database
        .prepare<
          [string, string],
          { event_id: string; entry_id: string; input_revision: number; attempt_id: string }
        >('SELECT * FROM pa_channel_send_keys WHERE epoch=? AND client_key=?')
        .get(epoch, key);
      const event = this.database
        .prepare<[string, string], { id: string; state: string; revision: number }>(
          `
        SELECT e.id,e.state,c.revision FROM pa_channel_entries c JOIN pa_events e ON c.source_key='owner:'||e.id
        JOIN pa_channel_event_routes r ON r.event_id=e.id AND r.epoch=c.epoch
        WHERE c.epoch=? AND c.id=? AND c.kind IN ('message','reply')`,
        )
        .get(epoch, entryId);
      if (!event) throw new ChannelError(404, 'Owner send unavailable');
      const attemptId = prior?.attempt_id ?? randomUUID();
      if (prior) {
        if (prior.entry_id !== entryId || prior.input_revision !== expectedRevision)
          throw new ChannelError(409, 'Retry key conflict');
      } else {
        if (this.store.findEvent(botId, 'user', key)) throw new ChannelError(409, 'Retry key conflict');
        if (event.state !== 'failed' || event.revision !== expectedRevision)
          throw new ChannelError(409, 'Send revision changed');
        this.database
          .prepare(
            `INSERT INTO pa_channel_send_keys(epoch,client_key,event_id,entry_id,input_revision,attempt_id) VALUES(?,?,?,?,?,?)`,
          )
          .run(epoch, key, event.id, entryId, expectedRevision, attemptId);
        this.database
          .prepare(
            `UPDATE pa_events SET state='pending',delivery_id=NULL,attempt_key=NULL,seen_at=NULL,error=NULL,attempts=0 WHERE id=?`,
          )
          .run(event.id);
      }
      return { version: 1, entry: this.entries(epoch, [entryId]).items[0], deliveryId: attemptId };
    })();
    this.changed(botId);
    this.engine.wake();
    return result;
  }

  retryConversationEntry(channelId: string, entryId: string, clientKey: string) {
    if (this.isGroupChannel(channelId)) {
      throw new ChannelError(400, 'Use group dispatch retry for group channels');
    }
    const { botId, result } = this.database.transaction(() => {
      const dm = this.dm(channelId);
      const epoch = this.epoch(dm.botId);
      const prior = this.database
        .prepare<
          [string, string],
          { event_id: string; entry_id: string; input_revision: number; attempt_id: string }
        >('SELECT * FROM pa_channel_send_keys WHERE epoch=? AND client_key=?')
        .get(epoch, clientKey);
      const event = this.database
        .prepare<[string, string], { id: string; state: string; revision: number }>(
          `
        SELECT e.id,e.state,c.revision FROM pa_channel_entries c
        JOIN pa_events e ON c.source_key IN ('owner:'||e.id,'mirror:'||e.id)
        JOIN pa_channel_event_routes r ON r.event_id=e.id AND r.epoch=c.epoch
        WHERE c.epoch=? AND c.id=? AND c.kind IN ('message','reply')`,
        )
        .get(epoch, entryId);
      if (!event) throw new ChannelError(404, 'Owner send unavailable');
      const attemptId = prior?.attempt_id ?? randomUUID();
      if (prior) {
        if (prior.entry_id !== entryId) throw new ChannelError(409, 'Retry key conflict');
      } else {
        if (this.store.findEvent(dm.botId, 'user', clientKey)) throw new ChannelError(409, 'Retry key conflict');
        if (event.state !== 'failed') throw new ChannelError(409, 'Only failed messages can be retried');
        this.database
          .prepare(
            `INSERT INTO pa_channel_send_keys(epoch,client_key,event_id,entry_id,input_revision,attempt_id) VALUES(?,?,?,?,?,?)`,
          )
          .run(epoch, clientKey, event.id, entryId, event.revision, attemptId);
        this.database
          .prepare(
            `UPDATE pa_events SET state='pending',delivery_id=NULL,attempt_key=NULL,seen_at=NULL,error=NULL,attempts=0 WHERE id=?`,
          )
          .run(event.id);
      }
      return {
        botId: dm.botId,
        result: { version: 1 as const, channelId: dm.channelId, epoch, entryId, deliveryId: attemptId },
      };
    }).immediate();
    this.changed(botId);
    this.engine.wake();
    return result;
  }
}
