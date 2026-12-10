import {
  conversationDecisionAnswerSchema,
  conversationEntryTargetSchema,
  taskProjectionSchema,
  routeConversationDecisionAnswer,
  type ConversationEntryTarget,
} from '@gian/shared';
import { ChannelError } from '../channel-reader.js';
import type { GroupManagement } from './adapter.js';
import type { GroupReader } from './reader.js';
import type { GroupViewer } from './timeline.js';

type Pending = Parameters<typeof routeConversationDecisionAnswer>[1];

// Core supplies the current owner-visible occurrence and its original durable
// dispatch/assignment. Core keeps the provider permission, liveness and answer receipt.
export type GroupDecisionOccurrence = Pending & {
  dispatchId: string;
  assignmentId: string | null;
  state: 'pending' | 'answered';
  workerName?: string;
};
export type GroupDecisionLookup = (target: ConversationEntryTarget) => GroupDecisionOccurrence | undefined;

function sameTarget(a: ConversationEntryTarget, b: ConversationEntryTarget) {
  return (
    a.kind === b.kind &&
    a.channelId === b.channelId &&
    a.epoch === b.epoch &&
    a.rootId === b.rootId &&
    a.entryId === b.entryId
  );
}

export class GroupDecisions {
  constructor(
    private readonly groups: GroupManagement,
    private readonly lookup?: GroupDecisionLookup,
  ) {}

  private current(viewer: GroupViewer, target: ConversationEntryTarget) {
    if (viewer.kind !== 'owner') return;
    const db = this.groups.db;
    const entry = db
      .prepare(
        `
      SELECT m.author_id, m.root_id FROM pa_group_messages m
      JOIN pa_group_rooms r ON r.channel_id=m.channel_id AND r.epoch=m.epoch
      JOIN pa_conversation_members owner ON owner.channel_id=r.channel_id AND owner.actor_kind='owner'
        AND owner.actor_id='owner-local' AND owner.active=1
      WHERE m.channel_id=? AND m.epoch=? AND m.id=? AND coalesce(m.root_id,m.id)=? AND m.author_kind='bot'
    `,
      )
      .get(target.channelId, target.epoch, target.entryId, target.rootId) as
      | { author_id: string; root_id: string | null }
      | undefined;
    if (!entry) return;
    const occurrence = this.lookup?.(target) ?? this.persistedOccurrence(target);
    if (!occurrence || !sameTarget(target, occurrence.target)) return;
    try {
      this.groups.core.assertBot(entry.author_id);
    } catch {
      return;
    }
    const authorized = db
      .prepare(
        `
      SELECT 1 FROM pa_group_wakes w
      JOIN pa_conversation_members m ON m.channel_id=w.channel_id AND m.actor_kind='bot' AND m.actor_id=w.bot_id
        AND m.active=1 AND m.generation=w.membership_generation
      WHERE w.dispatch_id=? AND w.channel_id=? AND w.epoch=? AND w.bot_id=?
        AND (? IS NULL OR w.root_id=?)
        AND (? IS NULL OR EXISTS (SELECT 1 FROM pa_group_assignments a WHERE a.assignment_id=?
          AND a.dispatch_id=w.dispatch_id AND a.owner_resolution IS NULL))
    `,
      )
      .get(
        occurrence.dispatchId,
        target.channelId,
        target.epoch,
        entry.author_id,
        entry.root_id,
        target.rootId,
        occurrence.assignmentId,
        occurrence.assignmentId,
      );
    return authorized ? occurrence : undefined;
  }

  private persistedOccurrence(target: ConversationEntryTarget): GroupDecisionOccurrence | undefined {
    const row = this.groups.db
      .prepare(
        `SELECT occurrence_id, channel_id, epoch, root_id, entry_id, dispatch_id, assignment_id,
                worker_name, state, response_json, backing_json
         FROM pa_group_decisions
         WHERE channel_id=? AND epoch=? AND entry_id=? AND root_id=?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(target.channelId, target.epoch, target.entryId, target.rootId) as
      | {
          occurrence_id: string;
          channel_id: string;
          epoch: string;
          root_id: string;
          entry_id: string;
          dispatch_id: string;
          assignment_id: string | null;
          worker_name: string | null;
          state: 'pending' | 'answered';
          response_json: string;
          backing_json: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      occurrenceId: row.occurrence_id,
      target: {
        kind: 'channel_entry',
        channelId: row.channel_id,
        epoch: row.epoch,
        rootId: row.root_id,
        entryId: row.entry_id,
      },
      dispatchId: row.dispatch_id,
      assignmentId: row.assignment_id,
      ...(row.worker_name ? { workerName: row.worker_name } : {}),
      state: row.state,
      response: JSON.parse(row.response_json),
      backing: JSON.parse(row.backing_json),
    };
  }

  // Public card for the thread, Tasks and Needs you. Backing IDs and input values stay private.
  card(viewer: GroupViewer, target: ConversationEntryTarget) {
    if (viewer.kind !== 'owner') return;
    return this.groups.db.transaction(() => {
      const occurrence = this.current(viewer, target);
      if (occurrence?.state === 'pending')
        return taskProjectionSchema.shape.ownerDecision.unwrap().parse({
          occurrenceId: occurrence.occurrenceId,
          target,
          response: occurrence.response,
          ...(occurrence.workerName ? { workerName: occurrence.workerName } : {}),
        });
    })();
  }

  // Core calls this inside its settlement/receipt transaction, including on retries.
  // An answered occurrence can only be used to look up a prior matching Core receipt.
  forAnswer(viewer: GroupViewer, input: unknown) {
    if (!this.groups.db.inTransaction) throw new Error('Group decision answer requires a settlement transaction');
    const request = conversationDecisionAnswerSchema.parse(input);
    const { occurrenceId, target } = request.params;
    const o = this.current(viewer, target);
    if (!o || o.occurrenceId !== occurrenceId) throw new ChannelError(404, 'Decision occurrence unavailable');
    if (o.state === 'answered') return { state: 'answered' as const, occurrenceId, target };
    return {
      state: 'pending' as const,
      occurrenceId,
      target,
      action: routeConversationDecisionAnswer(request, o),
    };
  }

  navigate(reader: GroupReader, viewer: GroupViewer, occurrenceId: string, raw: unknown) {
    if (viewer.kind !== 'owner') throw new ChannelError(404, 'Decision occurrence unavailable');
    const target = conversationEntryTargetSchema.parse(raw);
    return this.groups.db.transaction(() => {
      this.groups.core.position(target);
      const page = reader.page(viewer, {
        channelId: target.channelId,
        rootId: target.rootId,
        around: target.entryId,
      });
      const entry =
        'root' in page && page.root.id === target.entryId
          ? page.root
          : page.items.find((m) => m.id === target.entryId);
      // The card on this exact page has already passed current membership and visibility checks.
      if (
        !entry?.decision?.target ||
        entry.decision.occurrenceId !== occurrenceId ||
        !sameTarget(target, entry.decision.target)
      )
        throw new ChannelError(404, 'Decision occurrence unavailable');
      return page;
    })();
  }
}
