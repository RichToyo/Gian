/**
 * From the blocks of a transcript to its rows: who wrote each, which of them
 * goes on from the one above, and where a day begins. Pure, and the only place
 * that decides it; the components draw what stands here.
 */
import type { RowAuthor } from './authors.js';
import { transcriptItemIdentity } from './identity.js';
import type { RenderableItem, TranscriptExtra } from './transcript.js';

/** Messages of one author, so close to each other, are one group (as in IM). */
export const GROUP_MS = 5 * 60_000;

export interface TranscriptRow {
  key: string;
  /** What it shows: a block of the transcript, or something the app adds. */
  block: RenderableItem | null;
  extra: TranscriptExtra | null;
  /** Null: nobody's, a line between the messages. */
  author: RowAuthor | null;
  at: number | null;
  /** The same author, soon after, with nothing between. */
  continued: boolean;
  /** The first row of a day has its time here. */
  day: number | null;
  /** The first the reader has not seen: "New" stands over it. */
  isNew: boolean;
}

/** The steps of a finished turn stand under its answer. While the turn runs
 *  they stand last already, so nothing moves when it ends. What still waits
 *  for an answer comes after them. */
export function stepsUnderAnswer(blocks: readonly RenderableItem[]): RenderableItem[] {
  const out: RenderableItem[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.kind === 'turn-work' && block.state !== 'working') {
      let next = i + 1;
      while (blocks[next]?.kind === 'approval' && blocks[next]!.turn === block.turn) next += 1;
      const answer = blocks[next];
      if (answer?.kind === 'assistant' && answer.turn === block.turn) {
        out.push(answer, block, ...blocks.slice(i + 1, next));
        i = next;
        continue;
      }
    }
    out.push(block);
  }
  return out;
}

/** The marks of a turn's start and end are not rows. */
const silent = (block: RenderableItem) => block.kind === 'turn-start' || block.kind === 'turn-end';
const authorOf = (block: RenderableItem): RowAuthor | null =>
  (block.kind === 'user' ? 'user' : block.kind === 'status' ? null : 'agent');
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

export function transcriptRows(blocks: readonly RenderableItem[], extras: readonly TranscriptExtra[] = [], headed: (block: RenderableItem) => boolean = () => false,
  /** The turn whose answer the reader has not seen, and all after it. */
  newTurn: number | null = null): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  let newPlaced = newTurn === null;
  let day: number | null = null;
  const push = (row: Omit<TranscriptRow, 'continued' | 'day' | 'isNew'>, turn: number | null, message: boolean, alone: boolean) => {
    const last = rows[rows.length - 1];
    const newDay = row.at !== null && row.at > 0 && (day === null || !sameDay(day, row.at));
    if (newDay) day = row.at;
    // Steps, requests and errors are part of the turn they stand in, however
    // long it took to come to them.
    const partOf = !message && turn !== null && turn === lastTurn;
    const isNew = !newPlaced && turn === newTurn && row.author !== 'user';
    if (isNew) newPlaced = true;
    const soon = row.at !== null && last?.at != null && row.at - last.at <= GROUP_MS;
    rows.push({
      ...row,
      day: newDay ? row.at : null,
      isNew,
      continued: !newDay && !isNew && !alone && row.author !== null && last?.author === row.author && (partOf || soon),
    });
    lastTurn = turn;
  };
  let lastTurn: number | null = null;
  // An extra stands after the last block that is not younger than it.
  const waiting = [...extras].sort((a, b) => a.afterTs - b.afterTs);
  const extrasBefore = (limit: number) => {
    while (waiting.length > 0 && waiting[0]!.afterTs < limit) {
      const extra = waiting.shift()!;
      push({ key: `x_${extra.id}`, block: null, extra, author: extra.author ?? null, at: extra.afterTs > 0 ? extra.afterTs : null }, null, true, false);
    }
  };
  const shown = stepsUnderAnswer(blocks);
  if (shown.length > 0) extrasBefore(0);
  shown.forEach((block, i) => {
    if (!silent(block)) {
      const message = block.kind === 'user' || block.kind === 'assistant';
      push({
        // The steps keep their row from the first one to the end of the turn.
        key: block.kind === 'turn-work' ? `work:${block.turn}` : transcriptItemIdentity(block),
        block, extra: null, author: authorOf(block), at: block.ts,
      }, block.turn, message, headed(block));
    }
    extrasBefore(shown[i + 1]?.ts ?? Infinity);
  });
  extrasBefore(Infinity);
  return rows;
}
