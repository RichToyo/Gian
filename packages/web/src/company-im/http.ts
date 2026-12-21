/**
 * `CompanyImApi` over the Host's loopback /api/im routes (S3 status/enroll,
 * S5 lifecycle, S6 room reads). Every failure maps to an `ImResult` error:
 * a Host `{code}` body keeps its code, a failed fetch or an unreadable answer
 * becomes `IM_UNAVAILABLE` (R6-D3). Operations without a route answer
 * `UNSUPPORTED` without touching the network.
 */
import { UNSUPPORTED_OPERATIONS, isEntityId, normalizePage, validBotSelection, type CompanyImApi } from './api.js';
import { fail, isHostErrorCode, ok, unsupported, type ImResult } from './errors.js';
import type { ImPage, ImReaction } from './types.js';
import { hostFetch } from '../api.js';

type Fetch = typeof fetch;

export interface HttpCompanyImOptions {
  /** Injected for tests; defaults to the window's fetch. */
  fetch?: Fetch;
  /** Prefix for the Host origin; the web app is served by the Host, so ''. */
  base?: string;
}

function pageQuery(page: Required<Pick<ImPage, 'limit'>> & ImPage): string {
  const params = new URLSearchParams();
  if (page.before_id) params.set('before_id', page.before_id);
  if (page.after_id) params.set('after_id', page.after_id);
  params.set('limit', String(page.limit));
  return '?' + params.toString();
}

export function createHttpCompanyImApi(options: HttpCompanyImOptions = {}): CompanyImApi {
  const base = options.base ?? '';
  const doFetch: Fetch = options.fetch ?? hostFetch;

  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal,
    check?: (value: unknown) => boolean): Promise<ImResult<T>> {
    let response: Response;
    try {
      response = await doFetch(base + path, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
        ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      return fail('IM_UNAVAILABLE');
    }
    const json: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = (json as { code?: unknown } | undefined)?.code;
      return fail(isHostErrorCode(code) ? code : 'IM_UNAVAILABLE', { status: response.status });
    }
    if (json === undefined || json === null || typeof json !== 'object' || (check && !check(json))) {
      return fail('IM_UNAVAILABLE', { status: response.status });
    }
    return ok(json as T);
  }

  const has = (key: string) => (value: unknown) => Array.isArray((value as Record<string, unknown>)[key]);
  const id = (value: string) => encodeURIComponent(value);
  const badId = <T>(...ids: string[]): ImResult<T> | null => ids.every(isEntityId) ? null : fail('INVALID_ARGUMENT');

  return {
    kind: 'http',
    supports: operation => !(UNSUPPORTED_OPERATIONS as readonly string[]).includes(operation),
    status: signal => call('GET', '/api/im/status', undefined, signal,
      v => ['disabled', 'unenrolled', 'enrolled'].includes((v as { state?: string }).state ?? '')),
    enroll: (input, signal) => call('POST', '/api/im/enroll', input, signal,
      v => (v as { state?: string }).state === 'enrolled'),
    bots: signal => call('GET', '/api/im/bots', undefined, signal, has('bots')),
    publishBots: async ids => validBotSelection(ids)
      ? call('POST', '/api/im/bots/publish', { local_bot_ids: ids, confirmed: true }, undefined, has('bots'))
      : fail('INVALID_ARGUMENT'),
    reconcileBots: async ids => validBotSelection(ids)
      ? call('POST', '/api/im/bots/reconcile', { local_bot_ids: ids }, undefined, has('bots'))
      : fail('INVALID_ARGUMENT'),
    setBotDmSync: async (localBotId, enabled) => badId(localBotId) ??
      call('POST', `/api/im/bots/${id(localBotId)}/dm-sync`, { enabled }, undefined,
        v => typeof (v as { enabled?: unknown }).enabled === 'boolean'),
    backfillConversation: async conversationId => badId(conversationId) ??
      call('POST', `/api/im/conversations/${id(conversationId)}/backfill`, {}, undefined,
        v => typeof (v as { imported?: unknown }).imported === 'number'),
    disconnect: () => call('POST', '/api/im/disconnect', {}),
    reconnect: () => call('POST', '/api/im/reconnect', {}, undefined,
      v => (v as { state?: string }).state === 'enrolled'),
    unenroll: () => call('POST', '/api/im/unenroll', { confirmed: true }),
    members: signal => call('GET', '/api/im/members', undefined, signal, has('members')),
    conversations: async (page, signal) => {
      const normalized = normalizePage(page);
      if (!normalized.ok) return normalized;
      return call('GET', '/api/im/conversations' + pageQuery(normalized.value), undefined, signal, has('conversations'));
    },
    conversation: async (cid, signal) => badId(cid) ??
      call('GET', `/api/im/conversations/${id(cid)}`, undefined, signal, v => typeof (v as { conversation?: unknown }).conversation === 'object'),
    messages: async (cid, page, signal) => {
      const normalized = normalizePage(page);
      if (!normalized.ok) return normalized;
      return badId(cid) ??
        call('GET', `/api/im/conversations/${id(cid)}/messages${pageQuery(normalized.value)}`, undefined, signal, has('messages'));
    },
    thread: async (cid, rootId, page, signal) => {
      const normalized = normalizePage(page);
      if (!normalized.ok) return normalized;
      return badId(cid, rootId) ?? call('GET',
        `/api/im/conversations/${id(cid)}/threads/${id(rootId)}${pageQuery(normalized.value)}`, undefined, signal, has('messages'));
    },
    markRead: async (cid, messageId) => badId(cid, messageId) ??
      call('POST', `/api/im/conversations/${id(cid)}/read`, { last_read_message_id: messageId }, undefined,
        v => typeof (v as { read_cursor?: unknown }).read_cursor === 'object'),

    send: async () => unsupported('send'),
    edit: async () => unsupported('edit'),
    reactions: async (cid, messageId, signal) => {
      const invalid = badId<ImReaction[]>(cid, messageId);
      if (invalid) return invalid;
      const result = await call<{ reactions: ImReaction[] }>('GET',
        `/api/im/conversations/${id(cid)}/messages/${id(messageId)}/reactions`, undefined, signal, has('reactions'));
      return result.ok ? ok(result.value.reactions) : result;
    },
    react: async (cid, messageId, emoji, on) => {
      const invalid = badId<ImReaction[]>(cid, messageId);
      if (invalid) return invalid;
      const result = await call<{ reactions: ImReaction[] }>('POST',
        `/api/im/conversations/${id(cid)}/messages/${id(messageId)}/reactions`, { emoji, on }, undefined, has('reactions'));
      return result.ok ? ok(result.value.reactions) : result;
    },
    searchMentions: async () => unsupported('searchMentions'),
    createChannel: async () => unsupported('createChannel'),
    browseChannels: async () => unsupported('browseChannels'),
    joinChannel: async () => unsupported('joinChannel'),
    addMembers: async () => unsupported('addMembers'),
    removeMember: async () => unsupported('removeMember'),
    openDm: async () => unsupported('openDm'),
    home: async () => unsupported('home'),
    setHomeDone: async () => unsupported('setHomeDone'),
    receipts: async () => unsupported('receipts'),
    later: async () => unsupported('later'),
    setLater: async () => unsupported('setLater'),
    setLaterDone: async () => unsupported('setLaterDone'),
    drafts: async () => unsupported('drafts'),
    saveDraft: async () => unsupported('saveDraft'),
    forward: async () => unsupported('forward'),
    retryDispatch: async () => unsupported('retryDispatch'),
  };
}
