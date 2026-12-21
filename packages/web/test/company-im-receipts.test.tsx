import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMockCompanyImApi } from '../src/company-im/index.js';

// The pre-IM-V2 company IM view (and its receipt cases) was removed in
// v0.8.2 WS-1b; the mock adapter it ran on is still live.
afterEach(() => { vi.useRealTimers(); });

describe('M2 receipts in the mock', () => {
  it('walks the local ladder 👀 🤔 🔨 ✅ for a mentioned local Bot', async () => {
    vi.useFakeTimers();
    const api = createMockCompanyImApi({ receiptTickMs: 100 });
    const sent = await api.send('c-release', { body: '@devbot run it', mentions: ['b-devbot'] });
    const id = sent.ok ? sent.value.message.id : '';
    const phase = async () => {
      const r = await api.receipts('c-release');
      return r.ok ? r.value.find(x => x.message_id === id)?.phase : undefined;
    };
    expect(await phase()).toBe('picked_up');
    await vi.advanceTimersByTimeAsync(100); expect(await phase()).toBe('thinking');
    await vi.advanceTimersByTimeAsync(100); expect(await phase()).toBe('working');
    await vi.advanceTimersByTimeAsync(100); expect(await phase()).toBe('done');
  });

  it('gives a remote Bot the reduced ladder: Queued (#N) → 👀 → 🔨 → ✅', async () => {
    vi.useFakeTimers();
    const api = createMockCompanyImApi({ receiptTickMs: 100 });
    const sent = await api.send('c-release', { body: '@triage look', mentions: ['b-triage'] });
    const id = sent.ok ? sent.value.message.id : '';
    const seen: Array<string | null> = [];
    for (let i = 0; i < 4; i += 1) {
      const r = await api.receipts('c-release');
      const x = r.ok ? r.value.find(y => y.message_id === id) : undefined;
      seen.push(x?.dispatch ? `${x.dispatch}#${x.queue_position}` : x?.phase ?? null);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(seen).toEqual(['queued#1', 'picked_up', 'working', 'done']);
  });

  it('wakes the Bot in a DM without a mention, and retries an offline dispatch', async () => {
    const api = createMockCompanyImApi({ receiptTickMs: 0, receiptDemo: true });
    const r = await api.receipts('d-triage');
    const offline = r.ok ? r.value.find(x => x.dispatch === 'offline')! : null;
    expect(offline).toBeTruthy();
    const retried = await api.retryDispatch('d-triage', offline!.message_id, 'b-triage');
    expect(retried.ok && retried.value.find(x => x.message_id === offline!.message_id)?.dispatch).toBe('queued');
    const dm = await api.send('d-devbot', { body: 'hello' });
    const after = await api.receipts('d-devbot');
    expect(after.ok && after.value.some(x => dm.ok && x.message_id === dm.value.message.id && x.phase === 'picked_up')).toBe(true);
  });
});
