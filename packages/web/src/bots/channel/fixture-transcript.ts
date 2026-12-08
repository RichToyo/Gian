/**
 * The Release captain conversation behind the channel fixtures: which rows
 * project which transcript message, and the tool and reasoning history of
 * those turns. Used by the fixture adapter (harness and tests) only.
 */
import type { TranscriptSource } from '@gian/shared/bot-channel';
import { channelScene } from '@gian/shared/bot-channel-fixtures';
import type { TranscriptItem } from '../../types.js';

const at = (id: string) => {
  const row = channelScene.items.find(item => item.id === id);
  return row ? row.createdAt : Date.UTC(2026, 11, 8, 9);
};

/** Fixture row id → the transcript message it shows. */
export const FIXTURE_SOURCES: Record<string, TranscriptSource> = {
  morning: { turnId: 'turn-morning', turn: 2, messageId: '2:assistant:morning' },
  request: { turnId: 'turn-request', turn: 3, messageId: '3:user:request' },
  'reply-7': { turnId: 'turn-platform', turn: 4, messageId: '4:assistant:reply-7' },
  'reply-10': { turnId: 'turn-compare', turn: 6, messageId: '6:assistant:reply-10' },
};

function turn(number: number, turnId: string, end: number, steps: TranscriptItem[], message: TranscriptItem): TranscriptItem[] {
  return [...steps, message,
    { kind: 'turn-end', id: `end-${number}`, text: '', ts: end, turn: number, outcome: 'worked', turn_id: turnId } as TranscriptItem];
}

const morning = at('morning');
const platform = Date.UTC(2026, 11, 8, 9) + 7 * 60_000;
const compare = Date.UTC(2026, 11, 8, 9) + 10 * 60_000;

/** The bot conversation's items, by turn number. */
export const FIXTURE_TURNS: Record<number, TranscriptItem[]> = {
  2: turn(2, 'turn-morning', morning, [
    { kind: 'reasoning', id: 'think-2', variant: 'full', ts: morning - 78_000, turn: 2,
      text: 'Checkout ran overnight on four browsers. Two results need the owner: the Safari header shift and the release window.' },
    { kind: 'command', id: 'smoke-2', command: 'pnpm test:checkout --browsers=all', status: 'success', exitCode: 0,
      stdout: '4 passed (chromium, firefox, webkit, edge)', ts: morning - 60_000, turn: 2 },
    { kind: 'file-read', id: 'read-2', path: 'docs/release/2.4.1.md', ts: morning - 30_000, turn: 2 } as TranscriptItem,
  ], { kind: 'assistant', id: 'morning', text: 'Checkout is green. Two items need a decision before 2.4.1.', exec: 'codex', ts: morning - 2_000, turn: 2 } as TranscriptItem),
  3: [
    { kind: 'user', id: 'request', text: 'Please double-check checkout on Safari.', exec: 'codex', ts: at('request'), turn: 3 } as TranscriptItem,
    { kind: 'turn-end', id: 'end-3', text: '', ts: at('request') + 1_000, turn: 3, outcome: 'worked', turn_id: 'turn-request' } as TranscriptItem,
  ],
  4: turn(4, 'turn-platform', platform, [
    { kind: 'reasoning', id: 'think-4', variant: 'full', ts: platform - 24_000, turn: 4,
      text: 'Only the Safari job is still open; the other three finished overnight.' },
    { kind: 'tool', id: 'jobs-4', name: 'pa.jobs', summary: 'List open jobs', status: 'success', output: '1 open: Validate checkout (Safari)', ts: platform - 12_000, turn: 4 },
  ], { kind: 'assistant', id: 'reply-7', text: 'Safari on macOS.', exec: 'codex', ts: platform - 1_000, turn: 4 } as TranscriptItem),
  6: turn(6, 'turn-compare', compare, [
    { kind: 'command', id: 'diff-6', command: 'pnpm snapshot:compare safari', status: 'success', exitCode: 0,
      stdout: 'header: 2px vertical shift', ts: compare - 40_000, turn: 6 },
  ], { kind: 'assistant', id: 'reply-10', text: 'Here is the Safari comparison.', exec: 'codex', ts: compare - 1_000, turn: 6 } as TranscriptItem),
};
