import type { GianScreenshotCapture } from '@gian/shared';
import { hostFetch, ImRequestError, imRequest } from '../api.js';
import { desktopBridge } from '../desktop-bridge.js';
import { onStored } from '../other-pages.js';
import { noteReceiptRequests } from './answer-requests.js';
import { unsupportedLocalImExtras, type ForwardCard, type ForwardInput, type LaterItem,
  type LocalEdit, type LocalImExtras, type LocalMention, type LocalOriginal, type LocalPhase } from './local-im-extras.js';
import type { ConversationActor } from './shared-types.js';
import type { ImForwardCard, ImHomeItem, ImLaterItem, ImMember, ImMessage } from './im-types.js';

export { ImRequestError, imRequest };

const translation = (channel: string) => encodeURIComponent(channel) + '/translation/';
const ORIGINALS = 'gian.im.originals:';
const cache = new Map<string, Map<string, LocalOriginal>>();
// Another window sent a translated message: its original is added there, not to an older copy.
onStored(key => key.startsWith(ORIGINALS), key => { if (key) cache.delete(key.slice(ORIGINALS.length)); else cache.clear(); });

function originals(channel: string) {
  let records = cache.get(channel);
  if (!records) {
    records = new Map<string, LocalOriginal>();
    try {
      const saved = JSON.parse(localStorage.getItem(ORIGINALS + channel) ?? '[]');
      for (const item of saved) {
        if (typeof item?.entryId === 'string' && typeof item.original === 'string'
          && typeof item.from === 'string' && typeof item.to === 'string') records.set(item.entryId, item);
      }
    } catch { /* Storage unavailable or invalid. */ }
    cache.set(channel, records);
  }
  return records;
}

type CaptureTarget = { channelId: string; rootId: string | null };
let pending: (CaptureTarget & { finish(file: File | null): void }) | undefined;

export function finishImCapture({ target, filename, bytes, mime }: GianScreenshotCapture) {
  if (target.kind !== 'im' || !pending || pending.channelId !== target.channelId
    || pending.rootId !== (target.rootId ?? null)) return;
  pending.finish(new File([new Uint8Array(bytes)], filename, { type: mime }));
}

const phases = new Set(['picked_up', 'thinking', 'working', 'delegating', 'needs_you', 'done', 'failed']);
const millis = (value: string) => Date.parse(value) || 0;
const memberActor = (id: string, members: ReadonlyMap<string, ImMember>): ConversationActor => {
  const member = members.get(id);
  const owner = member ? member.kind === 'human' : id === 'mem_local_owner';
  return { kind: owner ? 'owner' : 'bot', id, name: member?.display_name ?? id };
};
/** A forward's source: the Host names a channel `#name` and a DM by its peer. */
const forwardSource = (card: ImForwardCard): ForwardCard['source'] => {
  const kind = card.source_kind === 'channel' || card.source_kind === 'group' || (!card.source_kind && /^\s*#/.test(card.source_title)) ? 'group' : 'dm';
  return { channelId: card.source_conversation_id, title: card.source_title.replace(/^[\s#]+/, '').trim(), kind };
};

async function conversationMembers(channelId: string, signal?: AbortSignal) {
  const data = await imRequest<{ members?: ImMember[] }>('conversations/' + encodeURIComponent(channelId), 'GET', undefined, signal);
  return new Map((data.members ?? []).map(member => [member.id, member]));
}

function laterItem(row: ImLaterItem, members: ReadonlyMap<string, ImMember>): LaterItem {
  return { id: row.id, channelId: row.conversation_id, rootId: row.message.root_id, entryId: row.message.id,
    author: memberActor(row.message.sender_member_id, members), text: row.message.body,
    at: millis(row.message.created_at), savedAt: millis(row.saved_at), done: row.done };
}

async function loadLater(signal?: AbortSignal) {
  const data = await imRequest<{ items?: ImLaterItem[] }>('later', 'GET', undefined, signal);
  const rows = data.items ?? [];
  const members = new Map<string, ImMember>();
  await Promise.all([...new Set(rows.map(row => row.conversation_id))].map(async id => {
    for (const [memberId, member] of await conversationMembers(id, signal).catch(() => new Map<string, ImMember>())) members.set(memberId, member);
  }));
  return rows.map(row => laterItem(row, members)).sort((a, b) => b.savedAt - a.savedAt);
}

function forwardCard(input: ForwardInput, message: ImMessage, members: ReadonlyMap<string, ImMember>): ForwardCard {
  return { ...input, id: message.id, at: millis(message.created_at), messages: message.forward?.messages.map((row, index) => ({
    entryId: input.messages[index]?.entryId ?? `${message.id}:${index}`,
    author: memberActor(row.sender_member_id, members), at: millis(row.created_at), text: row.body,
  })) ?? input.messages };
}

export const hostImExtras: LocalImExtras = {
  ...unsupportedLocalImExtras,
  supports: capability => capability !== 'capture' || Boolean(desktopBridge()?.screenshot),

  async mentions(signal) {
    const data = await imRequest<{ items?: ImHomeItem[] }>('home', 'GET', undefined, signal);
    const rows = (data.items ?? []).filter(row => row.kind === 'mention' && !row.done);
    const members = new Map<string, ImMember>();
    await Promise.all([...new Set(rows.map(row => row.conversation_id))].map(async id => {
      for (const [memberId, member] of await conversationMembers(id, signal)) members.set(memberId, member);
    }));
    return rows.map((row): LocalMention => ({ id: row.id, channelId: row.conversation_id, rootId: row.message.root_id,
      entryId: row.message.id, author: memberActor(row.message.sender_member_id, members), text: row.message.body,
      at: millis(row.message.created_at) })).sort((a, b) => b.at - a.at);
  },

  async edits(channelId, signal) {
    const data = await imRequest<{ messages?: ImMessage[] }>('conversations/' + encodeURIComponent(channelId) + '/messages', 'GET', undefined, signal);
    return (data.messages ?? []).filter(message => message.edited_at).map((message): LocalEdit => ({
      entryId: message.id, text: message.body, editedAt: millis(message.edited_at!),
    }));
  },

  async edit(channelId, entryId, text) {
    const data = await imRequest<{ message: ImMessage }>('conversations/' + encodeURIComponent(channelId)
      + '/messages/' + encodeURIComponent(entryId), 'PATCH', { body: text });
    return { entryId, text: data.message.body, editedAt: millis(data.message.edited_at ?? data.message.created_at) };
  },

  async delete(channelId, entryId) {
    const response = await hostFetch(
      '/api/im/conversations/' + encodeURIComponent(channelId) + '/messages/' + encodeURIComponent(entryId),
      { method: 'DELETE' },
    );
    if (!response.ok) throw new ImRequestError(response.status);
    const data = response.status === 204
      ? null
      : (await response.json().catch(() => null) as {
          message?: { deleted_at?: string | null; deletedAt?: number | null };
          deleted_at?: string | null;
          deletedAt?: number | null;
        } | null);
    const rawDeletedAt = data?.message?.deleted_at ?? data?.message?.deletedAt ?? data?.deleted_at ?? data?.deletedAt;
    const deletedAt = typeof rawDeletedAt === 'number' && Number.isFinite(rawDeletedAt) && rawDeletedAt > 0
      ? rawDeletedAt
      : typeof rawDeletedAt === 'string' && rawDeletedAt.trim()
        ? millis(rawDeletedAt) || Date.now()
        : Date.now();
    return { entryId, deletedAt };
  },

  laterItems: signal => loadLater(signal),

  async saveLater(item) {
    const data = await imRequest<{ items?: ImLaterItem[] }>('later', 'POST', {
      conversation_id: item.channelId, message_id: item.entryId, saved: true,
    });
    const row = data.items?.find(candidate => candidate.conversation_id === item.channelId && candidate.message.id === item.entryId);
    if (!row) throw new Error('The Host did not return the saved item');
    return laterItem(row, new Map([[item.author.id, { id: item.author.id, kind: item.author.kind === 'owner' ? 'human' : 'bot',
      status: 'active', handle: item.author.name, display_name: item.author.name, host_label: null, is_local: true }]]));
  },

  async setLaterDone(id, done) {
    await imRequest('later/' + encodeURIComponent(id) + '/done', 'POST', { done });
  },

  async removeLater(id) {
    const rows = await loadLater();
    const item = rows.find(candidate => candidate.id === id);
    if (!item) return;
    await imRequest('later', 'POST', { conversation_id: item.channelId, message_id: item.entryId, saved: false });
  },

  async forward(input) {
    const data = await imRequest<{ message: ImMessage }>('forward', 'POST', {
      source_conversation_id: input.source.channelId, message_ids: input.messages.map(message => message.entryId),
      destination_conversation_id: input.target.channelId, note: input.note,
    });
    const sourceAuthors = new Map(input.messages.map(message => [message.author.id, message.author]));
    const members = new Map<string, ImMember>([...sourceAuthors].map(([id, actor]) => [id, {
      id, kind: actor.kind === 'owner' ? 'human' : 'bot', status: 'active', handle: actor.name,
      display_name: actor.name, host_label: null, is_local: true,
    }]));
    return forwardCard(input, data.message, members);
  },

  async forwards(channelId, signal) {
    const [data, members] = await Promise.all([
      imRequest<{ messages?: ImMessage[] }>('conversations/' + encodeURIComponent(channelId) + '/messages', 'GET', undefined, signal),
      conversationMembers(channelId, signal),
    ]);
    const forwarded = (data.messages ?? []).filter(message => message.forward);
    // Forwarded authors are members of the source conversation, not this one.
    const sources = [...new Set(forwarded.map(message => message.forward!.source_conversation_id))].filter(id => id !== channelId);
    for (const found of await Promise.all(sources.map(id => conversationMembers(id, signal).catch(() => new Map<string, ImMember>())))) {
      for (const [id, member] of found) if (!members.has(id)) members.set(id, member);
    }
    return forwarded.map((message): ForwardCard => ({
      id: message.id, at: millis(message.created_at), target: { channelId, rootId: message.root_id }, note: message.body,
      mentionedBotIds: [], source: forwardSource(message.forward!),
      messages: message.forward!.messages.map((row, index) => ({ entryId: `${message.id}:${index}`,
        author: memberActor(row.sender_member_id, members), at: millis(row.created_at), text: row.body })),
    }));
  },

  async capture(target) {
    const api = desktopBridge()?.screenshot;
    if (!api || pending) return null;
    return new Promise<File | null>(resolve => {
      const finish = (file: File | null) => {
        if (pending?.finish !== finish) return;
        pending = undefined;
        off?.();
        resolve(file);
      };
      const off = api.onImCancelled?.(() => finish(null));
      pending = { ...target, finish };
      void api.start({ kind: 'im', ...target }).then(result => {
        if (!result.ok) finish(null);
      }, () => finish(null));
    });
  },

  async phases(channel, signal) {
    type Row = Partial<LocalPhase> & { message_id?: string; bot_member_id?: string };
    const data = await imRequest<{ items?: Row[]; receipts?: Row[] }>(
      'conversations/' + encodeURIComponent(channel) + '/receipts', 'GET', undefined, signal);
    // The same answer says why a message waits (v0.8.6).
    noteReceiptRequests(channel, data.receipts);
    const list = Array.isArray(data.items) ? data.items : data.receipts;
    const result: LocalPhase[] = [];
    for (const row of Array.isArray(list) ? list : []) {
      const entryId = row?.entryId ?? row?.message_id;
      const botId = row?.botId ?? row?.bot_member_id;
      const phase = row?.phase;
      if (typeof entryId === 'string' && typeof botId === 'string' && phase && phases.has(phase)) {
        result.push({ entryId, botId, phase });
      }
    }
    return result;
  },

  translationState: (channel, signal) => imRequest(translation(channel) + 'state', 'GET', undefined, signal),
  setTranslation: (channel, enabled) => imRequest(translation(channel) + 'state', 'PATCH', { enabled }),

  async translate({ channelId, text, purpose, entryId, to }, signal) {
    const path = translation(channelId) + 'requests';
    const requestId = crypto.randomUUID();
    const cancel = () => { void imRequest(path + '/' + requestId, 'DELETE').catch(() => undefined); };
    signal?.throwIfAborted();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const response = await hostFetch('/api/im/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, text, purpose, sourceId: entryId }),
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) {
        const errBody = await response.json().catch(() => null) as { error?: unknown } | null;
        const message = typeof errBody?.error === 'string' && errBody.error.trim() ? errBody.error.trim() : undefined;
        throw new ImRequestError(response.status, message);
      }
      const result = await response.json() as { text: string; targetLanguage: string };
      if (typeof result.text !== 'string' || !result.text.trim()) throw new Error('Empty translation');
      return { text: result.text, from: '', to: result.targetLanguage || to };
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  },

  async originals(channel) { return [...originals(channel).values()]; },
  async recordOriginal(channel, original) {
    const records = originals(channel);
    records.set(original.entryId, original);
    try {
      localStorage.setItem(ORIGINALS + channel, JSON.stringify([...records.values()]));
    } catch { /* Keep the in-memory copy. */ }
  },
};
