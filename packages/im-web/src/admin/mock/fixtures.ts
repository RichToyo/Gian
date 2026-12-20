// Fictional sample data for tests and screenshots, taken from the design
// package (docs/design/v0.8.x/admin-console/option-a/data.js): company
// "Lantern Works", Owner @toyo, RFC 5737 addresses, *.example domains.
// Numbers agree across sections: 5 Hosts with 4+3+2+0+1 = 10 bots, 3 online;
// conversation attachments (3.445 GB) + orphaned files (425 MB) = 3.87 GB.
import type { SessionResponse } from '../../api/contract';
import type {
  AdminBot, AdminConversation, AdminDevice, ApnsConfig, AuditEvent, BackupsResponse, Invite, LogEntry, ServerStatus, Settings,
  StorageResponse, WebSession,
} from '../types';

const S = 1000, MIN = 60 * S, H = 60 * MIN, D = 24 * H;
const MB = 1_000_000;

export interface Fixtures {
  session: SessionResponse;
  status: ServerStatus;
  logs: LogEntry[];
  apns: ApnsConfig;
  devices: AdminDevice[];
  invites: Invite[];
  bots: AdminBot[];
  conversations: AdminConversation[];
  storage: StorageResponse;
  backups: BackupsResponse;
  sessions: WebSession[];
  settings: Settings;
  audit: AuditEvent[];
}

export function buildFixtures(now = Date.now()): Fixtures {
  const at = (ms: number) => new Date(now - ms).toISOString();
  const ahead = (ms: number) => new Date(now + ms).toISOString();
  const today3am = new Date(now); today3am.setHours(3, 0, 0, 0);
  if (today3am.getTime() > now) today3am.setDate(today3am.getDate() - 1);
  const night = (daysAgo: number) => new Date(today3am.getTime() - daysAgo * D).toISOString();
  const owner = { id: 'mem_01J8OWNER', kind: 'human' as const, handle: 'toyo', display_name: 'Toyo', avatar_url: null, role: 'owner' as const, status: 'active' as const };

  const devices: AdminDevice[] = [
    { id: 'dev_01HWORKMAC', member_id: owner.id, label: 'Work Mac', platform: 'macos', enrolled_at: '2026-09-02T09:00:00Z', last_active_at: at(12 * S), bot_count: 4, revoked_at: null, online: true },
    { id: 'dev_01HMACMINI', member_id: owner.id, label: 'Mac mini', platform: 'macos', enrolled_at: '2026-09-02T09:30:00Z', last_active_at: at(8 * S), bot_count: 3, revoked_at: null, online: true },
    { id: 'dev_01HHOMEMAC', member_id: owner.id, label: 'Home Mac', platform: 'macos', enrolled_at: '2026-10-11T18:00:00Z', last_active_at: at(3 * D + 2 * H), bot_count: 2, revoked_at: null, online: false },
    { id: 'dev_01HIPHONE1', member_id: owner.id, label: 'Toyo’s iPhone', platform: 'ios', enrolled_at: '2026-11-28T08:00:00Z', last_active_at: at(41 * S), bot_count: 0, revoked_at: null, online: true },
    { id: 'dev_01HOLDMBP0', member_id: owner.id, label: 'Old MacBook', platform: 'macos', enrolled_at: '2026-06-30T12:00:00Z', last_active_at: at(47 * D + 3 * H), bot_count: 1, revoked_at: null, online: false },
    { id: 'dev_01HTESTVM0', member_id: owner.id, label: 'Test VM', platform: 'macos', enrolled_at: '2026-10-01T12:00:00Z', last_active_at: '2026-11-03T10:00:00Z', bot_count: 0, revoked_at: '2026-11-03T10:05:00Z', online: false },
  ];
  const host = (id: string) => devices.find(device => device.id === id)!;
  const bot = (id: string, name: string, handle: string, hostId: string, lastMs: number, dm: 'public' | 'private', convs: number, ext = false, pending = false): AdminBot => {
    const h = host(hostId);
    return {
      member: { id, kind: 'bot', handle, display_name: name, avatar_url: null, status: 'active', host_device_id: hostId, host_label: h.label },
      owner_member_id: owner.id, host_device_id: hostId, host_label: h.label, presence: h.online ? 'online' : 'offline',
      last_active_at: at(lastMs), external_channels_allowed: ext, external_channels_pending: pending, dm_visibility: dm, conversation_count: convs,
    };
  };
  const bots: AdminBot[] = [
    bot('mem_bot_dev', 'Dev Bot', 'dev', 'dev_01HWORKMAC', 2 * S, 'public', 14, true),
    bot('mem_bot_rev', 'Review', 'review', 'dev_01HWORKMAC', 3 * S, 'private', 6),
    bot('mem_bot_doc', 'Docs Writer', 'docs', 'dev_01HWORKMAC', 4 * MIN, 'private', 3),
    bot('mem_bot_rel', 'Release', 'release-bot', 'dev_01HWORKMAC', 1 * MIN, 'public', 4, true, true),
    bot('mem_bot_ops', 'Ops', 'ops', 'dev_01HMACMINI', 2 * S, 'public', 9, true),
    bot('mem_bot_sct', 'Scout', 'scout', 'dev_01HMACMINI', 12 * MIN, 'private', 2),
    bot('mem_bot_trn', 'Translator', 'translate', 'dev_01HMACMINI', 30 * MIN, 'private', 5),
    bot('mem_bot_arc', 'Archivist', 'archivist', 'dev_01HHOMEMAC', 3 * D + 2 * H, 'private', 1),
    bot('mem_bot_ngt', 'Night Shift', 'night', 'dev_01HHOMEMAC', 3 * D + 2 * H, 'public', 2, true),
    bot('mem_bot_leg', 'Legacy Bot', 'legacy', 'dev_01HOLDMBP0', 47 * D + 3 * H, 'private', 1),
  ];
  const everyone = [{ id: owner.id, display_name: owner.display_name, handle: owner.handle, kind: owner.kind }, ...bots.map(item => ({ id: item.member.id, display_name: item.member.display_name, handle: item.member.handle, kind: item.member.kind }))];
  const dmWith = (botId: string) => [everyone[0]!, everyone.find(member => member.id === botId)!];
  const channel = (id: string, name: string, topic: string | null, members: number, messages: number, lastMs: number, discoverable: boolean, attachmentMb: number, extra: Partial<AdminConversation> = {}): AdminConversation => ({
    id, kind: 'channel', name, topic, discoverable, is_test: false, archived_at: null, member_count: members, message_count: messages,
    last_activity_at: at(lastMs), attachment_bytes: attachmentMb * MB, members: everyone.slice(0, members), ...extra,
  });
  const dm = (id: string, botId: string, messages: number, lastMs: number, attachmentMb: number): AdminConversation => ({
    id, kind: 'dm', name: null, topic: null, discoverable: false, is_test: false, archived_at: null, member_count: 2, message_count: messages,
    last_activity_at: at(lastMs), attachment_bytes: attachmentMb * MB, members: dmWith(botId),
  });
  const conversations: AdminConversation[] = [
    channel('conv_general', 'general', 'Company-wide', 11, 4812, 3 * MIN, true, 612),
    channel('conv_release', 'release', '0.9 release train', 5, 2290, 12 * MIN, true, 408),
    channel('conv_design', 'design-review', 'Mockups and feedback', 4, 1034, 1 * H, true, 1140),
    channel('conv_ops', 'ops-alerts', 'Host and server alerts', 3, 8711, 6 * MIN, false, 96),
    channel('conv_test', 'test-sandbox', 'Scratch space', 6, 377, 9 * D, true, 254, { is_test: true }),
    channel('conv_load', 'tmp-load-test-1206', null, 10, 12000, 13 * D, false, 18, { is_test: true, archived_at: at(12 * D) }),
    dm('conv_dm_dev', 'mem_bot_dev', 3902, 3 * S, 820),
    dm('conv_dm_ops', 'mem_bot_ops', 1210, 6 * MIN, 64),
    dm('conv_dm_rev', 'mem_bot_rev', 640, 2 * H, 31),
    dm('conv_dm_leg', 'mem_bot_leg', 88, 47 * D + 3 * H, 2),
  ];
  const storage: StorageResponse = {
    // Categories partition total_bytes (kept + reclaimable = total), like Gian-IM.
    total_bytes: 3870 * MB, attachment_root: './data/attachments',
    categories: [
      { id: 'images', label: 'Images', bytes: 1760 * MB, file_count: 4380, reclaimable: false },
      { id: 'archives', label: 'Archives & builds', bytes: 560 * MB, file_count: 250, reclaimable: false },
      { id: 'logs', label: 'Logs & text', bytes: 470 * MB, file_count: 1900, reclaimable: false },
      { id: 'pdfs', label: 'PDFs', bytes: 240 * MB, file_count: 700, reclaimable: false },
      { id: 'other', label: 'Other', bytes: 82 * MB, file_count: 300, reclaimable: false },
      { id: 'orphaned', label: 'Orphaned files (no message)', bytes: 425 * MB, file_count: 311, reclaimable: true },
      { id: 'archived_conversations', label: 'In archived conversations', bytes: 18 * MB, file_count: 40, reclaimable: true },
      { id: 'test_conversations', label: 'In test conversations', bytes: 254 * MB, file_count: 1800, reclaimable: true },
      { id: 'older_than_180_days', label: 'Older than 180 days', bytes: 61 * MB, file_count: 902, reclaimable: true },
    ],
  };
  const backups: BackupsResponse = {
    schedule: 'Daily at 03:00', retention_days: 14, backup_dir: '/var/backups/gian-im',
    backups: [
      { id: 'bk_1219', filename: 'gian-im-1219-0300.sql.gz', size_bytes: 412 * MB, created_at: night(0), status: 'completed', trigger: 'scheduled' },
      { id: 'bk_1218', filename: 'gian-im-1218-0300.sql.gz', size_bytes: 409 * MB, created_at: night(1), status: 'completed', trigger: 'scheduled' },
      { id: 'bk_1217', filename: 'gian-im-1217-0300.sql.gz', size_bytes: 0, created_at: night(2), status: 'empty', trigger: 'scheduled' },
      { id: 'bk_1216', filename: 'gian-im-1216-0300.sql.gz', size_bytes: 401 * MB, created_at: night(3), status: 'completed', trigger: 'scheduled' },
    ],
  };
  const logs: LogEntry[] = [
    { timestamp: at(2 * MIN + 48 * S), level: 'error', source: 'ws', message: 'device dev_01H…Q2 closed: 4401 session revoked' },
    { timestamp: at(20 * MIN + 12 * S), level: 'warn', source: 'push', message: 'APNs 410 Unregistered for token …a91c, token removed' },
    { timestamp: at(43 * MIN + 57 * S), level: 'error', source: 'attachments', message: 'upload rejected: 31.4 MB exceeds max_attachment_bytes (20 MB)', detail: 'Repeated 3 times' },
    { timestamp: at(1 * H + 29 * MIN), level: 'warn', source: 'enroll', message: 'RATE_LIMITED: 10 enroll attempts in 15 min from 198.51.100.24' },
    { timestamp: at(1 * H + 54 * MIN), level: 'error', source: 'mysql', message: 'deadlock retried on im_messages insert (ok after 1 retry)' },
    { timestamp: at(3 * H + 12 * MIN), level: 'warn', source: 'auth', message: 'INVALID_CREDENTIALS for company "Lantern Works" (2 today)' },
    { timestamp: at(7 * H + 41 * MIN), level: 'warn', source: 'backup', message: 'nightly backup took 38 s (slower than 30 s)' },
    { timestamp: at(8 * H + 27 * MIN), level: 'error', source: 'ws', message: 'write timeout to dev_01H…7M (Home Mac), connection dropped', detail: 'Repeated 4 times' },
    { timestamp: at(9 * H + 2 * MIN), level: 'warn', source: 'ws', message: 'heartbeat missed for dev_01H…7M (Home Mac), 2 of 3' },
    { timestamp: at(10 * H + 40 * MIN), level: 'warn', source: 'push', message: 'APNs 429 TooManyRequests, retried after 2 s' },
  ];
  return {
    session: {
      session_id: 'ws_1', company: { id: 'co_lantern', name: 'Lantern Works', logo_url: null }, member: owner, role: 'owner',
      expires_at: ahead(9 * H + 30 * MIN), absolute_expires_at: ahead(9 * H + 30 * MIN), server_time: at(0), csrf_token: 'mock-csrf',
      capabilities: [], must_rebind_totp: false, latest_seq: 0,
    },
    status: {
      status: 'ok', version: '0.9.2', commit: 'd0c5f61', uptime_seconds: 18 * 86400 + 6 * 3600, started_at: at((18 * 86400 + 6 * 3600) * S),
      ws_connections: { total: 4, hosts: 2, ios: 1, web: 1 }, db: { status: 'ok', ping_ms: 2, size_bytes: 1210 * MB },
      limits: { ws_heartbeat_seconds: 25, enroll_rate_limit_max: 10, enroll_rate_limit_window_seconds: 900, admin_login_max_attempts: 5, admin_login_window_seconds: 900 },
    },
    logs,
    apns: { configured: true, team_id: '7QX2K9LM4D', key_id: 'K3V8Q2N6TP', topic: 'app.gian.ios', environment: 'production', has_p8_key: true, updated_at: '2026-11-28T09:12:00Z', stats_24h: { sent: 214, failed: 1 } },
    devices,
    invites: [
      { id: 'enr_01JA', purpose: 'desktop_enrollment', target_name: 'New Mac', target_handle: null, target_member_id: null, code_suffix: 'X8RV', issued_by: owner.id, created_at: at(1 * MIN), expires_at: ahead(23 * H + 59 * MIN), status: 'active' },
      { id: 'enr_01J9', purpose: 'desktop_enrollment', target_name: 'Toyo’s iPhone', target_handle: null, target_member_id: null, code_suffix: 'M2QD', issued_by: owner.id, created_at: '2026-11-28T07:40:00Z', expires_at: '2026-11-29T07:40:00Z', status: 'used' },
      { id: 'enr_01J8', purpose: 'desktop_enrollment', target_name: null, target_handle: null, target_member_id: null, code_suffix: 'H7PL', issued_by: owner.id, created_at: '2026-12-02T10:00:00Z', expires_at: '2026-12-09T10:00:00Z', status: 'expired' },
    ],
    bots, conversations, storage, backups,
    sessions: [
      { id: 'ws_1', member_id: owner.id, device_label: 'Chrome on macOS', ip: '203.0.113.7', user_agent: 'Chrome on macOS', created_at: at(2 * H + 30 * MIN), last_active_at: at(0), expires_at: ahead(9 * H + 30 * MIN), current: true },
      { id: 'ws_2', member_id: owner.id, device_label: 'Gian iOS on iPhone', ip: '198.51.100.40', user_agent: 'Gian iOS 1.2', created_at: at(3 * H + 40 * MIN), last_active_at: at(41 * S), expires_at: ahead(8 * H + 20 * MIN), current: false },
      { id: 'ws_3', member_id: owner.id, device_label: 'Safari on macOS', ip: '192.0.2.18', user_agent: 'Safari on macOS', created_at: at(13 * H), last_active_at: at(11 * H), expires_at: ahead(1 * H + 2 * MIN), current: false },
    ],
    settings: { name: 'Lantern Works', logo_url: null, allow_registration: false, allow_new_devices: true, max_attachment_bytes: 20 * 1024 * 1024 },
    audit: [
      { id: 'au_4', actor_id: owner.id, action: 'invite.created', target_type: 'invite', target_id: 'enr_01JA', result: 'success', ip: '203.0.113.7', user_agent: null, changes: {}, created_at: at(1 * MIN) },
      { id: 'au_3', actor_id: owner.id, action: 'bot.external_channels_updated', target_type: 'bot', target_id: '@release-bot', result: 'success', ip: '203.0.113.7', user_agent: null, changes: {}, created_at: at(40 * MIN) },
      { id: 'au_2', actor_id: owner.id, action: 'web_session.revoked', target_type: 'web_session', target_id: 'Firefox on Linux', result: 'success', ip: '203.0.113.7', user_agent: null, changes: {}, created_at: at(1 * H + 27 * MIN) },
      { id: 'au_1', actor_id: null, action: 'auth.login_failed', target_type: 'member', target_id: 'owner', result: 'failure', ip: '198.51.100.24', user_agent: null, changes: {}, created_at: at(3 * H + 12 * MIN) },
    ],
  };
}
