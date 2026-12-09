/**
 * Composer (B5, §12.3). No Queue/Steer segmented control — the Owner cut it:
 * an active Turn always queues by default, steer goes through the Queue row's
 * Send now, and Send/Stop are ONE primary button (empty input + running turn
 * = Stop/danger, otherwise Send). Drafts are kept per session and survive
 * offline; while offline the draft stays editable but every mutation control
 * is disabled. On narrow layouts model/effort/mode collapse into a single
 * pill that opens a bottom sheet (mockup F18).
 */

import { useRef, useState } from 'react';
import type { DragEvent } from 'react';
import type { RemoteBot, RemoteSession } from '@gian/remote-protocol';
import type { EffectiveCapabilities } from '@gian/remote-protocol';
import { ChevronDown, ShieldPlus } from 'lucide-react';
import { AutoTranslationChip, ICON_SIZE_SMALL, isNativeImageMime } from '@gian/chat-ui';
import { draftIsEmpty, emptyDraft, mutationsEnabled } from '../controller/types.js';
import type { DraftContextItem, DraftState, DraftUpload, RemoteUiActions } from '../controller/types.js';
import { translationUiFor } from '../controller/translation.js';
import { useT } from '../i18n/index.js';
import { useRemoteActions, useRemoteState } from './controller-context.js';
import { Icon } from './icons.js';
import { useViewportMode } from './viewport.js';
import { ProxyLogo } from './proxy-logo.js';

function capabilityState(caps: EffectiveCapabilities, id: keyof EffectiveCapabilities) {
  return caps[id]?.state ?? 'unsupported';
}

function extraComposerSupported(
  caps: EffectiveCapabilities,
  id: 'composer.context' | 'composer.document',
): boolean {
  return (caps as Record<string, { state?: string } | undefined>)[id]?.state === 'supported';
}

function uploadErrorKey(code: string | undefined): string {
  if (code === 'FILE_TOO_LARGE') return 'chat.upload.tooLarge';
  if (code === 'HOST_OFFLINE' || code === 'UNKNOWN_OUTCOME') return 'chat.upload.offline';
  return 'chat.upload.failed';
}

function UploadChip({ sessionId, upload }: { sessionId: string; upload: DraftUpload }) {
  const t = useT();
  const actions = useRemoteActions();
  if (upload.status === 'uploading') {
    return (
      <span className="composer-chip uploading" data-kind="upload">
        <span className="spinner" role="status" aria-label={t('chat.upload.progress', { name: shownName(upload.name, t) })} />
        <span className="chip-name">{shownName(upload.name, t)}</span>
        <button
          type="button"
          className="chip-x"
          aria-label={t('chat.upload.cancel', { name: upload.name })}
          onClick={() => actions.dismissUpload(sessionId, upload.id)}
        >
          ×
        </button>
      </span>
    );
  }
  return (
    <span className="composer-chip failed" data-kind="upload" role="alert" title={t(uploadErrorKey(upload.error), { name: upload.name })}>
      <Icon name="warning" size={12} />
      <span className="chip-name">{upload.name}</span>
      <span className="chip-error">{t(uploadErrorKey(upload.error), { name: upload.name })}</span>
      <button
        type="button"
        className="chip-x"
        aria-label={t('chat.upload.dismiss', { name: upload.name })}
        onClick={() => actions.dismissUpload(sessionId, upload.id)}
      >
        ×
      </button>
    </span>
  );
}

function DraftChips({ sessionId, draft, disabled }: { sessionId: string; draft: DraftState; disabled: boolean }) {
  const t = useT();
  const actions = useRemoteActions();
  const state = useRemoteState();
  const uploads = state.uploads?.[sessionId] ?? [];
  if (draft.attachments.length === 0 && draft.contextItems.length === 0 && !draft.document && uploads.length === 0) return null;
  return (
    <div className="composer-chips">
      {uploads.map(upload => <UploadChip key={upload.id} sessionId={sessionId} upload={upload} />)}
      {draft.attachments.map((a, index) => (
        <span key={a.id} className="composer-chip" data-kind={isStoredPaste(a.name) ? 'paste' : 'attachment'}>
          {/* A paste over 64 KB went up as a text attachment: it reads as a paste. */}
          {isStoredPaste(a.name) ? (
            <>▤ {t('chat.paste.title')}<span className="chip-meta">{formatSize(a.size)}</span></>
          ) : (
            <>
              <Icon name="file" size={12} />
              {/* Images read as image<N> (N = 1-based position among the
                  message's attachments) — the same numbering the main composer
                  applies at send time. The real name stays in the tooltip. */}
              {isNativeImageMime(a.mime) ? (
                <span title={a.name}>{`image${index + 1}`}</span>
              ) : a.name}
            </>
          )}
          <button
            type="button"
            className="chip-x"
            aria-label={`Remove ${a.name}`}
            disabled={disabled}
            onClick={() => actions.removeDraftAttachment(sessionId, a.id)}
          >
            ×
          </button>
        </span>
      ))}
      {draft.contextItems.map((c) => (
        <span key={c.id} className="composer-chip" data-kind={c.kind === 'pasted_text' ? 'paste' : 'context'}
              title={c.kind === 'pasted_text' ? c.text : undefined}>
          {c.kind === 'pasted_text'
            ? <>▤ {c.label}<span className="chip-meta">{t('chat.paste.lines', { n: String((c.text ?? '').split(/\r\n|\r|\n/).length) })}</span></>
            : <>@ {c.label}</>}
          <button
            type="button"
            className="chip-x"
            aria-label={`Remove ${c.label}`}
            disabled={disabled}
            onClick={() => actions.removeDraftContextItem(sessionId, c.id)}
          >
            ×
          </button>
        </span>
      ))}
      {draft.document && (
        <span className="composer-chip" data-kind="document">
          ▤ {draft.document.label}
          <button
            type="button"
            className="chip-x"
            aria-label={`Remove ${draft.document.label}`}
            disabled={disabled}
            onClick={() => actions.setDraftDocument(sessionId, null)}
          >
            ×
          </button>
        </span>
      )}
    </div>
  );
}

/** Attach menu: files (photos too) go through the controller upload path.
 *  Context comes from a large paste (folded into a chip); there is no
 *  made-up context or document entry (their handles are Host-issued). */
function AttachMenu({ sessionId, disabled }: { sessionId: string; disabled: boolean }) {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const [open, setOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const attachSupported = capabilityState(state.capabilities, 'attachment.upload') !== 'unsupported';
  if (!attachSupported) return null;
  return (
    <span className="composer-attach">
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = '';
          uploadFiles(actions, sessionId, files);
        }}
      />
      <button
        type="button"
        className="composer-act"
        title={t('chat.attach.title')}
        aria-label={t('chat.attach.title')}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="plus" size={14} />
      </button>
      {open && (
        <div className="composer-attach-menu" role="menu">
          {attachSupported && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                fileInput.current?.click();
              }}
            >
              {t('chat.attach.attachment')}
            </button>
          )}
        </div>
      )}
    </span>
  );
}

/** Compact session configuration menu. Model and Thinking drill into choice
 *  lists; Codex Fast stays an inline switch. Canonical values still arrive
 *  through session.updated after session.update settles. */
function ModelSheet({
  session,
  onClose,
  mode,
  initialPage = 'root',
}: {
  session: RemoteSession;
  onClose: () => void;
  mode: 'wide' | 'mid' | 'narrow';
  /** Wide-bar chips deep-link straight into a page (2026-09-15 owner sync);
   *  the narrow-bar proxy icon opens the root. */
  initialPage?: 'root' | 'model' | 'thinking';
}) {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const [page, setPage] = useState<'root' | 'model' | 'thinking'>(initialPage);
  const model = session.model || session.agent.name;
  const agent = state.catalog?.agents.find((candidate) => candidate.id === session.agent.id);
  const advertised = agent?.models ?? [];
  const models = advertised.some((candidate) => candidate.id === model)
    ? advertised
    : [{ id: model, label: model, is_default: false, supported_thinking: [] }, ...advertised];
  const selectedModel = models.find((candidate) => candidate.id === model)
    ?? advertised.find((candidate) => candidate.is_default)
    ?? advertised[0];
  const modelLabel = selectedModel?.label ?? model;
  const efforts = selectedModel?.supported_thinking ?? [];
  const thinking = session.thinking ?? null;
  const serviceTier = session.service_tier === 'fast' ? 'fast' : 'standard';
  const showMode = session.agent.proxy === 'codex';
  const catalogMutation = Object.values(state.mutations)
    .filter((mutation) => mutation.label === 'catalog.read')
    .sort((left, right) => right.startedAt - left.startedAt)[0];
  const catalogMissing = state.catalog === null || state.catalogInvalidated;
  const catalogReadable = capabilityState(state.capabilities, 'catalog.read') === 'supported';
  const loading = catalogMissing
    && catalogReadable
    && (!catalogMutation || catalogMutation.phase === 'pending');
  const updating = Object.values(state.mutations).some((mutation) => (
    mutation.label === 'session.update' && mutation.phase === 'pending'
  ));
  const canUpdate = mutationsEnabled(state.connection)
    && capabilityState(state.capabilities, 'session.update') === 'supported'
    && !updating;
  return (
    <div
      className={`rw-model-menu ${mode}`}
      role="menu"
      aria-label={t('chat.sheet.title')}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose();
      }}
    >
      {page === 'root' && (
        <div className="rw-model-root">
          <button
            type="button"
            role="menuitem"
            className="rw-model-root-row"
            data-config-row="model"
            onClick={() => setPage('model')}
          >
            <span className="rw-model-root-label">{t('chat.sheet.model')}</span>
            <span className="rw-model-root-value">
              {loading ? t('chat.model.loading') : modelLabel}
            </span>
            <Icon name="caret-right" size={13} />
          </button>
          <button
            type="button"
            role="menuitem"
            className="rw-model-root-row"
            data-config-row="thinking"
            disabled={loading || efforts.length === 0}
            onClick={() => setPage('thinking')}
          >
            <span className="rw-model-root-label">{t('chat.sheet.effort')}</span>
            <span className="rw-model-root-value">{labelEffortValue(thinking ?? 'default')}</span>
            <Icon name="caret-right" size={13} />
          </button>
          {showMode && (
            <button
              type="button"
              role="switch"
              aria-label={t('chat.sheet.mode.fast')}
              aria-checked={serviceTier === 'fast'}
              className="rw-model-root-row rw-model-fast-row"
              data-config-row="fast"
              disabled={!canUpdate}
              onClick={() => {
                actions.updateSessionConfig(session.id, {
                  service_tier: serviceTier === 'fast' ? 'standard' : 'fast',
                });
              }}
            >
              <span className="rw-model-root-label">{t('chat.sheet.mode.fast')}</span>
              <span
                className={`rw-model-switch${serviceTier === 'fast' ? ' on' : ''}`}
                aria-hidden="true"
              >
                <span className="rw-model-switch-thumb" />
              </span>
            </button>
          )}
        </div>
      )}
      {page === 'model' && (
        <div className="rw-model-menu-section" role="group" aria-label={t('chat.sheet.model')}>
          <div className="rw-model-menu-head">
            <button
              type="button"
              className="btn icon xs ghost"
              aria-label={t('shell.back')}
              onClick={() => setPage('root')}
            >
              <Icon name="back" size={14} />
            </button>
            <span>{t('chat.sheet.model')}</span>
            <span className="rw-model-menu-head-spacer" aria-hidden="true" />
          </div>
          {loading && <div className="rw-model-menu-state" role="status">{t('chat.model.loading')}</div>}
          {!loading && models.length === 0 && (
            <div className="rw-model-menu-state">{t('chat.model.unavailable')}</div>
          )}
          {!loading && models.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              role="menuitemradio"
              aria-checked={candidate.id === model}
              className="rw-model-option"
              disabled={!canUpdate}
              onClick={() => {
                if (candidate.id !== model) actions.updateSessionConfig(session.id, { model: candidate.id });
                onClose();
              }}
            >
              <span className="rw-model-option-label">{candidate.label}</span>
              {candidate.label !== candidate.id && <span className="rw-model-option-id">{candidate.id}</span>}
              {candidate.id === model && <Icon name="check" size={13} />}
            </button>
          ))}
        </div>
      )}
      {page === 'thinking' && (
        <div className="rw-model-menu-section" role="group" aria-label={t('chat.sheet.effort')}>
          <div className="rw-model-menu-head">
            <button
              type="button"
              className="btn icon xs ghost"
              aria-label={t('shell.back')}
              onClick={() => setPage('root')}
            >
              <Icon name="back" size={14} />
            </button>
            <span>{t('chat.sheet.effort')}</span>
            <span className="rw-model-menu-head-spacer" aria-hidden="true" />
          </div>
          {efforts.map((candidate) => (
            <button
              key={candidate}
              type="button"
              role="menuitemradio"
              aria-checked={candidate === thinking}
              className="rw-model-option"
              disabled={!canUpdate}
              onClick={() => {
                if (candidate !== thinking) actions.updateSessionConfig(session.id, { thinking: candidate });
                onClose();
              }}
            >
              <span className="rw-model-option-label">{labelEffortValue(candidate)}</span>
              {candidate === thinking && <Icon name="check" size={13} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function labelConfigValue(value: string | null | undefined): string {
  if (!value) return 'Default';
  return value.charAt(0).toUpperCase() + value.slice(1);
}

const CODEX_EFFORT_LABELS: Record<string, string> = {
  minimal: 'Minimal',
  low: 'Light',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra',
};

function labelEffortValue(value: string): string {
  return CODEX_EFFORT_LABELS[value] ?? labelConfigValue(value);
}

/** A paste over the cap, stored as a text attachment (`pasted-text-<time>.txt`). */
export const isStoredPaste = (name: string): boolean => /^pasted-text-\d+\.txt$/.test(name);
const shownName = (name: string, t: (key: string) => string) => (isStoredPaste(name) ? t('chat.paste.title') : name);
const formatSize = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/** A paste this long folds into a chip (the desktop composer's rule). */
const FOLD_MIN_CHARS = 800;
const FOLD_MIN_LINES = 8;
/** The most one pasted block may carry (the Host's per-item cap). */
const MAX_PASTED_BYTES = 64 * 1024;

/** A large paste as a pasted-text chip; null when it stays text. */
export function foldPaste(text: string): DraftContextItem | 'tooLarge' | null {
  if (!text) return null;
  const lines = text.split(/\r\n|\r|\n/);
  if (text.length < FOLD_MIN_CHARS && lines.length < FOLD_MIN_LINES) return null;
  if (new TextEncoder().encode(text).byteLength > MAX_PASTED_BYTES) return 'tooLarge';
  const first = (lines.find(line => line.trim()) ?? '').trim().replace(/\s+/g, ' ');
  return {
    id: globalThis.crypto?.randomUUID?.() ?? `paste-${Date.now()}`,
    kind: 'pasted_text',
    label: first.length > 60 ? `${first.slice(0, 59)}…` : first || 'Pasted text',
    text,
  };
}

/** Upload picked, pasted or dropped files one after another, in order. */
function uploadFiles(actions: RemoteUiActions, sessionId: string, files: File[]): void {
  void files.reduce(async (previous, file) => {
    await previous;
    const bytes = await readPickedFile(file);
    actions.uploadDraftAttachment(sessionId, {
      name: file.name || 'pasted-file',
      mime: file.type || 'application/octet-stream',
      size: file.size || bytes.byteLength,
      bytes,
    });
  }, Promise.resolve());
}

function draggingFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

async function readPickedFile(file: File): Promise<Uint8Array> {
  try {
    if (typeof file.arrayBuffer === 'function') {
      return new Uint8Array(await file.arrayBuffer());
    }
    if (typeof FileReader !== 'undefined') {
      return await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(new Uint8Array((reader.result as ArrayBuffer | null) ?? new ArrayBuffer(0)));
        reader.onerror = () => resolve(new Uint8Array());
        reader.readAsArrayBuffer(file);
      });
    }
  } catch {
    // jsdom File stubs may omit Blob I/O; production browsers always have arrayBuffer.
  }
  return new Uint8Array();
}

/** Per-proxy audit (approval) modes (2026-09-15 owner sync): static lists
 *  mirroring the main composer's built-in fallbacks — the remote catalog
 *  does not advertise mode choices. */
const APPROVAL_MODES: Record<string, Array<{ id: string; labelKey: string }>> = {
  claude: [
    { id: 'plan', labelKey: 'chat.mode.plan' },
    { id: 'ask', labelKey: 'chat.mode.ask' },
    { id: 'auto', labelKey: 'chat.mode.auto' },
  ],
  codex: [
    { id: 'ask', labelKey: 'chat.mode.ask' },
    { id: 'auto', labelKey: 'chat.mode.auto' },
    { id: 'full-access', labelKey: 'chat.mode.fullAccess' },
    { id: 'custom', labelKey: 'chat.mode.custom' },
  ],
};

function modeLabelKey(proxy: string, value: string): string {
  return APPROVAL_MODES[proxy]?.find(mode => mode.id === value)?.labelKey ?? 'chat.mode.ask';
}

export function Composer({ session, bot = null }: {
  session: RemoteSession;
  /** A bot's conversation: messages go to the bot whatever it is doing
   *  (never "queued"), and there is no send translation. */
  bot?: RemoteBot | null;
}) {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const mode = useViewportMode();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetPage, setSheetPage] = useState<'root' | 'model' | 'thinking'>('root');
  const [approvalOpen, setApprovalOpen] = useState(false);

  const draft = state.drafts[session.id] ?? emptyDraft();
  const online = mutationsEnabled(state.connection);
  const running = Boolean(session.active_turn);
  const empty = draftIsEmpty(draft);
  // Merged primary button: empty input + running turn = Stop, else Send.
  const isStop = running && empty;
  const sendCapable = capabilityState(state.capabilities, 'session.send') === 'supported';
  const stopCapable = capabilityState(state.capabilities, 'session.stop') === 'supported';
  const primaryCapable = isStop ? stopCapable : sendCapable;
  const sendPending = Object.values(state.mutations).some(
    (m) => m.phase === 'pending' && (m.label === 'session.send' || m.label === 'session.stop'),
  );
  const uploading = (state.uploads?.[session.id] ?? []).some(upload => upload.status === 'uploading');
  const attachSupported = capabilityState(state.capabilities, 'attachment.upload') !== 'unsupported';
  const canAttach = attachSupported && online;
  const contextSupported = extraComposerSupported(state.capabilities, 'composer.context');
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const model = session.model || session.agent.name;
  const effort = labelEffortValue(session.thinking ?? 'default');
  const serviceTier = session.service_tier === 'fast' ? 'fast' : 'standard';
  const approvalModes = APPROVAL_MODES[session.agent.proxy] ?? [];
  const approvalValue = session.approval_mode ?? 'ask';
  const contextPercent = typeof session.context_tokens_used === 'number' && (session.context_window_tokens ?? 0) > 0
    ? Math.round(Math.min(1, session.context_tokens_used / session.context_window_tokens!) * 100) : null;
  const contextLabel = contextPercent === null ? t('chat.context.pending')
    : t('chat.context.usage', { percent: String(contextPercent), used: session.context_tokens_used!.toLocaleString('en'),
      capacity: session.context_window_tokens!.toLocaleString('en') });
  const translationState = translationUiFor(state.translations, session.id);
  const translation = bot ? { ...translationState, supported: false } : translationState;
  const translationSaving = Object.values(state.mutations).some(
    (mutation) => mutation.label === 'translation.set_auto' && mutation.phase === 'pending',
  );

  const toggleSheet = (page: 'root' | 'model' | 'thinking') => {
    setSheetPage(page);
    setSheetOpen(current => (current && sheetPage === page ? false : true));
    if (!state.catalog || state.catalogInvalidated) actions.refreshCatalog();
  };

  const placeholder = !online
    ? t('chat.placeholder.offline')
    : bot
      ? t('bots.placeholder', { name: bot.name })
      : running
        ? t('chat.placeholder.busy')
        : t('chat.placeholder.idle');

  return (
    <div
      className={`composer-wrap${dragging ? ' dragging' : ''}`}
      onDragEnter={(event) => {
        if (!canAttach || !draggingFiles(event)) return;
        event.preventDefault();
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(event) => {
        if (!canAttach || !draggingFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(event) => {
        if (!canAttach || !draggingFiles(event)) return;
        event.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        uploadFiles(actions, session.id, [...event.dataTransfer.files]);
      }}
    >
      {dragging && <div className="composer-drop" aria-hidden="true">{t('chat.drop')}</div>}
      <div className="composer">
        <DraftChips sessionId={session.id} draft={draft} disabled={false} />
        <div className="composer-input-wrap">
          <textarea
            className="composer-input"
            aria-label={placeholder}
            placeholder={placeholder}
            rows={2}
            value={draft.text}
            // The text stays until the Host confirms the send; editing it in
            // that window would leave a half-sent draft behind.
            readOnly={sendPending && !empty}
            onChange={(event) => { setPasteError(null); actions.setDraftText(session.id, event.target.value); }}
            onPaste={(event) => {
              // Pasted images and files attach (a phone photo has no Host
              // path: it uploads); a large paste folds into a chip.
              const files = [...event.clipboardData.files];
              if (files.length && canAttach) {
                event.preventDefault();
                uploadFiles(actions, session.id, files);
                return;
              }
              const text = event.clipboardData.getData('text/plain');
              const fold = foldPaste(text);
              if (fold === null || !contextSupported) return;
              event.preventDefault();
              if (fold === 'tooLarge') {
                // Over the per-item cap: store it as a text attachment (as the
                // desktop composer does); clipboard text has no Host path.
                if (!canAttach) { setPasteError(t('chat.paste.noStore')); return; }
                setPasteError(null);
                uploadFiles(actions, session.id, [new File([text], `pasted-text-${Date.now()}.txt`, { type: 'text/plain' })]);
                return;
              }
              setPasteError(null);
              actions.addDraftContextItem(session.id, fold);
            }}
            onKeyDown={(event) => {
              // IME-friendly: Enter sends, Shift+Enter inserts a newline.
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                // Same conditions as the Send button: never a second send
                // while the first is still waiting for the Host.
                if (!isStop && online && sendCapable && !sendPending && !uploading) actions.sendDraft(session.id);
              }
            }}
          />
        </div>
        {pasteError && <p className="composer-error" role="alert" data-testid="composer-paste-error">{pasteError}</p>}
        <div className="composer-bar">
          <button
            type="button"
            className={`composer-model${mode === 'narrow' ? ' icon-only' : ''}`}
            title={t(mode === 'narrow' ? 'chat.sheet.title' : 'chat.model.title')}
            aria-expanded={sheetOpen && (mode === 'narrow' || sheetPage === 'model')}
            onClick={() => toggleSheet(mode === 'narrow' ? 'root' : 'model')}
          >
            <ProxyLogo proxy={session.agent.proxy} name={session.agent.name} size={14} />
            {mode !== 'narrow' && <><span className="name">{model}</span><ChevronDown className="caret" size={ICON_SIZE_SMALL} aria-hidden /></>}
          </button>
          <span className="rw-context-usage" tabIndex={0} role="img" aria-label={contextLabel} title={contextLabel}
            style={{ background: `conic-gradient(var(--accent) ${(contextPercent ?? 0) * 3.6}deg, var(--accent-soft) 0)` }} />
          {mode !== 'narrow' && (
            <>
              <span className="composer-sep" aria-hidden="true" />
              <button
                type="button"
                className="composer-opt"
                data-testid="rw-thinking-chip"
                title={t('chat.sheet.effort')}
                aria-expanded={sheetOpen && sheetPage === 'thinking'}
                onClick={() => toggleSheet('thinking')}
              >
                <span className="name">{effort}</span>
                <ChevronDown className="caret" size={ICON_SIZE_SMALL} aria-hidden />
              </button>
              {session.agent.proxy === 'codex' && (
                <>
                  <span className="composer-sep" aria-hidden="true" />
                  <button
                    type="button"
                    className={`composer-opt rw-fast${serviceTier === 'fast' ? ' on' : ''}`}
                    data-testid="rw-fast-chip"
                    title={t('chat.sheet.mode.fast')}
                    aria-pressed={serviceTier === 'fast'}
                    disabled={!online}
                    onClick={() => {
                      actions.updateSessionConfig(session.id, {
                        service_tier: serviceTier === 'fast' ? 'standard' : 'fast',
                      });
                    }}
                  >
                    {t('chat.sheet.mode.fast')}
                  </button>
                </>
              )}
            </>
          )}
          <span className="spacer" style={{ flex: 1 }} />
          {translation.supported && (
            <AutoTranslationChip
              on={translation.enabled}
              disabled={!online || translationSaving || Boolean(translation.send)}
              title={t('translation.auto')}
              testId="rw-translation-chip"
              onClick={() => actions.setAutoTranslation(session.id, !translation.enabled)}
            />
          )}
          {approvalModes.length > 0 && (
            <button
              type="button"
              className="composer-opt rw-approval"
              data-testid="rw-approval-chip"
              title={t('chat.approval.title')}
              aria-expanded={approvalOpen}
              disabled={!online}
              onClick={() => setApprovalOpen(v => !v)}
            >
              <ShieldPlus aria-hidden />
              {mode !== 'narrow' && <span className="name">{t(modeLabelKey(session.agent.proxy, approvalValue))}</span>}
            </button>
          )}
          <AttachMenu sessionId={session.id} disabled={!online} />
          <button
            type="button"
            className={`composer-act primary${isStop ? ' danger' : ''}`}
            title={isStop ? t('chat.stop.title') : t(running && !bot ? 'chat.send.title.busy' : 'chat.send.title')}
            aria-label={isStop ? t('chat.stop.title') : t(running && !bot ? 'chat.send.title.busy' : 'chat.send.title')}
            disabled={!online || !primaryCapable || sendPending || (!isStop && (empty || uploading))}
            onClick={() => {
              if (isStop) actions.stopSession(session.id);
              else actions.sendDraft(session.id);
            }}
          >
            <Icon name={isStop ? 'stop' : 'send'} />
          </button>
        </div>
        {translation.supported && translation.error && (
          <div className="translation-error" role="alert">
            {translation.error === 'translation.configureFirst'
              ? t('translation.configureFirst')
              : translation.error === 'translation.reclaimKeptAside'
                ? t('translation.reclaimKeptAside')
                : translation.error}
          </div>
        )}
      </div>
      {sheetOpen && (
        <ModelSheet session={session} onClose={() => setSheetOpen(false)} mode={mode} initialPage={sheetPage} />
      )}
      {approvalOpen && (
        <div
          className={`rw-model-menu rw-approval-menu ${mode}`}
          role="menu"
          aria-label={t('chat.approval.title')}
          onKeyDown={(event) => { if (event.key === 'Escape') setApprovalOpen(false); }}
        >
          {approvalModes.map(candidate => (
            <button
              key={candidate.id}
              type="button"
              role="menuitemradio"
              aria-checked={approvalValue === candidate.id}
              className="rw-model-option"
              onClick={() => {
                if (candidate.id !== approvalValue) {
                  actions.updateSessionConfig(session.id, { approval_mode: candidate.id });
                }
                setApprovalOpen(false);
              }}
            >
              <span className="rw-model-option-label">{t(candidate.labelKey)}</span>
              {approvalValue === candidate.id && <Icon name="check" size={13} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
