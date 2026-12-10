import {
  memberDecisionInputSchema,
  memberMessageInputSchema,
  memberPublishAuthSchema,
  type ChannelDispatchState,
  type ChannelPublishReceipt,
  type ImIngress,
  type MemberDecisionInput,
  type MemberMessageInput,
  type MemberPublishAuth,
} from '@gian/shared';
import { ChannelError } from '../pa/channel-reader.js';
import type { GroupManagement } from '../pa/groups/adapter.js';
import type { GroupPublication } from '../pa/groups/publication.js';

/**
 * Authoritative inbound sink for all channel member writes (local AND remote bots).
 * Enforces membership generation fencing, mention fan-out, and exchange caps in one place.
 */
export class ImIngressImpl implements ImIngress {
  constructor(
    private readonly management: GroupManagement,
    private readonly publication: GroupPublication,
    private readonly onPostCommit?: () => void,
  ) {}

  publishMemberMessage(rawAuth: MemberPublishAuth, rawInput: MemberMessageInput): ChannelPublishReceipt {
    const auth = memberPublishAuthSchema.parse(rawAuth);
    const input = memberMessageInputSchema.parse(rawInput);
    const origin = this.verifyAuth(auth);
    const method = input.action === 'post' ? 'pa.channel.post' : 'pa.channel.reply';
    const payload =
      method === 'pa.channel.post'
        ? {
            channel_id: auth.channelId,
            text: input.text,
            ...(input.mentionedMemberIds.length ? { mentioned_bot_ids: input.mentionedMemberIds } : {}),
          }
        : {
            text: input.text,
            also_send: input.alsoSend,
            ...(input.mentionedMemberIds.length ? { mentioned_bot_ids: input.mentionedMemberIds } : {}),
          };
    const receipt = this.publication.botWrite(
      { kind: 'bot', id: auth.memberId, origin },
      method,
      input.clientKey,
      payload,
    );
    this.onPostCommit?.();
    return receipt;
  }

  publishMemberDecision(rawAuth: MemberPublishAuth, rawDecision: MemberDecisionInput): void {
    const auth = memberPublishAuthSchema.parse(rawAuth);
    const decision = memberDecisionInputSchema.parse(rawDecision);
    const origin = this.verifyAuth(auth);

    // Append a channel thread entry carrying the decision prompt, then record the
    // pending occurrence in `pa_group_decisions` (accepts both local and remote member IDs).
    const receipt = this.publication.botWrite(
      { kind: 'bot', id: auth.memberId, origin },
      'pa.channel.reply',
      `decision:${decision.occurrenceId}`,
      {
        text: decision.workerTitle ? `${decision.workerTitle}: ${decision.question}` : decision.question,
        also_send: false,
      },
    );

    const response = {
      choices: decision.options.map((opt) => ({
        kind: 'ask' as const,
        optionId: opt.id,
        label: opt.label,
      })),
      inputs: decision.inputs,
    };
    const backing = {
      type: 'ask' as const,
      askId: decision.occurrenceId,
    };

    this.management.db
      .transaction(() => {
        this.management.db
          .prepare(
            `INSERT INTO pa_group_decisions(
              occurrence_id, channel_id, epoch, root_id, entry_id, dispatch_id,
              member_id, assignment_id, worker_name, state, response_json, backing_json, created_at
            ) VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?,?)
            ON CONFLICT(occurrence_id) DO NOTHING`,
          )
          .run(
            decision.occurrenceId,
            receipt.channelId,
            receipt.epoch,
            receipt.rootId,
            receipt.entryId,
            auth.dispatchId,
            auth.memberId,
            null,
            decision.workerTitle ?? null,
            JSON.stringify(response),
            JSON.stringify(backing),
            Date.now(),
          );
        this.management.core.changed({ channelId: receipt.channelId, epoch: receipt.epoch }, 'attention');
      })
      .immediate();
    this.onPostCommit?.();
  }

  updateDispatchState(
    dispatchId: string,
    update: { state: ChannelDispatchState; queuePosition?: number | null; error?: string | null },
  ): void {
    this.management.updateWakeState(dispatchId, update);
  }

  private verifyAuth(auth: MemberPublishAuth) {
    const origin = this.management.authorizedOrigin(auth.dispatchId);
    if (
      origin.channelId !== auth.channelId ||
      origin.epoch !== auth.epoch ||
      origin.botId !== auth.memberId ||
      origin.membershipGeneration !== auth.membershipGeneration
    ) {
      throw new ChannelError(404, 'Membership generation expired or mismatched');
    }
    return origin;
  }
}
