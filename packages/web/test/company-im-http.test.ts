import { describe, expect, it, vi } from 'vitest';
import {
  ACCESS_ENDED_TITLE, IM_UNAVAILABLE_MESSAGE, UNSUPPORTED_OPERATIONS, connectionView, createHttpCompanyImApi,
  failureMessage, type CompanyImApi,
} from '../src/company-im/index.js';

function stubFetch(handler: (url: string, init: RequestInit) => { status?: number; body?: unknown } | Error) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const answer = handler(url, init);
    if (answer instanceof Error) throw answer;
    return new Response(answer.body === undefined ? 'not json' : JSON.stringify(answer.body), {
      status: answer.status ?? 200, headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const ENROLLED = {
  state: 'enrolled', server_url: 'https://im.acme.example', connectionState: 'connected', device_id: 'd1',
  device_label: 'Studio', member: { id: 'm1', handle: 'alex', display_name: 'Alex' },
};

describe('company IM HTTP adapter: route mapping', () => {
  const routes: Array<[string, (api: CompanyImApi) => Promise<unknown>, string, string, unknown, unknown]> = [
    ['status', api => api.status(), 'GET', '/api/im/status', undefined, { state: 'unenrolled' }],
    ['enroll', api => api.enroll({ server_url: 'https://im.acme.example', enrollment_code: 'ABC', device_label: 'Studio' }),
      'POST', '/api/im/enroll', { server_url: 'https://im.acme.example', enrollment_code: 'ABC', device_label: 'Studio' }, ENROLLED],
    ['bots', api => api.bots(), 'GET', '/api/im/bots', undefined, { bots: [] }],
    ['publish', api => api.publishBots(['dev-bot', 'ops']), 'POST', '/api/im/bots/publish',
      { local_bot_ids: ['dev-bot', 'ops'], confirmed: true }, { bots: [] }],
    ['reconcile', api => api.reconcileBots(['dev-bot']), 'POST', '/api/im/bots/reconcile', { local_bot_ids: ['dev-bot'] }, { bots: [] }],
    ['setBotDmSync', api => api.setBotDmSync('dev-bot', true), 'POST', '/api/im/bots/dev-bot/dm-sync',
      { enabled: true }, { local_bot_id: 'dev-bot', enabled: true, conversation_id: 'dm-1' }],
    ['backfillConversation', api => api.backfillConversation('dm-1'), 'POST', '/api/im/conversations/dm-1/backfill',
      {}, { imported: 2, existing: 1, skipped: 0, unsupported: false, total: 3 }],
    ['disconnect', api => api.disconnect(), 'POST', '/api/im/disconnect', {}, { state: 'disconnected' }],
    ['reconnect', api => api.reconnect(), 'POST', '/api/im/reconnect', {},
      { state: 'enrolled', connectionState: 'connecting', server_url: 'https://im.acme.test', device_id: 'd1', device_label: 'Mac', member: { id: 'm1', handle: 'ada', display_name: 'Ada' } }],
    ['unenroll', api => api.unenroll(), 'POST', '/api/im/unenroll', { confirmed: true }, { state: 'unenrolled' }],
    ['members', api => api.members(), 'GET', '/api/im/members', undefined, { members: [] }],
    ['conversations', api => api.conversations(), 'GET', '/api/im/conversations?limit=50', undefined,
      { conversations: [], total: 0, has_more: false, capabilities: {} }],
    ['conversation', api => api.conversation('c-1'), 'GET', '/api/im/conversations/c-1', undefined, { conversation: {} }],
    ['messages', api => api.messages('c-1', { before_id: 'm-9', limit: 20 }), 'GET',
      '/api/im/conversations/c-1/messages?before_id=m-9&limit=20', undefined, { messages: [], has_more: false }],
    ['thread', api => api.thread('c-1', 'm-1', { after_id: 'm-2' }), 'GET',
      '/api/im/conversations/c-1/threads/m-1?after_id=m-2&limit=50', undefined, { messages: [], has_more: false, root_id: 'm-1' }],
    ['markRead', api => api.markRead('c-1', 'm-3'), 'POST', '/api/im/conversations/c-1/read', { last_read_message_id: 'm-3' },
      { read_cursor: {} }],
  ];
  for (const [name, invoke, method, path, body, answer] of routes) {
    it(`${name} → ${method} ${path}`, async () => {
      const { fetch, calls } = stubFetch(() => ({ body: answer }));
      const result = await invoke(createHttpCompanyImApi({ fetch }));
      expect(result).toEqual({ ok: true, value: answer });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(path);
      expect(calls[0]!.init.method).toBe(method);
      expect(calls[0]!.init.cache).toBe('no-store');
      if (method === 'POST') {
        expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
        expect((calls[0]!.init.headers as Record<string, string>)['content-type']).toBe('application/json');
      } else {
        expect(calls[0]!.init.body).toBeUndefined();
      }
    });
  }

  it('reads and toggles reactions through the Host routes', async () => {
    const { fetch, calls } = stubFetch(() => ({ body: { reactions: [{ emoji: '🎉', member_ids: ['m1'] }] } }));
    const api = createHttpCompanyImApi({ fetch });
    expect(await api.reactions('c-1', 'm-1')).toEqual({ ok: true, value: [{ emoji: '🎉', member_ids: ['m1'] }] });
    expect(await api.react('c-1', 'm-1', '🎉', false)).toEqual({ ok: true, value: [{ emoji: '🎉', member_ids: ['m1'] }] });
    expect(calls.map(call => [call.init.method, call.url])).toEqual([
      ['GET', '/api/im/conversations/c-1/messages/m-1/reactions'],
      ['POST', '/api/im/conversations/c-1/messages/m-1/reactions'],
    ]);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ emoji: '🎉', on: false });
    expect(api.supports('reactions')).toBe(true);
    expect(api.supports('react')).toBe(true);
  });

  it('answers UNSUPPORTED for every operation without a Host route, with no request', async () => {
    const { fetch, calls } = stubFetch(() => ({ body: {} }));
    const api = createHttpCompanyImApi({ fetch }) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const op of UNSUPPORTED_OPERATIONS) {
      const result = await api[op]!('c-1', 'm-1', 'x', true);
      expect(result).toEqual({ ok: false, error: { code: 'UNSUPPORTED', operation: op } });
    }
    expect(calls).toHaveLength(0);
    expect(failureMessage({ code: 'UNSUPPORTED' })).toMatch(/Not available yet/);
    const http = createHttpCompanyImApi({ fetch });
    expect(UNSUPPORTED_OPERATIONS.every(op => !http.supports(op))).toBe(true);
    expect(http.supports('messages')).toBe(true);
  });

  it('encodes ids and rejects ids outside the Host pattern before any request', async () => {
    const { fetch, calls } = stubFetch(() => ({ body: { conversation: {} } }));
    const api = createHttpCompanyImApi({ fetch });
    expect(await api.conversation('../status')).toEqual({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(await api.publishBots([])).toEqual({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(await api.publishBots(['a', 'a'])).toEqual({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(calls).toHaveLength(0);
  });
});

describe('company IM HTTP adapter: paging', () => {
  it('sends the default limit of 50', async () => {
    const { fetch, calls } = stubFetch(() => ({ body: { messages: [], has_more: false } }));
    await createHttpCompanyImApi({ fetch }).messages('c-1');
    expect(calls[0]!.url).toBe('/api/im/conversations/c-1/messages?limit=50');
  });
  it.each([
    [{ before_id: 'a', after_id: 'b' }],
    [{ limit: 0 }], [{ limit: 101 }], [{ limit: 2.5 }], [{ before_id: 'bad id' }],
  ])('rejects %j without a request', async page => {
    const { fetch, calls } = stubFetch(() => ({ body: { messages: [], has_more: false } }));
    const api = createHttpCompanyImApi({ fetch });
    expect(await api.messages('c-1', page)).toEqual({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(await api.conversations(page)).toEqual({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(await api.thread('c-1', 'r-1', page)).toEqual({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(calls).toHaveLength(0);
  });
  it('accepts the 1 and 100 bounds', async () => {
    const { fetch, calls } = stubFetch(() => ({ body: { messages: [], has_more: false } }));
    const api = createHttpCompanyImApi({ fetch });
    expect((await api.messages('c-1', { limit: 1 })).ok).toBe(true);
    expect((await api.messages('c-1', { limit: 100 })).ok).toBe(true);
    expect(calls.map(c => c.url)).toEqual([
      '/api/im/conversations/c-1/messages?limit=1', '/api/im/conversations/c-1/messages?limit=100',
    ]);
  });
});

describe('company IM HTTP adapter: error mapping', () => {
  it('keeps a Host error code and its status', async () => {
    const { fetch } = stubFetch(() => ({ status: 410, body: { code: 'ENROLLMENT_CODE_EXPIRED' } }));
    const result = await createHttpCompanyImApi({ fetch }).enroll({ server_url: 'https://x.example', enrollment_code: 'c', device_label: 'd' });
    expect(result).toEqual({ ok: false, error: { code: 'ENROLLMENT_CODE_EXPIRED', status: 410 } });
    expect(failureMessage((result as { error: never }).error)).toMatch(/expired/);
  });

  it('maps IM_UNAVAILABLE, a network failure, an unknown code and an unreadable answer to one message (R6-D3)', async () => {
    const answers = [
      () => ({ status: 503, body: { code: 'IM_UNAVAILABLE' } }),
      () => new TypeError('Failed to fetch'),
      () => ({ status: 500, body: { code: 'SOMETHING_NEW' } }),
      () => ({ status: 502 }),
      () => ({ status: 200 }),
      () => ({ status: 200, body: { unexpected: true } }),
    ];
    const messages = new Set<string>();
    for (const answer of answers) {
      const { fetch } = stubFetch(answer);
      const result = await createHttpCompanyImApi({ fetch }).status();
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('IM_UNAVAILABLE');
        messages.add(failureMessage(result.error));
      }
    }
    expect([...messages]).toEqual([IM_UNAVAILABLE_MESSAGE]);
  });

  it('renders auth_failed as one "Access ended" state (R6-D9)', async () => {
    const { fetch } = stubFetch(() => ({ body: { ...ENROLLED, connectionState: 'auth_failed' } }));
    const result = await createHttpCompanyImApi({ fetch }).status();
    expect(result.ok && connectionView(result.value)).toBe('access-ended');
    expect(ACCESS_ENDED_TITLE).toBe('Access ended');
    expect(connectionView({ state: 'disabled' })).toBe('disabled');
    expect(connectionView({ ...ENROLLED, connectionState: 'reconnecting' } as never)).toBe('connecting');
  });

  it('rethrows an abort instead of reporting the server as unavailable', async () => {
    const controller = new AbortController();
    controller.abort();
    const { fetch } = stubFetch(() => Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await expect(createHttpCompanyImApi({ fetch }).status(controller.signal)).rejects.toThrow();
  });
});
