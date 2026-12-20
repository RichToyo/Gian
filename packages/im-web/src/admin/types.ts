// Admin Console API types. They mirror the locked Admin Console v1 contract
// (base prefix A/ = /v1/web/admin/) plus the routes im-web already used at
// Gian-IM d0c5f619. Response fields the contract marks optional stay optional;
// everything else is normalised in api.ts so the UI never crashes on a server
// that omits a field.
import type {
  AdminMember,
  AuditEvent,
  Bot,
  Device,
  Invite,
  Member,
  Settings,
  WebSession,
} from '../api/contract';

export type { AdminMember, AuditEvent, Invite, Member, Settings, WebSession };

// 1. GET A/server/status
export interface ServerStatus {
  status: string; // "ok" | "degraded" | ...
  version: string;
  commit: string;
  uptime_seconds: number;
  started_at: string;
  ws_connections: { total: number; hosts: number; ios: number; web: number };
  db: { status: string; ping_ms: number; size_bytes: number };
  limits: {
    ws_heartbeat_seconds: number;
    enroll_rate_limit_max: number;
    enroll_rate_limit_window_seconds: number;
    admin_login_max_attempts: number;
    admin_login_window_seconds: number;
  };
}

// 2. GET A/server/logs?level=&limit=50. The server buffers only warn and
// error entries and rejects any other level with 400.
export type LogLevel = 'error' | 'warn';
/** '' = all buffered entries (both levels). */
export type LogFilter = '' | LogLevel;
export interface LogEntry {
  timestamp: string;
  level: LogLevel | string;
  source: string;
  message: string;
  detail?: string;
}
export interface LogsResponse { entries: LogEntry[] }

// 3. GET/PUT A/push/apns, POST A/push/apns/test
export type ApnsEnvironment = 'sandbox' | 'production';
export interface ApnsConfig {
  configured: boolean;
  team_id: string;
  key_id: string;
  topic: string;
  environment: ApnsEnvironment | string;
  has_p8_key: boolean;
  updated_at?: string;
  stats_24h: { sent: number; failed: number };
}
export interface UpdateApnsRequest {
  team_id: string;
  key_id: string;
  topic: string;
  environment: ApnsEnvironment | string;
  p8_key?: string;
  totp_code: string;
}
export interface ApnsTestRequest { device_id?: string }
export interface ApnsTestResponse { ok: boolean; detail: string }

// 4. GET A/members/{owner}/devices (adds online) + PATCH A/devices/{id}
export interface AdminDevice extends Device { online: boolean }
export interface AdminDevicesResponse { devices: AdminDevice[] }
export interface RenameDeviceRequest { label: string }
export interface DeviceResponse { device: AdminDevice }

// 5. GET A/bots (adds dm_visibility + conversation_count); PATCH A/bots/{id}/dm-visibility
export type DmVisibility = 'private' | 'public';
export interface AdminBot extends Bot {
  dm_visibility: DmVisibility;
  external_channels_allowed: boolean;
  conversation_count: number;
}
export interface AdminBotsResponse { bots: AdminBot[] }
export interface DmVisibilityRequest { dm_visibility: DmVisibility }
export interface ExternalChannelsRequest { allowed: boolean }
export interface AdminBotResponse { bot: AdminBot }

// 6. GET A/channels, GET A/conversations?kind=all|channel|dm
export type ConversationKind = 'channel' | 'dm';
export type ConversationMember = Pick<Member, 'id' | 'display_name'> & Partial<Pick<Member, 'handle' | 'kind'>>;
export interface AdminConversation {
  id: string;
  kind: ConversationKind;
  name: string | null;
  topic: string | null;
  discoverable: boolean;
  is_test: boolean;
  archived_at: string | null;
  member_count: number;
  message_count: number;
  last_activity_at: string | null;
  attachment_bytes: number;
  members?: ConversationMember[];
}
export interface AdminConversationsResponse { conversations: AdminConversation[] }
export interface UpdateConversationRequest { discoverable?: boolean; is_test?: boolean }
export interface DeleteConversationRequest { confirm_name: string; totp_code: string }

// 7. GET A/storage, POST A/storage/cleanup
export interface StorageCategory {
  id: string;
  label: string;
  bytes: number;
  file_count: number;
  reclaimable: boolean;
}
export interface StorageResponse { total_bytes: number; attachment_root: string; categories: StorageCategory[] }
export interface StorageCleanupRequest { categories: string[] }
export interface StorageCleanupResponse { reclaimed_bytes: number; deleted_files: number }

// 8. GET A/backups, POST A/backups
export type BackupStatus = 'completed' | 'empty' | 'ok' | 'running' | 'failed';
export interface Backup {
  id: string;
  filename: string;
  size_bytes: number;
  created_at: string;
  /** Gian-IM: "completed", or "empty" for a 0-byte dump. "ok" is accepted as an older spelling. */
  status: BackupStatus | string;
  trigger: 'scheduled' | 'manual' | string;
}
export interface BackupsResponse { schedule: string; retention_days: number; backup_dir: string; backups: Backup[] }
export interface CreateBackupResponse { backup: Backup }

// 9. POST /v1/web/auth/password
export interface ChangePasswordRequest { current_password: string; new_password: string }
export interface ChangePasswordResponse { ok: true }

// Existing routes (Gian-IM d0c5f619) the console keeps using.
export interface InvitesResponse { invites: Invite[]; next_cursor: string | null }
export interface CreateInviteRequest {
  purpose: 'desktop_enrollment' | 'web_register';
  target_name: string | null;
  target_handle: string | null;
  target_member_id: string | null;
  ttl_seconds: number;
}
/** What the console shows for an invite after the expiry check. */
export type InviteState = 'active' | 'used' | 'expired' | 'revoked';
export interface CreateInviteResponse { invite: Invite; code: string }
export interface SessionsResponse { sessions: WebSession[] }
export interface AuditResponse { events: AuditEvent[]; next_cursor: string | null; summary?: { failed_logins_today?: number } }
export interface SettingsResponse { settings: Settings }
export interface UpdateSettingsRequest { name?: string; allow_registration?: boolean; allow_new_devices?: boolean; max_attachment_bytes?: number }
export interface OffboardRequest { totp_code: string; confirm_handle: string }
export interface RecoveryRegenerateResponse { recovery_codes: string[] }
export interface OkResponse { ok: boolean }
