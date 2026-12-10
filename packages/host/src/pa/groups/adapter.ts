import { ChannelError } from '../channel-reader.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  defaultBotExchangeCap,
  groupOperationResults,
  groupOperationSchemas,
  type ChannelDispatchState,
  type ConversationOrigin,
  type RemoteMemberOrigin,
} from '@gian/shared';
import type { Db } from '../../storage/db.js';

export type Scope = { channelId: string; epoch: string };
export type Actor = { kind: 'owner'; id: string } | { kind: 'bot'; id: string; origin: ConversationOrigin };
export type Member = { id: string; name: string; generation: number; remote?: RemoteMemberOrigin };
export type Position = Scope & { revision: number };

// All callbacks are synchronous on the same connection and transaction. enqueue persists
// a delivery only. Provider IO and invalidations are delivered after commit.
export interface GroupCore {
  assertActiveDispatch(origin: ConversationOrigin): void;
  position(scope: Scope): Position;
  members(scope: Scope): Member[];
  create(title: string, actor: Actor): Position;
  membership(scope: Scope, botId: string, active: boolean): { generation: number; active: boolean };
  assertBot(botId: string): void;
  assertDevice(deviceId: string): void;
  changed(scope: Scope, reason: 'membership' | 'revoked' | 'hints' | 'messages' | 'attention'): Position;
  ask(
    scope: Scope,
    request:
      | { kind: 'invite'; fromBotId: string; botId: string; rootId: string }
      | { kind: 'exchangeCap'; rootId: string; fromBotId: string },
  ): string;
  closeExchangePrompt(scope: Scope, rootId: string, askId: string): void;
  resolve(
    input: ReturnType<typeof groupOperationSchemas.resolveTask.parse>,
  ): ReturnType<typeof groupOperationResults.resolveTask.parse>;
  enqueue(origin: ConversationOrigin): void;
  retryDispatch?(
    scope: Scope,
    dispatchId: string,
  ): { dispatchId: string; state: ChannelDispatchState; queuePosition?: number };
}

export function requireMember(core: GroupCore, scope: Scope, botId: string, generation: number) {
  core.position(scope);
  if (!core.members(scope).some((m) => m.id === botId && m.generation === generation))
    throw new ChannelError(404, 'Membership expired');
}

export class GroupManagement {
  constructor(
    readonly db: Db,
    readonly core: GroupCore,
  ) {}

  settings() {
    const row = this.db.prepare('SELECT exchange_cap AS cap FROM pa_group_settings WHERE singleton=1').get() as
      | { cap: number }
      | undefined;
    return { botExchangeCap: row?.cap ?? defaultBotExchangeCap };
  }

  visible(scope: Scope, deviceId: string) {
    return !!this.db
      .prepare('SELECT 1 FROM pa_group_device_visibility WHERE channel_id=? AND epoch=? AND device_id=?')
      .get(scope.channelId, scope.epoch, deviceId);
  }

  // Actor comes from the authenticated desktop or active bot dispatch, never the request body.
  execute(
    actor: Actor,
    method:
      | 'create'
      | 'membership'
      | 'requestInvite'
      | 'visibility'
      | 'readVisibility'
      | 'updateSettings'
      | 'readSettings'
      | 'resolveTask'
      | 'retryDispatch',
    body: unknown,
  ) {
    return this.db
      .transaction(() => {
        if (actor.kind === 'bot') {
          if (actor.origin.botId !== actor.id || (method !== 'create' && method !== 'requestInvite'))
            throw new ChannelError(404, 'Local owner required');
          // The caller may be creating a group from a DM. Core validates the origin's canonical membership.
          this.core.assertActiveDispatch(actor.origin);
        }
        const input = groupOperationSchemas[method].parse(body);
        if ('channelId' in input) {
          const scope = { channelId: input.channelId, epoch: input.epoch };
          this.core.position(scope);
          if (
            actor.kind === 'bot' &&
            (actor.origin.channelId !== input.channelId || actor.origin.epoch !== input.epoch)
          )
            throw new ChannelError(404, 'Wrong invitation scope');
          if (actor.kind === 'bot') requireMember(this.core, scope, actor.id, actor.origin.membershipGeneration);
        }
        const apply = () => this.apply(actor, method, input);
        const result =
          'clientKey' in input ? this.actionReceipt(actor, method, input.clientKey, input, apply) : apply();
        if (actor.kind === 'bot' && method === 'create') {
          const created = groupOperationResults.create.parse(result);
          if (!this.core.members(created).some((member) => member.id === actor.id))
            throw new ChannelError(404, 'Group scope unavailable');
        }
        return groupOperationResults[method].parse(result);
      })
      .immediate();
  }

  // Call after current authority/eligibility checks, inside the mutation transaction.
  actionReceipt(actor: Actor, method: string, clientKey: string, input: unknown, mutate: () => unknown): unknown {
    if (!this.db.inTransaction) throw new Error('Group action requires a transaction');
    const actorKey = JSON.stringify([actor.kind, actor.id]);
    const request = JSON.stringify([method, input]);
    const fingerprint = createHash('sha256').update(request).digest('hex');
    const prior = this.db
      .prepare('SELECT request,result FROM pa_group_actions WHERE actor=? AND client_key=?')
      .get(actorKey, clientKey) as { request: string; result: string } | undefined;
    if (prior) {
      if (prior.request !== fingerprint && prior.request !== request)
        throw new ChannelError(409, 'Conflicting group action key');
      return JSON.parse(prior.result);
    }
    const result = mutate();
    this.db
      .prepare('INSERT INTO pa_group_actions VALUES (?,?,?,?)')
      .run(actorKey, clientKey, fingerprint, JSON.stringify(result));
    return result;
  }

  private apply(actor: Actor, method: string, input: unknown) {
    switch (method) {
      case 'create':
        return this.core.create(groupOperationSchemas.create.parse(input).title, actor);
      case 'membership': {
        const q = groupOperationSchemas.membership.parse(input);
        this.core.assertBot(q.botId);
        const state = this.core.membership(q, q.botId, q.action === 'add');
        return {
          ...this.core.changed(q, q.action === 'add' ? 'membership' : 'revoked'),
          botId: q.botId,
          ...state,
        };
      }
      case 'requestInvite': {
        const q = groupOperationSchemas.requestInvite.parse(input);
        if (actor.kind !== 'bot') throw new ChannelError(404, 'Active bot required');
        this.core.assertBot(q.botId);
        const askId = this.core.ask(q, {
          kind: 'invite',
          fromBotId: actor.id,
          botId: q.botId,
          rootId: actor.origin.rootId,
        });
        return { ...this.core.position(q), askId };
      }
      case 'visibility':
      case 'readVisibility': {
        const q =
          method === 'visibility'
            ? groupOperationSchemas.visibility.parse(input)
            : groupOperationSchemas.readVisibility.parse(input);
        this.core.assertDevice(q.deviceId);
        if (method === 'visibility') {
          const { visible } = groupOperationSchemas.visibility.parse(input);
          this.db
            .prepare(
              visible
                ? 'INSERT OR IGNORE INTO pa_group_device_visibility VALUES (?,?,?)'
                : 'DELETE FROM pa_group_device_visibility WHERE channel_id=? AND epoch=? AND device_id=?',
            )
            .run(q.channelId, q.epoch, q.deviceId);
          this.core.changed(q, visible ? 'membership' : 'revoked');
        }
        return { ...this.core.position(q), deviceId: q.deviceId, visible: this.visible(q, q.deviceId) };
      }
      case 'updateSettings':
        this.db
          .prepare('INSERT OR REPLACE INTO pa_group_settings VALUES (1,?)')
          .run(groupOperationSchemas.updateSettings.parse(input).botExchangeCap);
        return this.settings();
      case 'readSettings':
        return this.settings();
      case 'resolveTask':
        return this.core.resolve(groupOperationSchemas.resolveTask.parse(input));
      case 'retryDispatch': {
        const q = groupOperationSchemas.retryDispatch.parse(input);
        const scope = { channelId: q.channelId, epoch: q.epoch };
        const wake = this.db
          .prepare(
            'SELECT dispatch_id, bot_id, membership_generation, status FROM pa_group_wakes WHERE dispatch_id=? AND channel_id=? AND epoch=?',
          )
          .get(q.dispatchId, q.channelId, q.epoch) as
          | { dispatch_id: string; bot_id: string; membership_generation: number; status: ChannelDispatchState }
          | undefined;
        if (!wake) throw new ChannelError(404, 'Group dispatch unavailable');
        requireMember(this.core, scope, wake.bot_id, wake.membership_generation);
        if (!this.core.retryDispatch) throw new ChannelError(409, 'Dispatch retry unavailable');
        const retried = this.core.retryDispatch(scope, q.dispatchId);
        return { ...this.core.position(scope), ...retried };
      }
      default:
        throw new Error('Unknown group operation');
    }
  }

  // Use the assignment's persisted dispatch ID on dequeue and before publishing a result.
  // On revoked membership Core retains the private assignment for explicit owner resolution.
  authorizedOrigin(dispatchId: string): ConversationOrigin {
    const row = this.db
      .prepare(
        `SELECT dispatch_id AS dispatchId, channel_id AS channelId,
      epoch, root_id AS rootId, message_id AS triggerId, bot_id AS botId,
      membership_generation AS membershipGeneration FROM pa_group_wakes WHERE dispatch_id=?`,
      )
      .get(dispatchId) as ConversationOrigin | undefined;
    if (!row) throw new ChannelError(404, 'Unknown group dispatch');
    requireMember(this.core, row, row.botId, row.membershipGeneration);
    return row;
  }

  // Call when Core persists the assignment, before launching the Worker.
  bindAssignment(assignmentId: string, taskId: string, dispatchId: string) {
    if (!this.db.inTransaction) throw new Error('Group assignment requires a transaction');
    this.authorizedOrigin(dispatchId);
    this.db
      .prepare(
        'INSERT INTO pa_group_assignments(assignment_id,task_id,dispatch_id) VALUES (?,?,?) ON CONFLICT(assignment_id) DO NOTHING',
      )
      .run(assignmentId, taskId, dispatchId);
    const row = this.db
      .prepare('SELECT 1 FROM pa_group_assignments WHERE assignment_id=? AND task_id=? AND dispatch_id=?')
      .get(assignmentId, taskId, dispatchId);
    if (!row) throw new ChannelError(409, 'Assignment already bound');
  }

  assignmentOrigin(assignmentId: string) {
    const row = this.db
      .prepare('SELECT dispatch_id FROM pa_group_assignments WHERE assignment_id=? AND owner_resolution IS NULL')
      .get(assignmentId) as { dispatch_id: string } | undefined;
    if (!row) throw new ChannelError(404, 'Group assignment unavailable');
    return this.authorizedOrigin(row.dispatch_id);
  }

  finishAssignment(assignmentId: string) {
    if (!this.db.inTransaction) throw new Error('Group assignment requires a transaction');
    this.assignmentOrigin(assignmentId);
    this.db.prepare('UPDATE pa_group_assignments SET finished=1 WHERE assignment_id=?').run(assignmentId);
  }

  reserve(origin: Omit<ConversationOrigin, 'dispatchId'>, ownerGeneration: number) {
    if (!this.db.inTransaction) throw new Error('Group reservation requires ingress transaction');
    const dispatch = { ...origin, dispatchId: randomUUID() };
    this.db
      .prepare(
        'INSERT INTO pa_group_wakes(dispatch_id,channel_id,epoch,root_id,message_id,bot_id,membership_generation,owner_generation) VALUES (?,?,?,?,?,?,?,?)',
      )
      .run(
        dispatch.dispatchId,
        origin.channelId,
        origin.epoch,
        origin.rootId,
        origin.triggerId,
        origin.botId,
        origin.membershipGeneration,
        ownerGeneration,
      );
    this.core.enqueue(dispatch);
    return dispatch;
  }

  updateWakeState(
    dispatchId: string,
    update: { state: ChannelDispatchState; queuePosition?: number | null; error?: string | null },
  ): Position | null {
    return this.db
      .transaction(() => {
        const row = this.db
          .prepare('SELECT channel_id AS channelId, epoch FROM pa_group_wakes WHERE dispatch_id=?')
          .get(dispatchId) as Scope | undefined;
        if (!row) return null;
        const nextQueuePos = update.queuePosition === undefined ? null : update.queuePosition;
        const nextError = update.error === undefined ? null : update.error;
        this.db
          .prepare('UPDATE pa_group_wakes SET status=?, queue_position=?, error=? WHERE dispatch_id=?')
          .run(update.state, nextQueuePos, nextError, dispatchId);
        return this.core.changed(row, 'messages');
      })
      .immediate();
  }
}
