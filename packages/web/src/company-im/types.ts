/**
 * Web-local copies of the company IM Host shapes. They mirror
 * `packages/shared/src/company-im.ts` on the S3/S5/S6 branches
 * (`feat/0.8-im-enrollment-api` @ 8524700, `feat/0.8-im-bot-lifecycle` @
 * 995264d, `feat/0.8-im-room-reads` @ 6b31dca) and are copied, not imported,
 * so the UI does not depend on unmerged branches. Field names keep the Host's
 * wire spelling (snake_case, plus S3's camelCase `connectionState`).
 *
 * Types marked "UI-only" have no Host route yet; see README.md.
 */

import type { IdentityLook } from '../identity/looks.js';

export type ImConnectionState = 'disconnected' | 'connecting' | 'syncing' | 'connected' | 'reconnecting' | 'auth_failed';

export interface ImIdentity { id: string; handle: string; display_name: string }

export type ImStatus =
  | { state: 'disabled' }
  | { state: 'unenrolled' }
  | {
    state: 'enrolled';
    server_url: string;
    connectionState: ImConnectionState;
    device_id: string;
    device_label: string;
    member: ImIdentity;
  };
export type ImEnrolledStatus = Extract<ImStatus, { state: 'enrolled' }>;

export interface ImEnrollInput { server_url: string; enrollment_code: string; device_label: string }

export type ImBotSyncState = 'unpublished' | 'publishing' | 'unsynced' | 'ambiguous' | 'active' | 'pending_offboard';
export interface ImBotSync {
  local_bot_id: string;
  sync_state: ImBotSyncState;
  /** Opt-in flag: when true, the owner's private DM with this bot syncs to Remote Web. */
  dm_sync_enabled?: boolean;
  /** Local DM conversation ID for this bot when known/synced (used to trigger backfill). */
  dm_conversation_id?: string | null;
  /** UI-only (R6.H): the handle the server holds or proposed; S5 returns id and state only. */
  handle?: string | null;
  /** UI-only (R6.H): the bot's name, kept for a deleted bot whose removal is pending. */
  display_name?: string | null;
  /** UI-only (R6.H): a definitive publish failure. The bot stays local (`unpublished`); not the same as `ambiguous`. */
  failure?: ImBotFailure | null;
}
export interface ImBotDmSyncResult {
  local_bot_id: string;
  enabled: boolean;
  conversation_id?: string;
  remote_id?: string;
}
export interface ImBackfillResult {
  imported: number;
  existing: number;
  skipped: number;
  unsupported: boolean;
  total: number;
}
/** A publish the server refused outright, per bot (R6-X1). */
export type ImBotFailure =
  | { code: 'HANDLE_ALREADY_TAKEN'; handle: string }
  | { code: 'PUBLISH_FAILED'; message?: string };
export interface ImBots { bots: ImBotSync[] }
export interface ImRemoval { state: 'disconnected' | 'unenrolled' }

export interface ImMember {
  id: string;
  kind: 'human' | 'bot';
  status: 'active' | 'offboarded';
  handle: string;
  display_name: string;
  host_label: string | null;
  is_local: boolean;
  /** UI-only: a member who can read but not post. Not in S6 (mock only). */
  access?: 'read_only';
  /** Optional metadata returned by the Host (e.g. uploaded look or avatar URL). */
  metadata?: { look?: IdentityLook | null; avatar_url?: string | null } | null;
}
export interface ImMembers { members: ImMember[] }

export interface ImMessage {
  id: string;
  conversation_id: string;
  sender_member_id: string;
  root_id: string | null;
  body: string;
  mentions: string[];
  reply_count: number;
  last_reply_at: string | null;
  created_at: string;
  /** UI-only: set by the mock's edit stub. Not in S6. */
  edited_at?: string | null;
  /** UI-only (M4): a merged forward carried by this message. Not in S6. */
  forward?: ImForwardCard | null;
}
export interface ImForwardCard {
  source_conversation_id: string;
  source_title: string;
  /** Optional: the source conversation's kind (else a `#` title means a channel). */
  source_kind?: 'channel' | 'dm' | 'group';
  messages: Array<{ sender_member_id: string; body: string; created_at: string }>;
}
export interface ImMessages { messages: ImMessage[]; has_more: boolean }
export interface ImThread extends ImMessages { root_id: string }

export interface ImReadCursor {
  conversation_id: string;
  member_id: string;
  last_read_message_id: string | null;
  last_read_at: string | null;
  updated_at: string;
}
export interface ImRead { read_cursor: ImReadCursor }

export interface ImCapabilities { text: true; mentions: true; threads: true; read_state: true }

export interface ImConversation {
  id: string;
  kind: 'channel' | 'dm';
  name: string | null;
  topic: string | null;
  member_ids: string[];
  created_at: string;
  last_message_at: string | null;
  archived_at: string | null;
}
export interface ImConversationSummary {
  conversation: ImConversation;
  last_message: ImMessage | null;
  read_cursor: ImReadCursor | null;
}
export interface ImConversations {
  conversations: ImConversationSummary[];
  total: number;
  has_more: boolean;
  capabilities: ImCapabilities;
}
export interface ImConversationDetails {
  conversation: ImConversation;
  members: ImMember[];
  read_cursors: ImReadCursor[];
  capabilities: ImCapabilities;
}

/** Paging for the S6 list reads: at most one cursor, limit 1–100, default 50. */
export interface ImPage { before_id?: string; after_id?: string; limit?: number }

// ---- UI-only shapes (no Host route yet; see README.md) ----

export interface ImSendInput { body: string; root_id?: string | null; mentions?: string[]; also_send_to_channel?: boolean }
/** `pending`: accepted locally, not yet confirmed; `unknown`: the outcome is ambiguous. */
export type ImDelivery = 'sent' | 'pending' | 'unknown';
export interface ImSendResult { message: ImMessage; delivery: ImDelivery }
export interface ImReaction { emoji: string; member_ids: string[] }
export interface ImMentionCandidate { member: ImMember; conversation_member: boolean }
export interface ImCreateChannelInput { name: string; topic?: string; member_ids: string[] }
export type ImHomeKind = 'needs_you' | 'mention' | 'thread_reply';
/** M2 receipts: the local phase ladder (B2); remote Bots get 👀 → 🔨 → ✅/❌ plus dispatch lines. */
export type ImReceiptPhase = 'picked_up' | 'thinking' | 'working' | 'delegating' | 'needs_you' | 'done' | 'failed';
/** 0.7.7 dispatch states for a remote Bot (P1: Paused and Cancelled are plain lines too). */
export type ImDispatch = 'failed' | 'queued' | 'offline' | 'paused' | 'cancelled';
export interface ImReceipt {
  message_id: string;
  bot_member_id: string;
  phase: ImReceiptPhase | null;
  dispatch: ImDispatch | null;
  queue_position: number | null;
  status_detail?: string;
  updated_at: string;
}
/** M4: a message saved for later (P5: message-level Later). */
export interface ImLaterItem { id: string; conversation_id: string; message: ImMessage; saved_at: string; done: boolean }
/** M4: an unsent composer, saved on the host as you type. `root_id` set = a thread reply draft. */
export interface ImDraft { conversation_id: string; root_id: string | null; body: string; updated_at: string }
export interface ImForwardInput { source_conversation_id: string; message_ids: string[]; destination_conversation_id: string; note?: string }
export interface ImHomeItem {
  id: string;
  kind: ImHomeKind;
  conversation_id: string;
  message: ImMessage;
  done: boolean;
}
