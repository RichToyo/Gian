// The one typed API module for the Admin Console. Every call goes through
// im-web's existing request helper (`api` in ../api/http), so it reuses the
// same-origin cookie session, the X-CSRF-Token header on writes, the error
// envelope parsing and the SESSION_EXPIRED handling. Nothing here logs request
// or response bodies; the APNs .p8 key and TOTP codes are only ever sent.
import { api, ApiError } from '../api/http';
import type { ConversationSummary } from '../api/contract';
import type {
  AdminBot,
  AdminBotResponse,
  AdminBotsResponse,
  AdminConversation,
  AdminConversationsResponse,
  AdminDevice,
  AdminDevicesResponse,
  ApnsConfig,
  ApnsTestRequest,
  ApnsTestResponse,
  AuditResponse,
  Backup,
  BackupsResponse,
  ChangePasswordRequest,
  ChangePasswordResponse,
  ConversationKind,
  CreateBackupResponse,
  CreateInviteRequest,
  CreateInviteResponse,
  DeleteConversationRequest,
  DeviceResponse,
  DmVisibility,
  InvitesResponse,
  LogEntry,
  LogFilter,
  LogsResponse,
  OffboardRequest,
  OkResponse,
  RecoveryRegenerateResponse,
  ServerStatus,
  SessionsResponse,
  SettingsResponse,
  StorageCleanupResponse,
  StorageResponse,
  UpdateApnsRequest,
  UpdateConversationRequest,
  UpdateSettingsRequest,
} from './types';

const A = '/admin';
const get = <T,>(path: string) => api<T>(path);
const send = <T,>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) =>
  api<T>(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const enc = encodeURIComponent;

/**
 * GET A/server/logs only buffers warn and error, and answers 400 for any
 * other level, so only these two are ever sent. Anything else means "All".
 */
export const LOG_LEVELS = ['error', 'warn'] as const;
export const logsQuery = (level: LogFilter | string, limit = 50) =>
  new URLSearchParams({ ...((LOG_LEVELS as readonly string[]).includes(level) ? { level } : {}), limit: String(limit) }).toString();

/** A route the server does not have yet answers 404 or 501. */
export const isNotDeployed = (error: unknown) => error instanceof ApiError && (error.status === 404 || error.status === 501);
/** fetch() itself failed: the server could not be reached at all. */
export const isUnreachable = (error: unknown) => error instanceof TypeError || (error instanceof ApiError && error.status === 0);

const arr = <T,>(value: T[] | null | undefined): T[] => Array.isArray(value) ? value : [];
const obj = <T extends object>(value: T | null | undefined): T => (value && typeof value === 'object' ? value : {}) as T;

export function normalizeStatus(raw: Partial<ServerStatus> | null | undefined): ServerStatus {
  const value = obj(raw);
  return {
    ...value,
    status: value.status ?? 'unknown',
    ws_connections: obj(value.ws_connections),
    db: obj(value.db),
    limits: obj(value.limits),
  } as ServerStatus;
}
export const normalizeLogs = (raw: Partial<LogsResponse> | null | undefined): LogEntry[] => arr(obj(raw).entries);
export function normalizeApns(raw: Partial<ApnsConfig> | null | undefined): ApnsConfig {
  const value = obj(raw);
  return { ...value, configured: Boolean(value.configured), has_p8_key: Boolean(value.has_p8_key), stats_24h: obj(value.stats_24h) } as ApnsConfig;
}
export const normalizeDevices = (raw: Partial<AdminDevicesResponse> | null | undefined): AdminDevice[] => arr(obj(raw).devices);
export const normalizeBots = (raw: Partial<AdminBotsResponse> | null | undefined): AdminBot[] =>
  arr(obj(raw).bots).filter(bot => bot && bot.member).map(bot => ({ ...bot, member: obj(bot.member) }));
type RawConversations = { conversations?: AdminConversation[] | null; channels?: Array<AdminConversation | ConversationSummary> | null };
export function normalizeConversations(raw: RawConversations | null | undefined): AdminConversation[] {
  const value = obj(raw);
  const list = arr<AdminConversation | ConversationSummary>(value.conversations ?? value.channels);
  return list.filter(Boolean).map(item => {
    const conv = item as Partial<AdminConversation> & Partial<Omit<ConversationSummary, 'members'>>;
    const members = Array.isArray(conv.members) ? conv.members : undefined;
    return {
      ...conv,
      id: String(conv.id),
      kind: (conv.kind === 'dm' ? 'dm' : 'channel') as ConversationKind,
      name: conv.name ?? null,
      topic: conv.topic ?? null,
      discoverable: Boolean(conv.discoverable),
      is_test: Boolean(conv.is_test),
      archived_at: conv.archived_at ?? null,
      member_count: conv.member_count ?? members?.length,
      last_activity_at: conv.last_activity_at ?? conv.last_message?.created_at ?? null,
      members,
    } as AdminConversation;
  });
}
export function normalizeStorage(raw: Partial<StorageResponse> | null | undefined): StorageResponse {
  const value = obj(raw);
  return { ...value, categories: arr(value.categories) } as StorageResponse;
}
export function normalizeBackups(raw: Partial<BackupsResponse> | null | undefined): BackupsResponse {
  const value = obj(raw);
  const backups = arr<Backup>(value.backups).slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return { ...value, backups } as BackupsResponse;
}

export const adminApi = {
  // Overview & Health
  status: () => get<ServerStatus>(`${A}/server/status`).then(normalizeStatus),
  logs: (level: LogFilter, limit = 50) => get<LogsResponse>(`${A}/server/logs?${logsQuery(level, limit)}`).then(normalizeLogs),
  apns: () => get<ApnsConfig>(`${A}/push/apns`).then(normalizeApns),
  updateApns: (body: UpdateApnsRequest) => send<ApnsConfig>('PUT', `${A}/push/apns`, body).then(normalizeApns),
  testPush: (body: ApnsTestRequest) => send<ApnsTestResponse>('POST', `${A}/push/apns/test`, body),

  // Hosts & Enrollment
  devices: (ownerId: string) => get<AdminDevicesResponse>(`${A}/members/${enc(ownerId)}/devices`).then(normalizeDevices),
  renameDevice: (id: string, label: string) => send<DeviceResponse>('PATCH', `${A}/devices/${enc(id)}`, { label }),
  unenrollDevice: (id: string) => send<OkResponse>('POST', `${A}/devices/${enc(id)}/revoke`),
  invites: () => get<InvitesResponse>(`${A}/invites?status=all`).then(value => arr(obj(value).invites)),
  createInvite: (body: CreateInviteRequest) => send<CreateInviteResponse>('POST', `${A}/invites`, body),
  revokeInvite: (id: string) => send<OkResponse>('POST', `${A}/invites/${enc(id)}/revoke`),

  // Bot Employees
  bots: () => get<AdminBotsResponse>(`${A}/bots`).then(normalizeBots),
  setDmVisibility: (id: string, dm_visibility: DmVisibility) => send<AdminBotResponse>('PATCH', `${A}/bots/${enc(id)}/dm-visibility`, { dm_visibility }),
  setExternalChannels: (id: string, allowed: boolean) => send<AdminBotResponse>('PATCH', `${A}/bots/${enc(id)}/external-channels`, { allowed }),
  offboard: (memberId: string, body: OffboardRequest) => send<OkResponse>('POST', `${A}/members/${enc(memberId)}/offboard`, body),

  // Channels, DMs & Storage
  async conversations(): Promise<AdminConversation[]> {
    try {
      return normalizeConversations(await get<AdminConversationsResponse>(`${A}/conversations?kind=all`));
    } catch (error) {
      // Servers before the v1 contract only have GET A/channels (no DMs, no counts).
      if (!isNotDeployed(error)) throw error;
      return normalizeConversations(await get<RawConversations>(`${A}/channels`));
    }
  },
  updateConversation: (id: string, body: UpdateConversationRequest) => send<unknown>('PATCH', `${A}/channels/${enc(id)}`, body),
  archiveConversation: (id: string) => send<unknown>('POST', `${A}/channels/${enc(id)}/archive`),
  deleteConversation: (id: string, body: DeleteConversationRequest) => send<OkResponse>('DELETE', `${A}/channels/${enc(id)}`, body),
  storage: () => get<StorageResponse>(`${A}/storage`).then(normalizeStorage),
  cleanupStorage: (categories: string[]) => send<StorageCleanupResponse>('POST', `${A}/storage/cleanup`, { categories }),
  backups: () => get<BackupsResponse>(`${A}/backups`).then(normalizeBackups),
  createBackup: () => send<CreateBackupResponse>('POST', `${A}/backups`),

  // Account & Security
  changePassword: (body: ChangePasswordRequest) => send<ChangePasswordResponse>('POST', '/auth/password', body),
  regenerateRecovery: (password: string, totp_code: string) => send<RecoveryRegenerateResponse>('POST', '/auth/recovery/regenerate', { password, totp_code }),
  sessions: (ownerId: string) => get<SessionsResponse>(`${A}/members/${enc(ownerId)}/sessions`).then(value => arr(obj(value).sessions)),
  revokeSession: (id: string) => send<OkResponse>('POST', `${A}/sessions/${enc(id)}/revoke`),
  revokeAllSessions: (totp_code: string) => send<OkResponse>('POST', `${A}/sessions/revoke-all`, { totp_code }),
  settings: () => get<SettingsResponse>(`${A}/settings`).then(value => obj(obj(value).settings)),
  updateSettings: (body: UpdateSettingsRequest) => send<SettingsResponse>('PATCH', `${A}/settings`, body).then(value => obj(obj(value).settings)),
  audit: (query = '') => get<AuditResponse>(`${A}/audit${query ? `?${query}` : ''}`).then(value => ({ events: arr(obj(value).events), summary: obj(obj(value).summary) })),
};

const isWrite = (error: ApiError) => error.method !== 'GET' && error.method !== 'HEAD';

/**
 * A calm, user-facing sentence for any failed call. The "not available yet"
 * fallback is only for reads of routes a server doesn't have (and for 501).
 * A 404 on a write is about the target ("bot not found"), and a 403 can be a
 * failed TOTP re-verification, so when the server explains either, its own
 * sentence is shown instead of a generic one.
 */
export function errorMessage(error: unknown): string {
  if (isUnreachable(error)) return 'Can’t reach the server. Check the connection and try again.';
  if (error instanceof ApiError) {
    if (error.status === 501 || (error.status === 404 && !(isWrite(error) && error.detail))) return 'Not available on this server yet.';
    if (error.status === 429) return `Too many attempts. Try again${error.retryAfter ? ` in ${error.retryAfter} seconds` : ' later'}.`;
    if (error.code === 'INVALID_CREDENTIALS') return 'That code or password was not accepted. Check your authenticator’s time and try again.';
    if (error.code === 'FORBIDDEN' && !error.detail) return 'You don’t have permission to do this.';
    if (error.code === 'CONFLICT') return 'This changed in the meantime. Refresh and try again.';
    if (error.detail) return `${error.detail} (${error.code})`;
    if (error.code && error.code !== 'REQUEST_FAILED') return `The request failed (${error.code}).`;
  }
  return 'Something went wrong. Try again.';
}
