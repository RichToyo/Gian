import type { ApprovalUpdatedMessage } from '@gian/shared';
import { ChannelProjection } from './channel-projection.js';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { basename } from 'node:path';
import { MAX_ATTACHMENT_BYTES, resolveAttachmentPath } from '../storage/attachments.js';
import type {
  BotChannelChanged,
  BotChannelSubscribe,
  ThreadReplyRequest,
  ChannelReaction,
} from '@gian/shared/bot-channel';
import type { Db } from '../storage/db.js';
import type { PaStore } from './store.js';
import type { PaEngine } from './engine.js';
import { ChannelReader, ChannelError } from './channel-reader.js';

export const localViewer = 'owner-local';

export class ChannelService extends ChannelReader {
  constructor(
    private readonly database: Db,
    private readonly store: PaStore,
    private readonly engine: PaEngine,
    private readonly enabled: () => boolean,
    private readonly invalidate?: (botId: string) => void,
    notifyUnread?: (sessionId: string, unread: 0 | 1) => void,
  ) {
    super(database, notifyUnread);
    store.onChange((id) => this.changed(id, false));
  }

  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly dirty = new Map<string, boolean>();

  private readonly latestHint = new Map<string, string>();
  changed(botId: string, legacyHint = true) {
    if (!this.listeners.has(botId) && !(legacyHint && this.invalidate)) return;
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
    });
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
    const set = this.listeners.get(botId) ?? new Set<() => void>();
    set.add(emit);
    this.listeners.set(botId, set);
    emit();
    return () => {
      set.delete(emit);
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
          null,
        );
      }
    })();
    this.changed(botId);
  }

  resolveApproval(approval: ApprovalUpdatedMessage['approval']) {
    if (!approval.session_id) return;
    const bot = this.store.getBotBySession(approval.session_id);
    if (!bot || !this.available(bot.id)) return;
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
    return (
      this.enabled() &&
      !!this.database
        .prepare(
          `SELECT 1 FROM pa_channel_epochs p JOIN pa_bots b
      ON b.id=p.bot_id AND b.session_id=p.session_id WHERE p.ready=1 AND b.deleted_at IS NULL LIMIT 1`,
        )
        .get()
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

  validateSend(botId: string, input: ThreadReplyRequest) {
    if (this.store.findEvent(botId, 'user', input.clientKey)) return;
    const sessionId = this.store.requireBot(botId).sessionId!;
    if ((input.items?.length ?? 0) > 32) throw new ChannelError(400, 'Too many input items');
    for (const item of input.items ?? []) {
      if (item.type !== 'localFile' && item.type !== 'localImage') continue;
      const path = resolveAttachmentPath(sessionId, basename(item.path));
      const file = path === item.path ? lstatSync(path, { throwIfNoEntry: false }) : undefined;
      if (!file?.isFile() || file.size > MAX_ATTACHMENT_BYTES || (item.size ?? 0) > MAX_ATTACHMENT_BYTES)
        throw new ChannelError(400, 'Invalid session attachment');
    }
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
      this.validateSend(botId, input);
      const event = this.engine.sendUser(botId, input.text, input.clientKey, root.jobId, {
        items: input.items,
        contextItems: input.contextItems,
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

  reaction(botId: string, entryId: string, reaction: ChannelReaction, add: boolean) {
    return this.database.transaction(() => {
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
      }
      return { version: 1 as const, entryId: target.id, revision, reactions };
    })();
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
    this.engine.wake();
    return result;
  }
}
