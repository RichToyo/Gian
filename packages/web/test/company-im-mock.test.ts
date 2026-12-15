import { describe, expect, it } from 'vitest';
import {
  ACCESS_ENDED_TITLE, CONNECTION_LABEL, IM_UNAVAILABLE_MESSAGE, checkServerAddress, connectionView, createMockCompanyImApi,
  failureMessage,
} from '../src/company-im/index.js';

const enroll = { server_url: 'https://im.acme.example', enrollment_code: 'K7Q2-9XPL', device_label: 'Studio MacBook Pro' };

describe('company IM mock: status and enrollment', () => {
  it('starts in the requested state', async () => {
    expect(await createMockCompanyImApi({ scenario: 'disabled' }).status()).toEqual({ ok: true, value: { state: 'disabled' } });
    expect(await createMockCompanyImApi({ scenario: 'unenrolled' }).status()).toEqual({ ok: true, value: { state: 'unenrolled' } });
    const revoked = await createMockCompanyImApi({ scenario: 'auth_failed' }).status();
    expect(revoked.ok && connectionView(revoked.value)).toBe('access-ended');
    expect(CONNECTION_LABEL.auth_failed).toBe(ACCESS_ENDED_TITLE);
  });

  it('enrolls, and maps the code failures to the Host codes', async () => {
    const api = createMockCompanyImApi({ scenario: 'unenrolled' });
    expect(await api.enroll({ ...enroll, enrollment_code: 'EXPIRED-1' })).toEqual({ ok: false, error: { code: 'ENROLLMENT_CODE_EXPIRED', status: 410 } });
    expect(await api.enroll({ ...enroll, enrollment_code: 'USED-1' })).toEqual({ ok: false, error: { code: 'ENROLLMENT_CODE_CONSUMED', status: 409 } });
    expect(await api.enroll({ ...enroll, enrollment_code: 'BAD-1' })).toEqual({ ok: false, error: { code: 'ENROLLMENT_CODE_INVALID', status: 400 } });
    const down = await api.enroll({ ...enroll, server_url: 'https://unreachable.example' });
    expect(!down.ok && failureMessage(down.error)).toBe(IM_UNAVAILABLE_MESSAGE);
    expect(await api.enroll({ ...enroll, server_url: 'http://im.acme.example' })).toEqual({ ok: false, error: { code: 'INVALID_ARGUMENT', status: 400 } });
    const done = await api.enroll(enroll);
    expect(done.ok && done.value.member.handle).toBe('alex');
    expect(await api.enroll(enroll)).toEqual({ ok: false, error: { code: 'ALREADY_ENROLLED', status: 409 } });
  });

  it('refuses a second enroll while one is in flight', async () => {
    const api = createMockCompanyImApi({ scenario: 'unenrolled', enrollMs: 20 });
    const first = api.enroll(enroll);
    expect(await api.enroll(enroll)).toEqual({ ok: false, error: { code: 'ENROLLMENT_IN_PROGRESS', status: 409 } });
    expect((await first).ok).toBe(true);
  });

  it('reads fail with IM_NOT_ENROLLED / IM_DISABLED / IM_UNAVAILABLE by state', async () => {
    expect(await createMockCompanyImApi({ scenario: 'unenrolled' }).members()).toEqual({ ok: false, error: { code: 'IM_NOT_ENROLLED', status: 409 } });
    expect(await createMockCompanyImApi({ scenario: 'disabled' }).conversations()).toEqual({ ok: false, error: { code: 'IM_DISABLED', status: 503 } });
    expect(await createMockCompanyImApi({ scenario: 'auth_failed' }).conversations()).toEqual({ ok: false, error: { code: 'IM_UNAVAILABLE', status: 503 } });
    expect((await createMockCompanyImApi({ scenario: 'disconnected' }).conversations()).ok).toBe(true);
  });
});

describe('company IM mock: bot lifecycle', () => {
  it('publishes, reconciles and removes, as S5 lists them', async () => {
    const api = createMockCompanyImApi({ bots: { 'dev-bot': 'active', ops: 'unpublished', notes: 'ambiguous', old: 'pending_offboard' } });
    const published = await api.publishBots(['ops']);
    expect(published.ok && published.value.bots.find(b => b.local_bot_id === 'ops')?.sync_state).toBe('active');
    const reconciled = await api.reconcileBots(['notes', 'old']);
    expect(reconciled.ok && reconciled.value.bots).toEqual([
      { local_bot_id: 'dev-bot', sync_state: 'active' }, { local_bot_id: 'ops', sync_state: 'active' },
      { local_bot_id: 'notes', sync_state: 'active' },
    ]);
    expect(await api.publishBots(['nope'])).toEqual({ ok: false, error: { code: 'INVALID_ARGUMENT', status: 400 } });
    expect(await api.disconnect()).toEqual({ ok: true, value: { state: 'disconnected' } });
    const status = await api.status();
    expect(status.ok && connectionView(status.value)).toBe('disconnected');
    expect(await api.unenroll()).toEqual({ ok: true, value: { state: 'unenrolled' } });
    expect(await api.bots()).toEqual({ ok: false, error: { code: 'IM_NOT_ENROLLED', status: 409 } });
  });

  it('can force a failure for any operation', async () => {
    const api = createMockCompanyImApi({ failures: { reconcileBots: 'IM_UNAVAILABLE', unenroll: 'IM_RECONCILIATION_REQUIRED' } });
    expect(await api.reconcileBots(['dev-bot'])).toEqual({ ok: false, error: { code: 'IM_UNAVAILABLE', status: 503 } });
    expect(await api.unenroll()).toEqual({ ok: false, error: { code: 'IM_RECONCILIATION_REQUIRED', status: 409 } });
  });
});

describe('company IM mock: rooms and paging', () => {
  it('lists only conversations you are in, newest activity first', async () => {
    const result = await createMockCompanyImApi().conversations();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const ids = result.value.conversations.map(c => c.conversation.id);
    expect(ids).not.toContain('c-infra');
    expect(ids[0]).toBe('d-priya');
    expect(result.value.total).toBe(ids.length);
    const page = await createMockCompanyImApi().conversations({ limit: 3 });
    expect(page.ok && [page.value.conversations.length, page.value.has_more]).toEqual([3, true]);
    expect(await createMockCompanyImApi().conversation('c-infra')).toEqual({ ok: false, error: { code: 'IM_NOT_FOUND', status: 404 } });
  });

  it('pages messages oldest-first with before_id / after_id and validates the page', async () => {
    const api = createMockCompanyImApi();
    const latest = await api.messages('c-release', { limit: 3 });
    expect(latest.ok && latest.value.messages.map(m => m.id)).toEqual(['r5', 'r6', 'r7']);
    expect(latest.ok && latest.value.has_more).toBe(true);
    const older = await api.messages('c-release', { before_id: 'r5', limit: 3 });
    expect(older.ok && older.value.messages.map(m => m.id)).toEqual(['r2', 'r3', 'r4']);
    const oldest = await api.messages('c-release', { before_id: 'r2', limit: 3 });
    expect(oldest.ok && [oldest.value.messages.map(m => m.id), oldest.value.has_more]).toEqual([['r1'], false]);
    const newer = await api.messages('c-release', { after_id: 'r5', limit: 1 });
    expect(newer.ok && [newer.value.messages.map(m => m.id), newer.value.has_more]).toEqual([['r6'], true]);
    const all = await api.messages('c-release');
    expect(all.ok && all.value.messages.every(m => m.root_id === null)).toBe(true);
    for (const page of [{ before_id: 'r5', after_id: 'r2' }, { limit: 0 }, { limit: 101 }]) {
      expect(await api.messages('c-release', page)).toEqual({ ok: false, error: { code: 'INVALID_ARGUMENT', status: 400 } });
    }
  });

  it('reads a thread and marks read', async () => {
    const api = createMockCompanyImApi();
    const thread = await api.thread('c-release', 'r3');
    expect(thread.ok && thread.value.messages.map(m => m.id)).toEqual(['r3a', 'r3b', 'r3c']);
    expect(thread.ok && thread.value.root_id).toBe('r3');
    expect(await api.thread('c-release', 'r3a')).toEqual({ ok: false, error: { code: 'IM_NOT_FOUND', status: 404 } });
    const read = await api.markRead('c-release', 'r7');
    expect(read.ok && read.value.read_cursor.last_read_message_id).toBe('r7');
  });

  it('carries an offboarded user and a read-only member in the directory', async () => {
    const result = await createMockCompanyImApi().members();
    const members = result.ok ? result.value.members : [];
    expect(members.find(m => m.handle === 'sam')?.status).toBe('offboarded');
    expect(members.find(m => m.handle === 'lena')?.access).toBe('read_only');
    expect(members.filter(m => m.kind === 'bot' && !m.is_local).map(m => m.host_label)).toEqual(["Priya's Mac mini", "Marco's MacBook Air"]);
  });
});

describe('company IM mock: stubbed operations', () => {
  it('sends, edits, reacts and notifies subscribers', async () => {
    const api = createMockCompanyImApi({ sendDelivery: 'pending' });
    let pushes = 0;
    const stop = api.subscribe!(() => { pushes += 1; });
    const sent = await api.send('c-release', { body: 'Signed off ✅', mentions: ['m-priya'] });
    expect(sent.ok && sent.value.delivery).toBe('pending');
    if (!sent.ok) return;
    const edited = await api.edit('c-release', sent.value.message.id, 'Signed off.');
    expect(edited.ok && [edited.value.body, Boolean(edited.value.edited_at)]).toEqual(['Signed off.', true]);
    expect(await api.edit('c-release', 'r1', 'not mine')).toEqual({ ok: false, error: { code: 'INVALID_ARGUMENT', status: 400 } });
    const reacted = await api.react('c-release', 'r7', '🎉', false);
    expect(reacted.ok && reacted.value).toEqual([{ emoji: '🎉', member_ids: ['m-priya'] }]);
    stop();
    expect(pushes).toBe(3);
  });

  it('searches mentions with room members first and no offboarded users', async () => {
    const result = await createMockCompanyImApi().searchMentions('', 'c-release');
    const hits = result.ok ? result.value : [];
    expect(hits[0]!.conversation_member).toBe(true);
    expect(hits.some(h => h.member.handle === 'sam')).toBe(false);
    const review = await createMockCompanyImApi().searchMentions('@rev');
    expect(review.ok && review.value.map(h => h.member.handle)).toEqual(['review']);
  });

  it('builds Home from mentions and replies to your threads', async () => {
    const api = createMockCompanyImApi();
    const home = await api.home();
    expect(home.ok && home.value.map(i => [i.kind, i.message.id])).toEqual([
      ['mention', 'r6'], ['mention', 'g3b'], ['thread_reply', 'g3a'], ['thread_reply', 'r3c'], ['thread_reply', 'r3b'], ['thread_reply', 'r3a'],
    ]);
    const done = await api.setHomeDone('home-r6', true);
    expect(done.ok && done.value.find(i => i.id === 'home-r6')?.done).toBe(true);
  });
});

describe('server address check (R6-D4)', () => {
  it.each([
    ['https://im.acme.example', true, undefined],
    ['https://im.acme.example/', true, undefined],
    ['http://localhost:8787', true, undefined],
    ['http://127.0.0.1:8787', true, undefined],
    ['http://[::1]:8787', true, undefined],
    ['http://im.acme.example', false, 'http'],
    ['https://im.acme.example/chat', false, 'origin-only'],
    ['https://im.acme.example?x=1', false, 'origin-only'],
    ['https://user:pw@im.acme.example', false, 'origin-only'],
    ['im.acme.example', false, 'invalid'],
    ['', false, 'empty'],
  ])('%s → %s', (value, valid, reason) => {
    const result = checkServerAddress(value);
    expect(result.ok).toBe(valid);
    if (!result.ok) expect(result.reason).toBe(reason);
  });
  it('says "Enter the server address only." for a path or query', () => {
    const result = checkServerAddress('https://im.acme.example/x');
    expect(!result.ok && result.message).toBe('Enter the server address only.');
  });
});
