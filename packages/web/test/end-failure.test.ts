import { describe, expect, it } from 'vitest';
import { failureAtEnd } from '../src/transcript/end-failure.js';
import type { TranscriptItem } from '../src/types.js';

const user = (id: string, text: string, extra: object = {}) => ({ id, ts: Number(id.slice(1)), kind: 'user', text, ...extra }) as unknown as TranscriptItem;
const card = (id: string, text: string) => ({ id, ts: Number(id.slice(1)), kind: 'error', text }) as unknown as TranscriptItem;
const line = (id: string, kind: string) => ({ id, ts: Number(id.slice(1)), kind, text: '' }) as unknown as TranscriptItem;

describe('failureAtEnd', () => {
  it('a turn that failed: its card, its words and the message', () => {
    const found = failureAtEnd([user('m1', 'Hello'), line('m2', 'turn-start'), card('m3', 'It went wrong.'), line('m4', 'turn-end')]);
    expect(found).toMatchObject({ id: 'm3', at: 3, words: ['It went wrong.'], sends: [], text: 'Hello' });
    expect([...found!.cards]).toEqual(['m3']);
  });
  it('a message that was refused, by its send', () => {
    expect(failureAtEnd([user('m1', 'Hello', { failed: true, sendRunId: 'run-1' })])).toMatchObject({ id: 'run-1', words: [], sends: ['run-1'], text: 'Hello' });
  });
  it('several in a row: all of them, in their order, with the words of the last message', () => {
    const found = failureAtEnd([user('m1', 'One'), card('m2', 'First.'), user('m3', 'Two'), card('m4', 'Second.')]);
    expect(found).toMatchObject({ id: 'm4', words: ['First.', 'Second.'], text: 'Two' });
    expect([...found!.cards].sort()).toEqual(['m2', 'm4']);
    expect(failureAtEnd([user('m1', 'One', { failed: true, sendRunId: 'run-1' }), user('m2', 'Two', { failed: true, sendRunId: 'run-2' })]))
      .toMatchObject({ id: 'run-2', sends: ['run-1', 'run-2'], text: 'Two' });
  });
  it('nothing where an answer came since, or a message is on its way', () => {
    expect(failureAtEnd([card('m1', 'Wrong.'), user('m2', 'Again'), line('m3', 'assistant')])).toBeNull();
    expect(failureAtEnd([user('m1', 'One'), card('m2', 'Wrong.'), user('m3', 'Two', { pending: true })])).toBeNull();
    expect(failureAtEnd([user('m1', 'One'), card('m2', 'Wrong.'), user('m3', 'Two')])).toBeNull();
    expect(failureAtEnd([])).toBeNull();
  });
  it('an answer before it ends the search', () => {
    expect(failureAtEnd([card('m1', 'Old.'), line('m2', 'assistant'), user('m3', 'Two'), card('m4', 'New.')])).toMatchObject({ words: ['New.'] });
  });
});
