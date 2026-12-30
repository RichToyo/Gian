import type { TranscriptItem } from '../types.js';

/** What went wrong at the end of a conversation, with nothing answered since. */
export interface EndFailure {
  /** The last of them. */
  id: string;
  at: number;
  /** The cards of turns that failed, and what they say. */
  cards: ReadonlySet<string>;
  words: readonly string[];
  /** The sends that were refused. */
  sends: readonly string[];
  /** The words of the last message. */
  text: string;
}

const BETWEEN: ReadonlySet<TranscriptItem['kind']> = new Set(['turn-start', 'turn-end', 'status']);

export function failureAtEnd(items: readonly TranscriptItem[]): EndFailure | null {
  const cards = new Set<string>();
  const words: string[] = [];
  const sends: string[] = [];
  let last: { id: string; at: number } | null = null;
  let text: string | undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === 'error') {
      cards.add(item.id);
      words.unshift(item.text);
      last ??= { id: item.id, at: item.ts };
    } else if (item.kind === 'user' && item.failed) {
      if (item.sendRunId) sends.unshift(item.sendRunId);
      last ??= { id: item.sendRunId ?? item.id, at: item.ts };
      text ??= item.text;
    } else if (item.kind === 'user') {
      // One that is on its way, or waits for its answer: nothing has failed.
      if (!last || item.pending) break;
      text ??= item.text;
    } else if (!BETWEEN.has(item.kind)) break;
  }
  return last && { ...last, cards, words, sends, text: text ?? '' };
}
