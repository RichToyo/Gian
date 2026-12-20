// In-memory mock of the Admin Console API (contract v1 plus the existing
// d0c5f619 routes), used by tests and screenshots. It is a fetch() handler,
// so the production request path (api() in ../../api/http) runs unchanged.
import { buildFixtures, type Fixtures } from './fixtures';

/** Endpoint groups that can be switched off to simulate an older server. */
export const MISSING_KEYS = ['status', 'logs', 'apns', 'conversations', 'storage', 'backups', 'rename', 'dm-visibility', 'password'] as const;
export type MissingKey = typeof MISSING_KEYS[number];

export interface MockOptions {
  /** Endpoint groups that answer 404, like a server without them. `v1` = all of them. */
  missing?: Array<MissingKey | 'v1'>;
  /** Start signed out (shows the sign-in screen). */
  signedOut?: boolean;
  /** Start with no enrolled Hosts or bots (empty states). */
  empty?: boolean;
  now?: number;
  latencyMs?: number;
}

export interface MockAdmin {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  data: Fixtures;
  calls: Array<{ method: string; path: string; body: unknown }>;
  setOffline: (offline: boolean) => void;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const fail = (status: number, code: string, message: string) => json({ error: { code, message } }, status);
/** A target that doesn't exist (Gian-IM ErrNotFound). */
const notFound = () => fail(404, 'NOT_FOUND', 'The requested resource was not found.');
/** A route this server doesn't have (Gian-IM's admin router fallback). */
const routeMissing = () => fail(404, 'NOT_FOUND', 'The requested admin endpoint was not found.');
/** Admin routes answer a wrong TOTP code with 403, not 401. */
const totpFailed = () => fail(403, 'FORBIDDEN', 'TOTP re-verification failed.');
const ok = () => json({ ok: true });
const totpOk = (code: unknown) => typeof code === 'string' && /^\d{6}$/.test(code) && code !== '000000';

export function createMockAdmin(options: MockOptions = {}): MockAdmin {
  const data = buildFixtures(options.now);
  if (options.empty) {
    data.devices = [];
    data.bots = [];
    data.conversations = data.conversations.filter(item => item.kind === 'channel').slice(0, 1);
  }
  const missing = new Set<string>(options.missing?.includes('v1') ? MISSING_KEYS : options.missing ?? []);
  let signedIn = !options.signedOut;
  let offline = false;
  const calls: MockAdmin['calls'] = [];
  let seq = 0;

  async function handle(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://mock.local');
    const method = (init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) as Record<string, unknown> : {};
    const path = url.pathname.replace(/^\/v1\/web/, '');
    calls.push({ method, path: `${path}${url.search}`, body });
    if (options.latencyMs) await new Promise(resolve => setTimeout(resolve, options.latencyMs));
    if (offline) throw new TypeError('Failed to fetch');

    if (path === '/session' && method === 'GET') return signedIn ? json(data.session) : fail(401, 'INVALID_CREDENTIALS', 'Authentication is required.');
    if (path === '/auth/login' && method === 'POST') {
      if (!body.password || !(totpOk(body.totp_code) || body.recovery_code)) return fail(401, 'INVALID_CREDENTIALS', 'Invalid credentials.');
      signedIn = true;
      return json({ authenticated: true, must_rebind_totp: false, restricted: null });
    }
    if (path === '/auth/logout' && method === 'POST') { signedIn = false; return ok(); }
    if (!signedIn) return fail(401, 'INVALID_CREDENTIALS', 'Authentication is required.');
    if (path === '/auth/password' && method === 'POST') {
      if (missing.has('password')) return routeMissing();
      if (String(body.new_password ?? '').length < 15) return fail(400, 'VALIDATION_ERROR', 'The new password is too short.');
      return json({ ok: true });
    }
    if (path === '/auth/recovery/regenerate' && method === 'POST') {
      if (!totpOk(body.totp_code)) return fail(401, 'INVALID_CREDENTIALS', 'Invalid code.');
      return json({ recovery_codes: Array.from({ length: 10 }, (_, index) => `LW${index}AB-${(index * 7919 + 1000).toString(36).toUpperCase().padStart(4, '0').slice(0, 4)}`) });
    }
    if (!path.startsWith('/admin/')) return routeMissing();
    const parts = path.slice('/admin/'.length).split('/').filter(Boolean);
    const [a, b, c] = parts;

    // Overview & Health
    if (a === 'server' && b === 'status' && method === 'GET') return missing.has('status') ? routeMissing() : json(data.status);
    if (a === 'server' && b === 'logs' && method === 'GET') {
      if (missing.has('logs')) return routeMissing();
      const level = url.searchParams.get('level');
      // Gian-IM buffers only warn and error and rejects any other level.
      if (level !== null && level !== 'warn' && level !== 'error') return fail(400, 'VALIDATION_ERROR', 'level must be warn or error.');
      const limit = Number(url.searchParams.get('limit') ?? 50);
      return json({ entries: data.logs.filter(entry => !level || entry.level === level).slice(0, limit) });
    }
    if (a === 'push' && b === 'apns') {
      if (missing.has('apns')) return routeMissing();
      if (!c && method === 'GET') return json(data.apns);
      if (!c && method === 'PUT') {
        if (!totpOk(body.totp_code)) return totpFailed();
        data.apns = { ...data.apns, configured: true, team_id: String(body.team_id), key_id: String(body.key_id), topic: String(body.topic), environment: String(body.environment),
          has_p8_key: data.apns.has_p8_key || typeof body.p8_key === 'string', updated_at: new Date().toISOString() };
        return json(data.apns);
      }
      if (c === 'test' && method === 'POST') return json(data.apns.configured ? { ok: true, detail: 'Delivered by APNs (200).' } : { ok: false, detail: 'APNs is not configured.' });
    }

    // Hosts & Enrollment
    if (a === 'members' && c === 'devices' && method === 'GET') return json({ devices: data.devices.filter(device => device.member_id === b) });
    if (a === 'members' && c === 'sessions' && method === 'GET') return json({ sessions: data.sessions.filter(session => session.member_id === b) });
    if (a === 'devices' && b && !c && method === 'PATCH') {
      if (missing.has('rename')) return routeMissing();
      const device = data.devices.find(item => item.id === b);
      if (!device) return notFound();
      device.label = String(body.label ?? device.label);
      for (const bot of data.bots.filter(item => item.host_device_id === device.id)) bot.host_label = device.label;
      return json({ device });
    }
    if (a === 'devices' && c === 'revoke' && method === 'POST') {
      const device = data.devices.find(item => item.id === b);
      if (!device) return notFound();
      device.revoked_at = new Date().toISOString();
      device.online = false;
      return ok();
    }
    if (a === 'invites' && !b && method === 'GET') return json({ invites: data.invites, next_cursor: null });
    if (a === 'invites' && !b && method === 'POST') {
      const now = Date.now();
      seq += 1;
      const invite = { id: `enr_mock_${seq}`, purpose: 'desktop_enrollment' as const, target_name: (body.target_name as string | null) ?? null, target_handle: null, target_member_id: null,
        code_suffix: '9K2T', issued_by: data.session.member.id, created_at: new Date(now).toISOString(), expires_at: new Date(now + Number(body.ttl_seconds ?? 86400) * 1000).toISOString(), status: 'unused' as const };
      data.invites.unshift(invite);
      return json({ invite, code: 'GIAN-7K4M-9P2Q-9K2T' });
    }
    if (a === 'invites' && c === 'revoke' && method === 'POST') {
      const invite = data.invites.find(item => item.id === b);
      if (invite) invite.status = 'revoked';
      return ok();
    }

    // Bot Employees
    if (a === 'bots' && !b && method === 'GET') {
      if (missing.has('dm-visibility')) return json({ bots: data.bots.map(({ dm_visibility: _dm, conversation_count: _count, ...rest }) => rest) });
      return json({ bots: data.bots });
    }
    if (a === 'bots' && c === 'dm-visibility' && method === 'PATCH') {
      if (missing.has('dm-visibility')) return routeMissing();
      const bot = data.bots.find(item => item.member.id === b);
      if (!bot) return notFound();
      bot.dm_visibility = body.dm_visibility === 'public' ? 'public' : 'private';
      return json({ bot });
    }
    if (a === 'bots' && c === 'external-channels' && method === 'PATCH') {
      const bot = data.bots.find(item => item.member.id === b);
      if (!bot) return notFound();
      bot.external_channels_allowed = Boolean(body.allowed);
      bot.external_channels_pending = true;
      return json({ bot });
    }
    if (a === 'members' && c === 'offboard' && method === 'POST') {
      // Same order as Gian-IM: member lookup, confirm_handle, then TOTP.
      const bot = data.bots.find(item => item.member.id === b);
      if (!bot) return notFound();
      if (body.confirm_handle !== bot.member.handle) return fail(400, 'VALIDATION_ERROR', 'confirm_handle must exactly match the member handle.');
      if (!totpOk(body.totp_code)) return totpFailed();
      bot.member.status = 'offboarded';
      return ok();
    }

    // Channels, DMs & Storage
    if (a === 'conversations' && method === 'GET') {
      if (missing.has('conversations')) return routeMissing();
      const kind = url.searchParams.get('kind');
      return json({ conversations: data.conversations.filter(item => !kind || kind === 'all' || item.kind === kind) });
    }
    if (a === 'channels' && !b && method === 'GET') {
      // d0c5f619 shape: channels only, ConversationSummary without counts.
      const channels = data.conversations.filter(item => item.kind === 'channel').map(item => ({ id: item.id, kind: item.kind, name: item.name, topic: item.topic, discoverable: item.discoverable,
        archived_at: item.archived_at, members: item.members ?? [], last_message: null, read_cursor: null, unread_count: 0, mention_count: 0, thread_unread_count: 0, pending_ask_count: 0 }));
      return missing.has('conversations') ? json({ channels, next_cursor: null }) : json({ conversations: data.conversations.filter(item => item.kind === 'channel') });
    }
    if (a === 'channels' && b && !c && method === 'PATCH') {
      const conv = data.conversations.find(item => item.id === b);
      if (!conv) return notFound();
      if (typeof body.discoverable === 'boolean') conv.discoverable = body.discoverable;
      if (typeof body.is_test === 'boolean') conv.is_test = body.is_test;
      return json({ conversation: conv });
    }
    if (a === 'channels' && c === 'archive' && method === 'POST') {
      const conv = data.conversations.find(item => item.id === b);
      if (!conv) return notFound();
      conv.archived_at = conv.archived_at ? null : new Date().toISOString();
      return json({ conversation: conv });
    }
    if (a === 'channels' && b && !c && method === 'DELETE') {
      const conv = data.conversations.find(item => item.id === b);
      if (!conv) return notFound();
      // confirm_name is the name, or the conversation id when the name is empty or null (every DM).
      const expected = conv.name ? conv.name : conv.id;
      if (body.confirm_name !== expected) return fail(400, 'VALIDATION_ERROR', 'confirm_name must exactly match the channel name, or the conversation id when it has no name.');
      if (!totpOk(body.totp_code)) return totpFailed();
      data.conversations = data.conversations.filter(item => item.id !== b);
      return ok();
    }
    if (a === 'storage' && !b && method === 'GET') return missing.has('storage') ? routeMissing() : json(data.storage);
    if (a === 'storage' && b === 'cleanup' && method === 'POST') {
      if (missing.has('storage')) return routeMissing();
      const ids = Array.isArray(body.categories) ? body.categories as string[] : [];
      const chosen = data.storage.categories.filter(category => category.reclaimable && ids.includes(category.id));
      const reclaimed = chosen.reduce((sum, category) => sum + category.bytes, 0);
      const files = chosen.reduce((sum, category) => sum + category.file_count, 0);
      data.storage = { ...data.storage, total_bytes: data.storage.total_bytes - reclaimed, categories: data.storage.categories.map(category => ids.includes(category.id) ? { ...category, bytes: 0, file_count: 0 } : category) };
      return json({ reclaimed_bytes: reclaimed, deleted_files: files });
    }
    if (a === 'backups' && !b) {
      if (missing.has('backups')) return routeMissing();
      if (method === 'GET') return json(data.backups);
      if (method === 'POST') {
        seq += 1;
        const backup = { id: `bk_manual_${seq}`, filename: `gian-im-manual-${seq}.sql.gz`, size_bytes: 413 * 1_000_000, created_at: new Date().toISOString(), status: 'completed', trigger: 'manual' };
        data.backups.backups.unshift(backup);
        return json({ backup });
      }
    }

    // Account & Security
    if (a === 'sessions' && c === 'revoke' && method === 'POST') { data.sessions = data.sessions.filter(item => item.id !== b); return ok(); }
    if (a === 'sessions' && b === 'revoke-all' && method === 'POST') {
      if (!totpOk(body.totp_code)) return totpFailed();
      data.sessions = []; signedIn = false; return ok();
    }
    if (a === 'settings' && !b && method === 'GET') return json({ settings: data.settings });
    if (a === 'settings' && !b && method === 'PATCH') { data.settings = { ...data.settings, ...body }; return json({ settings: data.settings }); }
    if (a === 'audit' && method === 'GET') {
      const result = url.searchParams.get('result');
      return json({ events: data.audit.filter(event => !result || event.result === result), next_cursor: null, summary: { failed_logins_today: data.audit.filter(event => event.action === 'auth.login_failed').length } });
    }
    return routeMissing();
  }

  return { fetch: handle, data, calls, setOffline: value => { offline = value; } };
}
