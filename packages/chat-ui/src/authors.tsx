/**
 * Who writes in a conversation with an agent: the app gives both sides a name,
 * and every message has it (Remote Web). An app whose page is a `dialogue`
 * says so (Gian Web, styles/chat-column.css): what the agent was told in a
 * bubble at the right, its answers at the left, and nobody's name but for a
 * screen reader.
 */
import { createContext, useContext, type ReactNode } from 'react';
import { useChatUiT } from './i18n.js';
import { MessageRow, type MessageRowProps } from './message-row.js';

export type RowAuthor = 'user' | 'agent';

export interface TranscriptAuthor {
  name: string;
  /** Over its words all the same: they are not whose one would think. */
  shown?: ReactNode;
}

export interface TranscriptAuthors extends Record<RowAuthor, TranscriptAuthor> {
  /** The side of the page says who writes. The app has the styles for it. */
  dialogue?: boolean;
}

export const TranscriptAuthorsContext = createContext<TranscriptAuthors | null>(null);

/** The rows of this list can do something: the bar comes to the row the pointer
 *  or the keyboard is in (row-acts.tsx), so a row can be reached by Tab. */
export const RowActsContext = createContext(false);

/** A row of one of the two sides. `rowId`: what the bar over it looks it up by. */
export function AuthorRow({ author, rowId, via, ...row }: Omit<MessageRowProps, 'face' | 'name' | 'spoken' | 'bare'> & { author: RowAuthor; rowId?: string }) {
  const acts = useContext(RowActsContext);
  const t = useChatUiT();
  const authors = useContext(TranscriptAuthorsContext);
  const who = authors?.[author];
  const name = who?.name ?? t(author === 'user' ? 'channel.you' : 'transcript.agent');
  return <MessageRow {...row} data-author={author} data-row-id={rowId} data-shown={who?.shown ? 'true' : undefined} tabIndex={acts && rowId ? 0 : undefined}
                     bare={authors?.dialogue === true} face={null} name={<b>{name}</b>} spoken={name} via={who?.shown ? <>{who.shown}{via}</> : via} />;
}
