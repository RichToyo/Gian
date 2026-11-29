import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { MAX_RELAY_PLAINTEXT_BYTES, type RemoteTranscriptItem } from '@gian/remote-protocol';
import {
  TRANSCRIPT_PAGE_BYTES,
  fitRemoteTranscriptPage,
  foldRemoteTranscriptItems,
} from '../src/remote/projection.js';

const SESSION = '00000000-0000-4000-8000-000000000001';
const TURN_ID = '00000000-0000-4000-8000-000000000002';

let next = 0;
function id(label: string): string {
  // Stable per label so repeated copies share one id, like remoteStableUuid.
  const hex = createHash('sha256').update(label).digest('hex').slice(0, 12);
  return `00000000-0000-4000-8000-${hex}`;
}
function user(turn: number, text: string, label = `user-${turn}`): RemoteTranscriptItem {
  return { id: id(label), turn_id: TURN_ID, turn, ts: ++next, kind: 'user', text } as RemoteTranscriptItem;
}
function assistant(turn: number, text: string, delta: boolean, label = `asst-${turn}`): RemoteTranscriptItem {
  return { id: id(label), turn_id: TURN_ID, turn, ts: ++next, kind: 'assistant', text, delta } as RemoteTranscriptItem;
}
function turnEnd(turn: number): RemoteTranscriptItem {
  return { id: id(`end-${turn}`), turn_id: TURN_ID, turn, ts: ++next, kind: 'turn-end', status: 'completed' } as RemoteTranscriptItem;
}
function tool(turn: number, status: string, label = `tool-${turn}`): RemoteTranscriptItem {
  return { id: id(label), turn_id: TURN_ID, turn, ts: ++next, kind: 'tool', name: 'Read', status } as unknown as RemoteTranscriptItem;
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

test('repeated copies of one logical item fold into one, keeping the latest state and the first time', () => {
  const prompt = 'p'.repeat(10_800);
  const copies: RemoteTranscriptItem[] = [];
  for (let index = 0; index < 37; index += 1) copies.push(user(1, prompt), tool(1, 'running'), turnEnd(1));
  copies.push(tool(1, 'success'));
  const folded = foldRemoteTranscriptItems(copies);
  assert.deepEqual(folded.map(item => item.kind), ['user', 'tool', 'turn-end']);
  assert.equal((folded[1] as unknown as { status: string }).status, 'success');
  assert.equal(folded[0]!.ts, copies[0]!.ts);
});

test('assistant deltas fold like a client does, and a replayed message does not double its text', () => {
  const folded = foldRemoteTranscriptItems([
    assistant(1, 'Hello ', false), assistant(1, 'world', true),
    // The same message replayed: its non-delta head replaces, then appends again.
    assistant(1, 'Hello ', false), assistant(1, 'world', true),
  ]);
  assert.deepEqual(folded.map(item => [item.kind, (item as { text: string }).text, (item as { delta: boolean }).delta]),
    [['assistant', 'Hello world', false]]);

  // A folded text longer than one item goes out as a head plus continuations under the same id.
  const long = foldRemoteTranscriptItems([
    assistant(2, 'a'.repeat(8000), false), assistant(2, 'b'.repeat(8000), true), assistant(2, 'c'.repeat(8000), true),
  ]);
  assert.deepEqual(long.map(item => [(item as { text: string }).text.length, (item as { delta: boolean }).delta]),
    [[16_000, false], [8000, true]]);
  assert.equal(new Set(long.map(item => item.id)).size, 1);
  assert.equal(long.map(item => (item as { text: string }).text).join(''),
    'a'.repeat(8000) + 'b'.repeat(8000) + 'c'.repeat(8000));
});

/** Ten turns of long messages: far more than one relay frame. */
function history(turns: number): RemoteTranscriptItem[] {
  const items: RemoteTranscriptItem[] = [];
  for (let turn = 1; turn <= turns; turn += 1) {
    items.push(user(turn, `u${turn}`.padEnd(15_000, 'u')));
    for (let part = 0; part < 4; part += 1) items.push(assistant(turn, `a${turn}`.padEnd(15_000, 'a'), false, `asst-${turn}-${part}`));
    items.push(turnEnd(turn));
  }
  return items;
}

/** Wraps a page the way the connector sends it. */
function commandResult(page: object) {
  return { type: 'command.result', command_id: '0190a000-0000-7000-8000-000000000000', attempt_id: SESSION, ok: true, data: page };
}

test('an over-budget page keeps its newest turns and moves the cursor so the next page loses nothing', () => {
  const all = history(10);
  assert.ok(bytes(all) > 2 * TRANSCRIPT_PAGE_BYTES);
  const seen: number[] = [];
  let before: number | null = null;
  for (let pages = 0; pages < 20; pages += 1) {
    // The newest up-to-10 turns before the cursor, as listEventPage returns them.
    const turns = [...new Set(all.map(item => item.turn))].filter(turn => before === null || turn < before)
      .sort((a, b) => b - a).slice(0, 10);
    if (turns.length === 0) break;
    const page = fitRemoteTranscriptPage({
      session_id: SESSION,
      items: all.filter(item => turns.includes(item.turn)),
      has_more: turns.at(-1)! > 1,
      ...(turns.at(-1)! > 1 ? { cursor: String(turns.at(-1)) } : {}),
    });
    assert.ok(bytes(page) <= TRANSCRIPT_PAGE_BYTES, `page ${pages} is ${bytes(page)} bytes`);
    assert.ok(bytes(commandResult(page)) <= MAX_RELAY_PLAINTEXT_BYTES);
    const pageTurns = [...new Set(page.items.map(item => item.turn))];
    // Whole turns only, newest first, and every item of a kept turn.
    for (const turn of pageTurns) assert.equal(page.items.filter(item => item.turn === turn).length, 6);
    seen.push(...pageTurns);
    if (!page.has_more) break;
    assert.equal(page.cursor, String(Math.min(...pageTurns)));
    before = Number(page.cursor);
  }
  assert.deepEqual(seen.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'every turn exactly once');
});

test('a single turn larger than the budget still fits, shedding activity first and keeping its newest item', () => {
  const items: RemoteTranscriptItem[] = [user(1, 'question')];
  for (let index = 0; index < 30; index += 1) {
    items.push(tool(1, 'success', `tool-${index}`));
    items.push(assistant(1, `${index}`.padEnd(15_000, 'x'), false, `asst-1-${index}`));
  }
  items.push(turnEnd(1));
  const page = fitRemoteTranscriptPage({ session_id: SESSION, items, has_more: false });
  assert.ok(bytes(page) <= TRANSCRIPT_PAGE_BYTES);
  assert.ok(bytes(commandResult(page)) <= MAX_RELAY_PLAINTEXT_BYTES);
  assert.equal(page.items.some(item => item.kind === 'tool'), false, 'activity goes before conversation');
  assert.equal(page.items.at(-1)!.kind, 'turn-end');
  assert.equal(page.has_more, false);

  // Untouched when it already fits.
  const small = { session_id: SESSION, items: [user(2, 'hi'), turnEnd(2)], has_more: false };
  assert.equal(fitRemoteTranscriptPage(small), small);
});
