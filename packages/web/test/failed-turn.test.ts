import { describe, expect, it } from 'vitest';
import { groupIntoBlocks } from '@gian/chat-ui';
import type { EventEnvelope } from '@gian/shared';
import { lastTurn } from '../src/components/SessionStatus.js';
import { applyEnvelope } from '../src/transcript/apply.js';
import type { TranscriptItem } from '../src/types.js';

const event = (call_id: string, name: string, turn: number, ts: number, data: Record<string, unknown>) =>
  ({ type: 'event', session_id: 's', call_id, event: name, turn, ts, data }) as unknown as EventEnvelope;

/** What the Host keeps of a turn that failed: its steps and one state.error,
 *  no turn-completed. */
const failed = [
  event('u', 'user_message', 1, 1_000, { text: 'Clean up the importer' }),
  event('read', 'activity.file-read', 1, 2_000, { path: 'src/importer.ts' }),
  event('e', 'state.error', 1, 9_000, { code: 'RUNTIME_ERROR', message: 'The agent stopped answering.' }),
];
const read = (events: EventEnvelope[]) => events.reduce<TranscriptItem[]>((items, one) => applyEnvelope(items, one, 'claude'), []);

describe('a turn that failed', () => {
  it('has its steps in one line that says so, also after a restart', () => {
    const blocks = groupIntoBlocks(read(failed), false);
    const work = blocks.find(block => block.kind === 'turn-work');
    expect(work).toMatchObject({ kind: 'turn-work', turn: 1, state: 'failed', actions: 1 });
    expect(blocks.some(block => block.kind === 'file-read')).toBe(false);
    expect(blocks.some(block => block.kind === 'error')).toBe(true);
  });

  it('was stopped when the Host calls the error so, whatever its words are', () => {
    const items = read([failed[0]!, failed[1]!, event('e', 'state.error', 1, 9_000, { code: 'CANCELLED', message: 'The request was given up.' })]);
    expect(groupIntoBlocks(items, false).find(block => block.kind === 'turn-work')).toMatchObject({ state: 'stopped' });
    expect(lastTurn(items)).toMatchObject({ turn: 1, outcome: 'stopped', endedAt: 9_000 });
  });

  it('keeps the end the Host gave it when one comes too', () => {
    const items = read([...failed, event('end', 'state.turn-completed', 1, 9_100, { status: 'failed', turnId: 't1', sourceTurnId: 'p1' })]);
    expect(items.filter(item => item.kind === 'turn-end')).toHaveLength(1);
    expect(items.find(item => item.kind === 'turn-end')).toMatchObject({ outcome: 'failed', turn_id: 't1', source_turn_id: 'p1' });
  });

  // `runtime.error` comes under the same name, and nothing ends the turn there.
  it('goes on after trouble on the way, and does not fold as failed in the middle', () => {
    const steps = [event('two', 'activity.file-read', 1, 10_000, { path: 'src/two.ts' }), event('three', 'activity.file-read', 1, 11_000, { path: 'src/three.ts' })];
    for (const soFar of [failed, [...failed, steps[0]!], [...failed, ...steps]]) {
      const work = groupIntoBlocks(read(soFar), true).filter(block => block.kind === 'turn-work');
      expect(work).toHaveLength(1);
      expect(work[0]).toMatchObject({ state: 'working' });
    }
    const whole = read([...failed, ...steps, event('end', 'state.turn-completed', 1, 12_000, { status: 'completed', turnId: 't1', sourceTurnId: 'p1' })]);
    const blocks = groupIntoBlocks(whole, false);
    expect(blocks.filter(block => block.kind === 'turn-work')).toMatchObject([{ state: 'worked', actions: 3, endTs: 12_000 }]);
    expect(blocks.filter(block => block.kind === 'error')).toHaveLength(1);
    expect(lastTurn(whole)).toMatchObject({ outcome: 'worked' });
  });

  it('is not the turn before trouble that came after it', () => {
    const done = [failed[0]!, failed[1]!, event('end', 'state.turn-completed', 1, 3_000, { status: 'completed', turnId: 't1', sourceTurnId: 'p1' })];
    const items = read([...done, event('late', 'state.error', 2, 60_000, { code: 'RUNTIME_ERROR', message: 'The agent went away.' })]);
    const blocks = groupIntoBlocks(items, false);
    expect(blocks.filter(block => block.kind === 'turn-work')).toMatchObject([{ turn: 1, state: 'worked', endTs: 3_000 }]);
    expect(blocks.filter(block => block.kind === 'error')).toMatchObject([{ turn: 2 }]);
  });

  it('stays closed when a later turn runs', () => {
    const items = read([...failed, event('u2', 'user_message', 2, 20_000, { text: 'Again' }), event('r2', 'activity.file-read', 2, 21_000, { path: 'a.ts' })]);
    expect(groupIntoBlocks(items, true).filter(block => block.kind === 'turn-work')).toMatchObject([{ turn: 1, state: 'failed' }, { turn: 2, state: 'working' }]);
  });
});
