import { ChannelError } from '../channel-reader.js';
import {
  canShowConversationHint,
  groupOperationResults,
  groupOperationSchemas,
  matchesHintName,
  projectVisibleGroupHints,
} from '@gian/shared';
import { GroupManagement, requireMember } from './adapter.js';
import type { Actor, Member, Scope } from './adapter.js';

type HintScope = Scope & { rootId: string | null };
type Message = HintScope & {
  messageId: string;
  mentionedBotIds: readonly string[];
  // Core supplies plain text with quote/code spans excluded and the immediately preceding visible thread author.
  plainText: string;
  previousBotId: string | null;
};
type HintRow = { message_id: string; candidates: string; shown_at: number };
type Budget = { generation: number; exchanges: number; ask_id: string | null };
type HintPage = Parameters<typeof projectVisibleGroupHints>[1];
const keys = (q: HintScope) => [q.channelId, q.epoch, q.rootId ?? ''];

export class GroupInteractions {
  constructor(
    readonly groups: GroupManagement,
    readonly clock: () => number = Date.now,
  ) {}
  private get db() {
    return this.groups.db;
  }
  private get core() {
    return this.groups.core;
  }

  // Called inside the canonical append transaction, after checking epoch, actual author and reply root.
  appended(actor: Actor, message: Message) {
    if (!this.db.inTransaction) throw new Error('Missing append transaction');
    const { channelId, epoch, messageId } = message;
    const rootId = message.rootId ?? messageId;
    this.core.position(message);
    if (actor.kind === 'bot') {
      if (
        actor.origin.botId !== actor.id ||
        actor.origin.channelId !== channelId ||
        actor.origin.epoch !== epoch ||
        (message.rootId !== null && actor.origin.rootId !== rootId)
      )
        throw new ChannelError(404, 'Wrong dispatch origin');
      this.core.assertActiveDispatch(actor.origin);
      requireMember(this.core, message, actor.id, actor.origin.membershipGeneration);
    }
    const fresh = this.db
      .prepare('INSERT OR IGNORE INTO pa_group_ingress VALUES (?,?,?)')
      .run(channelId, epoch, messageId);
    if (!fresh.changes) return;
    const members = this.core.members(message);
    const mentions = new Set(message.mentionedBotIds);
    if (![...mentions].every((id) => members.some((member) => member.id === id)))
      throw new ChannelError(400, 'Unknown mentioned member');
    const thread = [channelId, epoch, rootId];
    this.db
      .prepare('INSERT OR IGNORE INTO pa_group_thread_budget(channel_id,epoch,root_id) VALUES (?,?,?)')
      .run(...thread);
    if (actor.kind === 'owner') {
      const prior = this.db
        .prepare('SELECT ask_id FROM pa_group_thread_budget WHERE channel_id=? AND epoch=? AND root_id=?')
        .pluck()
        .get(...thread);
      if (typeof prior === 'string') this.core.closeExchangePrompt(message, rootId, prior);
      this.db
        .prepare(
          'UPDATE pa_group_thread_budget SET generation=generation+1,exchanges=0,ask_id=NULL WHERE channel_id=? AND epoch=? AND root_id=?',
        )
        .run(...thread);
      if (!mentions.size) this.offer(message, members);
    }
    if (!mentions.size) return;
    const budget = this.db
      .prepare('SELECT * FROM pa_group_thread_budget WHERE channel_id=? AND epoch=? AND root_id=?')
      .get(...thread) as Budget;
    if (actor.kind === 'bot') {
      const bound = this.db
        .prepare(
          'SELECT owner_generation FROM pa_group_wakes WHERE dispatch_id=? AND channel_id=? AND epoch=? AND root_id=? AND bot_id=? AND membership_generation=?',
        )
        .get(
          actor.origin.dispatchId,
          channelId,
          epoch,
          actor.origin.rootId,
          actor.id,
          actor.origin.membershipGeneration,
        ) as { owner_generation: number } | undefined;
      const current = this.db
        .prepare('SELECT generation FROM pa_group_thread_budget WHERE channel_id=? AND epoch=? AND root_id=?')
        .get(channelId, epoch, actor.origin.rootId) as { generation: number } | undefined;
      if (!bound || bound.owner_generation !== current?.generation || budget.ask_id) return;
    }
    const cap = this.groups.settings().botExchangeCap;
    for (const member of members) {
      if (!mentions.has(member.id)) continue;
      if (actor.kind === 'bot' && member.id === actor.id) continue;
      if (actor.kind === 'owner' || budget.exchanges < cap) {
        this.groups.reserve(
          {
            channelId,
            epoch,
            rootId,
            triggerId: messageId,
            botId: member.id,
            membershipGeneration: member.generation,
          },
          budget.generation,
        );
        if (actor.kind === 'bot') budget.exchanges++;
      }
      if (actor.kind === 'bot' && budget.exchanges >= cap) {
        budget.ask_id = this.core.ask(message, { kind: 'exchangeCap', rootId, fromBotId: actor.id });
        break;
      }
    }
    if (actor.kind === 'bot')
      this.db
        .prepare(
          'UPDATE pa_group_thread_budget SET exchanges=?,ask_id=? WHERE channel_id=? AND epoch=? AND root_id=?',
        )
        .run(budget.exchanges, budget.ask_id, ...thread);
  }

  private state(q: HintScope) {
    const row = this.db
      .prepare('SELECT dismissed,shown_at FROM pa_group_hint_scopes WHERE channel_id=? AND epoch=? AND scope=?')
      .get(...keys(q)) as { dismissed: number; shown_at: number | null } | undefined;
    return { dismissed: !!row?.dismissed, lastShownAt: row?.shown_at ?? null };
  }

  private offer(q: Message, members: Member[]) {
    const now = this.clock();
    if (!canShowConversationHint(this.state(q), now)) return;
    const candidates = members
      .filter(
        (m) =>
          members.length === 1 ||
          (q.rootId !== null && q.previousBotId === m.id) ||
          matchesHintName(q.plainText, m.name),
      )
      .map(({ id, generation }) => ({ id, generation }));
    if (!candidates.length) return;
    this.db
      .prepare(
        'INSERT INTO pa_group_hint_scopes(channel_id,epoch,scope,shown_at) VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET shown_at=excluded.shown_at',
      )
      .run(...keys(q), now);
    this.db
      .prepare('INSERT INTO pa_group_hints VALUES (?,?,?,?,?,?)')
      .run(...keys(q), q.messageId, now, JSON.stringify(candidates));
    this.core.changed(q, 'hints');
  }

  private candidates(row: HintRow, members: Member[]) {
    const offered: Pick<Member, 'id' | 'generation'>[] = JSON.parse(row.candidates);
    return offered
      .filter((c) => members.some((m) => m.id === c.id && m.generation === c.generation))
      .map((c) => c.id);
  }

  readHints(
    input: unknown,
    authorizedPage: (q: ReturnType<typeof groupOperationSchemas.readHints.parse>) => HintPage,
  ) {
    const q = groupOperationSchemas.readHints.parse(input);
    return this.db.transaction(() => {
      const page = authorizedPage(q);
      const viewer = page.authorizedViewer;
      if (typeof viewer === 'object') {
        this.core.assertDevice(viewer.deviceId);
        if (!viewer.readGrant || !this.groups.visible(q, viewer.deviceId))
          throw new ChannelError(404, 'Hint scope unavailable');
      }
      const members = this.core.members(q);
      const state = this.state(q);
      const lookup = this.db.prepare(
        'SELECT * FROM pa_group_hints WHERE channel_id=? AND epoch=? AND scope=? AND message_id=?',
      );
      const hints = q.messageIds.flatMap((messageId) => {
        const row = lookup.get(...keys(q), messageId) as HintRow | undefined;
        return row
          ? [
              {
                channelId: q.channelId,
                epoch: q.epoch,
                rootId: q.rootId,
                messageId,
                ...state,
                lastShownAt: row.shown_at,
                candidateBotIds: this.candidates(row, members),
              },
            ]
          : [];
      });
      try {
        return projectVisibleGroupHints(q, page, hints);
      } catch (error) {
        if (error instanceof Error && error.message === 'Hint scope unavailable')
          throw new ChannelError(404, error.message);
        throw error;
      }
    })();
  }

  dismiss(actor: Actor, input: unknown) {
    if (actor.kind !== 'owner') throw new ChannelError(404, 'Local owner required');
    const q = groupOperationSchemas.dismissHint.parse(input);
    return this.db
      .transaction(() => {
        this.core.position(q);
        const found = this.db
          .prepare('UPDATE pa_group_hint_scopes SET dismissed=1 WHERE channel_id=? AND epoch=? AND scope=?')
          .run(...keys(q));
        if (!found.changes) throw new ChannelError(404, 'Unknown hint scope');
        this.core.changed(q, 'hints');
        return { ...q, dismissed: true as const };
      })
      .immediate();
  }

  select(actor: Actor, input: unknown) {
    if (actor.kind !== 'owner') throw new ChannelError(404, 'Local owner required');
    const q = groupOperationSchemas.selectHint.parse(input);
    return this.db
      .transaction(() => {
        this.core.position(q);
        const row = this.db
          .prepare('SELECT * FROM pa_group_hints WHERE channel_id=? AND epoch=? AND scope=? AND message_id=?')
          .get(...keys(q), q.messageId) as HintRow | undefined;
        const members = this.core.members(q);
        const member = members.find((m) => m.id === q.botId);
        if (!row || !member || !this.candidates(row, members).includes(q.botId))
          throw new ChannelError(409, 'Ineligible hint');
        return groupOperationResults.selectHint.parse(
          this.groups.actionReceipt(actor, 'selectHint', q.clientKey, q, () => {
            const receipt = this.db
              .prepare(
                'SELECT dispatch_id AS dispatchId FROM pa_group_wakes WHERE channel_id=? AND epoch=? AND message_id=? AND bot_id=?',
              )
              .get(q.channelId, q.epoch, q.messageId, q.botId) as { dispatchId: string } | undefined;
            const rootId = q.rootId ?? q.messageId;
            if (!receipt && this.state(q).dismissed) throw new ChannelError(409, 'Dismissed hint');
            const budget = this.db
              .prepare(
                'SELECT generation FROM pa_group_thread_budget WHERE channel_id=? AND epoch=? AND root_id=?',
              )
              .get(q.channelId, q.epoch, rootId) as Budget;
            const wake =
              receipt ??
              this.groups.reserve(
                {
                  channelId: q.channelId,
                  epoch: q.epoch,
                  rootId,
                  triggerId: q.messageId,
                  botId: q.botId,
                  membershipGeneration: member.generation,
                },
                budget.generation,
              );
            return {
              ...this.core.position(q),
              messageId: q.messageId,
              botId: q.botId,
              dispatchId: wake.dispatchId,
            };
          }),
        );
      })
      .immediate();
  }
}
