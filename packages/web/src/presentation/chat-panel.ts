import type { Context } from 'react';
import {
  ChatPanelOpenContext as ChatUiChatPanelOpenContext,
  type ChatUiPanelRequest,
} from '@gian/chat-ui';

/**
 * Panel-2 requests. The chat-ui kinds (agent / transcript-detail /
 * event-feed) come from `@gian/chat-ui`; the web app widens the union with
 * its own plan / sidechat kinds. The CONTEXT OBJECT is shared
 * with chat-ui (single identity) so components from either side see the same
 * provider — only the type is widened here.
 */
export type ChatPanelRequest =
  | ChatUiPanelRequest
  | { kind: 'plan'; id: string }
  /** The chat's Summary, pinned beside the chat (Workers, plan, changes). */
  | { kind: 'summary' }
  /** A bot's Activity (by task), pinned beside its conversation. */
  | { kind: 'activity' }
  | {
      /** A Side Chat of the conversation (gian.proxy/2.0 proposal §10.5),
       *  opened as its own tab opposite the conversation. */
      kind: 'sidechat';
      /** The Side Chat (a client-minted id while it is being created). */
      id: string;
    };

export type ChatPanelTarget = ChatPanelRequest & { sessionId: string };

/** Opens detail that belongs to the chat, rather than to a workbench rail. */
export const ChatPanelOpenContext = ChatUiChatPanelOpenContext as unknown as Context<
  ((request: ChatPanelRequest) => void) | null
>;
