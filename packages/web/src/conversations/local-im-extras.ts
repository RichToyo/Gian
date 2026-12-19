/**
 * Local IM (0.8 M1–M4) pieces the Host does not serve yet, as one typed
 * seam beside the conversation adapter. Every method is gated by
 * `supports(capability)`, so the UI hides or disables what the configured
 * adapter cannot serve and never pretends a write reached the Host. The
 * harness and tests install the in-memory fixture (local-im-extras-mock.ts).
 *
 * Capability → the backend row it waits on (work/reports/ui-080-coverage.md):
 * - `mentions`: owner @mentions across local IM for Home (M1.H1).
 * - `phases`: the full local receipt ladder per bot and message (🤔 🤖 🙋;
 *   M2.H). Without it the chips come from the stored deliveries alone
 *   (👀 accepted, 🔨 generic working, ✅ done, ❌ failed).
 * - `edit`: editing the owner's own sent messages (Option A: revised local
 *   context, no re-run; remote bots keep the original, I5) — M1.H2.
 * - `capture`: a region screenshot attached to an IM composer (channel and
 *   optional thread root) — M1.H3.
 * - `translation`: IM-scoped read and pre-send translation with the
 *   original kept beside the sent message (today's translation routes take
 *   session IDs) — M1.H2.
 * - `later`: message-level saved items (Save for later, Done, Completed) — M4.H.
 * - `forward`: a merged forward (note + structured transcript) into a DM,
 *   channel or thread, local and remote bots alike (P4) — M4.H.
 * Drafts need no capability: per-root scope drafts (scope-memory.ts) stay
 * responsive in memory and synchronize their text with the Host.
 */
import { createContext, useContext } from 'react';
import type { ConversationActor } from './shared-types.js';

export type LocalImCapability = 'mentions' | 'phases' | 'edit' | 'delete' | 'capture' | 'translation' | 'later' | 'forward';

/** A message saved for later (PRD §4.2 Later). */
export interface LaterItem {
  id: string;
  channelId: string;
  /** The thread it is in; null: the conversation's top level. */
  rootId: string | null;
  entryId: string;
  author: ConversationActor;
  text: string;
  at: number;
  savedAt: number;
  done: boolean;
}

/** One forwarded message in a merged forward's transcript. */
export interface ForwardedMessage { entryId: string; author: ConversationActor; at: number; text: string }
export interface ForwardInput {
  target: { channelId: string; rootId: string | null };
  note: string;
  mentionedBotIds: string[];
  source: { channelId: string; title: string; kind: 'dm' | 'group' };
  messages: ForwardedMessage[];
}
/** A merged forward as the target conversation shows it. */
export interface ForwardCard extends ForwardInput { id: string; at: number }

/** A translation for IM: the text in the target language and the pair. */
export interface LocalTranslation { text: string; from: string; to: string }
/** A message sent translated: what the owner wrote, kept beside it (the Original block). */
export interface LocalOriginal { entryId: string; original: string; from: string; to: string }

/** A saved edit of an owner message (shown with "(edited)"). */
export interface LocalEdit { entryId: string; text: string; editedAt: number }

/** A soft-deleted owner message (rendered as a tombstone). */
export interface LocalDelete { entryId: string; deletedAt: number }

/** A bot's turn on one message (PRD §4.5 A). */
export type ReceiptPhase = 'picked_up' | 'thinking' | 'working' | 'delegating' | 'needs_you' | 'done' | 'failed';

/** A bot's current phase for one message of a conversation. */
export interface LocalPhase { entryId: string; botId: string; phase: ReceiptPhase }

/** An @mention of the owner in a local channel, DM or thread (Home). */
export interface LocalMention {
  id: string;
  channelId: string;
  /** The thread it is in; null: the conversation's top level. */
  rootId: string | null;
  entryId: string;
  author: ConversationActor;
  text: string;
  at: number;
}

export interface LocalImExtras {
  supports(capability: LocalImCapability): boolean;
  /** Mentions of the owner, newest first. */
  mentions(signal?: AbortSignal): Promise<LocalMention[]>;
  /** The current phase of each bot on the conversation's messages (M2.H). */
  phases(channelId: string, signal?: AbortSignal): Promise<LocalPhase[]>;
  /** The saved edits of the owner's messages in a conversation. */
  edits(channelId: string, signal?: AbortSignal): Promise<LocalEdit[]>;
  /** Saves an edit: the Host updates the message and the local bots' context, never waking them (Option A). */
  edit(channelId: string, entryId: string, text: string): Promise<LocalEdit>;
  /** Soft-deletes the owner's own message, leaving a tombstone placeholder. */
  delete(channelId: string, entryId: string): Promise<LocalDelete>;
  /** Starts a region capture for this composer; null when the owner cancels. */
  capture(target: { channelId: string; rootId: string | null }): Promise<File | null>;
  translationState?(channelId: string, signal?: AbortSignal): Promise<{ enabled: boolean }>;
  setTranslation?(channelId: string, enabled: boolean): Promise<{ enabled: boolean }>;
  /** Translates for reading (a message) or before sending (the composer's words). */
  translate(input: { channelId: string; entryId?: string; text: string; purpose: 'read' | 'send'; to: string }, signal?: AbortSignal): Promise<LocalTranslation>;
  /** The originals of the conversation's messages that were sent translated. */
  originals(channelId: string, signal?: AbortSignal): Promise<LocalOriginal[]>;
  /** Keeps a translated send's original with its message. */
  recordOriginal(channelId: string, original: LocalOriginal): Promise<void>;
  laterItems(signal?: AbortSignal): Promise<LaterItem[]>;
  saveLater(item: Omit<LaterItem, 'id' | 'savedAt' | 'done'>): Promise<LaterItem>;
  setLaterDone(id: string, done: boolean): Promise<void>;
  removeLater(id: string): Promise<void>;
  /** Sends one merged message: the note, then the card; the bots receive the full transcript. */
  forward(input: ForwardInput): Promise<ForwardCard>;
  /** The merged forwards a conversation received. */
  forwards(channelId: string, signal?: AbortSignal): Promise<ForwardCard[]>;
}

export class LocalImUnsupported extends Error {
  constructor(readonly capability: LocalImCapability) {
    super(`The Host does not serve ${capability} for local IM yet.`);
    this.name = 'LocalImUnsupported';
  }
}

/** The production seam: nothing is served yet. */
export const unsupportedLocalImExtras: LocalImExtras = {
  supports: () => false,
  mentions: () => Promise.reject(new LocalImUnsupported('mentions')),
  phases: () => Promise.reject(new LocalImUnsupported('phases')),
  edits: () => Promise.reject(new LocalImUnsupported('edit')),
  edit: () => Promise.reject(new LocalImUnsupported('edit')),
  delete: () => Promise.reject(new LocalImUnsupported('delete')),
  capture: () => Promise.reject(new LocalImUnsupported('capture')),
  translate: () => Promise.reject(new LocalImUnsupported('translation')),
  originals: () => Promise.reject(new LocalImUnsupported('translation')),
  recordOriginal: () => Promise.reject(new LocalImUnsupported('translation')),
  laterItems: () => Promise.reject(new LocalImUnsupported('later')),
  saveLater: () => Promise.reject(new LocalImUnsupported('later')),
  setLaterDone: () => Promise.reject(new LocalImUnsupported('later')),
  removeLater: () => Promise.reject(new LocalImUnsupported('later')),
  forward: () => Promise.reject(new LocalImUnsupported('forward')),
  forwards: () => Promise.reject(new LocalImUnsupported('forward')),
};

let configured: LocalImExtras = unsupportedLocalImExtras;

/** Installs the adapter the app uses (the harness installs the fixture). */
export function configureLocalImExtras(extras: LocalImExtras | null): void {
  configured = extras ?? unsupportedLocalImExtras;
}

export const localImExtras = (): LocalImExtras => configured;

/** Lets a subtree (a test, a harness scene) use another adapter. */
export const LocalImExtrasContext = createContext<LocalImExtras | null>(null);
export const useLocalImExtras = (): LocalImExtras => useContext(LocalImExtrasContext) ?? configured;
