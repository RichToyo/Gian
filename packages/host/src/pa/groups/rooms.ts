import { ChannelError } from '../channel-reader.js';
import { randomUUID } from 'node:crypto';
import type { ChannelMemberDirectory } from '@gian/shared';
import type { Db } from '../../storage/db.js';
import type { Actor, GroupCore, Member, Position, Scope } from './adapter.js';

type GroupLifecycle = Pick<
  GroupCore,
  'ask' | 'resolve' | 'enqueue' | 'assertActiveDispatch' | 'closeExchangePrompt' | 'retryDispatch'
> & {
  /** Authoritative member directory (local + remote bots) — decoupled from bot storage. */
  directory: ChannelMemberDirectory;
  // Persist invalidation/outbox in the current transaction. Successful commit makes it observable.
  invalidate(position: Position, reason: 'membership' | 'revoked' | 'hints' | 'messages' | 'attention'): void;
  // Stop queued work and mark outstanding private assignments for explicit owner resolution.
  revoked(scope: Scope, botId: string, formerGeneration: number): void;
};

export class GroupRooms implements GroupCore {
  constructor(
    private readonly db: Db,
    private readonly lifecycle: GroupLifecycle,
  ) {}

  assertActiveDispatch(origin: Parameters<GroupCore['assertActiveDispatch']>[0]) {
    this.lifecycle.assertActiveDispatch(origin);
  }
  enqueue(origin: Parameters<GroupCore['enqueue']>[0]) {
    this.lifecycle.enqueue(origin);
  }
  retryDispatch(scope: Scope, dispatchId: string) {
    if (!this.lifecycle.retryDispatch) throw new ChannelError(409, 'Dispatch retry unavailable');
    return this.lifecycle.retryDispatch(scope, dispatchId);
  }
  resolve(input: Parameters<GroupCore['resolve']>[0]) {
    const row = this.db
      .prepare(
        `SELECT w.channel_id AS channelId,w.epoch FROM pa_group_assignments a
      JOIN pa_group_wakes w ON w.dispatch_id=a.dispatch_id
      WHERE a.task_id=? AND a.assignment_id=? AND a.owner_resolution='required'`,
      )
      .get(input.taskId, input.assignmentId) as Scope | undefined;
    if (!row) throw new ChannelError(409, 'No pending owner resolution');
    if (input.action === 'reassign' && !this.members(row).some((m) => m.id === input.toBotId))
      throw new ChannelError(400, 'Replacement must be a current member');
    const receipt = this.lifecycle.resolve(input);
    if (receipt.assignmentId !== input.assignmentId || receipt.taskId !== input.taskId)
      throw new Error('Wrong resolution receipt');
    this.db
      .prepare('UPDATE pa_group_assignments SET owner_resolution=?,resolution_id=? WHERE assignment_id=?')
      .run(input.action, receipt.resolutionId, input.assignmentId);
    return receipt;
  }
  ask(scope: Scope, request: Parameters<GroupCore['ask']>[1]) {
    const id = this.lifecycle.ask(scope, request);
    this.db
      .prepare('INSERT INTO pa_group_owner_requests VALUES (?,?,?,?,?,?,?)')
      .run(
        id,
        scope.channelId,
        scope.epoch,
        request.rootId,
        request.fromBotId,
        request.kind,
        request.kind === 'invite' ? request.botId : null,
      );
    this.changed(scope, 'attention');
    return id;
  }

  closeExchangePrompt(scope: Scope, rootId: string, askId: string) {
    this.lifecycle.closeExchangePrompt(scope, rootId, askId);
  }

  assertBot(botId: string) {
    if (!this.lifecycle.directory.exists(botId)) throw new ChannelError(404, 'Unknown bot');
    const info = this.lifecycle.directory.resolve([botId])[0];
    if (!info || info.kind === 'human') throw new ChannelError(404, 'Unknown bot');
  }
  assertDevice(deviceId: string) {
    if (!this.db.prepare('SELECT 1 FROM remote_devices WHERE id=? AND revoked_at IS NULL').get(deviceId))
      throw new ChannelError(404, 'Unknown paired device');
  }
  position(q: Scope): Position {
    const row = this.db
      .prepare('SELECT channel_id AS channelId,epoch,revision FROM pa_group_rooms WHERE channel_id=? AND epoch=?')
      .get(q.channelId, q.epoch) as Position | undefined;
    if (!row) throw new ChannelError(404, 'Group scope unavailable');
    return row;
  }

  create(title: string, actor: Actor) {
    const channelId = randomUUID(),
      epoch = randomUUID();
    if (actor.kind === 'bot') this.assertBot(actor.id);
    this.db
      .prepare("INSERT INTO pa_conversations(id,kind,creator_kind,creator_id,created_at) VALUES (?,'group',?,?,?)")
      .run(channelId, actor.kind, actor.id, Date.now());
    this.db
      .prepare('INSERT INTO pa_group_rooms(channel_id,epoch,title) VALUES (?,?,?)')
      .run(channelId, epoch, title);
    const join = this.db.prepare(
      'INSERT INTO pa_conversation_members(channel_id,actor_kind,actor_id) VALUES (?,?,?)',
    );
    join.run(channelId, 'owner', actor.kind === 'owner' ? actor.id : 'owner-local');
    if (actor.kind === 'bot') join.run(channelId, 'bot', actor.id);
    const position = this.position({ channelId, epoch });
    this.lifecycle.invalidate(position, 'membership');
    return position;
  }

  // Core combines these authorized IDs with the DM directory and projects its
  // canonical attention counters. Never discover a room through bot/session grants.
  directory(
    viewer: { kind: 'owner' } | { kind: 'bot'; id: string } | { kind: 'paired'; id: string; readGrant: boolean },
    after: string,
    limit: number,
  ) {
    // Core may request one lookahead row for a 100-item merged DM/group page.
    if (!Number.isInteger(limit) || limit < 1 || limit > 101)
      throw new ChannelError(400, 'Invalid group directory limit');
    const fields = 'SELECT r.channel_id AS channelId,r.epoch,r.title,r.revision FROM pa_group_rooms r ';
    const bounds = ' WHERE r.channel_id>? ORDER BY r.channel_id LIMIT ?';
    let rows: unknown[];
    if (viewer.kind === 'owner') rows = this.db.prepare(fields + bounds).all(after, limit);
    else if (viewer.kind === 'paired') {
      if (!viewer.readGrant) return [];
      rows = this.db
        .prepare(
          fields +
            `JOIN pa_group_device_visibility v ON v.channel_id=r.channel_id AND v.epoch=r.epoch
        JOIN remote_devices d ON d.id=v.device_id AND d.id=? AND d.revoked_at IS NULL` +
            bounds,
        )
        .all(viewer.id, after, limit);
    } else {
      if (!this.lifecycle.directory.exists(viewer.id)) return [];
      rows = this.db
        .prepare(
          fields +
            `JOIN pa_conversation_members m ON m.channel_id=r.channel_id AND m.actor_kind='bot' AND m.actor_id=? AND m.active=1` +
            bounds,
        )
        .all(viewer.id, after, limit);
    }
    return rows as (Position & { title: string })[];
  }

  members(q: Scope) {
    this.position(q);
    const rows = this.db
      .prepare(
        `SELECT m.actor_id AS id, m.generation FROM pa_conversation_members m
      WHERE m.channel_id=? AND m.actor_kind='bot' AND m.active=1 ORDER BY m.actor_id`,
      )
      .all(q.channelId) as Array<{ id: string; generation: number }>;
    if (!rows.length) return [];
    const resolved = new Map(
      this.lifecycle.directory.resolve(rows.map((r) => r.id)).map((info) => [info.id, info]),
    );
    const result: Member[] = [];
    for (const row of rows) {
      const info = resolved.get(row.id);
      if (!info || info.kind === 'human') continue;
      result.push({
        id: row.id,
        name: info.displayName,
        generation: row.generation,
        ...(info.remote ? { remote: info.remote } : {}),
      });
    }
    return result;
  }

  membership(q: Scope, botId: string, active: boolean) {
    this.position(q);
    const prior = this.db
      .prepare(
        "SELECT generation,active FROM pa_conversation_members WHERE channel_id=? AND actor_kind='bot' AND actor_id=?",
      )
      .get(q.channelId, botId) as { generation: number; active: number } | undefined;
    if (!prior && !active) throw new ChannelError(404, 'Unknown member');
    if (prior && Boolean(prior.active) === active) return { generation: prior.generation, active };
    const generation = (prior?.generation ?? 0) + 1;
    this.db
      .prepare(
        `INSERT INTO pa_conversation_members(channel_id,actor_kind,actor_id,generation,active) VALUES (?,'bot',?,?,?)
      ON CONFLICT(channel_id,actor_kind,actor_id) DO UPDATE SET generation=excluded.generation,active=excluded.active`,
      )
      .run(q.channelId, botId, generation, Number(active));
    if (prior && !active) {
      this.db
        .prepare(
          `UPDATE pa_group_assignments SET owner_resolution='required' WHERE finished=0 AND owner_resolution IS NULL
        AND dispatch_id IN (SELECT dispatch_id FROM pa_group_wakes WHERE channel_id=? AND epoch=? AND bot_id=? AND membership_generation=?)`,
        )
        .run(q.channelId, q.epoch, botId, prior.generation);
      this.lifecycle.revoked(q, botId, prior.generation);
    }
    return { generation, active };
  }

  changed(q: Scope, reason: 'membership' | 'revoked' | 'hints' | 'messages' | 'attention') {
    this.db
      .prepare(
        'UPDATE pa_group_rooms SET revision=revision+1,access_revision=access_revision+? WHERE channel_id=? AND epoch=?',
      )
      .run(Number(reason === 'membership' || reason === 'revoked'), q.channelId, q.epoch);
    const position = this.position(q);
    this.lifecycle.invalidate(position, reason);
    return position;
  }
}
