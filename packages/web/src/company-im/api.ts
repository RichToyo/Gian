/**
 * The one typed surface the company IM UI talks to. Two implementations:
 * `http.ts` (the Host's /api/im routes) and `mock.ts` (in-memory fixtures).
 * `provider.tsx` is the single injection point; UI code uses its hooks and
 * never calls fetch for company IM.
 */
import { fail, type ImResult } from './errors.js';
import type {
  ImBackfillResult, ImBotDmSyncResult, ImBots, ImConversationDetails, ImConversations, ImCreateChannelInput, ImEnrollInput, ImEnrolledStatus,
  ImHomeItem, ImMembers, ImMentionCandidate, ImMessage, ImMessages, ImPage, ImRead, ImReaction, ImRemoval,
  ImSendInput, ImSendResult, ImStatus, ImThread, ImConversation, ImReceipt, ImLaterItem, ImDraft, ImForwardInput,
} from './types.js';

export interface CompanyImApi {
  readonly kind: 'http' | 'mock';

  // Status and enrollment (S3: exists)
  status(signal?: AbortSignal): Promise<ImResult<ImStatus>>;
  enroll(input: ImEnrollInput, signal?: AbortSignal): Promise<ImResult<ImEnrolledStatus>>;

  // Bot lifecycle and leaving (S5)
  bots(signal?: AbortSignal): Promise<ImResult<ImBots>>;
  publishBots(localBotIds: string[]): Promise<ImResult<ImBots>>;
  reconcileBots(localBotIds: string[]): Promise<ImResult<ImBots>>;
  setBotDmSync(localBotId: string, enabled: boolean): Promise<ImResult<ImBotDmSyncResult>>;
  backfillConversation(conversationId: string): Promise<ImResult<ImBackfillResult>>;
  disconnect(): Promise<ImResult<ImRemoval>>;
  reconnect(): Promise<ImResult<ImEnrolledStatus>>;
  unenroll(): Promise<ImResult<ImRemoval>>;

  // Directory and room reads (S6)
  members(signal?: AbortSignal): Promise<ImResult<ImMembers>>;
  conversations(page?: ImPage, signal?: AbortSignal): Promise<ImResult<ImConversations>>;
  conversation(id: string, signal?: AbortSignal): Promise<ImResult<ImConversationDetails>>;
  messages(id: string, page?: ImPage, signal?: AbortSignal): Promise<ImResult<ImMessages>>;
  thread(id: string, rootId: string, page?: ImPage, signal?: AbortSignal): Promise<ImResult<ImThread>>;
  markRead(id: string, lastReadMessageId: string): Promise<ImResult<ImRead>>;

  // Operations not wired in the HTTP implementation answer UNSUPPORTED (README.md).
  send(conversationId: string, input: ImSendInput): Promise<ImResult<ImSendResult>>;
  edit(conversationId: string, messageId: string, body: string): Promise<ImResult<ImMessage>>;
  reactions(conversationId: string, messageId: string, signal?: AbortSignal): Promise<ImResult<ImReaction[]>>;
  react(conversationId: string, messageId: string, emoji: string, on: boolean): Promise<ImResult<ImReaction[]>>;
  searchMentions(query: string, conversationId?: string, signal?: AbortSignal): Promise<ImResult<ImMentionCandidate[]>>;
  createChannel(input: ImCreateChannelInput): Promise<ImResult<ImConversation>>;
  /** Channels on the server you can see but aren't in (to opt in). */
  browseChannels(signal?: AbortSignal): Promise<ImResult<ImConversation[]>>;
  joinChannel(conversationId: string): Promise<ImResult<ImConversationDetails>>;
  addMembers(conversationId: string, memberIds: string[]): Promise<ImResult<ImConversationDetails>>;
  removeMember(conversationId: string, memberId: string): Promise<ImResult<ImConversationDetails>>;
  openDm(memberId: string): Promise<ImResult<ImConversation>>;
  home(signal?: AbortSignal): Promise<ImResult<ImHomeItem[]>>;
  /** M4: Later (saved messages), Drafts (host-persisted composers) and merged forward (up to 50 messages). */
  later(signal?: AbortSignal): Promise<ImResult<ImLaterItem[]>>;
  setLater(conversationId: string, messageId: string, saved: boolean): Promise<ImResult<ImLaterItem[]>>;
  setLaterDone(itemId: string, done: boolean): Promise<ImResult<ImLaterItem[]>>;
  drafts(signal?: AbortSignal): Promise<ImResult<ImDraft[]>>;
  /** An empty body discards the draft. */
  saveDraft(conversationId: string, rootId: string | null, body: string): Promise<ImResult<ImDraft[]>>;
  forward(input: ImForwardInput): Promise<ImResult<ImSendResult>>;
  /** M2: Bot receipts for a room's recent messages, and retrying an offline dispatch. */
  receipts(conversationId: string, signal?: AbortSignal): Promise<ImResult<ImReceipt[]>>;
  retryDispatch(conversationId: string, messageId: string, botMemberId: string): Promise<ImResult<ImReceipt[]>>;
  setHomeDone(itemId: string, done: boolean): Promise<ImResult<ImHomeItem[]>>;

  /** False for an operation this implementation can't run (HTTP: the stubbed ones), so the UI can hide it. */
  supports(operation: ImOperation): boolean;

  /** Pushes a change notice (the mock's simulated server; HTTP has none yet). */
  subscribe?(listener: () => void): () => void;
}

export type ImOperation = Exclude<keyof CompanyImApi, 'kind' | 'supports' | 'subscribe'>;

/** Operations with no Host route; the README lists the same set. */
export const UNSUPPORTED_OPERATIONS = [
  'send', 'edit', 'searchMentions', 'createChannel', 'browseChannels', 'joinChannel',
  'addMembers', 'removeMember', 'openDm', 'home', 'setHomeDone', 'receipts', 'retryDispatch',
  'later', 'setLater', 'setLaterDone', 'drafts', 'saveDraft', 'forward',
] as const satisfies ReadonlyArray<keyof CompanyImApi>;

export const DEFAULT_PAGE_LIMIT = 50;
/** M4: a merged forward carries at most 50 messages. */
export const MAX_FORWARD = 50;
export const MAX_PAGE_LIMIT = 100;
const ENTITY_ID = /^[A-Za-z0-9_.~-]{1,64}$/;
const LOCAL_BOT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isEntityId(value: string): boolean { return ENTITY_ID.test(value); }

/** S6 paging: at most one of before_id / after_id, limit an integer 1–100 (default 50). */
export function normalizePage(page: ImPage = {}): ImResult<Required<Pick<ImPage, 'limit'>> & ImPage> {
  const { before_id, after_id } = page;
  const limit = page.limit ?? DEFAULT_PAGE_LIMIT;
  if (before_id !== undefined && after_id !== undefined) return fail('INVALID_ARGUMENT');
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) return fail('INVALID_ARGUMENT');
  for (const id of [before_id, after_id]) if (id !== undefined && !isEntityId(id)) return fail('INVALID_ARGUMENT');
  return { ok: true, value: { limit, ...(before_id ? { before_id } : {}), ...(after_id ? { after_id } : {}) } };
}

/** S5 bot selection: 1–100 unique local bot ids. */
export function validBotSelection(ids: string[]): boolean {
  return ids.length >= 1 && ids.length <= 100 && new Set(ids).size === ids.length && ids.every(id => LOCAL_BOT_ID.test(id));
}
