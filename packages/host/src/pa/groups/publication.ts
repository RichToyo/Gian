import { ChannelError } from '../channel-reader.js';
import {
  botNewPostInputSchema,
  botReplyInputSchema,
  conversationOwnerSendSchema,
  conversationReceiptSchema,
} from '@gian/shared';
import type { Actor, GroupManagement, Scope } from './adapter.js';
import { requireMember } from './adapter.js';
import type { GroupInteractions } from './interactions.js';
import type { GroupFollowedThreads } from './followed.js';

type OwnerSend = ReturnType<typeof conversationOwnerSendSchema.parse>;
export type GroupPublicInput = Scope & {
  actor: Pick<Actor, 'kind' | 'id'>;
  rootId: string | null;
  alsoSend: boolean;
  text: string;
  mentionedBotIds: string[];
  items?: OwnerSend['items'];
  contextItems?: OwnerSend['contextItems'];
  context_items?: OwnerSend['context_items'];
  composer_document?: OwnerSend['composer_document'];
};

// The canonical writer checks root/epoch and attachment grants and appends exactly one
// public entry. alsoSend includes that entry in both views. It returns its projected
// plain text and predecessor from the same transaction; neither is caller-selectable.
type Append = (input: GroupPublicInput) => {
  entryId: string;
  plainText: string;
  previousBotId: string | null;
  rootAuthor: 'owner' | 'bot';
  mentionsOwner: boolean;
};

export class GroupPublication {
  constructor(
    private readonly groups: GroupManagement,
    private readonly interactions: GroupInteractions,
    private readonly append: Append,
    private readonly followed?: GroupFollowedThreads,
  ) {}

  ownerSend(actor: Actor, input: unknown) {
    if (actor.kind !== 'owner') throw new ChannelError(404, 'Local owner required');
    const q = conversationOwnerSendSchema.parse(input);
    return this.publish('ownerSend', q.clientKey, q, {
      channelId: q.channelId,
      epoch: q.epoch,
      actor,
      text: q.text,
      mentionedBotIds: q.mentionedBotIds,
      items: q.items,
      contextItems: q.contextItems,
      context_items: q.context_items,
      composer_document: q.composer_document,
      rootId: q.action === 'post' ? null : q.rootId,
      alsoSend: q.action === 'reply' && q.alsoSend,
    });
  }

  botWrite(actor: Actor, method: 'pa.channel.reply' | 'pa.channel.post', clientKey: string, input: unknown) {
    if (actor.kind !== 'bot') throw new ChannelError(404, 'Active bot required');
    const q = method === 'pa.channel.post' ? botNewPostInputSchema.parse(input) : botReplyInputSchema.parse(input);
    const origin = actor.origin;
    if ('channel_id' in q && q.channel_id !== origin.channelId)
      throw new ChannelError(404, 'Posting requires a turn scoped to the destination');
    if ('root_id' in q && q.root_id !== undefined)
      throw new ChannelError(400, 'Group replies cannot override the dispatch thread');
    return this.publish(
      method,
      clientKey,
      { dispatchId: origin.dispatchId, input: q },
      {
        channelId: origin.channelId,
        epoch: origin.epoch,
        actor,
        text: q.text,
        mentionedBotIds: q.mentioned_bot_ids ?? [],
        rootId: method === 'pa.channel.reply' ? origin.rootId : null,
        alsoSend: 'also_send' in q && q.also_send,
      },
    );
  }

  private publish(method: string, key: string, request: unknown, q: GroupPublicInput & { actor: Actor }) {
    return this.groups.db
      .transaction(() => {
        this.groups.core.position(q);
        if (q.actor.kind === 'bot') {
          if (q.actor.id !== q.actor.origin.botId) throw new ChannelError(404, 'Wrong dispatch author');
          this.groups.core.assertActiveDispatch(q.actor.origin);
          requireMember(this.groups.core, q, q.actor.id, q.actor.origin.membershipGeneration);
        }
        return conversationReceiptSchema.parse(
          this.groups.actionReceipt(q.actor, method, key, request, () => {
            const appended = this.append({ ...q, actor: { kind: q.actor.kind, id: q.actor.id } });
            const { channelId, epoch } = q;
            const rootId = q.rootId ?? appended.entryId;
            this.interactions.appended(q.actor, {
              channelId,
              epoch,
              rootId: q.rootId,
              messageId: appended.entryId,
              mentionedBotIds: q.mentionedBotIds,
              plainText: appended.plainText,
              previousBotId: appended.previousBotId,
            });
            this.groups.core.changed(q, 'messages');
            this.followed?.message(
              { channelId, epoch, rootId },
              {
                id: appended.entryId,
                author: q.actor.kind,
                rootAuthor: appended.rootAuthor,
                mentionsOwner: appended.mentionsOwner,
              },
            );
            return { ...this.groups.core.position(q), entryId: appended.entryId, rootId };
          }),
        );
      })
      .immediate();
  }
}
