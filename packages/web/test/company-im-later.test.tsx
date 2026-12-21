import { describe, expect, it } from 'vitest';
import { createMockCompanyImApi } from '../src/company-im/index.js';

// The pre-IM-V2 company IM view (and its Later / Drafts / Forward cases) was
// removed in v0.8.2 WS-1b; the mock adapter it ran on is still live.
describe('M4 in the mock', () => {
  it('saves for later, marks done and removes', async () => {
    const api = createMockCompanyImApi();
    const saved = await api.setLater('c-release', 'r7', true);
    expect(saved.ok && saved.value[0]?.message.id).toBe('r7');
    const done = await api.setLaterDone('later-r7', true);
    expect(done.ok && done.value.find(i => i.id === 'later-r7')?.done).toBe(true);
    const removed = await api.setLater('c-release', 'r7', false);
    expect(removed.ok && removed.value.some(i => i.message.id === 'r7')).toBe(false);
  });

  it('keeps one draft per composer; an empty body discards it', async () => {
    const api = createMockCompanyImApi({ empty: false });
    await api.saveDraft('d-priya', null, 'see you at');
    await api.saveDraft('d-priya', null, 'see you at 3');
    let drafts = await api.drafts();
    expect(drafts.ok && drafts.value.filter(d => d.conversation_id === 'd-priya').map(d => d.body)).toEqual(['see you at 3']);
    await api.saveDraft('d-priya', null, '');
    drafts = await api.drafts();
    expect(drafts.ok && drafts.value.some(d => d.conversation_id === 'd-priya')).toBe(false);
  });

  it('forwards up to 50 messages as one merged card with a note', async () => {
    const api = createMockCompanyImApi();
    const sent = await api.forward({ source_conversation_id: 'c-release', message_ids: ['r1', 'r4'], destination_conversation_id: 'd-priya', note: 'FYI' });
    expect(sent.ok && sent.value.message.forward?.messages.map(m => m.sender_member_id)).toEqual(['m-priya', 'b-triage']);
    expect(sent.ok && sent.value.message.body).toBe('FYI');
    const tooMany = await api.forward({ source_conversation_id: 'c-release', message_ids: Array.from({ length: 51 }, (_, i) => `x${i}`), destination_conversation_id: 'd-priya' });
    expect(tooMany.ok).toBe(false);
  });
});
