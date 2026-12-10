import {
  channelDispatchAckSchema,
  channelDispatchEventSchema,
  channelRevocationSchema,
  type ChannelDecisionAnswer,
  type ChannelDecisionReceipt,
  type ChannelDispatchAck,
  type ChannelDispatchEvent,
  type ChannelMemberAdapter,
  type ChannelMemberInfo,
  type ChannelOutputSink,
  type ChannelRevocation,
  type ImIngress,
  type MemberPublishAuth,
} from '@gian/shared';

/**
 * Structural execution contract implemented by the local bot runtime.
 * Kept strictly structural so `packages/host/src/im/` stays decoupled from
 * bot runtime implementations and bot persistence tables.
 */
export interface LocalBotRuntime {
  dispatchChannelTurn(
    botId: string,
    event: ChannelDispatchEvent,
    sink: ChannelOutputSink,
    hooks: {
      onStateChange: (update: {
        state: ChannelDispatchAck['state'];
        queuePosition?: number | null;
        error?: string | null;
      }) => void;
    },
  ): Promise<ChannelDispatchAck>;
  cancelChannelTurn(botId: string, revocation: ChannelRevocation): Promise<void>;
  isBusy(botId: string): boolean;
  queuePosition(botId: string, dispatchId: string): number | null;
  answerChannelDecision?(botId: string, request: ChannelDecisionAnswer): Promise<ChannelDecisionReceipt>;
}

/**
 * Local bot member adapter (`kind: 'local_bot'`).
 *
 * Bridges the IM layer to the local bot runtime via `ChannelOutputSink` and
 * `ImIngress`. Attachments for local members stay path-forwarded (never copied).
 */
export class LocalBotMemberAdapter implements ChannelMemberAdapter {
  readonly kind = 'local_bot' as const;

  constructor(
    private readonly runtime: LocalBotRuntime,
    private readonly ingress: ImIngress,
  ) {}

  async dispatch(member: ChannelMemberInfo, rawEvent: ChannelDispatchEvent): Promise<ChannelDispatchAck> {
    const event = channelDispatchEventSchema.parse(rawEvent);
    const auth: MemberPublishAuth = {
      channelId: event.channelId,
      epoch: event.epoch,
      membershipGeneration: event.membershipGeneration,
      dispatchId: event.dispatchId,
      memberId: member.id,
      rootId: event.rootId,
    };
    const sink: ChannelOutputSink = {
      kind: 'group',
      publish: (input) => this.ingress.publishMemberMessage(auth, input),
      publishDecision: (decision) => this.ingress.publishMemberDecision(auth, decision),
    };
    const ack = channelDispatchAckSchema.parse(
      await this.runtime.dispatchChannelTurn(member.id, event, sink, {
        onStateChange: (update) => this.ingress.updateDispatchState(event.dispatchId, update),
      }),
    );
    this.ingress.updateDispatchState(event.dispatchId, {
      state: ack.state,
      queuePosition: ack.queuePosition ?? null,
      error: ack.error ?? null,
    });
    return ack;
  }

  async cancel(member: ChannelMemberInfo, rawRevocation: ChannelRevocation): Promise<void> {
    const revocation = channelRevocationSchema.parse(rawRevocation);
    await this.runtime.cancelChannelTurn(member.id, revocation);
    if (revocation.dispatchId) {
      this.ingress.updateDispatchState(revocation.dispatchId, {
        state: 'cancelled',
        queuePosition: null,
        error: null,
      });
    }
  }

  isBusy(memberId: string): boolean {
    return this.runtime.isBusy(memberId);
  }

  queuePosition(memberId: string, dispatchId: string): number | null {
    return this.runtime.queuePosition(memberId, dispatchId);
  }

  async answerDecision(
    member: ChannelMemberInfo,
    request: ChannelDecisionAnswer,
  ): Promise<ChannelDecisionReceipt> {
    if (!this.runtime.answerChannelDecision) {
      throw new Error('Local bot decision answering unavailable');
    }
    return this.runtime.answerChannelDecision(member.id, request);
  }
}
