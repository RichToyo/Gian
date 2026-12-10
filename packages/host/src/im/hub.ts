import { randomUUID } from 'node:crypto';
import {
  conversationDecisionAnswerSchema,
  conversationDecisionReceiptSchema,
  type ChannelContextMessage,
  type ChannelDecisionAnswer,
  type ChannelDispatchEvent,
  type ChannelLocalPathNotice,
  type ChannelMemberAdapter,
  type ChannelOutputSink,
  type ConversationOrigin,
  type ImIngress,
} from '@gian/shared';
import type { Db } from '../storage/db.js';
import { ChannelError } from '../pa/channel-reader.js';
import { createGroupHost } from '../pa/groups/index.js';
import type { GroupPublicInput } from '../pa/groups/publication.js';
import type { Position, Scope } from '../pa/groups/adapter.js';
import type { MemberDirectorySource } from './directory.js';
import { ImIngressImpl } from './ingress.js';
import { ImRegistry } from './registry.js';

export type GroupChangeReason = 'membership' | 'revoked' | 'hints' | 'messages' | 'attention';

export interface ImHubOptions {
  db: Db;
  enabled: () => boolean;
  ownerName?: string;
  onChannelChange?: (position: Position, reason: GroupChangeReason) => void;
  onFollowedChange?: (thread: Scope & { rootId: string }) => number;
  isHistoryTruncated?: (scope: Scope) => boolean;
  resolveMaterial?: (input: GroupPublicInput) => {
    text: string;
    plainText: string;
    attachments: Array<{ ref: string; name: string; kind: 'image' | 'file' }>;
    mentionsOwner: boolean;
    context_items?: unknown[];
    composer_document?: unknown;
  };
  onResolveTask?: (input: {
    action: 'cancel' | 'reassign';
    assignmentId: string;
    taskId: string;
    toBotId?: string;
  }) => { taskId: string; assignmentId: string; resolutionId: string };
}

const RECENT_CONTEXT_MAX_MESSAGES = 20;
const RECENT_CONTEXT_MAX_BYTES = 64 * 1024;

function defaultResolveMaterial(input: GroupPublicInput) {
  const attachments: Array<{ ref: string; name: string; kind: 'image' | 'file' }> = [];
  for (const item of input.items ?? []) {
    if (item.type === 'localImage') {
      const name = item.name ?? item.path.split('/').at(-1) ?? 'image';
      attachments.push({ ref: `path:${item.path}`, name, kind: 'image' });
    } else if (item.type === 'localFile') {
      const name = item.name ?? item.path.split('/').at(-1) ?? 'file';
      attachments.push({ ref: `path:${item.path}`, name, kind: 'file' });
    }
  }
  const plainText = input.text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ');
  return {
    text: input.text,
    plainText,
    attachments,
    mentionsOwner: false,
    ...(input.context_items ? { context_items: input.context_items } : {}),
    ...(input.composer_document ? { composer_document: input.composer_document } : {}),
  };
}

/**
 * Authoritative IM coordinator bridging `pa/groups` and registered
 * `ChannelMemberAdapter`s (`local_bot`, `remote_bot`) + `ChannelOutputSink`s.
 *
 * Decoupled from bot runtime, remote hub, and bot/remote persistence tables.
 */
export class ImHub {
  readonly registry = new ImRegistry();
  readonly groups: NonNullable<ReturnType<typeof createGroupHost>>;
  readonly ingress: ImIngress;

  private readonly pendingWakes: ConversationOrigin[] = [];
  private readonly pendingRevocations: Array<{ scope: Scope; botId: string; formerGeneration: number }> = [];
  private readonly changeListeners = new Set<(position: Position, reason: GroupChangeReason) => void>();
  private readonly enabled: () => boolean;
  private readonly db: Db;
  private followedSeq = 0;

  constructor(private readonly options: ImHubOptions) {
    this.db = options.db;
    this.enabled = options.enabled;
    if (options.onChannelChange) this.changeListeners.add(options.onChannelChange);

    const effects: Parameters<typeof createGroupHost>[1] = {
      directory: this.registry.directory,
      assertActiveDispatch: (origin) => {
        const row = this.db
          .prepare(
            `SELECT 1 FROM pa_group_wakes
             WHERE dispatch_id=? AND channel_id=? AND epoch=? AND bot_id=? AND membership_generation=?
               AND status NOT IN ('cancelled')`,
          )
          .get(
            origin.dispatchId,
            origin.channelId,
            origin.epoch,
            origin.botId,
            origin.membershipGeneration,
          );
        if (!row) throw new ChannelError(404, 'Inactive group dispatch');
      },
      enqueue: (origin) => {
        this.pendingWakes.push(origin);
      },
      invalidate: (position, reason) => {
        queueMicrotask(() => {
          for (const listener of this.changeListeners) listener(position, reason);
        });
      },
      revoked: (scope, botId, formerGeneration) => {
        this.pendingRevocations.push({ scope, botId, formerGeneration });
        queueMicrotask(() => {
          void this.flushRevocations();
        });
      },
      ask: (_scope, _request) => randomUUID(),
      closeExchangePrompt: () => {},
      resolve: (input) => {
        if (options.onResolveTask) return options.onResolveTask(input);
        return {
          taskId: input.taskId,
          assignmentId: input.assignmentId,
          resolutionId: randomUUID(),
        };
      },
      followedChanged: (thread) => {
        if (options.onFollowedChange) return options.onFollowedChange(thread);
        return ++this.followedSeq;
      },
      retryDispatch: (scope, dispatchId) => {
        const row = this.db
          .prepare(
            `SELECT dispatch_id AS dispatchId, channel_id AS channelId, epoch, root_id AS rootId,
                    message_id AS triggerId, bot_id AS botId, membership_generation AS membershipGeneration
             FROM pa_group_wakes WHERE dispatch_id=? AND channel_id=? AND epoch=?`,
          )
          .get(dispatchId, scope.channelId, scope.epoch) as ConversationOrigin | undefined;
        if (!row) throw new ChannelError(404, 'Group dispatch unavailable');
        this.db
          .prepare("UPDATE pa_group_wakes SET status='pending', queue_position=NULL, error=NULL WHERE dispatch_id=?")
          .run(dispatchId);
        this.pendingWakes.push(row);
        queueMicrotask(() => {
          void this.flushDispatches();
        });
        return { dispatchId, state: 'pending' as const };
      },
    };

    const material: Parameters<typeof createGroupHost>[2] = {
      ownerName: options.ownerName ?? 'Owner',
      resolveActorRemote: (actorId) => this.registry.directory.resolve([actorId])[0]?.remote,
      isHistoryTruncated: options.isHistoryTruncated,
      resolve: options.resolveMaterial ?? defaultResolveMaterial,
      mayReadAttachment: (viewer) => viewer.kind === 'owner' || viewer.kind === 'member',
    };

    this.groups = createGroupHost(this.db, effects, material, true)!;
    this.ingress = new ImIngressImpl(this.groups.management, this.groups.publication, () => {
      void this.flushDispatches();
    });
  }

  isEnabled(): boolean {
    return this.enabled();
  }

  registerMemberAdapter(adapter: ChannelMemberAdapter, source?: MemberDirectorySource): () => void {
    return this.registry.registerMemberAdapter(adapter, source);
  }

  registerChannelOutputSink(key: string, sink: ChannelOutputSink): () => void {
    return this.registry.registerChannelOutputSink(key, sink);
  }

  onChannelChange(listener: (position: Position, reason: GroupChangeReason) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  isGroupChannel(channelId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM pa_group_rooms WHERE channel_id=?').get(channelId));
  }

  isMemberBusy(memberId: string): boolean {
    const info = this.registry.directory.resolve([memberId])[0];
    if (!info) return false;
    return this.registry.getAdapter(info.kind)?.isBusy(memberId) ?? false;
  }

  async flushDispatches(): Promise<void> {
    if (!this.enabled()) {
      this.pendingWakes.length = 0;
      return;
    }
    const batch = this.pendingWakes.splice(0, this.pendingWakes.length);
    for (const origin of batch) {
      await this.dispatchOne(origin);
    }
  }

  async flushRevocations(): Promise<void> {
    const batch = this.pendingRevocations.splice(0, this.pendingRevocations.length);
    for (const item of batch) {
      const info = this.registry.directory.resolve([item.botId])[0];
      const adapter = info ? this.registry.getAdapter(info.kind) : undefined;
      if (!info || !adapter) continue;
      try {
        await adapter.cancel(info, {
          channelId: item.scope.channelId,
          epoch: item.scope.epoch,
          membershipGeneration: item.formerGeneration,
          reason: 'member_removed',
        });
      } catch (error) {
        console.warn('[im] cancel on revocation failed:', item.botId, error);
      }
    }
  }

  async answerGroupDecision(rawRequest: unknown) {
    const request = conversationDecisionAnswerSchema.parse(rawRequest);
    const { occurrenceId, target, optionId, inputs } = request.params;
    const prepared = this.db
      .transaction(() => {
        const checked = this.groups.decisions.forAnswer({ kind: 'owner' }, request);
        const row = this.db
          .prepare('SELECT member_id, state FROM pa_group_decisions WHERE occurrence_id=?')
          .get(occurrenceId) as { member_id: string; state: string } | undefined;
        if (!row) throw new ChannelError(404, 'Decision occurrence unavailable');
        return { checked, memberId: row.member_id };
      })
      .immediate();

    if (prepared.checked.state === 'answered') {
      const pos = this.groups.rooms.position(target);
      return conversationDecisionReceiptSchema.parse({
        occurrenceId,
        target,
        answered: true,
        revision: pos.revision,
      });
    }

    const member = this.registry.directory.resolve([prepared.memberId])[0];
    const adapter = member ? this.registry.getAdapter(member.kind) : undefined;
    if (member && adapter?.answerDecision) {
      const answer: ChannelDecisionAnswer = { occurrenceId, optionId, inputs };
      await adapter.answerDecision(member, answer);
    }

    const position = this.db
      .transaction(() => {
        this.db
          .prepare("UPDATE pa_group_decisions SET state='answered', answered_at=? WHERE occurrence_id=?")
          .run(Date.now(), occurrenceId);
        return this.groups.rooms.changed(target, 'attention');
      })
      .immediate();

    return conversationDecisionReceiptSchema.parse({
      occurrenceId,
      target,
      answered: true,
      revision: position.revision,
    });
  }

  private async dispatchOne(origin: ConversationOrigin): Promise<void> {
    const member = this.registry.directory.resolve([origin.botId])[0];
    if (!member) {
      this.ingress.updateDispatchState(origin.dispatchId, {
        state: 'failed',
        error: 'Member unavailable',
      });
      return;
    }
    const adapter = this.registry.getAdapter(member.kind);
    if (!adapter) {
      this.ingress.updateDispatchState(origin.dispatchId, {
        state: 'failed',
        error: `No adapter registered for ${member.kind}`,
      });
      return;
    }
    let event: ChannelDispatchEvent;
    try {
      event = this.buildDispatchEvent(origin);
    } catch (error) {
      this.ingress.updateDispatchState(origin.dispatchId, {
        state: 'failed',
        error: error instanceof Error ? error.message : 'Unable to build dispatch event',
      });
      return;
    }
    try {
      const ack = await adapter.dispatch(member, event);
      this.ingress.updateDispatchState(origin.dispatchId, {
        state: ack.state,
        queuePosition: ack.queuePosition ?? null,
        error: ack.error ?? null,
      });
    } catch (error) {
      this.ingress.updateDispatchState(origin.dispatchId, {
        state: 'failed',
        error: error instanceof Error ? error.message : 'Dispatch failed',
      });
    }
  }

  private buildDispatchEvent(origin: ConversationOrigin): ChannelDispatchEvent {
    const room = this.db
      .prepare('SELECT title FROM pa_group_rooms WHERE channel_id=? AND epoch=?')
      .get(origin.channelId, origin.epoch) as { title: string } | undefined;
    if (!room) throw new ChannelError(404, 'Group scope unavailable');

    const triggerRow = this.db
      .prepare(
        `SELECT id, root_id, created_at, author_kind, author_id, author_name, text, attachments
         FROM pa_group_messages WHERE channel_id=? AND epoch=? AND id=?`,
      )
      .get(origin.channelId, origin.epoch, origin.triggerId) as
      | {
          id: string;
          root_id: string | null;
          created_at: number;
          author_kind: 'owner' | 'bot';
          author_id: string;
          author_name: string;
          text: string;
          attachments: string;
        }
      | undefined;
    if (!triggerRow) throw new ChannelError(404, 'Group trigger message unavailable');

    const recentRows = this.db
      .prepare(
        `SELECT id, author_kind, author_id, author_name, text, created_at
         FROM pa_group_messages
         WHERE channel_id=? AND epoch=? AND (id=? OR root_id=?) AND id != ?
         ORDER BY seq DESC LIMIT ?`,
      )
      .all(
        origin.channelId,
        origin.epoch,
        origin.rootId,
        origin.rootId,
        origin.triggerId,
        RECENT_CONTEXT_MAX_MESSAGES,
      ) as Array<{
      id: string;
      author_kind: 'owner' | 'bot';
      author_id: string;
      author_name: string;
      text: string;
      created_at: number;
    }>;

    const recentContext: ChannelContextMessage[] = [];
    let bytes = 0;
    for (const row of recentRows.reverse()) {
      const clipped = row.text.slice(0, 8192);
      const entry: ChannelContextMessage = {
        id: row.id,
        authorKind: row.author_kind,
        authorId: row.author_id,
        authorName: row.author_name,
        text: clipped,
        createdAt: row.created_at,
      };
      const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
      if (bytes + entryBytes > RECENT_CONTEXT_MAX_BYTES) break;
      bytes += entryBytes;
      recentContext.push(entry);
    }

    const rawAttachments = JSON.parse(triggerRow.attachments) as Array<{
      ref: string;
      name: string;
      kind: 'image' | 'file';
    }>;
    const localPathNotices: ChannelLocalPathNotice[] = [];
    for (const att of rawAttachments) {
      if (att.ref.startsWith('path:')) {
        localPathNotices.push({
          displayPath: att.ref.slice('path:'.length).slice(0, 1024),
          kind: 'file',
        });
      }
    }

    const activeMembers = this.groups.rooms.members(origin);
    const resolvedInfos = new Map(
      this.registry.directory.resolve(activeMembers.map((m) => m.id)).map((info) => [info.id, info]),
    );
    const members: ChannelDispatchEvent['members'] = [
      { id: 'owner-local', name: this.options.ownerName ?? 'Owner', kind: 'human' },
      ...activeMembers.slice(0, 63).map((m) => ({
        id: m.id,
        name: m.name,
        kind: resolvedInfos.get(m.id)?.kind ?? ('local_bot' as const),
      })),
    ];

    const budget = this.db
      .prepare('SELECT exchanges FROM pa_group_thread_budget WHERE channel_id=? AND epoch=? AND root_id=?')
      .get(origin.channelId, origin.epoch, origin.rootId) as { exchanges: number } | undefined;
    const cap = this.groups.management.settings().botExchangeCap;
    const exchangeRemaining = Math.max(0, cap - (budget?.exchanges ?? 0));

    return {
      dispatchId: origin.dispatchId,
      channelId: origin.channelId,
      channelTitle: room.title,
      epoch: origin.epoch,
      membershipGeneration: origin.membershipGeneration,
      rootId: origin.rootId,
      triggerEntryId: origin.triggerId,
      author: {
        kind: triggerRow.author_kind,
        id: triggerRow.author_id,
        name: triggerRow.author_name,
      },
      text: triggerRow.text,
      createdAt: triggerRow.created_at,
      attachments: [],
      localPathNotices,
      recentContext,
      members,
      exchangeRemaining,
    };
  }
}
