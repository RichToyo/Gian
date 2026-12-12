import { createContext, useContext, type ReactNode } from 'react';
import type { ChannelReaction, QuestionResponse } from '@gian/shared/bot-channel';
import type { BotChannelAdapter } from './channel-adapter.js';
import type { TurnActivity } from './channel-activity.js';

/** The bot a channel belongs to, as its avatar and names need it. */
export interface ChannelBot {
  id: string;
  name: string;
  icon?: string | null;
  color?: string | null;
}

export type QuestionTarget =
  | { type: 'ask'; askId: string }
  | { type: 'approval'; sessionId: string; interactionId: string };

export interface OpenThreadRequest {
  rootId: string;
  /** Scroll to and highlight this entry inside the thread. */
  focusEntryId?: string;
  /** Where keyboard focus goes back when the thread closes. */
  returnFocus?: HTMLElement | null;
  /** Show the entry without moving keyboard focus (conversation Find keeps
   *  the caret in its field). */
  keepFocus?: boolean;
}

export interface ChannelEnvironment {
  adapter: BotChannelAdapter;
  bot: ChannelBot;
  /** The authenticated viewer's actor ID from the last page. */
  viewerActorId: string;
  /** The open thread's root, if any (its card or message shows selected). */
  activeRootId: string | null;
  openThread: (request: OpenThreadRequest) => void;
  /** Answers a question at its origin. Approvals use the conversation's
   *  existing approval path; asks use the bot's ask endpoint. */
  answerAsk: BotChannelAdapter['answerAsk'];
  renderApproval?: (target: Extract<QuestionTarget, { type: 'approval' }>, response?: QuestionResponse) => ReactNode;
  /** A changed reaction set from this client, until the next read. */
  reactions: Record<string, ChannelReaction[]>;
  setReactions: (entryId: string, reactions: ChannelReaction[] | null) => void;
  /** Opens a Worker's conversation (a Worker line in a job thread). */
  openWorker?: (sessionId: string) => void;
  /** Copy text (the toolbar's Copy). */
  copy: (text: string) => void | Promise<boolean>;
  /** A read-only conversation (archived, completed, deleted Agent). */
  readOnly: boolean;
  /** The clock rows read elapsed times from (ticks while shown). */
  now: number;
  /** Each bot turn's tool and reasoning history (the flat view's fold). */
  activity: TurnActivity;
  /** Transcript message id → the text its row shows, for conversation Find
   *  (rows register while mounted; Find aligns its Host matches to them). */
  findTexts: Map<string, string>;
}

export const ChannelContext = createContext<ChannelEnvironment | null>(null);

export function useChannelEnv(): ChannelEnvironment {
  const env = useContext(ChannelContext);
  if (!env) throw new Error('Bot channel views need a ChannelContext');
  return env;
}
