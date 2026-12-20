import { backupHealth, bytes, confirmName, confirmsById, hostState, inviteState, isZombie, needsAttention, storageUsage } from '../src/admin/model';
import { buildFixtures } from '../src/admin/mock/fixtures';
import { errorMessage, logsQuery, normalizeBots, normalizeConversations, normalizeStatus } from '../src/admin/api';
import { ApiError, envelopeDetail } from '../src/api/http';
import type { Backup } from '../src/admin/types';

describe('admin model', () => {
  const now = Date.parse('2026-12-19T10:42:00Z');
  const data = buildFixtures(now);

  it('derives stale Hosts and zombie bots from the same data everywhere', () => {
    expect(data.devices.filter(device => !device.revoked_at).map(device => hostState(device, now))).toEqual(['online', 'online', 'offline', 'online', 'stale']);
    expect(data.bots.filter(bot => isZombie(bot, data.devices, now)).map(bot => bot.member.handle)).toEqual(['legacy']);
    expect(data.devices.filter(device => !device.revoked_at).reduce((sum, device) => sum + device.bot_count, 0)).toBe(data.bots.length);
  });

  it('keeps storage numbers consistent across sections', () => {
    // Gian-IM storage categories partition total_bytes: kept + reclaimable = total.
    const all = data.storage.categories.reduce((sum, category) => sum + category.bytes, 0);
    const inConversations = data.conversations.reduce((sum, conv) => sum + conv.attachment_bytes, 0);
    const orphaned = data.storage.categories.find(category => category.id === 'orphaned')!.bytes;
    expect(all).toBe(data.storage.total_bytes);
    expect(inConversations + orphaned).toBe(data.storage.total_bytes);
  });

  it('counts every storage category, reclaimable ones too, in the total and the bar', () => {
    const usage = storageUsage(data.storage);
    expect(usage.bytes).toBe(data.storage.total_bytes);
    expect(usage.files).toBe(data.storage.categories.reduce((sum, category) => sum + category.file_count, 0));
    expect(usage.files).toBe(10_583);
    expect(usage.kept.map(category => category.id)).toEqual(['images', 'archives', 'logs', 'pdfs', 'other']);
    expect(usage.reclaimable.map(category => category.id)).toEqual(['orphaned', 'archived_conversations', 'test_conversations', 'older_than_180_days']);
    expect(storageUsage({ categories: [{ id: 'x', label: 'X', bytes: undefined as never, file_count: undefined as never, reclaimable: true }] })).toMatchObject({ bytes: 0, files: 0 });
  });

  it('builds a severity-ordered Needs attention queue', () => {
    const items = needsAttention({ ...data, apns: { ...data.apns, configured: false }, backups: data.backups, now, ownerId: data.session.member.id });
    // bk_1217 is an "empty" (0-byte) backup: shown in Storage, never flagged as a failure.
    expect(items.map(item => item.id)).toEqual(['stale:dev_01HOLDMBP0', 'zombie:mem_bot_leg', 'offline:dev_01HHOMEMAC', 'pending:mem_bot_rel', 'apns', 'storage', 'test:conv_test']);
    expect(items.find(item => item.id === 'storage')?.title).toBe('758 MB of attachments reclaimable');
  });

  it('treats active and legacy unused invites as usable until they expire', () => {
    const later = new Date(now + 3_600_000).toISOString();
    const earlier = new Date(now - 1000).toISOString();
    expect(inviteState({ status: 'active', expires_at: later }, now)).toBe('active');
    expect(inviteState({ status: 'unused', expires_at: later }, now)).toBe('active');
    expect(inviteState({ status: 'active', expires_at: earlier }, now)).toBe('expired');
    expect(inviteState({ status: 'used', expires_at: later }, now)).toBe('used');
    expect(inviteState({ status: 'revoked', expires_at: later }, now)).toBe('revoked');
    expect(inviteState({ status: 'expired', expires_at: later }, now)).toBe('expired');
    expect(inviteState({ status: 'something-new' as never, expires_at: later }, now)).toBe('expired');
    expect(data.invites.filter(invite => inviteState(invite, now) === 'active').map(invite => invite.id)).toEqual(['enr_01JA']);
  });

  it('reads backup statuses the way Gian-IM sends them', () => {
    const as = (status: string) => backupHealth({ status } as Backup);
    expect([as('completed'), as('ok'), as('empty'), as('running'), as('failed'), as('queued')]).toEqual(['ok', 'ok', 'empty', 'running', 'failed', 'unknown']);
    expect(data.backups.backups.map(backup => backup.status)).toEqual(['completed', 'completed', 'empty', 'completed']);
  });

  it('flags only failed backups in Needs attention', () => {
    const backup = (id: string, status: string): Backup => ({ id, filename: `${id}.sql.gz`, size_bytes: 0, created_at: new Date(now - 3_600_000).toISOString(), status, trigger: 'scheduled' });
    const ids = (backups: Backup[]) => needsAttention({ backups: { ...data.backups, backups }, now }).map(item => item.id);
    expect(ids([backup('a', 'completed'), backup('b', 'empty'), backup('c', 'ok'), backup('d', 'running')])).toEqual([]);
    expect(ids([backup('a', 'completed'), backup('b', 'failed')])).toEqual(['backup:b']);
  });

  it('asks for the conversation id as confirm_name when there is no name', () => {
    const dm = data.conversations.find(conv => conv.id === 'conv_dm_dev')!;
    const channel = data.conversations.find(conv => conv.id === 'conv_test')!;
    expect(dm.name).toBeNull();
    expect(confirmName(dm)).toBe('conv_dm_dev');
    expect(confirmsById(dm)).toBe(true);
    expect(confirmName({ ...dm, name: '' })).toBe('conv_dm_dev');
    expect(confirmName({ ...channel, name: '' })).toBe('conv_test');
    expect(confirmName(channel)).toBe('test-sandbox');
    expect(confirmsById(channel)).toBe(false);
  });

  it('never sends a log level other than warn or error', () => {
    expect(logsQuery('')).toBe('limit=50');
    expect(logsQuery('error')).toBe('level=error&limit=50');
    expect(logsQuery('warn', 20)).toBe('level=warn&limit=20');
    expect(logsQuery('info')).toBe('limit=50');
    expect(logsQuery('debug')).toBe('limit=50');
  });

  it('keeps the server detail on write 404s and on 403s, and stays calm on missing reads', () => {
    expect(errorMessage(new ApiError(404, 'NOT_FOUND', 0, 'The requested resource was not found.', 'GET'))).toBe('Not available on this server yet.');
    expect(errorMessage(new ApiError(404, 'NOT_FOUND'))).toBe('Not available on this server yet.');
    expect(errorMessage(new ApiError(404, 'NOT_FOUND', 0, 'bot not found', 'PATCH'))).toBe('bot not found (NOT_FOUND)');
    expect(errorMessage(new ApiError(404, 'NOT_FOUND', 0, 'invite not found', 'POST'))).toBe('invite not found (NOT_FOUND)');
    expect(errorMessage(new ApiError(404, 'NOT_FOUND', 0, undefined, 'DELETE'))).toBe('Not available on this server yet.');
    expect(errorMessage(new ApiError(501, 'NOT_IMPLEMENTED', 0, 'Not implemented.', 'POST'))).toBe('Not available on this server yet.');
    expect(errorMessage(new ApiError(403, 'FORBIDDEN', 0, 'TOTP re-verification failed.', 'DELETE'))).toBe('TOTP re-verification failed. (FORBIDDEN)');
    expect(errorMessage(new ApiError(403, 'FORBIDDEN', 0, undefined, 'POST'))).toBe('You don’t have permission to do this.');
  });

  it('reads error.detail first and error.message second from the envelope', () => {
    expect(envelopeDetail({ error: { code: 'NOT_FOUND', message: 'The requested resource was not found.', detail: 'bot not found' } })).toBe('bot not found');
    expect(envelopeDetail({ error: { code: 'NOT_FOUND', message: ' bot not found ' } })).toBe('bot not found');
    expect(envelopeDetail({ error: { code: 'NOT_FOUND', message: '', detail: '  ' } })).toBeUndefined();
    expect(envelopeDetail(undefined)).toBeUndefined();
  });

  it('formats bytes calmly', () => {
    expect([bytes(96_000_000), bytes(18_000_000), bytes(3_870_000_000), bytes(1_140_000_000), bytes(512), bytes(undefined)]).toEqual(['96 MB', '18 MB', '3.87 GB', '1.14 GB', '512 B', '—']);
  });

  it('never crashes on missing optional fields', () => {
    expect(normalizeStatus(undefined).ws_connections).toEqual({});
    expect(normalizeBots({ bots: [{ member: undefined } as never] })).toEqual([]);
    expect(normalizeConversations({ channels: [{ id: 'c1', kind: 'channel', name: 'general', members: [] } as never] })[0]).toMatchObject({ id: 'c1', is_test: false, member_count: 0, archived_at: null });
    expect(needsAttention({})).toEqual([]);
  });
});
