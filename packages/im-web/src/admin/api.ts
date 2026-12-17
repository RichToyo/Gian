import { api, isMock } from '../api/http';
import type {
  AdminChannelsResponse,
  AdminMember,
  AdminMembersResponse,
  AuditEvent,
  AuditResponse,
  Bot,
  BotResponse,
  BotsResponse,
  ConversationSummary,
  CreateInviteResponse,
  Device,
  DevicesResponse,
  Invite,
  InvitesResponse,
  Settings,
  SettingsResponse,
  WebSession,
  WebSessionsResponse,
} from '../api/contract';
import fixture from '../mocks/fixtures/admin.json';

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
interface MockState {
  members: { members: AdminMember[]; next_cursor: string | null };
  devices: { devices: Device[] };
  sessions: { sessions: WebSession[] };
  invites: { invites: Invite[]; next_cursor: string | null };
  channels: { channels: ConversationSummary[]; next_cursor: string | null };
  bots: { bots: Bot[] };
  audit: { events: AuditEvent[]; next_cursor: string | null };
  settings: { settings: Settings };
}
const state = clone(fixture) as MockState;

const id = (prefix: string) => `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const body = (init?: RequestInit) => init?.body && !(init.body instanceof FormData) ? JSON.parse(String(init.body)) as Record<string, unknown> : {};

export async function adminApi<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!isMock) return api<T>(path, init);
  await new Promise(resolve => setTimeout(resolve, 20));
  const method = init.method ?? 'GET';
  const input = body(init);

  if (path === '/admin/members') return clone(state.members) as T;
  const devicesMatch = path.match(/^\/admin\/members\/([^/]+)\/devices$/);
  if (devicesMatch) return { devices: clone(state.devices.devices.filter(device => device.member_id === devicesMatch[1] && !device.revoked_at)) } as T;
  const sessionsMatch = path.match(/^\/admin\/members\/([^/]+)\/sessions$/);
  if (sessionsMatch) return { sessions: clone(state.sessions.sessions.filter(session => session.member_id === sessionsMatch[1])) } as T;
  const deviceMatch = path.match(/^\/admin\/devices\/([^/]+)\/revoke$/);
  if (deviceMatch && method === 'POST') {
    const device = state.devices.devices.find(item => item.id === deviceMatch[1]);
    if (device) device.revoked_at = new Date().toISOString();
    return { ok: true } as T;
  }
  const sessionMatch = path.match(/^\/admin\/sessions\/([^/]+)\/revoke$/);
  if (sessionMatch && method === 'POST') {
    state.sessions.sessions = state.sessions.sessions.filter(item => item.id !== sessionMatch[1]);
    return { ok: true } as T;
  }
  if (path === '/admin/sessions/revoke-all' && method === 'POST') {
    state.sessions.sessions = [];
    return { ok: true } as T;
  }
  const offboardMatch = path.match(/^\/admin\/members\/([^/]+)\/offboard$/);
  if (offboardMatch && method === 'POST') {
    const member = state.members.members.find(item => item.member.id === offboardMatch[1]);
    if (member) member.member.status = 'offboarded';
    state.devices.devices.filter(item => item.member_id === offboardMatch[1]).forEach(item => { item.revoked_at = new Date().toISOString(); });
    state.sessions.sessions = state.sessions.sessions.filter(item => item.member_id !== offboardMatch[1]);
    return { ok: true } as T;
  }
  if (path.startsWith('/admin/invites') && method === 'GET') {
    const status = new URLSearchParams(path.split('?')[1]).get('status');
    return { invites: clone(state.invites.invites.filter(invite => !status || status === 'all' || invite.status === status)), next_cursor: null } as T;
  }
  if (path === '/admin/invites' && method === 'POST') {
    const now = new Date();
    const invite = {
      id: id('inv'), purpose: input.purpose as 'web_register' | 'desktop_enrollment',
      target_name: input.target_name as string | null, target_handle: input.target_handle as string | null,
      target_member_id: input.target_member_id as string | null, code_suffix: 'NEW4', issued_by: 'mem_rich',
      created_at: now.toISOString(), expires_at: new Date(now.getTime() + Number(input.ttl_seconds) * 1000).toISOString(), status: 'unused' as const,
    };
    state.invites.invites.unshift(invite);
    return { invite: clone(invite), code: 'GIAN-DEMO-ONLY-NEW4' } as T;
  }
  const inviteMatch = path.match(/^\/admin\/invites\/([^/]+)\/revoke$/);
  if (inviteMatch && method === 'POST') {
    const invite = state.invites.invites.find(item => item.id === inviteMatch[1]);
    if (invite) invite.status = 'revoked';
    return { ok: true } as T;
  }
  if (path === '/admin/channels' && method === 'GET') return clone(state.channels) as T;
  if (path === '/admin/channels' && method === 'POST') {
    const channel = {
      id: id('conv'), kind: 'channel' as const, name: String(input.name), topic: input.topic as string | null,
      discoverable: Boolean(input.discoverable), archived_at: null, members: [], last_message: null, read_cursor: null,
      unread_count: 0, mention_count: 0, thread_unread_count: 0, pending_ask_count: 0,
    };
    state.channels.channels.unshift(channel);
    return { conversation: clone(channel) } as T;
  }
  const archiveMatch = path.match(/^\/admin\/channels\/([^/]+)\/archive$/);
  if (archiveMatch && method === 'POST') {
    const channel = state.channels.channels.find(item => item.id === archiveMatch[1]);
    if (channel) channel.archived_at = channel.archived_at ? null : new Date().toISOString();
    return { conversation: clone(channel) } as T;
  }
  const channelMatch = path.match(/^\/admin\/channels\/([^/]+)$/);
  if (channelMatch && method === 'PATCH') {
    const channel = state.channels.channels.find(item => item.id === channelMatch[1]);
    if (channel) Object.assign(channel, input);
    return { conversation: clone(channel) } as T;
  }
  if (channelMatch && method === 'DELETE') {
    state.channels.channels = state.channels.channels.filter(item => item.id !== channelMatch[1]);
    return { ok: true } as T;
  }
  if (path === '/admin/bots') return clone(state.bots) as T;
  const botMatch = path.match(/^\/admin\/bots\/([^/]+)\/external-channels$/);
  if (botMatch && method === 'PATCH') {
    const bot = state.bots.bots.find(item => item.member.id === botMatch[1]);
    if (bot) { bot.external_channels_allowed = Boolean(input.allowed); bot.external_channels_pending = true; }
    return { bot: clone(bot) } as T;
  }
  if (path.startsWith('/admin/audit')) return clone(state.audit) as T;
  if (path === '/admin/settings' && method === 'GET') return clone(state.settings) as T;
  if (path === '/admin/settings' && method === 'PATCH') {
    Object.assign(state.settings.settings, input);
    return clone(state.settings) as T;
  }
  if (path === '/admin/settings/logo' && method === 'POST') {
    state.settings.settings.logo_url = '/mock/company-logo';
    return clone(state.settings) as T;
  }
  if (path === '/admin/settings/logo' && method === 'DELETE') {
    state.settings.settings.logo_url = null;
    return clone(state.settings) as T;
  }
  throw new Error(`Unsupported mock admin request: ${method} ${path}`);
}

export type {
  AdminChannelsResponse,
  AdminMembersResponse,
  AuditResponse,
  BotResponse,
  BotsResponse,
  CreateInviteResponse,
  DevicesResponse,
  InvitesResponse,
  SettingsResponse,
  WebSessionsResponse,
};
