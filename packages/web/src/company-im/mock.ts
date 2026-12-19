/**
 * In-memory `CompanyImApi` over the fixtures in `fixtures.ts`. It follows the
 * Host's rules where a route exists (paging, membership visibility, error
 * codes, lifecycle states) and stubs the operations that have none, so every
 * screen can run without a Host. Used by the harness, tests and dev.
 *
 * Enrollment codes drive the failure states: a code containing EXPIRED,
 * USED or BAD answers 410 / 409 / 400; a server address containing
 * "unreachable" answers IM_UNAVAILABLE.
 */
import { MAX_FORWARD, isEntityId, normalizePage, validBotSelection, type CompanyImApi } from './api.js';
import { fail, ok, type ImErrorCode, type ImResult } from './errors.js';
import {
  FIXTURE_CONVERSATIONS, FIXTURE_DEVICE, FIXTURE_LOCAL_BOTS, FIXTURE_MEMBERS, FIXTURE_READ_THROUGH, FIXTURE_SERVER,
  ME, at, fixtureMessages, fixtureReadCursor,
} from './fixtures.js';
import { checkServerAddress } from './server-address.js';
import type {
  ImBackfillResult, ImBotDmSyncResult, ImBotFailure, ImBotSync, ImBotSyncState, ImBots, ImConnectionState, ImConversation, ImConversationDetails, ImDelivery, ImEnrolledStatus,
  ImDraft, ImHomeItem, ImLaterItem, ImMember, ImMessage, ImPage, ImReaction, ImReadCursor, ImReceipt, ImReceiptPhase, ImStatus,
} from './types.js';

export type MockImScenario = 'disabled' | 'unenrolled' | 'enrolled' | ImConnectionState;

export interface MockCompanyImOptions {
  /** Start state. `enrolled` = connected; a connection state = enrolled in that state. */
  scenario?: MockImScenario;
  /** Local bot ids on this Mac with their sync state (default: Dev Bot active, the rest local). */
  bots?: Record<string, ImBotSyncState>;
  /** UI-only bot fields (R6.H): handle, a deleted bot's name, a standing publish failure. */
  botDetails?: Record<string, Pick<ImBotSync, 'handle' | 'display_name' | 'failure' | 'dm_sync_enabled' | 'dm_conversation_id'>>;
  /** The next publish of these bots fails definitively, once each (a taken handle or a refusal); a retry succeeds. */
  publishFailures?: Record<string, ImBotFailure>;
  /** Empty company: enrolled, no conversations yet. */
  empty?: boolean;
  /** Delay for every call, ms (default 0). Enrollment waits `enrollMs` (default 0). */
  latencyMs?: number;
  enrollMs?: number;
  /** Force an operation to fail with a code. */
  failures?: Partial<Record<keyof CompanyImApi, ImErrorCode>>;
  /** What a send reports (default `sent`). */
  sendDelivery?: ImDelivery;
  /** M2: ms between receipt phases after a send that wakes Bots (default 900; 0 = hold the first phase). */
  receiptTickMs?: number;
  /** Seed demo messages with live receipts (working, queued, needs you, offline) for the harness. */
  receiptDemo?: boolean;
}

const CAPABILITIES = { text: true, mentions: true, threads: true, read_state: true } as const;
const STATUS_HTTP: Partial<Record<ImErrorCode, number>> = {
  IM_NOT_FOUND: 404, IM_NOT_ENROLLED: 409, IM_RECONCILIATION_REQUIRED: 409, IM_BUSY: 409, IM_DISABLED: 503,
  INVALID_ARGUMENT: 400, ALREADY_ENROLLED: 409, ENROLLMENT_IN_PROGRESS: 409, ENROLLMENT_CODE_INVALID: 400,
  ENROLLMENT_CODE_EXPIRED: 410, ENROLLMENT_CODE_CONSUMED: 409, IM_UNAVAILABLE: 503,
};
const failWith = <T>(code: ImErrorCode): ImResult<T> => fail(code, STATUS_HTTP[code] ? { status: STATUS_HTTP[code] } : {});

export function defaultMockBots(): Record<string, ImBotSyncState> {
  return Object.fromEntries(FIXTURE_LOCAL_BOTS.map((bot, i) => [bot.id, i === 0 ? 'active' : 'unpublished']));
}

export function createMockCompanyImApi(options: MockCompanyImOptions = {}): CompanyImApi & {
  /** Test/harness hooks. */
  setScenario(scenario: MockImScenario): void;
  receive(conversationId: string, senderId: string, body: string, rootId?: string | null): ImMessage;
} {
  const scenario = options.scenario ?? 'enrolled';
  let disabled = scenario === 'disabled';
  let enrolled: { server_url: string; device_label: string } | null =
    scenario === 'disabled' || scenario === 'unenrolled' ? null : { server_url: FIXTURE_SERVER, device_label: FIXTURE_DEVICE.label };
  let connection: ImConnectionState = scenario === 'enrolled' || !enrolled ? 'connected' : scenario as ImConnectionState;
  let enrolling = false;
  const bots = new Map(Object.entries(options.bots ?? defaultMockBots()));
  const botExtra = new Map(Object.entries(options.botDetails ?? {}).map(([id, d]) => [id, { ...d }]));
  const publishFailures = new Map(Object.entries(options.publishFailures ?? {}));
  const members: ImMember[] = FIXTURE_MEMBERS.map(m => ({ ...m }));
  const conversations: ImConversation[] = options.empty ? [] : FIXTURE_CONVERSATIONS.map(c => ({ ...c, member_ids: [...c.member_ids] }));
  const messages: ImMessage[] = options.empty ? [] : fixtureMessages();
  const cursors = new Map<string, ImReadCursor>(options.empty ? [] :
    Object.entries(FIXTURE_READ_THROUGH).map(([cid, mid]) => [cid, fixtureReadCursor(cid, mid)]));
  const reactions = new Map<string, ImReaction[]>([['r7', [{ emoji: '🎉', member_ids: ['m-priya', ME] }]], ['b2', [{ emoji: '👍', member_ids: [ME] }]]]);
  const homeDone = new Set<string>();
  const listeners = new Set<() => void>();
  let seq = 0;
  const emit = () => { for (const listener of listeners) listener(); };
  const wait = (ms = options.latencyMs ?? 0) => ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve();

  async function run<T>(op: keyof CompanyImApi, body: () => ImResult<T>, ms?: number): Promise<ImResult<T>> {
    await wait(ms);
    const forced = options.failures?.[op];
    if (forced) return failWith(forced);
    return body();
  }
  function requireEnrolled<T>(): ImResult<T> | null {
    if (disabled) return failWith('IM_DISABLED');
    if (!enrolled) return failWith('IM_NOT_ENROLLED');
    return null;
  }
  function requireRooms<T>(): ImResult<T> | null {
    const gate = requireEnrolled<T>();
    if (gate) return gate;
    // A revoked device cannot read; a disconnected one serves what it has.
    return connection === 'auth_failed' ? failWith('IM_UNAVAILABLE') : null;
  }
  const visible = (id: string) => conversations.find(c => c.id === id && c.member_ids.includes(ME));
  function status(): ImStatus {
    if (disabled) return { state: 'disabled' };
    if (!enrolled) return { state: 'unenrolled' };
    const me = members.find(m => m.id === ME)!;
    return {
      state: 'enrolled', server_url: enrolled.server_url, connectionState: connection,
      device_id: FIXTURE_DEVICE.id, device_label: enrolled.device_label,
      member: { id: me.id, handle: me.handle, display_name: me.display_name },
    };
  }
  const botList = (): ImBots => ({
    bots: [...bots].map(([local_bot_id, sync_state]) => ({ local_bot_id, sync_state, ...botExtra.get(local_bot_id) })),
  });
  const lastOf = (cid: string) => messages.filter(m => m.conversation_id === cid && m.root_id === null).at(-1) ?? null;
  const activity = (c: ImConversation) => Date.parse(lastOf(c.id)?.created_at ?? c.created_at);
  function details(c: ImConversation): ImConversationDetails {
    return {
      conversation: { ...c, last_message_at: lastOf(c.id)?.created_at ?? null },
      members: c.member_ids.map(id => members.find(m => m.id === id)!).filter(Boolean),
      read_cursors: [...cursors.values()].filter(r => r.conversation_id === c.id),
      capabilities: CAPABILITIES,
    };
  }
  function pageOf(list: ImMessage[], page: Required<Pick<ImPage, 'limit'>> & ImPage) {
    const cursor = page.before_id ?? page.after_id;
    if (!cursor) return { messages: list.slice(-page.limit), has_more: list.length > page.limit };
    const anchor = list.findIndex(m => m.id === cursor);
    if (anchor < 0) return null;
    if (page.before_id) {
      const start = Math.max(0, anchor - page.limit);
      return { messages: list.slice(start, anchor), has_more: start > 0 };
    }
    const end = Math.min(list.length, anchor + 1 + page.limit);
    return { messages: list.slice(anchor + 1, end), has_more: end < list.length };
  }
  function addMessage(conversation_id: string, sender: string, body: string, root_id: string | null, mentions: string[] = []) {
    const latest = Math.max(0, ...messages.map(m => Date.parse(m.created_at)));
    const created_at = new Date(Math.max(Date.now(), latest + 60_000)).toISOString();
    const message: ImMessage = {
      id: `mock-${++seq}`, conversation_id, sender_member_id: sender, root_id, body, mentions,
      reply_count: 0, last_reply_at: null, created_at,
    };
    messages.push(message);
    if (root_id) {
      const root = messages.find(m => m.id === root_id);
      if (root) { root.reply_count += 1; root.last_reply_at = created_at; }
    }
    return message;
  }
  function homeItems(): ImHomeItem[] {
    const items: ImHomeItem[] = [];
    for (const m of messages) {
      if (!visible(m.conversation_id) || m.sender_member_id === ME) continue;
      const mine = m.root_id ? messages.find(r => r.id === m.root_id)?.sender_member_id === ME : false;
      const kind = m.mentions.includes(ME) ? 'mention' : mine ? 'thread_reply' : null;
      if (kind) items.push({ id: `home-${m.id}`, kind, conversation_id: m.conversation_id, message: m, done: homeDone.has(`home-${m.id}`) });
    }
    return items.sort((a, b) => b.message.created_at.localeCompare(a.message.created_at));
  }
  const reactionList = (mid: string) => reactions.get(mid) ?? [];

  // ---- M4 Later and Drafts ----
  const later: Array<{ id: string; conversation_id: string; message_id: string; saved_at: string; done: boolean }> = options.empty ? [] : [
    { id: 'later-b2', conversation_id: 'd-devbot', message_id: 'b2', saved_at: at(-50), done: false },
    { id: 'later-r4', conversation_id: 'c-release', message_id: 'r4', saved_at: at(-110), done: false },
    { id: 'later-g3a', conversation_id: 'c-design', message_id: 'g3a', saved_at: at(-90), done: false },
    { id: 'later-n1', conversation_id: 'c-general', message_id: 'n1', saved_at: at(-60 * 19), done: true },
  ];
  const drafts: ImDraft[] = options.empty ? [] : [
    { conversation_id: 'c-design', root_id: null, body: 'On line 4: “stays hidden from you” reads well. Can we say who sees the DM?', updated_at: at(-20) },
    { conversation_id: 'd-marco', root_id: null, body: 'The cert renewal checklist is in docs/ops/certs.md, want me to', updated_at: at(-60 * 3) },
    { conversation_id: 'c-release', root_id: 'r3', body: 'Pinning the timeout fix in the notes', updated_at: at(-6) },
  ];
  const laterItems = (): ImLaterItem[] => later
    .map(item => ({ ...item, message: messages.find(m => m.id === item.message_id) }))
    .filter((item): item is typeof item & { message: ImMessage } => Boolean(item.message) && Boolean(visible(item.conversation_id)))
    .map(({ message_id: _unused, ...item }) => ({ ...item, message: { ...item.message } }))
    .sort((a, b) => b.saved_at.localeCompare(a.saved_at));

  // ---- M2 receipts ----
  const receipts: ImReceipt[] = [];
  const stamp = () => new Date().toISOString();
  function setReceipt(message_id: string, bot_member_id: string, patch: Partial<ImReceipt>) {
    const existing = receipts.find(r => r.message_id === message_id && r.bot_member_id === bot_member_id);
    if (existing) Object.assign(existing, patch, { updated_at: stamp() });
    else receipts.push({ message_id, bot_member_id, phase: null, dispatch: null, queue_position: null, updated_at: stamp(), ...patch });
    emit();
  }
  /** Who a message wakes: @mentioned Bots, or the Bot in a DM. */
  function wakes(message: ImMessage): ImMember[] {
    const conversation = conversations.find(c => c.id === message.conversation_id);
    const ids = new Set(message.mentions);
    if (conversation?.kind === 'dm') for (const id of conversation.member_ids) if (id !== ME) ids.add(id);
    return [...ids].map(id => members.find(m => m.id === id)).filter((m): m is ImMember => m?.kind === 'bot' && m.status === 'active');
  }
  function ladder(message: ImMessage, bot: ImMember) {
    const tick = options.receiptTickMs ?? 900;
    const steps: Array<Partial<ImReceipt>> = bot.is_local
      ? (['picked_up', 'thinking', 'working', 'done'] as ImReceiptPhase[]).map(phase => ({ phase, dispatch: null, queue_position: null }))
      : [{ phase: null, dispatch: 'queued', queue_position: 1 }, ...(['picked_up', 'working', 'done'] as ImReceiptPhase[]).map(phase => ({ phase, dispatch: null, queue_position: null }))];
    setReceipt(message.id, bot.id, steps[0]!);
    if (tick <= 0) return;
    steps.slice(1).forEach((step, i) => setTimeout(() => setReceipt(message.id, bot.id, step), tick * (i + 1)));
  }
  receipts.push(
    ...(options.empty ? [] : [
      { message_id: 'r3', bot_member_id: 'b-devbot', phase: 'done' as const, dispatch: null, queue_position: null, updated_at: at(-200) },
      { message_id: 'b1', bot_member_id: 'b-devbot', phase: 'done' as const, dispatch: null, queue_position: null, updated_at: at(-58) },
    ]),
  );
  if (options.receiptDemo && !options.empty) {
    const demo = (cid: string, body: string, mentions: string[], list: Array<Partial<ImReceipt> & { bot: string }>) => {
      const message = addMessage(cid, ME, body, null, mentions);
      for (const { bot, ...patch } of list) receipts.push({ message_id: message.id, bot_member_id: bot, phase: null, dispatch: null, queue_position: null, updated_at: stamp(), ...patch });
    };
    demo('c-release', '@devbot @triage please re-run e2e on the notarized build and post anything new.', ['b-devbot', 'b-triage'],
      [{ bot: 'b-devbot', phase: 'working' }, { bot: 'b-triage', dispatch: 'queued', queue_position: 2 }]);
    demo('d-devbot', 'Should I bump the retry count to 3, or fix the flaky locator first?', [],
      [{ bot: 'b-devbot', phase: 'needs_you' }]);
    demo('d-triage', 'Can you re-triage the 0.7.8 crash reports?', [],
      [{ bot: 'b-triage', dispatch: 'offline' }]);
  }

  const api: ReturnType<typeof createMockCompanyImApi> = {
    kind: 'mock',
    supports: () => true,
    status: () => run('status', () => ok(status())),
    enroll: async input => {
      if (disabled) return failWith('IM_DISABLED');
      if (enrolled) return failWith('ALREADY_ENROLLED');
      if (enrolling) return failWith('ENROLLMENT_IN_PROGRESS');
      const address = checkServerAddress(input.server_url);
      if (!address.ok || !input.enrollment_code.trim() || !input.device_label.trim()) return failWith('INVALID_ARGUMENT');
      enrolling = true;
      try {
        return await run<ImEnrolledStatus>('enroll', () => {
          const code = input.enrollment_code.toUpperCase();
          if (code.includes('EXPIRED')) return failWith('ENROLLMENT_CODE_EXPIRED');
          if (code.includes('USED')) return failWith('ENROLLMENT_CODE_CONSUMED');
          if (code.includes('BAD')) return failWith('ENROLLMENT_CODE_INVALID');
          if (address.origin.includes('unreachable')) return failWith('IM_UNAVAILABLE');
          enrolled = { server_url: address.origin, device_label: input.device_label.trim() };
          connection = 'connected';
          emit();
          return ok(status() as ImEnrolledStatus);
        }, options.enrollMs ?? options.latencyMs);
      } finally { enrolling = false; }
    },
    bots: () => run('bots', () => requireEnrolled() ?? ok(botList())),
    publishBots: ids => run('publishBots', () => {
      const gate = requireEnrolled<ImBots>();
      if (gate) return gate;
      if (!validBotSelection(ids) || ids.some(id => !bots.has(id))) return failWith('INVALID_ARGUMENT');
      for (const id of ids) {
        if (bots.get(id) !== 'unpublished') continue;
        const failure = publishFailures.get(id);
        publishFailures.delete(id);
        const { failure: _previous, ...rest } = botExtra.get(id) ?? {};
        botExtra.set(id, failure ? { ...rest, failure } : rest);
        if (!failure) bots.set(id, 'active');
      }
      emit();
      return ok(botList());
    }),
    reconcileBots: ids => run('reconcileBots', () => {
      const gate = requireEnrolled<ImBots>();
      if (gate) return gate;
      if (!validBotSelection(ids) || ids.some(id => !bots.has(id))) return failWith('INVALID_ARGUMENT');
      for (const id of ids) {
        const state = bots.get(id);
        if (state === 'pending_offboard') { bots.delete(id); botExtra.delete(id); }
        else if (state === 'ambiguous' || state === 'unsynced' || state === 'publishing') bots.set(id, 'active');
      }
      emit();
      return ok(botList());
    }),
    setBotDmSync: (localBotId, enabled) => run('setBotDmSync', () => {
      const gate = requireEnrolled<ImBotDmSyncResult>();
      if (gate) return gate;
      if (!isEntityId(localBotId) || !bots.has(localBotId)) return failWith('INVALID_ARGUMENT');
      if (enabled && bots.get(localBotId) !== 'active') return failWith('INVALID_ARGUMENT');
      const prev = botExtra.get(localBotId) ?? {};
      const convId = enabled ? (prev.dm_conversation_id ?? `d-${localBotId}`) : prev.dm_conversation_id;
      botExtra.set(localBotId, { ...prev, dm_sync_enabled: enabled, ...(convId ? { dm_conversation_id: convId } : {}) });
      emit();
      return ok({ local_bot_id: localBotId, enabled, ...(enabled && convId ? { conversation_id: convId, remote_id: `rem_${convId}` } : {}) });
    }),
    backfillConversation: conversationId => run('backfillConversation', () => {
      const gate = requireEnrolled<ImBackfillResult>();
      if (gate) return gate;
      if (!isEntityId(conversationId)) return failWith('INVALID_ARGUMENT');
      const count = messages.filter(m => m.conversation_id === conversationId).length;
      return ok({ imported: count, existing: 0, skipped: 0, unsupported: false, total: count });
    }),
    disconnect: () => run('disconnect', () => {
      const gate = requireEnrolled<{ state: 'disconnected' }>();
      if (gate) return gate;
      connection = 'disconnected';
      emit();
      return ok({ state: 'disconnected' as const });
    }),
    reconnect: () => run('reconnect', () => {
      const gate = requireEnrolled<ImEnrolledStatus>();
      if (gate) return gate;
      if (connection === 'auth_failed') return failWith('IM_UNAVAILABLE');
      connection = 'connected';
      emit();
      return ok(status() as ImEnrolledStatus);
    }),
    unenroll: () => run('unenroll', () => {
      const gate = requireEnrolled<{ state: 'unenrolled' }>();
      if (gate) return gate;
      enrolled = null;
      for (const [id, state] of bots) if (state !== 'unpublished') bots.set(id, 'unpublished');
      emit();
      return ok({ state: 'unenrolled' as const });
    }),

    members: () => run('members', () => requireRooms() ?? ok({ members: members.map(m => ({ ...m })) })),
    conversations: page => run('conversations', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      const normalized = normalizePage(page);
      if (!normalized.ok) return normalized;
      const { before_id, after_id, limit } = normalized.value;
      const rows = conversations.filter(c => c.member_ids.includes(ME)).sort((a, b) => activity(b) - activity(a));
      const cursor = before_id ?? after_id;
      const anchor = cursor ? rows.findIndex(c => c.id === cursor) : -1;
      if (cursor && anchor < 0) return failWith('IM_NOT_FOUND');
      const start = after_id ? Math.max(0, anchor - limit) : anchor + 1;
      const end = after_id ? anchor : start + limit;
      return ok({
        conversations: rows.slice(start, end).map(c => ({
          conversation: details(c).conversation, last_message: lastOf(c.id), read_cursor: cursors.get(c.id) ?? null,
        })),
        total: rows.length,
        has_more: after_id ? start > 0 : end < rows.length,
        capabilities: CAPABILITIES,
      });
    }),
    conversation: id => run('conversation', () => {
      const gate = requireRooms<ImConversationDetails>();
      if (gate) return gate;
      if (!isEntityId(id)) return failWith('INVALID_ARGUMENT');
      const c = visible(id);
      return c ? ok(details(c)) : failWith('IM_NOT_FOUND');
    }),
    messages: (id, page) => run('messages', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      const normalized = normalizePage(page);
      if (!normalized.ok || !isEntityId(id)) return failWith('INVALID_ARGUMENT');
      if (!visible(id)) return failWith('IM_NOT_FOUND');
      const result = pageOf(messages.filter(m => m.conversation_id === id && m.root_id === null), normalized.value);
      return result ? ok(result) : failWith('IM_NOT_FOUND');
    }),
    thread: (id, rootId, page) => run('thread', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      const normalized = normalizePage(page);
      if (!normalized.ok || !isEntityId(id) || !isEntityId(rootId)) return failWith('INVALID_ARGUMENT');
      if (!visible(id) || !messages.some(m => m.id === rootId && m.conversation_id === id && m.root_id === null)) {
        return failWith('IM_NOT_FOUND');
      }
      const result = pageOf(messages.filter(m => m.root_id === rootId), normalized.value);
      return result ? ok({ ...result, root_id: rootId }) : failWith('IM_NOT_FOUND');
    }),
    markRead: (id, messageId) => run('markRead', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      if (!isEntityId(id) || !isEntityId(messageId)) return failWith('INVALID_ARGUMENT');
      if (!visible(id) || !messages.some(m => m.id === messageId && m.conversation_id === id)) return failWith('IM_NOT_FOUND');
      const cursor = { ...fixtureReadCursor(id, messageId), last_read_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      cursors.set(id, cursor);
      emit();
      return ok({ read_cursor: cursor });
    }),

    send: (id, input) => run('send', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      const c = visible(id);
      if (!c) return failWith('IM_NOT_FOUND');
      if (members.find(m => m.id === ME)?.access === 'read_only') return failWith('INVALID_ARGUMENT');
      if (!input.body.trim()) return failWith('INVALID_ARGUMENT');
      if (input.root_id && !messages.some(m => m.id === input.root_id && m.conversation_id === id && m.root_id === null)) return failWith('IM_NOT_FOUND');
      const message = addMessage(id, ME, input.body.trim(), input.root_id ?? null, input.mentions ?? []);
      if (input.root_id && input.also_send_to_channel) addMessage(id, ME, input.body.trim(), null, input.mentions ?? []);
      for (const bot of wakes(message)) ladder(message, bot);
      emit();
      return ok({ message, delivery: options.sendDelivery ?? 'sent' });
    }),
    edit: (id, messageId, body) => run('edit', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      const message = messages.find(m => m.id === messageId && m.conversation_id === id);
      if (!message || !visible(id)) return failWith('IM_NOT_FOUND');
      if (message.sender_member_id !== ME || !body.trim()) return failWith('INVALID_ARGUMENT');
      message.body = body.trim();
      message.edited_at = new Date().toISOString();
      emit();
      return ok({ ...message });
    }),
    reactions: (_id, messageId) => run('reactions', () => requireRooms() ?? ok(reactionList(messageId).map(r => ({ ...r })))),
    react: (id, messageId, emoji, on) => run('react', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      if (!messages.some(m => m.id === messageId && m.conversation_id === id)) return failWith('IM_NOT_FOUND');
      const list = reactionList(messageId).map(r => ({ ...r, member_ids: r.member_ids.filter(m => m !== ME) }));
      const entry = list.find(r => r.emoji === emoji);
      if (on) { if (entry) entry.member_ids.push(ME); else list.push({ emoji, member_ids: [ME] }); }
      reactions.set(messageId, list.filter(r => r.member_ids.length > 0));
      emit();
      return ok(reactions.get(messageId)!);
    }),
    searchMentions: (query, conversationId) => run('searchMentions', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      const q = query.trim().toLowerCase().replace(/^@/, '');
      const inRoom = new Set(conversationId ? visible(conversationId)?.member_ids ?? [] : []);
      const hits = members
        .filter(m => m.id !== ME && m.status === 'active')
        .filter(m => !q || m.handle.toLowerCase().includes(q) || m.display_name.toLowerCase().includes(q))
        .map(member => ({ member, conversation_member: inRoom.has(member.id) }))
        .sort((a, b) => Number(b.conversation_member) - Number(a.conversation_member) || a.member.display_name.localeCompare(b.member.display_name));
      return ok(hits.slice(0, 8));
    }),
    createChannel: input => run('createChannel', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      const name = input.name.trim().toLowerCase().replace(/^#/, '');
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || conversations.some(c => c.name === name)) return failWith('INVALID_ARGUMENT');
      const c: ImConversation = {
        id: `c-${name}`, kind: 'channel', name, topic: input.topic?.trim() || null,
        member_ids: [ME, ...input.member_ids.filter(id => id !== ME)], created_at: new Date().toISOString(),
        last_message_at: null, archived_at: null,
      };
      conversations.push(c);
      emit();
      return ok(c);
    }),
    browseChannels: () => run('browseChannels', () => requireRooms() ??
      ok(conversations.filter(c => c.kind === 'channel' && !c.member_ids.includes(ME) && !c.archived_at).map(c => ({ ...c })))),
    joinChannel: id => run('joinChannel', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      const c = conversations.find(x => x.id === id && x.kind === 'channel');
      if (!c) return failWith('IM_NOT_FOUND');
      if (!c.member_ids.includes(ME)) c.member_ids.push(ME);
      emit();
      return ok(details(c));
    }),
    addMembers: (id, ids) => run('addMembers', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      const c = visible(id);
      if (!c || c.kind !== 'channel') return failWith('IM_NOT_FOUND');
      if (ids.some(m => !members.some(x => x.id === m && x.status === 'active'))) return failWith('INVALID_ARGUMENT');
      for (const m of ids) if (!c.member_ids.includes(m)) c.member_ids.push(m);
      emit();
      return ok(details(c));
    }),
    removeMember: (id, memberId) => run('removeMember', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      const c = visible(id);
      if (!c || c.kind !== 'channel' || memberId === ME) return failWith('IM_NOT_FOUND');
      c.member_ids = c.member_ids.filter(m => m !== memberId);
      emit();
      return ok(details(c));
    }),
    openDm: memberId => run('openDm', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      const member = members.find(m => m.id === memberId);
      if (!member || memberId === ME) return failWith('IM_NOT_FOUND');
      const existing = conversations.find(c => c.kind === 'dm' && c.member_ids.length === 2 && c.member_ids.includes(memberId) && c.member_ids.includes(ME));
      if (existing) return ok(existing);
      if (member.status === 'offboarded') return failWith('INVALID_ARGUMENT');
      const c: ImConversation = {
        id: `d-${member.handle}`, kind: 'dm', name: null, topic: null, member_ids: [ME, memberId],
        created_at: new Date().toISOString(), last_message_at: null, archived_at: null,
      };
      conversations.push(c);
      emit();
      return ok(c);
    }),
    home: () => run('home', () => requireRooms() ?? ok(homeItems())),
    later: () => run('later', () => requireRooms() ?? ok(laterItems())),
    setLater: (id, messageId, saved) => run('setLater', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      if (!visible(id) || !messages.some(m => m.id === messageId && m.conversation_id === id)) return failWith('IM_NOT_FOUND');
      const index = later.findIndex(item => item.message_id === messageId);
      if (saved && index < 0) later.push({ id: `later-${messageId}`, conversation_id: id, message_id: messageId, saved_at: stamp(), done: false });
      if (!saved && index >= 0) later.splice(index, 1);
      emit();
      return ok(laterItems());
    }),
    setLaterDone: (itemId, done) => run('setLaterDone', () => {
      const item = later.find(x => x.id === itemId);
      if (!item) return failWith('IM_NOT_FOUND');
      item.done = done;
      emit();
      return requireRooms() ?? ok(laterItems());
    }),
    drafts: () => run('drafts', () => requireRooms() ?? ok(drafts.filter(d => visible(d.conversation_id)).map(d => ({ ...d }))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at)))),
    saveDraft: (id, rootId, body) => run('saveDraft', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      if (!visible(id)) return failWith('IM_NOT_FOUND');
      const index = drafts.findIndex(d => d.conversation_id === id && d.root_id === rootId);
      if (!body.trim()) { if (index >= 0) drafts.splice(index, 1); }
      else if (index >= 0) drafts[index] = { ...drafts[index]!, body, updated_at: stamp() };
      else drafts.push({ conversation_id: id, root_id: rootId, body, updated_at: stamp() });
      emit();
      return ok(drafts.map(d => ({ ...d })));
    }),
    forward: input => run('forward', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      const source = visible(input.source_conversation_id);
      const target = visible(input.destination_conversation_id);
      if (!source || !target) return failWith('IM_NOT_FOUND');
      const picked = messages.filter(m => m.conversation_id === source.id && input.message_ids.includes(m.id));
      if (!picked.length || picked.length !== input.message_ids.length || picked.length > MAX_FORWARD) return failWith('INVALID_ARGUMENT');
      const title = source.kind === 'channel' ? `#${source.name}` : (members.find(m => m.id === source.member_ids.find(x => x !== ME))?.display_name ?? 'a DM');
      const message = addMessage(target.id, ME, input.note?.trim() || 'Forwarded', null, []);
      message.forward = { source_conversation_id: source.id, source_title: title,
        messages: picked.map(m => ({ sender_member_id: m.sender_member_id, body: m.body, created_at: m.created_at })) };
      emit();
      return ok({ message: { ...message }, delivery: options.sendDelivery ?? 'sent' });
    }),
    receipts: id => run('receipts', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      if (!visible(id)) return failWith('IM_NOT_FOUND');
      const ids = new Set(messages.filter(m => m.conversation_id === id).map(m => m.id));
      return ok(receipts.filter(r => ids.has(r.message_id)).map(r => ({ ...r })));
    }),
    retryDispatch: (id, messageId, botId) => run('retryDispatch', () => {
      const gate = requireRooms<never>();
      if (gate) return gate;
      const message = messages.find(m => m.id === messageId && m.conversation_id === id);
      const bot = members.find(m => m.id === botId);
      const receipt = receipts.find(r => r.message_id === messageId && r.bot_member_id === botId);
      if (!message || !bot || !receipt) return failWith('IM_NOT_FOUND');
      if (receipt.dispatch !== 'offline' && receipt.dispatch !== 'failed') return failWith('INVALID_ARGUMENT');
      ladder(message, bot);
      const ids = new Set(messages.filter(m => m.conversation_id === id).map(m => m.id));
      return ok(receipts.filter(r => ids.has(r.message_id)).map(r => ({ ...r })));
    }),
    setHomeDone: (itemId, done) => run('setHomeDone', () => {
      if (done) homeDone.add(itemId); else homeDone.delete(itemId);
      emit();
      return requireRooms() ?? ok(homeItems());
    }),

    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setScenario(next) {
      disabled = next === 'disabled';
      enrolled = next === 'disabled' || next === 'unenrolled' ? null : enrolled ?? { server_url: FIXTURE_SERVER, device_label: FIXTURE_DEVICE.label };
      connection = next === 'enrolled' || !enrolled ? 'connected' : next as ImConnectionState;
      emit();
    },
    receive(conversationId, senderId, body, rootId = null) {
      const message = addMessage(conversationId, senderId, body, rootId);
      emit();
      return message;
    },
  };
  return api;
}
