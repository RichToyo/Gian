import { botChannelEnabled } from './channel-config.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { askQuestionResponse, pageQuerySchema, type MessageDestination } from '@gian/shared/bot-channel';
import type { EventEnvelope } from '@gian/shared';
import { foldTurnMessages } from '../search/fold.js';
import { SessionHistoryStore } from '../session/history-store.js';
import { botsOn } from '../session/conversation-roles.js';
import type { Db } from '../storage/db.js';

export class ChannelError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 413 | 415,
    message: string,
  ) {
    super(message);
  }
}
const cursor = z.tuple([
  z.string(),
  z.string(),
  z.enum(['older', 'newer']),
  z.int().nonnegative(),
  z.int().nonnegative(),
  z.int().positive(),
]);
type Position = z.infer<typeof cursor>;
type Scope = MessageDestination['scope'];
type Row = { id: string; seq: number; revision: number; createdAt: number; body: string; kind: string; sourceKey: string };
const columns = 'id,seq,revision,created_at createdAt,body,kind,source_key sourceKey';
type Source = { turnId: string; turn: number; messageId: string | null };
const ASSISTANT_KEY = /^assistant:([^:]{1,128}):((\d+):assistant:.+)$/;
const USER_MESSAGE = /^(\d+):user:(.+)$/;
function entry({ id, seq, revision, createdAt, body }: Row) {
  const row = JSON.parse(body);
  delete row.workerTurnId;
  delete row.workerName;
  if (row.kind === 'question' && !row.response) {
    row.response = row.target.type === 'ask' ? askQuestionResponse(row.target.askId, row.options) : { choices: [], inputs: [] };
    if (row.target.type === 'approval') row.freeText = false;
  }
  return { ...row, id, seq, revision, createdAt };
}

export class ChannelReader {
  protected readonly secret: Buffer;
  constructor(
    private readonly db: Db,
    private readonly notifyUnread?: (sessionId: string, unread: 0 | 1) => void,
  ) {
    this.secret = db.prepare<[], Buffer>('SELECT secret FROM pa_channel_cursor_secret').pluck().get()!;
  }

  /** A row with its transcript link, read from the source it was projected
   *  from (stored bodies never change for it). */
  private readonly entry = (row: Row) => {
    const value = entry(row);
    const source = this.source(row, value);
    return source ? { ...value, source } : value;
  };

  private source(row: Row, value: { kind: string; author?: string; jobId?: string }): Source | undefined {
    if (value.kind === 'message' || value.kind === 'reply') {
      const assistant = ASSISTANT_KEY.exec(row.sourceKey);
      if (assistant) return { turnId: assistant[1]!, turn: Number(assistant[3]), messageId: assistant[2]! };
      if (value.author !== 'owner' || !row.sourceKey.startsWith('owner:')) return;
      // The owner's message as the bot received it: the user message of the
      // turn its own delivery started (never a batch with other events).
      const owner = this.db
        .prepare<[string], { turnId: string; turn: number; callId: string }>(
          `SELECT t.id turnId,t.turn_number turn,e.call_id callId FROM pa_events pe
          JOIN tool_deliveries d ON d.id=pe.delivery_id
          JOIN turns t ON t.id=d.turn_id
          JOIN events e ON e.turn_id=t.id AND e.type='user_message' AND json_extract(e.data,'$.tool_request_id')=d.request_id
          WHERE pe.id=? AND (SELECT count(*) FROM pa_events x WHERE x.delivery_id=pe.delivery_id)=1
          ORDER BY e.created_at,e.rowid LIMIT 1`,
        )
        .get(row.sourceKey.slice('owner:'.length));
      return owner && owner.turnId.length <= 128
        ? { turnId: owner.turnId, turn: owner.turn, messageId: owner.turn + ':user:' + owner.callId }
        : undefined;
    }
    if (value.kind === 'result' && value.jobId) {
      // The turn that closed the job: its summary is the result's text.
      const turn = this.db
        .prepare<[string, string], { turnId: string; turn: number; summary: string }>(
          `SELECT t.id turnId,t.turn_number turn,tt.summary FROM pa_channel_terminal_turns tt JOIN turns t ON t.id=tt.turn_id
          WHERE tt.job_id=? AND tt.epoch=(SELECT epoch FROM pa_channel_entries WHERE id=?)`,
        )
        .get(value.jobId, row.id);
      if (!turn || turn.turnId.length > 128) return;
      const summary = turn.summary.trim();
      const message = foldTurnMessages(new SessionHistoryStore(this.db).canonicalTurnEvents(turn.turnId)).find(
        (m) => m.messageKind === 'assistant' && m.text.trim() === summary,
      );
      return { turnId: turn.turnId, turn: turn.turn, messageId: message?.messageId ?? null };
    }
    return undefined;
  }

  /** The row that shows a transcript message (a conversation Find match). */
  locate(epoch: string, turnId: string, messageId: string) {
    return this.db.transaction(() => {
      this.revision(epoch);
      const keys = ['assistant:' + turnId + ':' + messageId];
      const user = USER_MESSAGE.exec(messageId);
      if (user) {
        const owners = this.db
          .prepare<[string, string], string>(
            `SELECT 'owner:'||pe.id FROM events e
            JOIN tool_deliveries d ON d.turn_id=e.turn_id AND d.request_id=json_extract(e.data,'$.tool_request_id')
            JOIN pa_events pe ON pe.delivery_id=d.id AND pe.source='user'
            WHERE e.turn_id=? AND e.call_id=? AND e.type='user_message' ORDER BY pe.created_at,pe.rowid`,
          )
          .pluck()
          .all(turnId, user[2]!);
        keys.splice(0, 1, ...owners);
      } else {
        // A job's closing summary shows as the result in the job's thread.
        const job = this.db
          .prepare<[string, string], string>('SELECT job_id FROM pa_channel_terminal_turns WHERE epoch=? AND turn_id=?')
          .pluck()
          .get(epoch, turnId);
        if (job) keys.push('job:' + job + ':result');
      }
      for (const key of keys) {
        const found = this.db
          .prepare<[string, string], { id: string; scope: Scope; rootId: string | null }>(
            `SELECT id,scope,root_id rootId FROM pa_channel_entries WHERE epoch=? AND source_key=?
            AND scope IN ('channel','thread')`,
          )
          .get(epoch, key);
        if (found) return { version: 1 as const, entryId: found.id, rootId: found.scope === 'thread' ? found.rootId : null };
      }
      throw new ChannelError(404, 'Message not shown in the channel');
    })();
  }

  private encode(p: Position): string {
    const data = Buffer.from(JSON.stringify(p)).toString('base64url');
    return data + '.' + createHmac('sha256', this.secret).update(data).digest('base64url');
  }

  private decode(value: string, epoch: string, key: string): Position {
    const [data, sig, extra] = value.split('.');
    if (!data || !sig || extra !== undefined) throw new ChannelError(400, 'Invalid cursor');
    const signature = Buffer.from(sig, 'base64url');
    const expected = createHmac('sha256', this.secret).update(data).digest();
    if (signature.length !== expected.length || !timingSafeEqual(signature, expected))
      throw new ChannelError(400, 'Invalid cursor');
    const p = cursor.parse(JSON.parse(Buffer.from(data, 'base64url').toString()));
    if (p[0] !== epoch || p[1] !== key) throw new ChannelError(409, 'Cursor scope expired');
    return p;
  }

  private root(epoch: string, rootId: string): Row {
    const root = this.db
      .prepare<[string, string], Row>(
        `SELECT ${columns} FROM pa_channel_entries
      WHERE epoch=? AND id=? AND scope='channel' AND kind IN ('job','message','question')`,
      )
      .get(epoch, rootId);
    if (!root) throw new ChannelError(404, 'Thread root unavailable');
    return root;
  }

  private fences(epoch: string, actor: string, key: string) {
    return (
      this.db
        .prepare<[string, string, string], { readThrough: number; deliveredThrough: number }>(
          `
      SELECT read_through readThrough,delivered_through deliveredThrough FROM pa_channel_reads
      WHERE epoch=? AND actor_id=? AND scope_key=?`,
        )
        .get(epoch, actor, key) ?? { readThrough: 0, deliveredThrough: 0 }
    );
  }

  static legacyEpoch(db: Db, sessionId: string) {
    if (!botChannelEnabled() || !botsOn(db)) return;
    return db
      .prepare<[string], string>(
        `SELECT p.epoch FROM pa_channel_epochs p JOIN pa_bots b
      ON b.id=p.bot_id AND b.session_id=p.session_id WHERE p.ready=1 AND b.deleted_at IS NULL AND p.session_id=?`,
      )
      .pluck()
      .get(sessionId);
  }

  legacyPage(epoch: string, sessionId: string, events: EventEnvelope[]) {
    const turns = new Map<number, EventEnvelope[]>();
    for (const event of events) {
      const group = turns.get(event.turn) ?? [];
      group.push(event);
      turns.set(event.turn, group);
    }
    this.db.transaction(() => {
      const keys: string[] = [];
      for (const [number, group] of turns) {
        const turn = this.db
          .prepare<[string, number], string>('SELECT id FROM turns WHERE session_id=? AND turn_number=?')
          .pluck()
          .get(sessionId, number);
        if (turn)
          for (const m of foldTurnMessages(group))
            if (m.messageKind === 'assistant') keys.push('assistant:' + turn + ':' + m.messageId);
      }
      const rows = this.db
        .prepare<[string, string], { seq: number }>(
          `SELECT seq FROM pa_channel_entries WHERE epoch=? AND scope='channel'
        AND source_key IN (SELECT value FROM json_each(?))`,
        )
        .all(epoch, JSON.stringify(keys));
      this.issuePageFence(epoch, 'owner-local', 'channel', null, 'channel', rows);
    })();
  }

  legacyMark(epoch: string, unread: boolean): 0 | 1 {
    return this.db.transaction(() => {
      this.db.prepare('UPDATE pa_channel_epochs SET manual_unread=? WHERE epoch=?').run(unread ? 1 : 0, epoch);
      if (unread) return 1 as const;
      const f = this.fences(epoch, 'owner-local', 'channel');
      if (
        this.db
          .prepare(
            "SELECT 1 FROM pa_channel_issued WHERE epoch=? AND actor_id='owner-local' AND scope_key='channel' AND fence=?",
          )
          .get(epoch, f.deliveredThrough)
      ) {
        this.acknowledge(epoch, 'owner-local', 'channel', f.deliveredThrough, f.deliveredThrough);
      }
      return this.db
        .prepare<
          [string],
          0 | 1
        >('SELECT s.unread FROM sessions s JOIN pa_channel_epochs p ON p.session_id=s.id WHERE p.epoch=?')
        .pluck()
        .get(epoch)!;
    })();
  }

  acknowledge(epoch: string, actor: string, key: string, through: number, delivered: number) {
    let cleared: string | undefined;
    const result = this.db.transaction(() => {
      if (key !== 'channel') this.root(epoch, key);
      const f = this.fences(epoch, actor, key);
      const issued = this.db
        .prepare('SELECT 1 FROM pa_channel_issued WHERE epoch=? AND actor_id=? AND scope_key=? AND fence=?')
        .get(epoch, actor, key, delivered);
      if (!issued || through > delivered || delivered > f.deliveredThrough)
        throw new ChannelError(409, 'Read fence unavailable');
      const readThrough = Math.max(f.readThrough, through);
      const revision =
        readThrough > f.readThrough
          ? this.db
              .prepare<
                [string],
                number
              >('UPDATE pa_channel_epochs SET revision=revision+1 WHERE epoch=? RETURNING revision')
              .pluck()
              .get(epoch)
          : undefined;
      if (revision)
        this.db
          .prepare(
            'UPDATE pa_channel_reads SET read_through=?,changed_revision=? WHERE epoch=? AND actor_id=? AND scope_key=?',
          )
          .run(readThrough, revision, epoch, actor, key);
      if (revision && key !== 'channel') {
        const root = this.root(epoch, key);
        const newCount = this.db
          .prepare<[string, string, number], number>(
            `SELECT count(*) FROM pa_channel_entries
          WHERE epoch=? AND root_id=? AND scope='thread' AND attention!='none' AND seq>?`,
          )
          .pluck()
          .get(epoch, key, readThrough)!;
        this.db
          .prepare("UPDATE pa_channel_entries SET revision=?,body=json_set(body,'$.summary.newCount',?) WHERE id=?")
          .run(revision, newCount, root.id);
      }
      if (key === 'channel' && actor === 'owner-local') {
        this.db.prepare('UPDATE pa_channel_epochs SET legacy_unread=0 WHERE epoch=?').run(epoch);
        cleared = this.db
          .prepare<[string, number], string>(
            `UPDATE sessions SET unread=0 WHERE unread=1 AND id=(
          SELECT p.session_id FROM pa_channel_epochs p WHERE p.epoch=? AND p.manual_unread=0
          AND NOT EXISTS(SELECT 1 FROM pa_channel_entries e WHERE e.epoch=p.epoch AND e.scope='channel' AND e.attention!='none' AND e.seq>?)
          AND NOT EXISTS(SELECT 1 FROM pa_asks a WHERE a.bot_id=p.bot_id AND a.status='open')
          AND NOT EXISTS(SELECT 1 FROM pa_channel_entries e WHERE e.epoch=p.epoch AND e.kind='question' AND json_extract(e.body,'$.resolution') IS NULL)
          AND NOT EXISTS(SELECT 1 FROM pa_channel_tail t WHERE t.epoch=p.epoch AND t.source='turns')
        ) RETURNING id`,
          )
          .pluck()
          .get(epoch, readThrough);
      }
      return { version: 1, epoch, readThrough };
    })();
    if (cleared) this.notifyUnread?.(cleared, 0);
    return result;
  }

  backgroundDetail(epoch: string, id: string) {
    const row = this.db
      .prepare<
        [string, string],
        Row
      >(`SELECT ${columns} FROM pa_channel_entries WHERE epoch=? AND id=? AND kind='background'`)
      .get(epoch, id);
    if (!row) throw new ChannelError(404, 'Background entry unavailable');
    const safeDetail =
      this.db
        .prepare<[string], string>('SELECT safe_detail FROM pa_channel_details WHERE entry_id=?')
        .pluck()
        .get(id) ?? '';
    return { version: 1, entry: this.entry(row), safeDetail };
  }

  entries(epoch: string, ids: string[]) {
    return this.db.transaction(() => {
      const revision = this.revision(epoch);
      const keys = [...new Set(ids)];
      const rows = this.db
        .prepare<unknown[], Row>(
          `SELECT ${columns} FROM pa_channel_entries
        WHERE epoch=? AND scope!='background' AND id IN (SELECT value FROM json_each(?))`,
        )
        .all(epoch, JSON.stringify(keys));
      const byId = new Map(rows.map((r) => [r.id, this.entry(r)]));
      return { version: 1, epoch, revision, items: keys.filter((id) => byId.has(id)).map((id) => byId.get(id)) };
    })();
  }

  protected revision(epoch: string): number {
    const revision = this.db
      .prepare<[string], number>('SELECT revision FROM pa_channel_epochs WHERE epoch=? AND ready=1')
      .pluck()
      .get(epoch);
    if (revision === undefined) throw new ChannelError(409, 'Channel unavailable');
    return revision;
  }

  page(
    epoch: string,
    actor: string,
    scope: Scope,
    rootId: string | null,
    input: z.infer<typeof pageQuerySchema>,
    issueFence = true,
    publicOnly = false,
  ) {
    return this.db.transaction(() => {
      const q = pageQuerySchema.parse(input);
      const revision = this.revision(epoch);
      const root = scope === 'thread' ? this.entry(this.root(epoch, rootId!)) : undefined;
      const key = rootId ?? scope;
      const publicFilter = !publicOnly || scope==='background' ? '' : scope==='thread'
        ? " AND kind IN ('reply','question')"
        : " AND (kind IN ('message','question') OR (kind='mirror' AND EXISTS(SELECT 1 FROM pa_dm_messages m WHERE m.id=pa_channel_entries.origin_id)))";
      if (publicOnly && root?.kind==='job') {
        root.workers = [];
        root.latestUpdate = '';
        root.step = null;
        root.summary = { ...root.summary,participants:root.summary.participants.filter((p:{kind:string})=>p.kind!=='worker'),
          replyCount:this.db.prepare<[string],number>("SELECT count(*) FROM pa_channel_entries WHERE root_id=? AND kind IN ('reply','question')").pluck().get(rootId!) };
      }
      const {rows,nextCursor,newerCursor} = this.window(epoch, key, q, 'pa_channel_entries',
        'epoch=? AND scope=? AND root_id IS ?' + publicFilter, [epoch, scope, rootId]);
      const page = {
        version: 1,
        epoch,
        revision,
        nextCursor, newerCursor,
        items: rows.map(this.entry),
      };
      if (scope === 'background') return page;
      const fences = issueFence
        ? this.issuePageFence(epoch, actor, scope, rootId, key, rows,publicOnly)
        : this.fences(epoch, actor, key);
      return { ...page, ...fences, viewerActorId: actor, ...(root ? { root } : {}) };
    })();
  }

  protected window(epoch: string, key: string, q: z.infer<typeof pageQuerySchema>,
    table: 'pa_channel_entries' | 'pa_dm_messages', filter: string, values: unknown[]) {
    const position = q.cursor ? this.decode(q.cursor, epoch, key) : null;
    const high =
      position?.[3] ??
      this.db.prepare<[], number>('SELECT coalesce(max(seq),0) FROM pa_channel_entries').pluck().get()!;
    const limit = q.limit ?? 50;
    const params = [...values, high];
    const seek = (direction: 'older' | 'newer', anchor: Pick<Row, 'createdAt' | 'seq'> | null, size: number) => {
      const older = direction === 'older';
      const sql = `SELECT ${columns} FROM ${table} WHERE ${filter} AND seq<=?
        ${anchor ? 'AND (created_at,seq)' + (older ? '<' : '>') + '(?,?)' : ''}
        ORDER BY created_at ${older ? 'DESC' : 'ASC'},seq ${older ? 'DESC' : 'ASC'} LIMIT ?`;
      const rows = this.db
        .prepare<unknown[], Row>(sql)
        .all(...params, ...(anchor ? [anchor.createdAt, anchor.seq] : []), size);
      return older ? rows.reverse() : rows;
    };
    let rows: Row[];
    if (q.around) {
      const target = this.db
        .prepare<unknown[], Row>(`SELECT ${columns} FROM ${table} WHERE ${filter} AND seq<=? AND id=?`)
        .get(...params, q.around);
      if (!target) throw new ChannelError(404, 'Entry unavailable');
      const before = seek('older', target, limit - 1);
      const after = seek('newer', target, limit - 1);
      const left = Math.min(before.length, Math.max(Math.floor((limit - 1) / 2), limit - 1 - after.length));
      rows = [...before.slice(before.length - left), target, ...after.slice(0, limit - 1 - left)];
    } else {
      rows = seek(position?.[2] ?? 'older', position ? { createdAt: position[4], seq: position[5] } : null, limit);
    }
    const continuation = (direction: 'older' | 'newer', row?: Row) =>
      row && seek(direction, row, 1).length
        ? this.encode([epoch, key, direction, high, row.createdAt, row.seq])
        : null;
    return { rows, nextCursor: continuation('older', rows[0]), newerCursor: continuation('newer', rows.at(-1)) };
  }

  private issuePageFence(
    epoch: string,
    actor: string,
    scope: Scope,
    rootId: string | null,
    key: string,
    rows: { seq: number }[],
    publicOnly = false,
  ) {
    const fences = this.fences(epoch, actor, key);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO pa_channel_seen(epoch,actor_id,scope_key,seq)
        SELECT ?,?,?,seq FROM pa_channel_entries WHERE epoch=? AND seq IN (SELECT value FROM json_each(?))
        AND seq>? AND attention!='none'`,
      )
      .run(epoch, actor, key, epoch, JSON.stringify(rows.map((r) => r.seq)), fences.deliveredThrough);
    const previous = this.db
      .prepare<
        [string, string, string],
        number | null
      >('SELECT max(seq) FROM pa_channel_seen WHERE epoch=? AND actor_id=? AND scope_key=?')
      .pluck()
      .get(epoch, actor, key);
    const max = Math.max(previous ?? 0, fences.deliveredThrough, ...rows.map((r) => r.seq));
    if (max > fences.deliveredThrough) {
      const gap = this.db
        .prepare<unknown[], number>(
          `SELECT seq FROM pa_channel_entries
          WHERE epoch=? AND scope=? AND root_id IS ? AND attention!='none' AND seq>? AND seq<=?
          ${publicOnly ? "AND kind IN ('message','reply','question')" : ''}
          AND NOT EXISTS(SELECT 1 FROM pa_channel_seen s WHERE s.epoch=? AND s.actor_id=? AND s.scope_key=? AND s.seq=pa_channel_entries.seq) ORDER BY seq LIMIT 1`,
        )
        .pluck()
        .get(epoch, scope, rootId, fences.deliveredThrough, max, epoch, actor, key);
      fences.deliveredThrough = gap === undefined ? max : gap - 1;
      this.db
        .prepare(
          `INSERT INTO pa_channel_reads(epoch,actor_id,scope_key,delivered_through) VALUES(?,?,?,?)
          ON CONFLICT(epoch,actor_id,scope_key) DO UPDATE SET delivered_through=excluded.delivered_through`,
        )
        .run(epoch, actor, key, fences.deliveredThrough);
    }
    {
      this.db
        .prepare('INSERT OR IGNORE INTO pa_channel_issued VALUES(?,?,?,?)')
        .run(epoch, actor, key, fences.deliveredThrough);
      this.db
        .prepare('DELETE FROM pa_channel_seen WHERE epoch=? AND actor_id=? AND scope_key=? AND seq<=?')
        .run(epoch, actor, key, fences.deliveredThrough);
    }
    return fences;
  }
}
