import { createHmac, timingSafeEqual } from 'node:crypto';
import { conversationDirectorySchema, conversationHistorySchema, conversationThreadSchema } from '@gian/shared';
import type { Db } from '../storage/db.js';
import { ChannelReader, ChannelError } from './channel-reader.js';

export const ownerDmRows = `SELECT d.channel_id channelId,p.epoch,p.revision,b.id botId,b.name title,b.paused_at IS NOT NULL paused,o.generation ownerGeneration,m.generation botGeneration,max(p.manual_unread,p.legacy_unread) manual
  FROM pa_dm_lifetimes d JOIN pa_channel_epochs p USING(bot_id,session_id)
  JOIN pa_bots b ON b.id=d.bot_id AND b.session_id=d.session_id
  JOIN pa_conversation_members o ON o.channel_id=d.channel_id AND o.actor_kind='owner' AND o.actor_id='owner-local' AND o.active=1
  JOIN pa_conversation_members m ON m.channel_id=d.channel_id AND m.actor_kind='bot' AND m.actor_id=b.id AND m.active=1
  WHERE p.ready=1 AND b.deleted_at IS NULL`;
type Dm = { channelId: string; epoch: string; revision: number; botId: string; title: string; paused: number; manual: number; ownerGeneration: number; botGeneration: number };
type MessageRow = { id: string; seq: number; body: string; createdAt: number };
const selection = (rootId: string | null) => rootId ? 'root_id=?' : '(root_id IS NULL OR also_send=1)';

export class DmReader extends ChannelReader {
  constructor(protected readonly database: Db, notify?: (session: string, unread: 0 | 1) => void) {
    super(database, notify);
  }

  protected visibleDm(id: string) {
    return this.database.prepare<[string],Dm>(ownerDmRows + ' AND d.channel_id=?').get(id);
  }

  dm(id: string): Dm {
    const row = this.visibleDm(id);
    if (!row) throw new ChannelError(404, 'Conversation unavailable');
    return row;
  }

  badgeCounts() {
    const rows = this.database.prepare<[],{id:string;active:number}>(`SELECT p.session_id id,
      (p.manual_unread OR p.legacy_unread OR EXISTS(SELECT 1 FROM pa_dm_attention a WHERE a.epoch=p.epoch)
        OR EXISTS(SELECT 1 FROM pa_asks a WHERE a.bot_id=p.bot_id AND a.status='open')
        OR EXISTS(SELECT 1 FROM pa_dm_messages m WHERE m.epoch=p.epoch AND m.kind='question' AND json_extract(m.body,'$.resolution') IS NULL)) active
      FROM pa_channel_epochs p JOIN pa_bots b ON b.id=p.bot_id AND b.session_id=p.session_id AND b.deleted_at IS NULL WHERE p.ready=1`).all();
    return new Map(rows.map(r=>[r.id,Boolean(r.active)]));
  }

  dmStamp(botId: string) {
    const dm = this.database.prepare<[string],Dm>(ownerDmRows + ' AND b.id=?').get(botId);
    return dm && { channel_id:dm.channelId,epoch:dm.epoch,revision:dm.revision };
  }

  directory(cursor: string | undefined, limit: number, busy: (id: string) => boolean, allowed?: ReadonlySet<string>) {
    const rows = this.database.prepare<unknown[],Dm>(ownerDmRows + ' AND d.channel_id>?'
      + (allowed ? ' AND b.id IN (SELECT value FROM json_each(?))' : '') + ' ORDER BY d.channel_id LIMIT ?')
      .all(cursor ?? '', ...(allowed ? [JSON.stringify([...allowed])] : []), limit + 1);
    const items = rows.slice(0, limit).map(dm => {
      const unread = this.database.prepare<[string],number>('SELECT count(*) FROM pa_dm_attention WHERE epoch=?').pluck().get(dm.epoch)!;
      const needsYou = this.database.prepare<[string],number>(`SELECT count(*) FROM pa_dm_messages m WHERE epoch=? AND
        ((kind='question' AND json_extract(body,'$.resolution') IS NULL) OR
          (root_id IS NOT NULL AND EXISTS(SELECT 1 FROM pa_dm_attention a WHERE a.id=m.id)))`).pluck().get(dm.epoch)!;
      return { channelId: dm.channelId, epoch: dm.epoch, revision: dm.revision, title: dm.title, kind: 'dm',
        members: [this.author(dm, 'owner'), this.author(dm, 'bot')], busy: busy(dm.botId), unread: Math.max(dm.manual, unread), needsYou };
    });
    return conversationDirectorySchema.parse({ items, nextCursor: rows.length > limit ? items.at(-1)!.channelId : null });
  }

  private author(dm: Dm, kind: string) {
    return kind === 'owner' ? { kind: 'owner', id: 'owner-local', name: 'You' } : { kind: 'bot', id: dm.botId, name: dm.title };
  }

  private dmDeliveries(dm: Dm, rowId: string, body: { author?: unknown; receipt?: unknown; receiptDetail?: unknown }) {
    if (body.author !== 'owner') return undefined;
    const receipt = typeof body.receipt === 'string' ? body.receipt : null;
    if (!receipt || receipt === 'done') return undefined;
    const state =
      receipt === 'picked_up'
        ? ('working' as const)
        : receipt === 'failed'
          ? ('failed' as const)
          : receipt === 'pending'
            ? (dm.paused ? ('paused' as const) : ('queued' as const))
            : null;
    if (!state) return undefined;
    const detail =
      state === 'failed' && typeof body.receiptDetail === 'string' && body.receiptDetail.trim()
        ? body.receiptDetail.trim().slice(0, 2048)
        : undefined;
    return [{ botId: dm.botId, dispatchId: rowId, state, ...(detail ? { error: detail } : {}) }];
  }

  private message(dm: Dm, row: MessageRow) {
    const body = JSON.parse(row.body);
    const deliveries = this.dmDeliveries(dm, row.id, body);
    const base = { id: row.id, seq: row.seq, createdAt: row.createdAt, text: body.text, attachments: body.attachments ?? [],
      ...(body.context_items ? { context_items: body.context_items } : {}),
      ...(body.composer_document ? { composer_document: body.composer_document } : {}),
      ...(deliveries ? { deliveries } : {}),
      mentionedBotIds: [], author: this.author(dm, body.author),
      // The rows ChannelService.reaction changes (not questions): the same
      // reactions the 0.7.3 view read.
      ...(body.kind === 'question' ? {} : { reactions: body.reactions ?? [] }),
      ...(body.kind === 'question' && body.response && body.resolution === null
        ? { decision: { occurrenceId: row.id, target:{kind:'channel_entry',channelId:dm.channelId,epoch:dm.epoch,rootId:body.destination.rootId ?? row.id,entryId:row.id}, response: body.response, ...(body.workerName ? {workerName:body.workerName} : {}) } } : {}) };
    if (body.destination.scope === 'thread') {
      const also = this.database.prepare<[string],number>('SELECT also_send FROM pa_dm_messages WHERE id=?').pluck().get(row.id);
      return { ...base, kind: 'reply', rootId: body.destination.rootId, alsoSend: Boolean(also) };
    }
    const count = this.database.prepare<[string],number>('SELECT count(*) FROM pa_dm_messages WHERE root_id=?').pluck().get(row.id)!;
    const latest = count && this.database.prepare<[string],{id:string; at:number; author:string}>(`SELECT id,created_at at,
      json_extract(body,'$.author') author FROM pa_dm_messages WHERE root_id=? ORDER BY created_at DESC,seq DESC LIMIT 1`).get(row.id);
    const unread = count && this.database.prepare('SELECT 1 FROM pa_dm_unread WHERE root_id=? LIMIT 1').get(row.id);
    return { ...base, kind: 'post', summary: { replyCount: count, latestReply: latest
      ? { id: latest.id, at: latest.at, author: this.author(dm, latest.author) } : null, hasUnreadReplies: Boolean(unread) } };
  }

  private readThrough(dm: Dm, root: string | null) {
    const where = 'epoch=? AND ' + selection(root);
    const args = root ? [dm.epoch, root] : [dm.epoch];
    return this.database.prepare<unknown[],number>(`SELECT coalesce(
      (SELECT min(seq)-1 FROM pa_dm_unread WHERE ${where}),
      (SELECT max(seq) FROM pa_dm_messages WHERE ${where}),0)`).pluck().get(...args,...args)!;
  }

  private signature(payload: string) {
    return createHmac('sha256', this.secret).update('dm-visible:').update(payload).digest('hex');
  }

  conversationPage(id: string, root: string | null, query: { around?: string; cursor?: string; limit?: number }, owner = true) {
    return this.database.transaction(() => {
      const dm = this.dm(id);
      const { rows, nextCursor, newerCursor } = this.window(dm.epoch, 'dm:' + (root ?? ''), query, 'pa_dm_messages',
        'epoch=? AND ' + selection(root), root ? [dm.epoch,root] : [dm.epoch]);
      const seqs = rows.map(row => row.seq);
      const payload = Buffer.from(JSON.stringify([dm.epoch,root,seqs])).toString('base64url');
      const page = { channelId: id, epoch: dm.epoch, revision: dm.revision, nextCursor, newerCursor,
        items: rows.map(row => this.message(dm, row)), visibleFence: owner && seqs.length ? payload + '.' + this.signature(payload) : null,
        deliveredThrough: Math.max(0,...seqs), readThrough: this.readThrough(dm,root) };
      if (!root) return conversationHistorySchema.parse(page);
      const parent = this.database.prepare<[string,string],MessageRow>(
        'SELECT id,seq,created_at createdAt,body FROM pa_dm_messages WHERE epoch=? AND id=? AND root_id IS NULL').get(dm.epoch, root);
      if (!parent) throw new ChannelError(404, 'Thread unavailable');
      return conversationThreadSchema.parse({ ...page, root: this.message(dm,parent) });
    })();
  }

  acknowledgeConversation(id: string, epoch: string, root: string | null, fence: string, through: number) {
    return this.database.transaction(() => {
      const dm = this.dm(id);
      const [payload,sig,extra] = fence.split('.');
      if (dm.epoch !== epoch || !payload || extra !== undefined || !sig || !/^[0-9a-f]{64}$/.test(sig) ||
        !timingSafeEqual(Buffer.from(sig,'hex'), Buffer.from(this.signature(payload),'hex'))) throw new ChannelError(409,'Read fence expired');
      const [issuedEpoch,issuedRoot,seqs] = JSON.parse(Buffer.from(payload,'base64url').toString()) as [string,string|null,number[]];
      if (issuedEpoch !== epoch || issuedRoot !== root || through > Math.max(...seqs)) throw new ChannelError(409,'Read fence scope mismatch');
      const marked = this.database.prepare(`INSERT OR IGNORE INTO pa_dm_seen_messages SELECT id FROM pa_dm_messages
        WHERE epoch=? AND seq<=? AND seq IN (SELECT value FROM json_each(?))`).run(epoch, through, JSON.stringify(seqs));
      if (marked.changes) this.database.prepare('UPDATE pa_channel_epochs SET revision=revision+1 WHERE epoch=?').run(epoch);
      if (root===null) this.database.prepare('UPDATE pa_channel_epochs SET legacy_unread=0 WHERE epoch=? AND legacy_unread=1').run(epoch);
      return { channelId: id, epoch, rootId: root, revision: this.revision(epoch), readThrough: this.readThrough(dm,root) };
    }).immediate();
  }
}
