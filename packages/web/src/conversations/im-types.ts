/**
 * Host IM wire shapes the local IM still reads (`/api/im/*` on the local
 * imv2 engine): members, messages, forwards, Home, Later, drafts and the
 * receipt phase ladder. Field names keep the Host's wire spelling
 * (snake_case).
 *
 * v0.8.4 moved these here from the removed Company IM adapter
 * (`src/company-im/types.ts`); the shapes are unchanged.
 */

import type { IdentityLook } from '../identity/looks.js';

export interface ImMember {
  id: string;
  kind: 'human' | 'bot';
  status: 'active' | 'offboarded';
  handle: string;
  display_name: string;
  host_label: string | null;
  is_local: boolean;
  /** A member who can read but not post. */
  access?: 'read_only';
  /** Optional metadata returned by the Host (e.g. uploaded look or avatar URL). */
  metadata?: { look?: IdentityLook | null; avatar_url?: string | null } | null;
}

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
  edited_at?: string | null;
  /** A merged forward carried by this message. */
  forward?: ImForwardCard | null;
}

export interface ImForwardCard {
  source_conversation_id: string;
  source_title: string;
  /** Optional: the source conversation's kind (else a `#` title means a channel). */
  source_kind?: 'channel' | 'dm' | 'group';
  messages: Array<{ sender_member_id: string; body: string; created_at: string }>;
}

export type ImHomeKind = 'needs_you' | 'mention' | 'thread_reply';

/** Receipts: the local phase ladder; remote Bots get 👀 → 🔨 → ✅/❌ plus dispatch lines. */
export type ImReceiptPhase = 'picked_up' | 'thinking' | 'working' | 'delegating' | 'needs_you' | 'done' | 'failed';

/** A message saved for later (message-level Later). */
export interface ImLaterItem { id: string; conversation_id: string; message: ImMessage; saved_at: string; done: boolean }

/** An unsent composer, saved on the host as you type. `root_id` set = a thread reply draft. */
export interface ImDraft { conversation_id: string; root_id: string | null; body: string; updated_at: string }

export interface ImHomeItem {
  id: string;
  kind: ImHomeKind;
  conversation_id: string;
  message: ImMessage;
  done: boolean;
}
