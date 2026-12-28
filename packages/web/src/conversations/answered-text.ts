import { formatDayTime } from '@gian/shared';
import { hostTime } from '../utils/host-time.js';

const ANSWERED = /(\n\n(?:Answered|Resolved) at )(\d{4}-\d\d-\d\d[ T][\d:.]+(?:Z|[+-]\d\d:\d\d)?)(?=: |$)/;

/** The Host's words of each answer shown, to write its time again in another clock. */
const heard = new Map<string, string>();

/**
 * A Host that keeps a question once it is answered (#181) writes the answer
 * into its message, with the time as its database has it: in UTC, and it
 * doesn't say so. A page of messages, with that time in the reader's own, as
 * the clock beside each message has it.
 */
export function answeredHere<T extends { items: ReadonlyArray<{ text: string; author: { kind: string } }>; root?: { text: string; author: { kind: string } } }>(page: T): T {
  const read = <M extends { text: string; author: { kind: string } }>(message: M): M => {
    const said = heard.get(message.text) ?? message.text;
    if (message.author.kind !== 'bot' || !ANSWERED.test(said)) return message;
    const text = said.replace(ANSWERED, (_, words: string, at: string) => `${words}${formatDayTime(hostTime(at))}`);
    heard.set(text, said);
    return text === message.text ? message : { ...message, text };
  };
  return { ...page, items: page.items.map(read), ...(page.root ? { root: read(page.root) } : {}) };
}
