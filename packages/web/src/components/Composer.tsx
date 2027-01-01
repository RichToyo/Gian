import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Crop, MessageSquare, Paperclip } from 'lucide-react';
import type { ApprovalMode, ComposerDocument, ComposerReferenceSegment, ConfigOption, ConfigValue, Executor, MessageContextItem, PickComposerResourcesResult, NativeConfigValue, ProductExecutor, ProxyModeCapabilities, Session, SlashCommand, ThinkingEffort } from '@gian/shared';
import { MAX_MESSAGE_CONTEXT_ITEMS, attachmentReferenceNumbers, catalogOptionUsesProviderNativeMode, composerDocumentUserText, isApprovalMode, normalizeComposerDocument, numberImageAttachmentLabels, usesCliCapabilitySurface, usesNativeExecutorConfig } from '@gian/shared';
import { MAX_FILE_BYTES, dedupeAttachmentName, fmtBytes, isNativeImageMime, servedAttachmentUrl } from '../attachments.js';
import type { UploadedAttachment } from '../api.js';
import {
  loadNativeConfig,
  loadResolvedProxyCatalog,
  loadSessionSlashCommands,
} from '../api.js';
import { desktopBridge } from '../desktop-bridge.js';
import { useT } from '../i18n/index.js';
import { comboDisplayParts } from '../shortcut-prefs.js';
// Runtime import (not `import type`): registering message.uploadAttachment
// on the product registry is a module side effect.
import { type UploadAttachmentInput } from '../operations/message.js';
import {
  useOperationDispatchOptional,
  useOperationStoreOptional,
  useSessionOperationPending,
  waitForRunSettle,
} from '../operations/use-operations.js';
import '../operations/context.js';
import { useLatestState } from '../utils/use-latest-state.js';
import { agentLook } from '../transcript/authors.js';
import { ImageZoomContext } from '../transcript/items.js';
import { publishScreenshotTarget, startScreenshotCapture } from '../screenshot-target.js';
import { AgentLogo } from './AgentLogo.js';
import { ContextUsageIndicator } from './composer/context-usage-indicator.js';
import {
  ContextReferencePopover,
  REFERENCE_ICONS,
  ReferencePopover,
  ReferencePopoverHead,
  useHoverPreview,
} from './composer/reference-popover.js';
import type { ReferenceAnchor } from './composer/reference-popover.js';
import {
  asAttachments,
  composerReferenceIds,
  contextReferenceKind,
  contextReferenceLabel,
  draftContextItems,
  EMPTY_DOCUMENT,
  legacyDocument,
} from './composer/draft-document.js';
import { forgetDraft, readStoredDraft, storeDraft, wordsCameBack } from './composer/draft-store.js';
import { InlineComposerEditor } from './composer/InlineComposerEditor.js';
import { joinDocuments, joinThings, useSharedDraft } from './composer/shared-draft.js';
import { foldersInWords, inWords, useComposerDraft, useStoredDraft } from './composer/use-composer-draft.js';
import { addSessionReference, takeLongPaste, type MessageThings } from './composer/message-things.js';
import { SessionReferencePicker } from './composer/session-reference-picker.js';
import { useCommandSource } from './composer/suggest-sources.js';
import { ComposerBox } from './composer/ComposerBox.js';
import { canAsk, kindsOf, pathOf, useLongWait, type DroppedFile } from './composer/local-things.js';
import { pastedFiles } from './composer/paste.js';
import { AddButton, SendGroup, useFormatting, WriteTools, type AddItem, type SendWay } from './composer/write-tools.js';
import { catalogEntries, catalogSummary, ComposerOptions, nativeOption, type ComposerOption, type OptionChoice } from './composer/composer-options.js';
import {
  applyResolvedDefaults,
  applySpecialCatalogRoles,
  claudeModelFamily,
  composerConfigValues,
  composerModeLabel,
  composerModeOptions,
  defaultEffort,
  defaultModel,
  effortLabel,
  fetchCatalogCached,
  fetchModelsCached,
  fetchModesCached,
  fetchSteerCached,
  fetchSlashCached,
  fetchWorkingTreeFilesCached,
  filterFileOptions,
  getCatalogCached,
  getModelsCached,
  getModesCached,
  getSlashCached,
  inputTypeAdvertised,
  mergeTurnCatalog,
  displayModelsFromCatalog,
  optionByRole,
  optionEnabled,
  optionVisible,
  SLASH_CACHE_INVALIDATED_EVENT,
  modelLabel,
  nativeOptionRole,
  supportedEfforts,
} from './composer/capabilities.js';
import type { ProxyModel } from './composer/capabilities.js';
import { FileChip, ImageTile } from '../im-composer/ImChips.js';
import { Alert, tip } from '../ui/index.js';
import { cx } from '../ui/cx.js';
import { whenComposed } from '../ui/LiveInput.js';
export { ContextUsageIndicator } from './composer/context-usage-indicator.js';

/** v4 adds an ordered text/reference document to v3 resources. */
const DRAFT_KEY_PREFIX = 'gian.composer.draft.v4.';
const V3_DRAFT_KEY_PREFIX = 'gian.composer.draft.v3.';
const V2_DRAFT_KEY_PREFIX = 'gian.composer.draft.v2.';
const LEGACY_DRAFT_KEY_PREFIX = 'gian.composer.draft.v1.';
const draftKey = (sessionId: string) => `${DRAFT_KEY_PREFIX}${sessionId}`;
const v3DraftKey = (sessionId: string) => `${V3_DRAFT_KEY_PREFIX}${sessionId}`;
const v2DraftKey = (sessionId: string) => `${V2_DRAFT_KEY_PREFIX}${sessionId}`;
const legacyDraftKey = (sessionId: string) => `${LEGACY_DRAFT_KEY_PREFIX}${sessionId}`;

export interface DraftAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  /** Absolute path in the host attachment store (upload already done). */
  path: string;
}

/** A session's draft as it is stored. */
export interface ComposerDraft {
  text: string;
  document: ComposerDocument;
  attachments: DraftAttachment[];
  contextItems: MessageContextItem[];
}

const EMPTY_DRAFT: ComposerDraft = {
  text: '',
  document: EMPTY_DOCUMENT,
  attachments: [],
  contextItems: [],
};


function appendReference(
  document: ComposerDocument,
  reference: Omit<ComposerReferenceSegment, 'type'>,
): ComposerDocument {
  if (document.segments.some(segment => segment.type === 'reference' && segment.id === reference.id)) {
    return document;
  }
  return normalizeComposerDocument({
    version: 1,
    segments: [...document.segments, { type: 'reference', ...reference }, { type: 'text', text: ' ' }],
  }) ?? document;
}

function readDraft(sessionId: string): ComposerDraft {
  try {
    const parsed = (readStoredDraft(draftKey(sessionId))
      ?? readStoredDraft(v3DraftKey(sessionId))
      ?? readStoredDraft(v2DraftKey(sessionId))) as Partial<ComposerDraft> | null;
    if (parsed) {
      const contextItems = draftContextItems(parsed.contextItems);
      const attachments = Array.isArray(parsed.attachments)
        ? parsed.attachments.flatMap((attachment): DraftAttachment[] => {
            if (
              !attachment
              || typeof attachment.path !== 'string'
              || typeof attachment.name !== 'string'
              || typeof attachment.mime !== 'string'
            ) return [];
            return [{
              id: typeof attachment.id === 'string' ? attachment.id : crypto.randomUUID(),
              path: attachment.path,
              name: attachment.name,
              mime: attachment.mime,
              size: typeof attachment.size === 'number' ? attachment.size : 0,
            }];
          })
        : [];
      const text = typeof parsed.text === 'string' ? parsed.text : '';
      return {
        text,
        document: normalizeComposerDocument(parsed.document)
          ?? legacyDocument(text, attachments, contextItems),
        attachments,
        contextItems,
      };
    }
    // Legacy v1 draft (plain text) — carried over once, then rewritten as v2.
    const legacy = localStorage.getItem(legacyDraftKey(sessionId));
    return legacy
      ? { text: legacy, document: legacyDocument(legacy, [], []), attachments: [], contextItems: [] }
      : EMPTY_DRAFT;
  } catch {
    return EMPTY_DRAFT;
  }
}
/** Whether an older version's draft is still to be written the new way. */
function hasOldDraft(sessionId: string): boolean {
  try { return [v3DraftKey, v2DraftKey, legacyDraftKey].some(keyOf => localStorage.getItem(keyOf(sessionId)) !== null); } catch { return false; }
}
function writeDraft(sessionId: string, draft: ComposerDraft): void {
  try {
    if (draft.document.segments.length > 0 || draft.attachments.length > 0 || draft.contextItems.length > 0) {
      storeDraft(draftKey(sessionId), draft);
    } else {
      forgetDraft(draftKey(sessionId));
    }
    localStorage.removeItem(legacyDraftKey(sessionId));
    localStorage.removeItem(v2DraftKey(sessionId));
    localStorage.removeItem(v3DraftKey(sessionId));
  } catch {
    // localStorage may be unavailable (privacy mode) — drafts become ephemeral.
  }
}

/** Window event the Composer listens for to pick up an externally-injected
 *  draft (e.g. the Changes inspector dropping a "commit and push" prompt into
 *  the active session's input for the user to review before sending). */
const COMPOSER_INJECT_EVENT = 'gian:composer-inject';
/** Asks a mounted Composer to store what it has not stored yet. */
const COMPOSER_STORE_EVENT = 'gian:composer-store';
let pendingComposerFocusSessionId: string | null = null;

/** A session's draft to add to: with everything typed so far, also what an
 *  open Composer has on screen but has not stored yet. */
function currentDraft(sessionId: string): ComposerDraft {
  try {
    window.dispatchEvent(new CustomEvent(COMPOSER_STORE_EVENT, { detail: { sessionId } }));
  } catch {
    // no window (SSR/tests): the stored draft is all there is.
  }
  return readDraft(sessionId);
}

/** Append `text` to the given session's draft and notify a mounted Composer
 *  to re-read it. The text is NOT auto-sent — it lands in the textarea so the
 *  user can edit/confirm. Appends (with a blank line) rather than clobbering an
 *  existing draft. */
export function injectComposerDraft(sessionId: string, text: string): void {
  const existing = currentDraft(sessionId);
  const next = existing.text ? `${existing.text}\n\n${text}` : text;
  const document = normalizeComposerDocument({
    version: 1,
    segments: [
      ...existing.document.segments,
      ...(existing.document.segments.length > 0 ? [{ type: 'text' as const, text: '\n\n' }] : []),
      { type: 'text' as const, text },
    ],
  }) ?? existing.document;
  writeDraft(sessionId, { ...existing, text: next, document });
  try {
    window.dispatchEvent(new CustomEvent(COMPOSER_INJECT_EVENT, {
      detail: { sessionId, kind: 'text' },
    }));
  } catch {
    // no window (SSR/tests) — the draft is still persisted for next mount.
  }
}

/** Add an already-uploaded screenshot to one exact Session draft. */
export function injectComposerAttachment(
  sessionId: string,
  attachment: Pick<UploadedAttachment, 'path' | 'name' | 'mime' | 'size'>,
  /** The box gets the keyboard with it. */
  focus = true,
): void {
  const existing = currentDraft(sessionId);
  const existingAttachment = existing.attachments.find(item => item.path === attachment.path);
  const nextAttachment: DraftAttachment = {
    id: existingAttachment?.id ?? crypto.randomUUID(),
    path: attachment.path,
    name: attachment.name,
    mime: attachment.mime,
    size: attachment.size,
  };
  const attachments = [
    ...existing.attachments.filter(item => item.path !== attachment.path),
    nextAttachment,
  ];
  writeDraft(sessionId, {
    ...existing,
    attachments,
    document: appendReference(existing.document, {
      id: nextAttachment.id,
      referenceType: 'attachment',
      label: nextAttachment.name,
    }),
  });
  if (focus) pendingComposerFocusSessionId = sessionId;
  try {
    window.dispatchEvent(new CustomEvent(COMPOSER_INJECT_EVENT, {
      detail: { sessionId, kind: 'attachment', attachment: nextAttachment, focus },
    }));
  } catch {
    // The draft and focus request are consumed when the Composer next mounts.
  }
}

/** Restore Gian-owned context cards into an existing Session draft. */
export function injectComposerContextItems(
  sessionId: string,
  contextItems: MessageContextItem[],
): boolean {
  if (contextItems.length === 0) return true;
  const existing = currentDraft(sessionId);
  const byId = new Map(existing.contextItems.map(item => [item.id, item]));
  for (const item of contextItems) byId.set(item.id, item);
  if (byId.size > MAX_MESSAGE_CONTEXT_ITEMS) return false;
  writeDraft(sessionId, {
    ...existing,
    contextItems: [...byId.values()],
    document: contextItems.reduce((document, item) => appendReference(document, {
      id: item.id,
      referenceType: 'context',
      label: contextReferenceLabel(item),
      ...(contextReferenceKind(item) ? { kind: contextReferenceKind(item) } : {}),
    }), existing.document),
  });
  pendingComposerFocusSessionId = sessionId;
  try {
    window.dispatchEvent(new CustomEvent(COMPOSER_INJECT_EVENT, {
      detail: { sessionId, kind: 'context', contextItems },
    }));
  } catch {
    // The draft is consumed when the Composer next mounts.
  }
  return true;
}

/** Restore an ordered draft after only part of a pre-session attachment batch
 *  uploaded. The caller has already removed failed attachment references. */
export function injectComposerDocumentDraft(
  sessionId: string,
  documentValue: ComposerDocument,
  attachments: DraftAttachment[],
  injectedContextItems: MessageContextItem[],
): void {
  const existing = currentDraft(sessionId);
  const document = normalizeComposerDocument({
    version: 1,
    segments: [
      ...existing.document.segments,
      ...(existing.document.segments.length > 0 && documentValue.segments.length > 0
        ? [{ type: 'text' as const, text: '\n\n' }]
        : []),
      ...documentValue.segments,
    ],
  }) ?? existing.document;
  const attachmentById = new Map(existing.attachments.map(item => [item.id, item]));
  for (const attachment of attachments) attachmentById.set(attachment.id, attachment);
  const contextById = new Map(existing.contextItems.map(item => [item.id, item]));
  for (const item of injectedContextItems) contextById.set(item.id, item);
  writeDraft(sessionId, {
    text: composerDocumentUserText(document),
    document,
    attachments: [...attachmentById.values()],
    contextItems: [...contextById.values()],
  });
  pendingComposerFocusSessionId = sessionId;
  try {
    window.dispatchEvent(new CustomEvent(COMPOSER_INJECT_EVENT, {
      detail: { sessionId, kind: 'text' },
    }));
  } catch {
    // The durable draft and focus request are consumed on the next mount.
  }
}

/** One draft of several, in their order, with a blank line between. */
export function joinDrafts(drafts: readonly ComposerDraft[]): ComposerDraft {
  const all: ComposerDocument = {
    version: 1,
    segments: drafts.map(draft => draft.document.segments).filter(segments => segments.length > 0)
      .flatMap((segments, index) => (index > 0 ? [{ type: 'text' as const, text: '\n\n' }, ...segments] : segments)),
  };
  const document = normalizeComposerDocument(all) ?? all;
  return {
    text: composerDocumentUserText(document),
    document,
    attachments: drafts.reduce<DraftAttachment[]>((some, draft) => joinThings(some, draft.attachments), []),
    contextItems: drafts.reduce<MessageContextItem[]>((some, draft) => joinThings(some, draft.contextItems), []),
  };
}

/** Words that were not taken before what has been written since; the same words stand there once. */
const putBefore = (back: ComposerDraft, now: ComposerDraft): ComposerDraft => (now.text.trim() === back.text.trim() && now.text.trim() !== '' ? now : joinDrafts([back, now]));

/** Words that went out of this session's box and were not taken: back before
 *  what has been written since. The box on screen keeps its caret and its
 *  focus. Says whether that box is on screen. `elsewhere`: another window does
 *  it and stores the draft; only the box here is told. */
export function returnToComposer(sessionId: string, back: ComposerDraft, elsewhere = false): boolean {
  const detail: { sessionId: string; kind: 'back'; back: ComposerDraft; elsewhere: boolean; box?: { onScreen: boolean } } = { sessionId, kind: 'back', back, elsewhere };
  window.dispatchEvent(new CustomEvent(COMPOSER_INJECT_EVENT, { detail }));
  if (detail.box || elsewhere) return detail.box?.onScreen ?? false;
  const draft = putBefore(back, readDraft(sessionId));
  wordsCameBack(draftKey(sessionId), draft.text);
  writeDraft(sessionId, draft);
  return false;
}

/** Delete an unsent draft owned by a newly-created transient route. */
export function discardComposerDraft(sessionId: string): void {
  try {
    forgetDraft(draftKey(sessionId));
    localStorage.removeItem(v2DraftKey(sessionId));
    localStorage.removeItem(v3DraftKey(sessionId));
    localStorage.removeItem(legacyDraftKey(sessionId));
  } catch {
    // localStorage may be unavailable; there is no persisted draft to clean.
  }
  if (pendingComposerFocusSessionId === sessionId) pendingComposerFocusSessionId = null;
}

interface PendingFile {
  /** Local id so React keys are stable even when name is duplicated. */
  id: string;
  /** Display filename (paste auto-generates `paste-{timestamp}.png`). */
  name: string;
  /** MIME from the source File — echoed up to App so the user_message item
   *  can carry it alongside the path. */
  mime: string;
  size: number;
  sizeLabel: string;
  /** Object URL for thumbnail preview. Composer revokes when the user
   *  removes the chip; on send, ownership transfers to App which revokes
   *  during user_message reconciliation. */
  previewUrl: string;
  /** Absolute path returned by the upload endpoint, or null while uploading. */
  path: string | null;
  /** True while the POST is in flight. */
  uploading: boolean;
  /** Set when the upload fails so the chip can show the error state. */
  error?: string;
  /** The desktop still looks whether it is a file or a folder: not on its way anywhere yet. */
  waiting?: true;
}

/** Rebuild composer chips from a persisted draft. The upload already happened
 *  (path is set), so the chip previews from the host-served URL — no object
 *  URL is created and `URL.revokeObjectURL` on it is a harmless no-op. */
function draftAttachmentsToPending(sessionId: string, attachments: DraftAttachment[]): PendingFile[] {
  return attachments.map(a => ({
    id: a.id,
    name: a.name,
    mime: a.mime,
    size: a.size,
    sizeLabel: fmtBytes(a.size),
    previewUrl: servedAttachmentUrl(sessionId, a.path),
    path: a.path,
    uploading: false,
  }));
}

/** Attachments worth persisting into the draft: fully uploaded, no error. */
function persistableDraftAttachments(files: PendingFile[]): DraftAttachment[] {
  return files
    .filter((f): f is PendingFile & { path: string } => f.path !== null && !f.uploading && !f.error)
    .map(f => ({ id: f.id, name: f.name, mime: f.mime, size: f.size, path: f.path }));
}

/** What is stored of a draft: the document and the resources its chips stand for. */
type DraftParts = readonly [document: ComposerDocument, files: PendingFile[], contextItems: MessageContextItem[]];
function storedDraft([document, files, contextItems]: DraftParts): ComposerDraft {
  const referenceIds = composerReferenceIds(document);
  return {
    text: composerDocumentUserText(document),
    document,
    attachments: persistableDraftAttachments(files.filter(file => referenceIds.has(file.id))),
    contextItems: contextItems.filter(item => referenceIds.has(item.id)),
  };
}

/** A concrete Claude id like `claude-opus-4-8` (synced from the native
 *  session) maps to its `opus`/`sonnet`/`haiku` alias family so the static
 *  alias menu can still highlight the matching row. Returns the input
 *  unchanged when it isn't a recognizable concrete claude id. */
export function Composer({
  session,
  onSend, onSendSkill, onStop, onQueueAdd, onSteer, onSetMode, onSetModel, onSetEffort,
  onSetNativeConfig, onSetTurnConfig, onSetServiceTier, canSteer, remoteReadyEpoch,
  disabled, running, executor, agentId = null,
  workspaceId,
  workingTree = null,
  footer,
  disabledSubmitBehavior = 'queue',
  variant = 'full',
  hideContextUsage = false,
  contextPercent = false,
  tools,
  placeholder,
  busyPlaceholder,
  readOnly = false,
  wrapTestId,
}: {
  session: Session;
  onSend: (
    text: string,
    opts?: {
      oneShotBypass?: boolean;
      /** Uploaded attachments for this turn. App owns the `previewUrl`s from
       *  this point — Composer must NOT revoke them; the optimistic echo
       *  reuses them until the server confirms with permanent URLs. */
      attachments?: Array<{
        path: string;
        name: string;
        mime: string;
        size: number;
        previewUrl: string;
      }>;
      contextItems?: MessageContextItem[];
      composerDocument?: ComposerDocument;
    },
  ) => void | Promise<void>;
  /** Dispatch a skill invocation directly (used for codex user/project skills
   *  — bypasses the input box so the skill runs as a structured input item
   *  rather than being sent as text). */
  onSendSkill: (name: string, path: string) => void;
  onStop: () => void;
  onQueueAdd: (
    text: string,
    attachments?: Array<{ path: string; name: string; mime: string; size?: number }>,
    contextItems?: MessageContextItem[],
    composerDocument?: ComposerDocument,
  ) => void;
  /** Mid-turn injection (`turn.steer`): Ctrl+Enter while a turn is running
   *  appends the draft to the ACTIVE turn instead of queueing it. Driven by
   *  the Proxy `turn.steer` capability via `canSteer`, not by executor id. */
  onSteer?: (
    text: string,
    opts?: {
      attachments?: Array<{ path: string; name: string; mime: string; size?: number }>;
      contextItems?: MessageContextItem[];
      composerDocument?: ComposerDocument;
    },
    /** The draft it was, to put it back when nobody takes it. */
    draft?: ComposerDraft,
  ) => void;
  onSetMode: (mode: ApprovalMode) => void;
  onSetModel: (model: string) => void;
  onSetEffort: (effort: ThinkingEffort | null) => void;
  onSetNativeConfig?: (configId: string, value: NativeConfigValue) => void;
  onSetTurnConfig?: (optionId: string, value: ConfigValue) => void;
  /** Shown when the catalog advertises `role=fast`, or as the Codex fallback
   *  until that option arrives. */
  onSetServiceTier?: (tier: 'fast' | null) => void;
  /** True when the attached Proxy advertised `turn.steer`. When omitted,
   *  Composer reads initialize capabilities from the executor catalog
   *  endpoint and falls back to the historical Codex-only behavior. */
  canSteer?: boolean;
  /** Changes each time a mirrored session's Host link becomes ready. The
   *  Agent's catalog, models, modes and steer support, when a read failed
   *  while the Host was unreachable, are read again then. */
  remoteReadyEpoch?: number;
  disabled: boolean;
  /** A turn is actually in flight — drives the Send→Stop toggle. Distinct
   *  from `disabled`, which also covers lock-out / pending-question. */
  running: boolean;
  /** What Enter does while it can't start a turn: the queue keeps it, the
   *  place takes it at once (a bot), or nothing goes. */
  disabledSubmitBehavior?: 'queue' | 'message' | 'block';
  executor: Executor;
  /** Owning Agent of the session — scopes capability caches to its CLI
   *  path; undefined resolves through the kind default. */
  agentId?: string | null;
  workspaceId?: string;
  /** Session's own working tree (never the breadcrumb override — the Host
   *  confines `file` context items to the session tree). Drives the `@`
   *  file-reference popover; omitted for restricted variants and Side Chat. */
  workingTree?: { id: string; path: string } | null;
  footer?: import('react').ReactNode;
  /** Restricted variants omit attachment, bypass, slash and screenshot
   *  actions. `fixed` renders all config as inherited; `sidechat` makes only
   *  Proxy-advertised Turn-bound controls interactive. */
  variant?: 'full' | 'fixed' | 'sidechat';
  /** The chat shows context use elsewhere. */
  hideContextUsage?: boolean;
  /** The context ring also shows its percentage (0.7.0 IDE shell). */
  contextPercent?: boolean;
  /** One more tool, after the ones for writing (the translate toggle). */
  tools?: React.ReactNode;
  /** Override the idle placeholder text (defaults to `composer.placeholder.idle`). */
  placeholder?: string;
  /** Override the DISABLED placeholder (defaults to `composer.placeholder.busy`,
   *  which mentions queueing — wrong for surfaces without a queue, e.g. the
   *  Side Chat dock whose disabled-submit behavior is 'block'). */
  busyPlaceholder?: string;
  /** Render the composer in a greyed-out, non-editable read-only state
   *  (e.g., bot-managed worker sessions). */
  readOnly?: boolean;
  /** Optional `data-testid` applied to `.composer-wrap`. */
  wrapTestId?: string;
}) {
  const t = useT();
  const fixed = variant !== 'full';
  const configurableSidechat = variant === 'sidechat';
  const [preparingSend, setPreparingSend] = useState(false);
  const preparingSendRef = useRef(false);
  const hardDisabled = readOnly || preparingSend || (disabled && disabledSubmitBehavior === 'block');
  /** What an agent offers never acts in a read-only composer (B-03). */
  const optionsDisabled = disabled || readOnly;
  const cliExecutor = usesCliCapabilitySurface(executor) ? executor : null;
  const zoomImage = useContext(ImageZoomContext);
  // Restore text AND already-uploaded attachments from the per-session draft —
  // before v2 only the text survived a session switch and the chips vanished
  // even though their uploads still existed in the host attachment store.
  const [initialDraft] = useState(() => readDraft(session.id));
  const draft = useComposerDraft(initialDraft.document);
  const { editorRef, document: composerDocument, text } = draft;
  const [pendingFiles, setPendingFiles, latestFiles] = useLatestState<PendingFile[]>(
    () => draftAttachmentsToPending(session.id, initialDraft.attachments),
  );
  const [contextItems, setContextItems, latestContextItems] = useLatestState<MessageContextItem[]>(initialDraft.contextItems);
  const latestParts = (): DraftParts => [draft.latest(), latestFiles(), latestContextItems()];
  const shownItems = (): MessageContextItem[] => inWords(draft.latest(), latestContextItems());
  const things: MessageThings = { editor: editorRef, shown: shownItems, add: item => setContextItems(previous => [...previous, item]), clearError: () => setContextError(null) };
  // Persist the draft on every text / attachment change so refreshes,
  // accidental closes and session switches don't lose unsent input. The
  // session-swap render-time block below swaps state to the incoming
  // session's draft, so this always writes against the current session id.
  const [draftIsKept] = useState(() => !hasOldDraft(session.id));
  const stored = useStoredDraft<DraftParts>(
    [composerDocument, pendingFiles, contextItems],
    latestParts,
    parts => writeDraft(session.id, storedDraft(parts)),
    [session.id],
    draftIsKept,
  );
  /** Words that another window puts back while somebody writes here: they wait until an input method has ended its word, or the box is left. */
  const comingBack = useRef<ComposerDraft[]>([]);
  // The same draft in the other windows: what they write comes here.
  const readParts = (): DraftParts => {
    const { document, attachments, contextItems: items } = readDraft(session.id);
    return [document, draftAttachmentsToPending(session.id, attachments), items];
  };
  const sharedDraft = useSharedDraft<DraftParts>(draftKey(session.id), {
    latest: () => comingBack.current.splice(0).reduce<DraftParts>((parts, back) => {
      const all = putBefore(back, storedDraft(parts));
      return [all.document, joinThings(draftAttachmentsToPending(session.id, back.attachments), parts[1]), joinThings(back.contextItems, parts[2])];
    }, latestParts()),
    read: readParts, show: showDraft,
    join: ([document, files, items], there, words) => [joinDocuments(document, there[0], words), joinThings(files, there[1]), joinThings(items, there[2])],
  });

  // Session swap: snapshot current draft under the OUTGOING session's key,
  // then load the INCOMING session's draft. We use the React-blessed
  // "adjust state during render" pattern so the textarea never paints the
  // outgoing draft against the incoming session id.
  const lastSessionRef = useRef(session.id);
  /** Monotonic generation for catalog.resolve requests; stale responses are
   *  dropped so an older model's overlay can never win a race. */
  const resolveGenerationRef = useRef(0);
  if (lastSessionRef.current !== session.id) {
    // Switching sessions invalidates every in-flight catalog.resolve: the
    // old session's overlay must never bleed into the new session's menu.
    resolveGenerationRef.current += 1;
    writeDraft(lastSessionRef.current, storedDraft(sharedDraft.outgoing()));
    for (const f of latestFiles()) URL.revokeObjectURL(f.previewUrl);
    const parts = readParts();
    lastSessionRef.current = session.id;
    if (hasOldDraft(session.id)) stored.mine(); else stored.took(parts);
    draft.record(parts[0]);
    setPendingFiles(parts[1]);
    setContextItems(parts[2]);
  }
  // Single-turn bypass: ⚡ button toggles. Cleared automatically after the
  // next send so it never persists across turns.
  const [oneShotBypass, setOneShotBypass] = useState(false);
  const [sessionPickerAnchor, setSessionPickerAnchor] = useState<Element | null>(null);
  const [activeReference, setActiveReference] = useState<{
    id: string;
    anchor: ReferenceAnchor;
    anchorEl: HTMLElement;
  } | null>(null);
  // Reference chips preview on hover AND click (2026-09-09 owner call):
  // hover opens after a short delay; a click pins the popover open.
  const referenceHover = useHoverPreview();
  const [resourcePicking, setResourcePicking] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);
  const [slashLoading, setSlashLoading] = useState(false);
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>(
    () => cliExecutor
      ? (getSlashCached(cliExecutor, workspaceId, agentId) ?? [])
      : [],
  );
  const [slashRefreshVersion, setSlashRefreshVersion] = useState(0);
  const [models, setModels] = useState<ProxyModel[]>(
    cliExecutor ? (getModelsCached(cliExecutor, agentId) ?? []) : [],
  );
  const [proxyModes, setProxyModes] = useState<ProxyModeCapabilities[]>(
    cliExecutor ? (getModesCached(cliExecutor, agentId) ?? []) : [],
  );
  const [fetchedSteer, setFetchedSteer] = useState<boolean | undefined>(undefined);
  const [catalog, setCatalog] = useState(() => getCatalogCached(executor, agentId) ?? {
    configOptions: [],
    input: [],
    slashCommands: [],
  });
  const [resolvedOverlay, setResolvedOverlay] = useState<{
    options?: ConfigOption[];
    defaults?: Record<string, ConfigValue>;
    error?: string | null;
  } | null>(null);

  function handleDocumentChange(nextDocument: ComposerDocument): void {
    draft.record(nextDocument);
    const referenceIds = composerReferenceIds(nextDocument);
    if (activeReference && !referenceIds.has(activeReference.id)) setActiveReference(null);
  }

  // `@` file-reference popover (editor-owned typeahead; data from the cached
  // working-tree file list). Disabled for restricted variants and once the
  // context-item cap is reached — a chip without a matching context item
  // would fail Host validation at send.
  const workingTreeId = workingTree?.id ?? null;
  const workingTreePath = workingTree?.path ?? null;
  const fileMentionEnabled = !fixed && !hardDisabled
    && workingTreeId !== null && workingTreePath !== null
    && inWords(composerDocument, contextItems).length < MAX_MESSAGE_CONTEXT_ITEMS;
  const handleFileQuery = useCallback(async (query: string) => {
    if (!workingTreeId || !workingTreePath) return [];
    const files = await fetchWorkingTreeFilesCached(workingTreeId);
    return filterFileOptions(files, query, workingTreePath);
  }, [workingTreeId, workingTreePath]);
  const handleFileReference = useCallback((file: { id: string; path: string; name: string }) => {
    setContextItems(previous => {
      if (previous.length >= MAX_MESSAGE_CONTEXT_ITEMS) return previous;
      if (previous.some(item => item.id === file.id)) return previous;
      return [...previous, { type: 'file', id: file.id, path: file.path, name: file.name }];
    });
  }, []);
  const steerEnabled = canSteer ?? fetchedSteer ?? executor === 'codex';
  const sessionNativeOptions = session.native_config_options ?? [];
  const [nativeOptions, setNativeOptions] = useState(sessionNativeOptions);
  // Pending session.stop run (Phase 2a): the Stop button flips to a stable
  // "stopping" state immediately and duplicate clicks are blocked — both by
  // this disabled state and by the dispatcher's duplicate pending guard.
  const stopping = useSessionOperationPending(session.id, 'session.stop');
  // Operation dispatch for attachment uploads (Phase 2b,
  // message.uploadAttachment). Null only when no operation provider is
  // mounted (standalone test renders) — uploads then fail the chip visibly.
  const dispatch = useOperationDispatchOptional();
  const operationStore = useOperationStoreOptional();
  const screenshotAvailable = !!desktopBridge()?.screenshot;
  const resourcePickerAvailable = !!desktopBridge()?.resources;

  // Fetch model list lazily per executor; cached.
  useEffect(() => {
    if (!cliExecutor) {
      setModels([]);
      return;
    }
    const cached = getModelsCached(cliExecutor, agentId);
    if (cached) {
      setModels(cached);
      return;
    }
    let alive = true;
    void fetchModelsCached(cliExecutor, agentId)
      .then(list => { if (alive) setModels(list); })
      .catch(() => {
        // Keep rendering the session with its persisted model/effort. The
        // capability menu can retry the next time this executor is mounted,
        // or its Host link becomes ready.
        if (alive) setModels([]);
      });
    return () => { alive = false; };
  }, [cliExecutor, agentId, remoteReadyEpoch]);

  // Fetch the session-mode vocabulary lazily per executor; cached. Until it
  // resolves (or if it fails) the mode dropdown uses the built-in lists.
  useEffect(() => {
    if (!cliExecutor) {
      setProxyModes([]);
      return;
    }
    const cached = getModesCached(cliExecutor, agentId);
    if (cached) {
      setProxyModes(cached);
      return;
    }
    let alive = true;
    void fetchModesCached(cliExecutor, agentId)
      .then(list => { if (alive) setProxyModes(list); })
      .catch(() => {
        // Keep rendering the built-in mode lists; the fetch retries the next
        // time this executor's composer is mounted, or its Host link becomes
        // ready.
        if (alive) setProxyModes([]);
      });
    return () => { alive = false; };
  }, [cliExecutor, agentId, remoteReadyEpoch]);

  useEffect(() => {
    const cached = getCatalogCached(executor, agentId);
    if (cached) {
      setCatalog(cached);
      return;
    }
    let alive = true;
    void fetchCatalogCached(executor, agentId)
      .then(next => {
        if (!alive) return;
        setCatalog(next);
      })
      .catch(() => {
        if (!alive) return;
        setCatalog({ configOptions: [], input: [], slashCommands: [] });
      });
    return () => { alive = false; };
  }, [executor, agentId, remoteReadyEpoch]);

  useEffect(() => {
    if (canSteer !== undefined) {
      setFetchedSteer(undefined);
      return;
    }
    let alive = true;
    void fetchSteerCached(executor, agentId)
      .then(advertised => { if (alive) setFetchedSteer(advertised); })
      .catch(() => { if (alive) setFetchedSteer(undefined); });
    return () => { alive = false; };
  }, [executor, agentId, canSteer, remoteReadyEpoch]);

  useEffect(() => {
    setResolvedOverlay(null);
  }, [session.id, executor]);

  const catalogReady = catalog.configOptions.length > 0
    || session.turn_config_options !== undefined;
  const showNativeFallback = !catalogReady && usesNativeExecutorConfig(executor);

  // Fetch slash commands lazily; keyed by (executor, workspaceId); cached.
  useEffect(() => {
    // The fixed variant has no slash UI — skip session slash discovery
    // entirely (for a Side Chat composer the per-session REST endpoint does
    // not even exist on the route).
    if (fixed) return;
    if (catalogReady) {
      let alive = true;
      setSlashCommands(catalog.slashCommands);
      setSlashLoading(true);
      void loadSessionSlashCommands(session.id)
        .then(list => {
          if (!alive) return;
          setSlashCommands(list);
          setSlashLoading(false);
        })
        .catch(() => {
          if (!alive) return;
          setSlashCommands(catalog.slashCommands);
          setSlashLoading(false);
        });
      return () => { alive = false; };
    }
    if (usesNativeExecutorConfig(executor)) {
      let alive = true;
      setSlashCommands([]);
      setSlashLoading(true);
      void loadSessionSlashCommands(session.id)
        .then(list => {
          if (!alive) return;
          setSlashCommands(list);
          setSlashLoading(false);
        })
        .catch(() => {
          if (!alive) return;
          setSlashCommands([]);
          setSlashLoading(false);
        });
      return () => { alive = false; };
    }
    if (!usesCliCapabilitySurface(executor)) {
      // Catalog-driven agents without a resolved catalog (e.g. the ZCode
      // bootstrap) expose no CLI slash surface at all.
      setSlashCommands([]);
      setSlashLoading(false);
      return;
    }
    const cached = getSlashCached(executor, workspaceId, agentId);
    if (cached) {
      setSlashCommands(cached);
      setSlashLoading(false);
      return;
    }
    let alive = true;
    // Never render commands from the previous executor/workspace while this
    // key is loading. Without the reset, a fast `/` could expose and invoke a
    // command belonging to the session the user just left.
    setSlashCommands([]);
    setSlashLoading(true);
    void fetchSlashCached(executor, workspaceId, agentId)
      .then(list => {
        if (!alive) return;
        setSlashCommands(list);
        setSlashLoading(false);
      })
      .catch(() => {
        if (!alive) return;
        setSlashCommands([]);
        setSlashLoading(false);
      });
    return () => { alive = false; };
  }, [catalogReady, catalog.slashCommands, executor, agentId, fixed, session.id, workspaceId, slashRefreshVersion]);

  useEffect(() => {
    if (catalogReady || !usesCliCapabilitySurface(executor) || !workspaceId) return;
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent).detail as { workspaceId?: unknown } | undefined;
      if (detail?.workspaceId === workspaceId) {
        setSlashRefreshVersion(version => version + 1);
      }
    };
    window.addEventListener(SLASH_CACHE_INVALIDATED_EVENT, refresh);
    return () => window.removeEventListener(SLASH_CACHE_INVALIDATED_EVENT, refresh);
  }, [catalogReady, executor, workspaceId]);

  useEffect(() => {
    if (catalogReady || !usesNativeExecutorConfig(executor)) return;
    const update = (event: Event) => {
      const detail = (event as CustomEvent).detail as
        | { sessionId?: unknown; commands?: unknown }
        | undefined;
      if (detail?.sessionId !== session.id || !Array.isArray(detail.commands)) return;
      setSlashCommands(detail.commands as SlashCommand[]);
    };
    window.addEventListener('gian:session-slash-commands', update);
    return () => window.removeEventListener('gian:session-slash-commands', update);
  }, [catalogReady, executor, session.id]);

  useEffect(() => {
    setNativeOptions(sessionNativeOptions);
  }, [session.id, session.native_config_options]);

  useEffect(() => {
    if (fixed || !showNativeFallback || sessionNativeOptions.length > 0) return;
    let alive = true;
    void loadNativeConfig(session.id)
      .then(snapshot => {
        if (alive && snapshot) setNativeOptions(snapshot.options);
      })
      .catch(() => {
        // Session content remains usable while native config is unavailable.
      });
    return () => { alive = false; };
  }, [fixed, showNativeFallback, executor, session.id, sessionNativeOptions.length]);

  const mergedOptions = mergeTurnCatalog(catalog.configOptions, session.turn_config_options);
  const viewOptions = resolvedOverlay?.options ?? mergedOptions;
  const configValues = applyResolvedDefaults(
    composerConfigValues(session, viewOptions),
    resolvedOverlay?.defaults,
  );
  const catalogModelOption = optionByRole(viewOptions, 'model')
    ?? optionByRole(mergedOptions, 'model');
  const catalogEffortOption = optionByRole(viewOptions, 'effort');
  const catalogApprovalOption = optionByRole(viewOptions, 'approval_mode');
  const displayModels = displayModelsFromCatalog(
    optionByRole(viewOptions, 'model'),
    optionByRole(mergedOptions, 'model'),
    models,
  );
  const catalogEfforts = (catalogEffortOption?.choices ?? []).map(choice => String(choice.value));
  const currentModel = session.model
    ?? (catalogModelOption && catalogModelOption.defaultValue != null
      ? String(catalogModelOption.defaultValue)
      : (models.length > 0 && cliExecutor ? defaultModel(models, cliExecutor) : ''));
  // Fall back to the default (or first) entry when the active model isn't in
  // the menu — e.g. a concrete id like `claude-opus-4-8` synced from native state
  // that the static alias list doesn't enumerate. Without this the effort grid
  // (keyed off the matched row's supportedEfforts) would render empty.
  const currentModelMeta = displayModels.find(m => m.model === currentModel)
    ?? displayModels.find(m => m.isDefault)
    ?? displayModels[0];
  const explicitThinkLevel = session.thinking_effort;
  const thinkLevel = explicitThinkLevel
    ?? (catalogEffortOption && catalogEffortOption.defaultValue != null
      ? String(catalogEffortOption.defaultValue)
      : defaultEffort(currentModelMeta));
  const nativeModelOption = nativeOptions.find(option =>
    nativeOptionRole(option) === 'model' && option.type === 'select');
  const nativeEffortOption = nativeOptions.find(option =>
    nativeOptionRole(option) === 'effort' && option.type === 'select');
  const nativeModeOption = nativeOptions.find(option =>
    nativeOptionRole(option) === 'mode' && option.type === 'select');
  const fastOption = viewOptions.find(option => option.role === 'fast' && option.binding === 'turn');
  const specialTurnOptionIds = new Set(
    [catalogModelOption, catalogEffortOption, catalogApprovalOption, fastOption]
      .filter((option): option is ConfigOption => Boolean(option))
      .map(option => option.id),
  );
  const extraTurnOptions = viewOptions.filter(option => (
    option.binding === 'turn'
    && !specialTurnOptionIds.has(option.id)
    && optionVisible(option, configValues)
  ));
  // A side chat has them where they can be set.
  const extraOptionsVisible = extraTurnOptions.length > 0 && (!fixed || (configurableSidechat && Boolean(onSetTurnConfig)));
  const showFast = (fixed || Boolean(onSetServiceTier)) && (
    fastOption
      ? optionVisible(fastOption, configValues)
      : !catalogReady && executor === 'codex'
  );
  const fastEnabled = !fastOption || optionEnabled(fastOption, configValues);
  const canAttachLocalFile = catalog.input.length === 0
    || inputTypeAdvertised(catalog, 'localFile', configValues);
  const canAttachLocalImage = catalog.input.length === 0
    || inputTypeAdvertised(catalog, 'localImage', configValues);
  // Files are uploaded into the host-owned per-session attachment store before
  // send, so queued turns and restored sessions never depend on the original.
  // (pendingFiles itself is declared up top — the session-swap block needs it.)
  const fileInputRef = useRef<HTMLInputElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const formatting = useFormatting();

  /** The draft of another window, or this one with what came from there. */
  function showDraft([document, files, items]: DraftParts, changed: boolean): void {
    const here = latestFiles();
    // A file on its way from this window is known only here.
    const coming = changed ? [] : inWords(draft.latest(), here).filter(file => file.path === null);
    const ids = new Set(coming.map(file => file.id));
    const chips = draft.latest().segments.filter(segment => segment.type === 'reference' && ids.has(segment.id));
    const next: DraftParts = [
      joinDocuments(document, { version: 1, segments: chips }, false),
      joinThings(files.map(file => here.find(own => own.id === file.id && own.path === file.path) ?? file), coming),
      items,
    ];
    for (const file of here) if (!next[1].includes(file)) URL.revokeObjectURL(file.previewUrl);
    if (!changed) stored.took(next);
    setPendingFiles(next[1]);
    setContextItems(next[2]);
    draft.replace(next[0]);
    if (changed) stored.again();
  }
  /** Words of this draft that were not taken, before what is here now. */
  function takeBack(back: ComposerDraft): void {
    stored.now();
    const here = composerDocumentUserText(draft.latest()).trim();
    setPendingFiles(previous => joinThings(draftAttachmentsToPending(session.id, back.attachments), previous));
    setContextItems(previous => joinThings(back.contextItems, previous));
    if (here === '' || here !== back.text.trim()) editorRef.current?.putFirst(back.document);
    wordsCameBack(draftKey(session.id), composerDocumentUserText(draft.latest()));
    stored.now();
  }
  useEffect(() => {
    const onStore = (event: Event) => {
      if ((event as CustomEvent<{ sessionId?: string }>).detail?.sessionId === session.id) stored.now();
    };
    window.addEventListener(COMPOSER_STORE_EVENT, onStore);
    return () => window.removeEventListener(COMPOSER_STORE_EVENT, onStore);
  }, [session.id, stored]);

  // Only session replacement is externally controlled; ordinary edits are
  // owned by Lexical and flow upward through onChange. In the same step as the
  // swap: a key pressed after it belongs to the incoming draft.
  const shownSessionRef = useRef(session.id);
  useLayoutEffect(() => {
    if (shownSessionRef.current === session.id) return;
    shownSessionRef.current = session.id;
    editorRef.current?.setDocument(composerDocument, { place: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id]);

  // External draft injection covers text prompts and screenshots captured while
  // this Session was either foregrounded or temporarily unmounted.
  useEffect(() => {
    function onInject(e: Event) {
      const detail = (e as CustomEvent).detail as {
        sessionId?: string;
        kind?: 'text' | 'attachment' | 'context' | 'back';
        attachment?: DraftAttachment;
        contextItems?: MessageContextItem[];
        back?: ComposerDraft;
        elsewhere?: boolean;
        focus?: boolean;
        box?: { onScreen: boolean };
      } | undefined;
      if (detail?.sessionId !== session.id) return;
      if (detail.kind === 'back' && detail.back) {
        detail.box = { onScreen: editorRef.current?.rootElement()?.checkVisibility?.() ?? true };
        if (!detail.elsewhere) takeBack(detail.back);
        // Another window stores the draft, and it shows here. Not in a box somebody writes in: this one does it itself.
        else if (sharedDraft.isWriting()) {
          comingBack.current.push(detail.back);
          void whenComposed().then(() => { for (const back of comingBack.current.splice(0)) takeBack(back); });
        }
        return;
      }
      if (detail.kind === 'attachment' && detail.attachment) {
        setPendingFiles(previous => {
          if (previous.some(file => file.path === detail.attachment!.path)) return previous;
          return [
            ...previous,
            ...draftAttachmentsToPending(session.id, [detail.attachment!]),
          ];
        });
        editorRef.current?.insertReference({
          id: detail.attachment.id,
          referenceType: 'attachment',
          label: detail.attachment.name,
        });
      } else if (detail.kind === 'context') {
        const incoming = readDraft(session.id);
        setContextItems(incoming.contextItems);
        for (const item of detail.contextItems ?? []) {
          editorRef.current?.insertReference({
            id: item.id,
            referenceType: 'context',
            label: contextReferenceLabel(item),
            ...(contextReferenceKind(item) ? { kind: contextReferenceKind(item) } : {}),
          });
        }
      } else {
        const incoming = readDraft(session.id);
        setPendingFiles(previous => [...previous, ...draftAttachmentsToPending(
          session.id,
          incoming.attachments.filter(attachment => !previous.some(file => file.id === attachment.id)),
        )]);
        setContextItems(previous => [
          ...previous,
          ...incoming.contextItems.filter(item => !previous.some(known => known.id === item.id)),
        ]);
        draft.replace(incoming.document);
      }
      if (detail.focus === false) return;
      requestAnimationFrame(() => {
        editorRef.current?.focus();
        if (pendingComposerFocusSessionId === session.id) pendingComposerFocusSessionId = null;
      });
    }
    window.addEventListener(COMPOSER_INJECT_EVENT, onInject);
    if (pendingComposerFocusSessionId === session.id) {
      requestAnimationFrame(() => {
        if (!editorRef.current) return;
        editorRef.current.focus();
        if (pendingComposerFocusSessionId === session.id) pendingComposerFocusSessionId = null;
      });
    }
    return () => window.removeEventListener(COMPOSER_INJECT_EVENT, onInject);
  }, [session.id]);

  useEffect(() => {
    // Fixed composers (Side Chat dock) are not screenshot targets — the
    // attachment store is keyed to real Sessions.
    if (fixed || hardDisabled || !screenshotAvailable) return;
    return publishScreenshotTarget({
      kind: 'session',
      sessionId: session.id,
      label: session.name?.trim() || `session ${session.id.slice(0, 6)}`,
    });
  }, [fixed, hardDisabled, screenshotAvailable, session.id, session.name]);

  const activeModel = catalogModelOption
    ? String(configValues[catalogModelOption.id] ?? currentModel)
    : currentModel;
  const approvalValue = catalogApprovalOption
    ? String(configValues[catalogApprovalOption.id] ?? session.approval_mode ?? catalogApprovalOption.defaultValue ?? '')
    : (session.approval_mode ?? 'ask');
  const catalogModeList = catalogApprovalOption?.choices?.map(choice => ({
    id: String(choice.value),
    label: choice.displayName,
    description: choice.description ?? '',
    isDefault: Object.is(choice.value, catalogApprovalOption.defaultValue),
  }));
  const modeOptions = catalogModeList && catalogModeList.length > 0
    ? composerModeOptions(executor, catalogModeList)
    : (cliExecutor ? composerModeOptions(cliExecutor, proxyModes) : []);
  const showModelChip = catalogReady
    ? Boolean(
        catalogModelOption?.binding === 'turn'
        && optionVisible(catalogModelOption, configValues)
      )
    : Boolean(cliExecutor);
  const showEffortChip = catalogReady
    ? Boolean(
        catalogEffortOption?.binding === 'turn'
        && optionVisible(catalogEffortOption, configValues)
      )
    : Boolean(cliExecutor);
  const showApprovalChip = catalogReady
    ? Boolean(
        catalogApprovalOption?.binding === 'turn'
        && optionVisible(catalogApprovalOption, configValues)
      )
    : Boolean(cliExecutor);
  const effortChoices = catalogEfforts.length > 0
    ? catalogEfforts
    : supportedEfforts(currentModelMeta);
  const modelControlInteractive = !fixed || Boolean(
    configurableSidechat && catalogModelOption?.binding === 'turn' && onSetModel,
  );
  const effortControlInteractive = !fixed || Boolean(
    configurableSidechat && catalogEffortOption?.binding === 'turn' && onSetEffort,
  );
  const fastControlInteractive = !fixed || Boolean(
    configurableSidechat && fastOption?.binding === 'turn' && onSetServiceTier,
  );
  const approvalControlInteractive = !fixed || Boolean(
    configurableSidechat && catalogApprovalOption?.binding === 'turn' && onSetMode,
  );
  const modelControlVisible = fixed
    ? modelControlInteractive ? showModelChip : showModelChip || Boolean(activeModel)
    : Boolean((showNativeFallback && nativeModelOption) || showModelChip);
  const effortControlVisible = fixed
    ? effortControlInteractive ? showEffortChip : showEffortChip || Boolean(thinkLevel)
    : Boolean((showNativeFallback && nativeEffortOption) || showEffortChip);
  const fastControlVisible = fixed ? showFast : Boolean(showFast && onSetServiceTier);

  const liveReferenceIds = composerReferenceIds(composerDocument);

  /** Codex skills go out as they are, and Codex runs them; other commands go into the box, for their words. */
  const skillAdvertised = catalog.input.length === 0
    ? executor === 'codex'
    : inputTypeAdvertised(catalog, 'skill', configValues);
  const commands = useCommandSource(fixed || hardDisabled ? null : slashCommands, slashLoading, {
    is: command => skillAdvertised && (command.source === 'user' || command.source === 'project') && !!command.filePath,
    start: command => {
      draft.replace(EMPTY_DOCUMENT);
      onSendSkill(command.name.replace(/^\//, ''), command.filePath!);
    },
  });

  /** The draft as it goes out, or null while it can't go: nothing in it, or an
   *  upload still running or failed (its chip shows that). Always the newest
   *  draft, not the last render: Enter may come before React drew the last letter. */
  function outgoingDraft() {
    const [document, files, items] = latestParts();
    const text = composerDocumentUserText(document).trim();
    const referenceIds = composerReferenceIds(document);
    const referencedFiles = files.filter(file => referenceIds.has(file.id));
    const referencedItems = items.filter(item => referenceIds.has(item.id));
    if (referencedFiles.some(f => f.uploading || f.error)) return null;
    const attachments = referencedFiles.flatMap(({ path, name, mime, size, previewUrl }) => (
      path ? [{ path, name, mime, size, previewUrl }] : []
    ));
    if (!text && attachments.length === 0 && referencedItems.length === 0) return null;
    // Image chips go out labelled image<N>, N = the attachment's document
    // position — the same N the Host compile emits as [Attached resource N].
    // The stored file keeps its original name; this is presentation/compile
    // level only, so drafts are untouched.
    const imageIds = new Set(referencedFiles.filter(f => isNativeImageMime(f.mime)).map(f => f.id));
    return {
      text,
      attachments,
      ...(referencedItems.length > 0 ? { contextItems: referencedItems } : {}),
      ...(referenceIds.size > 0
        ? { composerDocument: numberImageAttachmentLabels(asAttachments(document, referencedFiles), id => imageIds.has(id)) }
        : {}),
    };
  }

  /** Empties the composer after a send. `keep`: attachments whose preview the App shows from now on. */
  function clearDraft(keep: ReadonlyArray<{ previewUrl: string }> = []) {
    const kept = new Set(keep.map(attachment => attachment.previewUrl));
    for (const f of latestFiles()) if (!kept.has(f.previewUrl)) URL.revokeObjectURL(f.previewUrl);
    setPendingFiles([]);
    setContextItems([]);
    draft.replace(EMPTY_DOCUMENT);
  }

  async function submit() {
    if (preparingSendRef.current) return;
    const outgoing = outgoingDraft();
    if (!outgoing) return;
    const { text, attachments, ...references } = outgoing;
    if (disabled) {
      if (disabledSubmitBehavior === 'block') return;
      onQueueAdd(
        text,
        attachments.map(({ path, name, mime, size }) => ({ path, name, mime, size })),
        references.contextItems,
        references.composerDocument,
      );
      clearDraft();
      return;
    }
    const opts = {
      ...(oneShotBypass ? { oneShotBypass } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...references,
    };
    preparingSendRef.current = true;
    try {
      const sent = onSend(text, Object.keys(opts).length > 0 ? opts : undefined);
      if (sent) { setPreparingSend(true); await sent; }
    } catch {
      // Translation cancelled/failed before dispatch: retain the entire draft.
      return;
    } finally { preparingSendRef.current = false; setPreparingSend(false); }
    if (oneShotBypass) setOneShotBypass(false);
    clearDraft(attachments);
  }

  /** Codex ⌘/Ctrl+Enter-while-running: append the draft to the ACTIVE turn via
   *  `turn/steer` instead of queueing it for the next one. Same draft as
   *  submit(). No optimistic echo; the host records the user message on the
   *  active turn and broadcasts it back. */
  function steerSubmit() {
    if (!onSteer) return;
    const outgoing = outgoingDraft();
    if (!outgoing) return;
    const { text, attachments, ...references } = outgoing;
    const steerOptions = {
      ...(attachments.length > 0
        ? { attachments: attachments.map(({ path, name, mime, size }) => ({ path, name, mime, size })) }
        : {}),
      ...references,
    };
    // As it stands in the box: refused, it comes back like that.
    onSteer(text, Object.keys(steerOptions).length > 0 ? steerOptions : undefined, storedDraft(latestParts()));
    clearDraft();
  }

  function isCatalogRevisionConflict(error: unknown): boolean {
    if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'CONFLICT') {
      return true;
    }
    const message = error instanceof Error ? error.message : String(error);
    return /\bCONFLICT\b|catalog revision/i.test(message);
  }

  function maybeResolve(nextTurn: Record<string, ConfigValue>): void {
    const initialRevision = (session.turn_config_revision || undefined) ?? catalog.catalogRevision;
    if (!catalog.resolveAdvertised || !initialRevision) return;
    const generation = ++resolveGenerationRef.current;
    const sessionConfig: Record<string, ConfigValue> = {};
    for (const option of mergedOptions) {
      if (option.binding !== 'session') continue;
      const value = configValues[option.id];
      if (value !== undefined) sessionConfig[option.id] = value;
    }
    const runResolve = (
      revision: string,
      allowRetry: boolean,
      activeSpecialCatalogs: typeof catalog.specialCatalogs,
    ): void => {
      void loadResolvedProxyCatalog(executor, {
        catalogRevision: revision,
        sessionConfig,
        turnConfig: nextTurn,
        sessionId: session.id,
      }, agentId).then((resolved) => {
        if (resolveGenerationRef.current !== generation) return;
        const nextSpecialCatalogs = resolved.specialCatalogs ?? activeSpecialCatalogs;
        if (resolved.catalogRevision) {
          setCatalog((previous) => (
            previous.catalogRevision === resolved.catalogRevision
              && (resolved.specialCatalogs === undefined || previous.specialCatalogs === resolved.specialCatalogs)
              ? previous
              : {
                  ...previous,
                  catalogRevision: resolved.catalogRevision,
                  ...(resolved.specialCatalogs ? { specialCatalogs: resolved.specialCatalogs } : {}),
                }
          ));
        }
        setResolvedOverlay((previous) => ({
          options: mergeTurnCatalog(
            applySpecialCatalogRoles(
              resolved.configOptions,
              nextSpecialCatalogs,
              previous?.options ?? mergedOptions,
            ),
            undefined,
          ),
          defaults: {
            ...resolved.resolvedDefaults.sessionConfig,
            ...resolved.resolvedDefaults.turnConfig,
          },
          error: null,
        }));
      }).catch((error: unknown) => {
        // A failed resolve must keep the previous overlay's menu; only the
        // error surfaces (and only if this request is still the latest one).
        if (resolveGenerationRef.current !== generation) return;
        if (allowRetry && isCatalogRevisionConflict(error)) {
          void fetchCatalogCached(executor, agentId, { refresh: true })
            .then((refreshed) => {
              if (resolveGenerationRef.current !== generation) return;
              setCatalog(refreshed);
              if (!refreshed.catalogRevision) {
                setResolvedOverlay((previous) => ({
                  ...(previous ?? {}),
                  error: error instanceof Error ? error.message : String(error),
                }));
                return;
              }
              runResolve(refreshed.catalogRevision, false, refreshed.specialCatalogs ?? activeSpecialCatalogs);
            })
            .catch((refreshError: unknown) => {
              if (resolveGenerationRef.current !== generation) return;
              setResolvedOverlay((previous) => ({
                ...(previous ?? {}),
                error: refreshError instanceof Error ? refreshError.message : String(refreshError),
              }));
            });
          return;
        }
        setResolvedOverlay((previous) => ({
          ...(previous ?? {}),
          error: error instanceof Error ? error.message : String(error),
        }));
      });
    };
    runResolve(initialRevision, true, catalog.specialCatalogs);
  }

  function setMode(mode: ApprovalMode | string) {
    if (catalogApprovalOption) {
      setCatalogOption(catalogApprovalOption, mode);
      return;
    }
    if (isApprovalMode(mode)) onSetMode(mode);
  }

  function setNativeConfigValue(configId: string, value: NativeConfigValue) {
    setNativeOptions(current => current.map(option =>
      option.id === configId ? { ...option, currentValue: value } : option));
    onSetNativeConfig?.(configId, value);
  }

  function setCatalogOption(option: ConfigOption, value: ConfigValue) {
    if (option.role === 'model') {
      onSetModel(String(value ?? ''));
      const nextValues = { ...configValues, [option.id]: value };
      if (
        fastOption
        && session.service_tier === 'fast'
        && (!optionVisible(fastOption, nextValues) || !optionEnabled(fastOption, nextValues))
      ) {
        onSetServiceTier?.(null);
      }
      // A model change invalidates the previous model's effort value: never
      // send the stale effort to catalog.resolve (the proxy rejects unknown
      // model/effort combinations). Drop it from the resolve request; the
      // resolved default replaces it in the overlay.
      const effortId = mergedOptions.find(candidate => candidate.role === 'effort')?.id;
      const resolveTurn: Record<string, ConfigValue> = {
        ...(session.turn_config ?? {}),
        [option.id]: value,
      };
      if (effortId) delete resolveTurn[effortId];
      maybeResolve(resolveTurn);
      return;
    }
    else if (option.role === 'effort') onSetEffort(value == null ? null : String(value));
    else if (option.role === 'approval_mode') {
      if (isApprovalMode(value) && !catalogOptionUsesProviderNativeMode(executor, option)) onSetMode(value);
      else onSetTurnConfig?.(option.id, value);
    } else if (option.role === 'fast') onSetServiceTier?.(value === true ? 'fast' : null);
    else onSetTurnConfig?.(option.id, value);
    maybeResolve({ ...(session.turn_config ?? {}), [option.id]: value });
  }

  // Check if there are ready attachments (uploaded, no errors).
  const canSendAttachmentOnly = pendingFiles.some(
    f => liveReferenceIds.has(f.id) && !f.uploading && !f.error && f.path,
  );
  const canSendContextOnly = contextItems.some(item => liveReferenceIds.has(item.id));

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const chosen = Array.from(e.target.files ?? []);
    for (const file of chosen) void uploadOne(file);
    // Reset input so the same file can be re-selected
    e.target.value = '';
  }

  /** A file and its chip are one: what has no chip in the words is not shown,
   *  kept or sent. It stays at hand, so undo brings back both. */
  function removeResource(id: string) {
    editorRef.current?.removeReference(id);
    setContextError(null);
  }

  async function startComposerScreenshot() {
    setContextError(null);
    const result = await startScreenshotCapture();
    if (result.ok) return;
    // Other failures are broadcast through the bridge's screenshot error
    // event and surface as an app-level toast.
    if (result.error === 'busy') setContextError(t('screenshot.busy'));
    else if (!result.error) setContextError(t('screenshot.startFailed'));
  }

  const takesFile = (file: File) => canAttachLocalFile || (canAttachLocalImage && isNativeImageMime(file.type));

  /** Files dropped on the chat or pasted: uploaded, as from "+". A folder goes by its place on disk, which only the app knows. */
  function addThings(things: readonly DroppedFile[], upload: (file: File) => File = file => file, words = ''): void {
    setContextError(null);
    for (const { file, folder } of things) {
      if (canAsk(file)) continue;
      if (folder) addFolder(file);
      else if (takesFile(file)) uploadOne(upload(file));
      else setContextError(t('composer.context.filesRejected'));
    }
    // The desktop says what each of the others is. Until then a card and a chip with the name wait, and sending with them.
    const asked = things.filter(({ file }) => canAsk(file)).map(thing => ({ ...thing, id: crypto.randomUUID() }));
    if (asked.length > 0) {
      setPendingFiles(previous => [...previous, ...asked.map(({ id, file }): PendingFile => (
        { id, name: file.name, mime: '', size: 0, sizeLabel: '', previewUrl: '', path: null, uploading: true, waiting: true }))]);
      for (const { id, file } of asked) editorRef.current?.insertReference({ id, referenceType: 'context', label: file.name });
      void kindsOf(asked).then(kinds => {
        const gone: string[] = [];
        let refused = 0;
        const drop = (id: string) => { editorRef.current?.removeReference(id); setPendingFiles(previous => previous.filter(file => file.id !== id)); };
        asked.forEach(({ id, file }, at) => {
          // Taken out meanwhile, or this is another session's box by now.
          if (!latestFiles().some(item => item.id === id)) return;
          if (kinds[at] === 'folder') { if (addFolder(file, id)) setPendingFiles(previous => previous.filter(item => item.id !== id)); else drop(id); }
          else if (kinds[at] === 'file' && takesFile(file)) uploadOne(upload(file), id);
          else { drop(id); if (kinds[at] === 'file') refused += 1; else gone.push(file.name); }
        });
        // An agent that takes no files gets the paste's words, as ever.
        if (refused === asked.length && words) editorRef.current?.insertText(words);
        else if (refused > 0) setContextError(t('composer.context.filesRejected'));
        if (gone.length > 0) setContextError(t('imComposer.pickRejected').replace('{names}', gone.join(', ')));
      });
    }
    requestAnimationFrame(() => editorRef.current?.focus());
  }

  /** A folder's card and chip. `id`: its chip waits in the words. False: it is there already, or there is no room for it. */
  function addFolder(file: File, id?: string): boolean {
    const path = pathOf(file), known = shownItems();
    if (!path) setContextError(t('composer.context.foldersDesktopOnly'));
    else if (known.length >= MAX_MESSAGE_CONTEXT_ITEMS) setContextError(t('composer.context.limitReached'));
    else if (!known.some(item => item.type === 'folder' && item.path === path)) {
      const item: MessageContextItem = { type: 'folder', id: id ?? crypto.randomUUID(), path, name: file.name };
      setContextItems(previous => [...previous, item]);
      if (!id) editorRef.current?.insertReference({ id: item.id, referenceType: 'context', label: item.name });
      return true;
    }
    return false;
  }

  /** A file of the session's own Files, dropped on the chat: the chip `@` makes. The Host reads no other. */
  function addFileRow(path: string): void {
    setContextError(null);
    const known = shownItems();
    if (!workingTreePath || !path.startsWith(`${workingTreePath.replace(/\/+$/, '')}/`)) setContextError(t('composer.context.otherFolder'));
    else if (known.length >= MAX_MESSAGE_CONTEXT_ITEMS) setContextError(t('composer.context.limitReached'));
    else if (!known.some(item => item.type === 'file' && item.path === path)) {
      const file = { id: crypto.randomUUID(), path, name: path.slice(path.lastIndexOf('/') + 1) };
      handleFileReference(file);
      editorRef.current?.insertReference({ id: file.id, referenceType: 'context', label: file.name, kind: 'file' });
    }
    requestAnimationFrame(() => editorRef.current?.focus());
  }

  async function pickComposerResources() {
    setResourcePicking(true);
    setContextError(null);
    try {
      if (!dispatch || !operationStore) {
        setContextError(t('composer.context.pickerUnavailable'));
        return;
      }
      const run = dispatch('context.pickResources', {});
      const settled = await waitForRunSettle(operationStore, run.id);
      if (settled.phase !== 'confirmed') {
        setContextError(t('composer.context.pickerUnavailable'));
        return;
      }
      const result = settled.result as PickComposerResourcesResult | undefined;
      if (!result) return;
      if (result.rejectedFiles.length > 0) {
        setContextError(t('composer.context.filesRejected'));
      }
      const paths = new Set(shownItems().flatMap(item => item.type === 'folder' ? [item.path] : []));
      const additions = result.resources
        .filter(resource => resource.type === 'folder')
        .flatMap(folder => {
          if (paths.has(folder.path)) return [];
          paths.add(folder.path);
          return [{
            type: 'folder' as const,
            id: crypto.randomUUID(),
            path: folder.path,
            name: folder.name,
          }];
        })
        .slice(0, Math.max(0, MAX_MESSAGE_CONTEXT_ITEMS - shownItems().length));
      if (additions.length > 0) {
        setContextItems(previous => [...previous, ...additions]);
        for (const item of additions) {
          editorRef.current?.insertReference({
            id: item.id,
            referenceType: 'context',
            label: item.name,
          });
        }
        requestAnimationFrame(() => editorRef.current?.focus());
      }
      for (const resource of result.resources) {
        if (resource.type !== 'file') continue;
        if (canAttachLocalFile || (canAttachLocalImage && isNativeImageMime(resource.mime))) {
          uploadOne(new File(
            [new Uint8Array(resource.data)],
            resource.name,
            { type: resource.mime },
          ));
        }
      }
    } finally {
      setResourcePicking(false);
    }
  }

  const inUse = useRef(true);
  useEffect(() => { inUse.current = true; return () => { inUse.current = false; }; }, []);
  /** `waiting`: the chip that is in the words for it. */
  function uploadOne(file: File, waiting?: string): void {
    const id = waiting ?? crypto.randomUUID();
    const previewUrl = URL.createObjectURL(file);
    const entry: PendingFile = {
      id,
      name: file.name,
      mime: file.type,
      size: file.size,
      sizeLabel: fmtBytes(file.size),
      previewUrl,
      path: null,
      uploading: file.size <= MAX_FILE_BYTES,
      ...(file.size > MAX_FILE_BYTES
        ? { error: t('composer.attachment.tooLarge') }
        : {}),
    };
    setPendingFiles(prev => (waiting ? prev.map(known => (known.id === id ? entry : known)) : [...prev, entry]));
    const chip = { id, referenceType: 'attachment' as const, label: file.name };
    if (waiting) editorRef.current?.turnReference(chip);
    else {
      editorRef.current?.insertReference(chip);
      requestAnimationFrame(() => editorRef.current?.focus());
    }
    if (file.size > MAX_FILE_BYTES) return;
    if (!dispatch) {
      // No operation provider (standalone render) — fail the chip visibly
      // rather than silently dropping the upload.
      setPendingFiles(prev =>
        prev.map(f => f.id === id ? { ...f, uploading: false, error: t('composer.attachment.uploadUnavailable') } : f),
      );
      return;
    }

    // The pending-file chip UX is unchanged: `uploading` drives the spinner,
    // onFailed sets the error flag. The operation layer correlates the run.
    dispatch<UploadAttachmentInput>('message.uploadAttachment', {
      sessionId: session.id,
      blob: file,
      filename: file.name,
      onUploaded: result => {
        // The box is gone by now: the draft gets it, for wherever the box is next.
        if (!inUse.current) { injectComposerAttachment(session.id, { ...result, name: file.name }, false); return; }
        setPendingFiles(prev =>
          prev.map(f => f.id === id
            ? { ...f, path: result.path, mime: result.mime, size: result.size, sizeLabel: fmtBytes(result.size), uploading: false }
            : f),
        );
      },
      onFailed: message =>
        setPendingFiles(prev =>
          prev.map(f => f.id === id ? { ...f, uploading: false, error: message } : f),
        ),
    });
  }

  function handlePaste(e: ClipboardEvent): boolean {
    // What this agent takes: folders, and pictures or any file. For the rest, the paste's words.
    const files = fixed ? [] : pastedFiles(e.clipboardData).filter(file => canAsk(file) || canAttachLocalFile || (canAttachLocalImage && file.type.startsWith('image/')));
    if (files.length > 0) {
      e.preventDefault();
      const takenNames = new Set(latestFiles().filter(file => !file.waiting).map(file => file.name));
      addThings(files.map(file => ({ file, folder: false })), file => {
        const name = dedupeAttachmentName(file.name || `paste-${Date.now()}.png`, takenNames);
        takenNames.add(name);
        return new File([file], name, { type: file.type });
      }, e.clipboardData?.getData?.('text/plain') ?? '');
      return true;
    }

    return takeLongPaste(things, e, { store: fixed || !canAttachLocalFile ? null : file => uploadOne(file) });
  }

  function handleEditorKeyDown(e: KeyboardEvent): boolean {
    if (hardDisabled) { e.preventDefault(); return true; }
    // ⌘/Ctrl+Enter: with a draft it steers the draft into the ACTIVE turn
    // (codex `turn/steer`) instead of queueing it; on other executors or when
    // idle it submits like plain Enter. With no draft it bubbles to the
    // document-level queue-drain handler.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && (e.metaKey || e.ctrlKey)) {
      const [document, files, items] = latestParts();
      const hasDraft = composerDocumentUserText(document).trim().length > 0
        || files.some(f => !f.uploading && !f.error && f.path)
        || items.length > 0;
      if (!hasDraft) return false;
      e.preventDefault();
      if (onSteer && steerEnabled && disabled) steerSubmit();
      else submit();
      return true;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      submit();
      return true;
    }
    return false;
  }

  const activeContextReference = activeReference
    ? contextItems.find(item => item.id === activeReference.id) ?? null
    : null;
  const activeFileReference = activeReference
    ? pendingFiles.find(file => file.id === activeReference.id) ?? null
    : null;
  // The number an image attachment will carry once sent (image<N>) — the
  // Host compile numbers attachment references in document order.
  const activeFileNumber = activeFileReference && isNativeImageMime(activeFileReference.mime)
    ? attachmentReferenceNumbers(composerDocument).get(activeFileReference.id)
    : undefined;

  const modelName = modelLabel(displayModels, activeModel) || activeModel;
  const modelChoices: OptionChoice[] = displayModels.filter(model => !model.hidden).map(model => ({
    id: model.model,
    label: model.displayName,
    detail: executor !== 'codex' ? model.description : null,
    checked: model.model === activeModel || claudeModelFamily(activeModel) === model.model,
    onSelect: () => { if (catalogModelOption) setCatalogOption(catalogModelOption, model.model); else onSetModel(model.model); },
  }));
  const effortOptions: OptionChoice[] = effortChoices.map(level => ({
    id: level,
    label: effortLabel(executor, level),
    checked: thinkLevel === level,
    onSelect: () => { if (catalogEffortOption) setCatalogOption(catalogEffortOption, level); else onSetEffort(level); },
  }));
  const bypassing = executor === 'claude' && oneShotBypass;
  const setFast = () => {
    const on = session.service_tier !== 'fast';
    if (fastOption) setCatalogOption(fastOption, on);
    else onSetServiceTier?.(on ? 'fast' : null);
  };
  const { name: agentName } = agentLook(session);
  const agentLogo = <AgentLogo proxy={session.executor as ProductExecutor | null} fallback={agentName} size={16} />;
  const about = {
    model: t('composer.model.section'), effort: t('composer.reasoning.effort'), fast: fastOption?.description ?? t('composer.fast.title'), mode: t('composer.approval.title'),
  };
  /** In the row's order. A restricted place shows what is set as plain words, unless it can be set there. */
  const options: ComposerOption[] = [];
  const nativeModel = !fixed && showNativeFallback ? nativeModelOption : undefined;
  const nativeEffort = !fixed && showNativeFallback ? nativeEffortOption : undefined;
  const nativeMode = !fixed && showNativeFallback ? nativeModeOption : undefined;
  if (nativeModel) {
    options.push({ id: 'native-model', leaves: 4, picture: agentLogo, testId: 'composer-native-model', disabled: optionsDisabled || !onSetNativeConfig,
      ...nativeOption(nativeModel, 'model', value => setNativeConfigValue(nativeModel.id, value)) });
  }
  if (modelControlInteractive && showModelChip) {
    options.push({ id: 'model', leaves: 4, about: fixed ? about.model : `${about.model} · ${agentName}`, label: modelName || about.model, testId: 'composer-model-chip', disabled: optionsDisabled, choices: modelChoices,
      ...(!fixed && { picture: agentLogo }) });
  } else if (fixed && modelControlVisible) options.push({ id: 'model', leaves: 4, about: about.model, label: modelName || about.model, testId: 'fixed-composer-model-chip', still: true });
  if (nativeEffort) {
    options.push({ id: 'native-effort', leaves: 2, testId: 'composer-native-effort', disabled: optionsDisabled || !onSetNativeConfig,
      ...nativeOption(nativeEffort, 'effort', value => setNativeConfigValue(nativeEffort.id, value)) });
  }
  if (effortControlInteractive && showEffortChip) {
    options.push({ id: 'effort', leaves: 2, about: about.effort, label: effortLabel(executor, thinkLevel) || about.effort, testId: 'composer-thinking-chip', disabled: optionsDisabled, choices: effortOptions });
  } else if (fixed && effortControlVisible) options.push({ id: 'effort', leaves: 2, about: about.effort, label: effortLabel(executor, thinkLevel) || about.effort, testId: 'fixed-composer-thinking-chip', still: true });
  if (fastControlInteractive && showFast && onSetServiceTier) {
    options.push({ id: 'fast', leaves: 1, about: about.fast, label: fastOption?.displayName ?? t('composer.fast.button'), testId: 'composer-fast-chip', disabled: optionsDisabled || !fastEnabled,
      on: session.service_tier === 'fast', onSwitch: setFast });
  } else if (fixed && fastControlVisible) {
    options.push({ id: 'fast', leaves: 1, about: about.fast, testId: 'fixed-composer-fast-chip', still: true,
      label: `${fastOption?.displayName ?? t('composer.fast.button')}: ${t(session.service_tier === 'fast' ? 'composer.fast.on' : 'composer.fast.off')}` });
  }
  if (approvalControlInteractive && showApprovalChip) {
    options.push({
      id: 'mode', leaves: 3, about: about.mode, testId: 'composer-mode-chip', disabled: optionsDisabled,
      label: bypassing ? t('composer.bypass.button') : composerModeLabel(executor, approvalValue || 'ask', catalogModeList ?? proxyModes, t),
      choices: [
        ...modeOptions.map(option => ({
          id: option.key,
          label: option.titleKey ? t(option.titleKey) : (option.label ?? option.key),
          detail: option.descKey ? t(option.descKey) : (!option.titleKey ? option.description : null),
          checked: !oneShotBypass && (approvalValue === option.mode || approvalValue === option.key),
          onSelect: () => { setOneShotBypass(false); setMode(option.mode); },
        })),
        ...(!fixed && executor === 'claude' ? [{
          id: 'bypass', label: t('composer.bypass.button'), detail: t('composer.bypass.title'), checked: oneShotBypass,
          onSelect: () => setOneShotBypass(active => !active),
        }] : []),
      ],
    });
  } else if (fixed && (showApprovalChip || Boolean(approvalValue))) {
    options.push({ id: 'mode', leaves: 3, about: about.mode, label: composerModeLabel(executor, approvalValue || 'ask', catalogModeList ?? proxyModes, t), testId: 'fixed-composer-approval-chip', still: true });
  }
  if (nativeMode) {
    options.push({ id: 'native-mode', leaves: 3, testId: 'composer-native-mode', disabled: optionsDisabled || !onSetNativeConfig,
      ...nativeOption(nativeMode, 'mode', value => setNativeConfigValue(nativeMode.id, value)) });
  }

  const contextFull = inWords(composerDocument, contextItems).length >= MAX_MESSAGE_CONTEXT_ITEMS;
  const adds: AddItem[] = [
    {
      id: 'add-files', label: t(resourcePickerAvailable ? 'composer.context.filesAndFolders' : 'composer.context.files'), icon: Paperclip,
      ...(!resourcePickerAvailable && { detail: t('composer.context.foldersDesktopOnly') }),
      onSelect: () => { if (resourcePickerAvailable) void pickComposerResources(); else fileInputRef.current?.click(); },
    },
    {
      id: 'add-conversation', label: t('composer.context.referenceSession'), icon: MessageSquare, disabled: contextFull, ...(contextFull && { tip: t('composer.context.limitReached') }),
      onSelect: () => setSessionPickerAnchor(addRef.current),
    },
    ...(screenshotAvailable ? [{ id: 'add-screenshot', label: t('screenshot.capture'), icon: Crop, onSelect: () => { void startComposerScreenshot(); } }] : []),
  ];

  // While an agent works, the message waits in the queue, or goes into the turn.
  const queues = running && disabled && disabledSubmitBehavior === 'queue';
  const ways: SendWay[] = queues && onSteer && steerEnabled ? [
    { id: 'queue', label: t('composer.send.queue'), detail: t('composer.send.queue.detail'), keys: comboDisplayParts('enter').join(''), onSelect: () => { void submit(); } },
    { id: 'steer', label: t('composer.send.steer'), detail: t('composer.send.steer.detail'), keys: comboDisplayParts('mod+enter').join(''), onSelect: steerSubmit },
  ] : [];
  const showWaiting = useLongWait(pendingFiles.some(file => file.waiting));
  const shownFiles = inWords(composerDocument, pendingFiles).filter(file => showWaiting || !file.waiting);
  const shownFolders = foldersInWords(composerDocument, contextItems);
  const canSend = !hardDisabled && (Boolean(text.trim()) || canSendAttachmentOnly || canSendContextOnly);

  return (
    <div className={cx('composer-wrap', readOnly && 'is-readonly')} data-readonly={readOnly ? 'true' : undefined} data-testid={wrapTestId}>
      <ComposerBox className={cx(oneShotBypass && 'is-bypass', hardDisabled && 'is-off')} onSubmit={() => { void submit(); }} onFiles={fixed || hardDisabled ? null : addThings} onFileRow={fixed || !workingTreePath ? null : addFileRow}
                   typing={text !== ''} hint={t('composer.hint.newLine')}>
        <input ref={fileInputRef} type="file" multiple style={{ display: 'none' }} onChange={handleFileChange} aria-hidden="true" tabIndex={-1} />

        {oneShotBypass && (
          <Alert small tone="warning" className="composer-notice">{t('composer.bypass.banner')}</Alert>
        )}

        <div
          className="composer-text"
          {...sharedDraft.writing}
          onMouseOver={event => {
            const chip = (event.target as HTMLElement).closest?.('.composer-inline-reference') as HTMLElement | null;
            if (chip?.dataset.referenceId && !(event.relatedTarget instanceof Node && chip.contains(event.relatedTarget))) {
              const id = chip.dataset.referenceId;
              referenceHover.scheduleOpen(() => setActiveReference({
                id,
                anchor: chip.getBoundingClientRect(),
                anchorEl: chip,
              }));
            }
          }}
          onMouseOut={event => {
            const chip = (event.target as HTMLElement).closest?.('.composer-inline-reference') as HTMLElement | null;
            if (chip && !(event.relatedTarget instanceof Node && chip.contains(event.relatedTarget))) {
              referenceHover.scheduleClose(() => setActiveReference(null));
            }
          }}
        >
          <InlineComposerEditor
            ref={editorRef}
            initialDocument={initialDraft.document}
            place={session.id}
            disabled={hardDisabled}
            placeholder={disabled
              ? (busyPlaceholder ?? t('composer.placeholder.busy'))
              : (placeholder ?? t('composer.placeholder.idle'))}
            onChange={handleDocumentChange}
            onKeyDown={handleEditorKeyDown}
            onPaste={handlePaste}
            commands={commands}
            formatRow={formatting ? 'composer-formatting' : null}
            {...(fileMentionEnabled
              ? { onFileQuery: handleFileQuery, onFileReference: handleFileReference }
              : {})}
            onReferenceActivate={(id) => {
              // 2026-09-10 owner call: chips preview on hover/focus only — a
              // plain click performs no action, EXCEPT image chips, which go
              // straight to the lightbox. (Remove stays on the hover popover.)
              const file = pendingFiles.find(f => f.id === id);
              if (file && isNativeImageMime(file.mime) && zoomImage) {
                zoomImage(file.previewUrl, file.name);
              }
            }}
          />
        </div>

        {shownFiles.length + shownFolders.length > 0 && (
          <div className="composer-files" data-testid="composer-files">
            {shownFiles.map(file => {
              const state = file.uploading ? 'uploading' as const : file.error ? 'failed' as const : 'ready' as const;
              return isNativeImageMime(file.mime) ? (
                <ImageTile key={file.id} name={file.name} src={file.previewUrl} state={state} error={file.error ?? null} onOpen={() => zoomImage?.(file.previewUrl, file.name)}
                           onRemove={() => removeResource(file.id)} testId={`composer-file-${file.id}`} />
              ) : (
                <FileChip key={file.id} name={file.name} size={file.size} state={state} waiting={file.waiting === true} error={file.error ?? null} onRemove={() => removeResource(file.id)} testId={`composer-file-${file.id}`} />
              );
            })}
            {shownFolders.map(folder => <FileChip key={folder.id} name={folder.name} path={folder.path} folder onRemove={() => removeResource(folder.id)} testId={`composer-folder-${folder.id}`} />)}
          </div>
        )}
        {contextError && <div className="composer-error" role="status">{contextError}</div>}
        {resolvedOverlay?.error && <div className="composer-error" role="status" data-testid="composer-resolve-error">{resolvedOverlay.error}</div>}

        {activeReference && activeContextReference && (
          <ContextReferencePopover
            item={activeContextReference}
            anchor={activeReference.anchor}
            anchorEl={activeReference.anchorEl}
            onClose={() => setActiveReference(null)}
            onRemove={removeResource}
            onMouseEnter={referenceHover.cancelClose}
            onMouseLeave={() => referenceHover.scheduleClose(() => setActiveReference(null))}
          />
        )}
        {activeReference && activeFileReference && (
          <ReferencePopover
            anchor={activeReference.anchor}
            anchorEl={activeReference.anchorEl}
            onClose={() => setActiveReference(null)}
            onMouseEnter={referenceHover.cancelClose}
            onMouseLeave={() => referenceHover.scheduleClose(() => setActiveReference(null))}
          >
            <ReferencePopoverHead
              icon={REFERENCE_ICONS.file}
              title={activeFileNumber !== undefined
                ? `image${activeFileNumber} · ${activeFileReference.name}`
                : activeFileReference.name}
              onRemove={() => removeResource(activeFileReference.id)}
              removeLabel={t('composer.attachment.remove')}
              onClose={() => setActiveReference(null)}
            />
            <div className="ref-pop-body">
              {isNativeImageMime(activeFileReference.mime) && (
                <span className="ref-pop-thumb-wrap">
                  <img
                    className="ref-pop-thumb"
                    src={activeFileReference.previewUrl}
                    alt={activeFileReference.name}
                    onClick={() => zoomImage?.(activeFileReference.previewUrl, activeFileReference.name)}
                  />
                  {activeFileNumber !== undefined && (
                    <span className="ref-pop-badge" data-testid="composer-attachment-number">
                      {activeFileNumber}
                    </span>
                  )}
                </span>
              )}
              <span className="ref-pop-meta">
                {activeFileReference.error ?? activeFileReference.sizeLabel}
              </span>
            </div>
          </ReferencePopover>
        )}
        {sessionPickerAnchor && !fixed && (
          <SessionReferencePicker
            anchor={sessionPickerAnchor}
            excludeSessionId={session.id}
            onSelect={choice => { setSessionPickerAnchor(null); addSessionReference(things, choice); }}
            onClose={() => setSessionPickerAnchor(null)}
          />
        )}

        <div className="composer-bar">
          {!fixed && <AddButton items={adds} busy={resourcePicking} disabled={hardDisabled} testId="composer-add" buttonRef={addRef} />}
          <WriteTools box={editorRef} testId="composer" disabled={hardDisabled} mention={fileMentionEnabled ? t('composer.mention.file') : null} />
          {tools}
          {!fixed && options[0]?.picture === undefined && (
            <span className="composer-agent" data-testid="composer-agent-icon" {...tip(agentName)}>{agentLogo}</span>
          )}
          {/* The owner wants no percentage here (2026-12-05): it is in the ring's tooltip. */}
          <ComposerOptions options={options} after={!fixed && !hideContextUsage ? <ContextUsageIndicator session={session} withPercent={contextPercent} /> : null}
            more={extraOptionsVisible ? () => catalogEntries(extraTurnOptions, configValues, option => optionsDisabled || !optionEnabled(option, configValues), setCatalogOption) : null}
            moreHint={extraOptionsVisible ? catalogSummary(extraTurnOptions, configValues) : undefined} />
          <SendGroup label={t(queues ? 'composer.send.queue' : 'composer.send.button')} ready={canSend} busy={preparingSend} ways={ways} stop={running && !readOnly ? { stopping, onStop } : null} />
        </div>
      </ComposerBox>
      {footer}
    </div>
  );
}
