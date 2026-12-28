import { describe, expect, it } from 'vitest';
import type { EventEnvelope } from '@gian/shared';
import { applyEnvelope } from '../src/transcript/apply.js';

/** As the Go Host files an agent's question (host-go, session/event_store.go):
 *  by its own name, without a `display`. */
const question = (event: string): EventEnvelope => ({
  type: 'event', session_id: 's', call_id: 'ask-1', turn: 2, ts: 5, event,
  data: {
    approvalId: 'ask-1', category: 'question', risk: 'low', title: 'Which draft should I keep?', description: 'Both read well.',
    scopeOptions: ['once'], nativeOptions: [{ optionId: 'a', label: 'The first one', kind: 'a' }],
    actions: [{ id: 'a', label: 'The first one', style: 'primary' }, { id: 'b', label: 'The second one' }],
  },
} as unknown as EventEnvelope);

describe("an agent's question", () => {
  it.each(['interaction.question', 'interaction.approval'])('is in the transcript when it comes as %s', event => {
    const items = applyEnvelope([], question(event), 'claude');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'approval', approvalId: 'ask-1', status: 'pending', title: 'Which draft should I keep?' });
    expect(items[0]!.kind === 'approval' && items[0]!.actions?.map(action => action.label)).toEqual(['The first one', 'The second one']);
  });
});
