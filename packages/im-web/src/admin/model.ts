// Pure helpers: formatting and the derived states the console shows
// (stale Hosts, zombie bots, the Needs attention queue). No React here, so
// they are easy to test.
import type { AdminBot, AdminConversation, AdminDevice, ApnsConfig, Backup, BackupsResponse, Invite, InviteState, StorageCategory, StorageResponse } from './types';

export const DAY = 86_400_000;
/** A Host is stale after 7 days without a heartbeat (design open question 5). */
export const STALE_AFTER_MS = 7 * DAY;
/** A bot is a zombie when its Host is revoked, gone, or stale for 14 days. */
export const ZOMBIE_AFTER_MS = 14 * DAY;
/** A test conversation counts as idle after 7 days without activity. */
export const IDLE_TEST_AFTER_MS = 7 * DAY;

const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
export const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;
export const num = (value: unknown) => isNum(value) ? value.toLocaleString('en-US') : '—';

export function bytes(value: unknown): string {
  if (!isNum(value)) return '—';
  if (value < 1000) return `${value} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let size = value / 1000;
  let unit = 0;
  while (size >= 1000 && unit < units.length - 1) { size /= 1000; unit += 1; }
  const shown = unit >= 2 ? (size >= 100 ? Math.round(size) : size.toFixed(2)) : size >= 10 ? Math.round(size) : size.toFixed(1);
  return `${shown} ${units[unit]}`;
}

export function duration(seconds: unknown): string {
  if (!isNum(seconds)) return '—';
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d} d ${h} h`;
  if (h) return `${h} h ${m} min`;
  if (m) return `${m} min`;
  return `${s} s`;
}

export const time = (value: string | null | undefined) => value ? new Date(value).getTime() : NaN;
export const ageMs = (value: string | null | undefined, now = Date.now()) => now - time(value);

export function ago(value: string | null | undefined, now = Date.now()): string {
  const t = time(value);
  if (!Number.isFinite(t)) return 'never';
  const s = Math.round((now - t) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const d = Math.floor(s / 86400);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}

export function until(value: string | null | undefined, now = Date.now()): string {
  const t = time(value);
  if (!Number.isFinite(t)) return '—';
  const s = Math.round((t - now) / 1000);
  if (s <= 0) return 'expired';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h >= 48) return `in ${Math.floor(h / 24)} days`;
  if (h) return `in ${h} h ${m} m`;
  return `in ${Math.max(1, m)} min`;
}

export function date(value: string | null | undefined, withTime = false): string {
  const t = time(value);
  if (!Number.isFinite(t)) return '—';
  return new Intl.DateTimeFormat('en-US', withTime ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false } : { month: 'short', day: 'numeric', year: 'numeric' }).format(t);
}

export const clock = (value: string | null | undefined) => {
  const t = time(value);
  return Number.isFinite(t) ? new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(t) : '—';
};

export type HostState = 'online' | 'offline' | 'stale' | 'revoked' | 'unknown';
export function hostState(device: AdminDevice, now = Date.now()): HostState {
  if (device.revoked_at) return 'revoked';
  if (device.online === true) return 'online';
  const age = ageMs(device.last_active_at, now);
  if (!device.last_active_at || age >= STALE_AFTER_MS) return 'stale';
  if (device.online === false) return 'offline';
  return 'unknown';
}

export function isZombie(bot: AdminBot, devices: AdminDevice[] | undefined, now = Date.now()): boolean {
  if (!devices) return false;
  if (bot.member?.status === 'offboarded') return false;
  const host = devices.find(device => device.id === bot.host_device_id);
  if (!host || host.revoked_at) return true;
  if (host.online) return false;
  return !host.last_active_at || ageMs(host.last_active_at, now) >= ZOMBIE_AFTER_MS;
}

/**
 * Gian-IM reports a usable invite as "active" ("unused" on older servers).
 * A usable invite whose expiry has passed is shown as expired even before the
 * server catches up. Unknown statuses are treated as no longer usable.
 */
export function inviteState(invite: Pick<Invite, 'status' | 'expires_at'>, now = Date.now()): InviteState {
  const status = String(invite.status);
  if (status === 'active' || status === 'unused') return time(invite.expires_at) <= now ? 'expired' : 'active';
  if (status === 'used' || status === 'revoked') return status;
  return 'expired';
}

/**
 * Gian-IM reports a finished backup as "completed" ("ok" on older servers)
 * and a 0-byte dump as "empty". Only "failed" is a failure; anything else
 * the console doesn't know is shown as-is, never as an error.
 */
export type BackupHealth = 'ok' | 'empty' | 'running' | 'failed' | 'unknown';
export function backupHealth(backup: Pick<Backup, 'status'>): BackupHealth {
  switch (String(backup.status)) {
    case 'completed': case 'ok': return 'ok';
    case 'empty': return 'empty';
    case 'running': return 'running';
    case 'failed': return 'failed';
    default: return 'unknown';
  }
}

/** Storage categories partition total_bytes: kept ones first, then reclaimable. */
export function storageUsage(storage: Pick<StorageResponse, 'categories'>): { kept: StorageCategory[]; reclaimable: StorageCategory[]; files: number; bytes: number } {
  const kept = storage.categories.filter(category => !category.reclaimable);
  const reclaimable = storage.categories.filter(category => category.reclaimable);
  const all = [...kept, ...reclaimable];
  return {
    kept, reclaimable,
    files: all.reduce((sum, category) => sum + (isNum(category.file_count) ? category.file_count : 0), 0),
    bytes: all.reduce((sum, category) => sum + (isNum(category.bytes) ? category.bytes : 0), 0),
  };
}

export const conversationName = (conv: AdminConversation, ownerId?: string) => {
  if (conv.kind === 'channel') return conv.name ? `#${conv.name}` : 'Untitled channel';
  const others = (conv.members ?? []).filter(member => member.id !== ownerId).map(member => member.display_name);
  return conv.name || (others.length ? others.join(', ') : 'Direct message');
};
/**
 * The exact text DELETE A/channels/{id} expects in confirm_name: the name,
 * or the conversation id when the name is empty or null (every DM).
 */
export const confirmName = (conv: Pick<AdminConversation, 'id' | 'name'>) => conv.name ? conv.name : conv.id;
/** True when the delete confirm asks for the conversation id instead of a name. */
export const confirmsById = (conv: Pick<AdminConversation, 'name'>) => !conv.name;

export type Severity = 'danger' | 'warn' | 'info';
export type AttentionAction =
  | { kind: 'unenroll'; device: AdminDevice }
  | { kind: 'offboard'; bot: AdminBot }
  | { kind: 'go'; to: string; label: string }
  | { kind: 'backup' }
  | { kind: 'apns' }
  | { kind: 'delete-conversation'; conversation: AdminConversation };
export interface AttentionItem { id: string; severity: Severity; icon: string; title: string; detail: string; action: AttentionAction; actionLabel: string }

export interface AttentionInput {
  devices?: AdminDevice[];
  bots?: AdminBot[];
  conversations?: AdminConversation[];
  backups?: BackupsResponse;
  apns?: ApnsConfig;
  storage?: StorageResponse;
  ownerId?: string;
  now?: number;
}

export function needsAttention(input: AttentionInput): AttentionItem[] {
  const now = input.now ?? Date.now();
  const items: AttentionItem[] = [];
  const devices = (input.devices ?? []).filter(device => !device.revoked_at);
  const bots = (input.bots ?? []).filter(bot => bot.member?.status !== 'offboarded');
  for (const device of devices) {
    const state = hostState(device, now);
    const assigned = bots.filter(bot => bot.host_device_id === device.id).length;
    if (state === 'stale') {
      items.push({ id: `stale:${device.id}`, severity: 'danger', icon: 'laptop', title: `${device.label} hasn’t checked in for ${ago(device.last_active_at, now).replace(' ago', '')}`,
        detail: assigned ? `${plural(assigned, 'bot')} still assigned` : 'No bots assigned', action: { kind: 'unenroll', device }, actionLabel: 'Unenroll' });
    } else if (state === 'offline') {
      items.push({ id: `offline:${device.id}`, severity: 'warn', icon: 'wifi-off', title: `${device.label} is offline`,
        detail: `Last heartbeat ${ago(device.last_active_at, now)}${assigned ? ` · ${plural(assigned, 'bot')} offline` : ''}`, action: { kind: 'go', to: `/admin/hosts#${device.id}`, label: 'View' }, actionLabel: 'View' });
    }
  }
  if (input.devices) {
    for (const bot of bots.filter(item => isZombie(item, input.devices, now))) {
      const host = input.devices.find(device => device.id === bot.host_device_id);
      items.push({ id: `zombie:${bot.member.id}`, severity: 'danger', icon: 'ghost', title: `${bot.member.display_name} is a zombie`,
        detail: host && !host.revoked_at ? `Host ${host.label} offline ${ago(host.last_active_at, now).replace(' ago', '')}` : 'Its Host was unenrolled', action: { kind: 'offboard', bot }, actionLabel: 'Offboard' });
    }
  }
  for (const bot of bots.filter(item => item.external_channels_pending)) {
    items.push({ id: `pending:${bot.member.id}`, severity: 'warn', icon: 'globe', title: `External channels change for @${bot.member.handle} is pending`,
      detail: `Waiting for ${bot.host_label || 'its Host'} to confirm`, action: { kind: 'go', to: `/admin/bots#${bot.member.id}`, label: 'View' }, actionLabel: 'View' });
  }
  // Only real failures. An "empty" (0-byte) backup is shown calmly in Storage, not flagged here.
  const failed = (input.backups?.backups ?? []).filter(backup => backupHealth(backup) === 'failed' && ageMs(backup.created_at, now) < 7 * DAY);
  if (failed[0]) {
    items.push({ id: `backup:${failed[0].id}`, severity: 'warn', icon: 'database', title: `Backup failed ${date(failed[0].created_at, true)}`,
      detail: failed.length > 1 ? `${plural(failed.length, 'failed backup')} in the last 7 days` : 'Run one now to be safe', action: { kind: 'backup' }, actionLabel: 'Back up now' });
  }
  if (input.apns && !input.apns.configured) {
    items.push({ id: 'apns', severity: 'warn', icon: 'bell-ring', title: 'Push (APNs) is not configured', detail: 'Gian iOS gets no notifications from this server', action: { kind: 'apns' }, actionLabel: 'Configure' });
  }
  const reclaimable = (input.storage?.categories ?? []).filter(category => category.reclaimable && category.bytes > 0);
  if (reclaimable.length) {
    const total = reclaimable.reduce((sum, category) => sum + category.bytes, 0);
    items.push({ id: 'storage', severity: 'info', icon: 'hard-drive', title: `${bytes(total)} of attachments reclaimable`,
      detail: reclaimable.map(category => category.label).slice(0, 2).join(', ') + (reclaimable.length > 2 ? ` and ${reclaimable.length - 2} more` : ''), action: { kind: 'go', to: '/admin/channels#storage', label: 'Review' }, actionLabel: 'Review' });
  }
  for (const conv of (input.conversations ?? []).filter(item => item.is_test && !item.archived_at && ageMs(item.last_activity_at, now) >= IDLE_TEST_AFTER_MS)) {
    items.push({ id: `test:${conv.id}`, severity: 'info', icon: 'hash', title: `${conversationName(conv, input.ownerId)} idle for ${ago(conv.last_activity_at, now).replace(' ago', '')}`,
      detail: 'Marked as a test conversation', action: { kind: 'delete-conversation', conversation: conv }, actionLabel: 'Delete' });
  }
  const order: Record<Severity, number> = { danger: 0, warn: 1, info: 2 };
  return items.sort((a, b) => order[a.severity] - order[b.severity]);
}

const BOT_COLORS = ['ember', 'plum', 'teal', 'citron', 'azure', 'moss', 'ink', 'rose'];
export function colorFor(seed: string) {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `var(--c-${BOT_COLORS[hash % BOT_COLORS.length]})`;
}
export const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]!.toUpperCase()).join('') || '?';
