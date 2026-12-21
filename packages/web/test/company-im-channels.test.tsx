import { describe, expect, it } from 'vitest';
import { createMockCompanyImApi } from '../src/company-im/index.js';

// The pre-IM-V2 company IM view (and its channel / directory / send-state
// cases) was removed in v0.8.2 WS-1b; the mock adapter is still live.
describe('company IM channels in the mock (M3)', () => {
  it('mock: a thread reply can also post to the channel', async () => {
    const api = createMockCompanyImApi();
    await api.send('c-release', { body: 'pinned', root_id: 'r3', also_send_to_channel: true });
    const thread = await api.thread('c-release', 'r3');
    const top = await api.messages('c-release');
    expect(thread.ok && thread.value.messages.at(-1)?.body).toBe('pinned');
    expect(top.ok && top.value.messages.at(-1)?.body).toBe('pinned');
    expect(await api.browseChannels()).toEqual({ ok: true, value: [expect.objectContaining({ id: 'c-infra' })] });
  });
});
