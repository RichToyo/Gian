import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { ChevronDown, Crop, Folder, MessageSquare, Paperclip, Plus } from 'lucide-react';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import type {
  ApprovalMode,
  ComposerDocument,
  ConfigOption,
  ConfigValue,
  Executor,
  MessageContextItem,
  PickComposerResourcesResult,
  ProxyModeCapabilities,
  ThinkingEffort,
  UserAgentStatus,
  Workspace,
} from '@gian/shared';
import {
  DEFAULT_TRANSLATION_PREFERENCES,
  OPENAI_TRANSLATION_AGENT_ID,
  MAX_MESSAGE_CONTEXT_ITEMS,
  catalogOptionUsesProviderNativeMode,
  composerDocumentUserText,
  isApprovalMode,
  isTranslationConfigured,
  normalizeComposerDocument,
  usesCliCapabilitySurface,
  usesAgentScopedModePreferences,
  usesNativeExecutorConfig,
} from '@gian/shared';
import { officialAgent } from '../agents/official-agents.js';
import { SignedOutNotice } from '../agents/SignedOutNotice.js';
import { useSignedOut } from '../agents/signed-out.js';
import { loadAgents, loadResolvedProxyCatalog, loadSettings, peekAgents } from '../api.js';
import { MAX_FILE_BYTES, dedupeAttachmentName, fmtBytes, isNativeImageMime } from '../attachments.js';
import { desktopBridge } from '../desktop-bridge.js';
import { useT } from '../i18n/index.js';
import {
  applyResolvedDefaults,
  applySpecialCatalogRoles,
  claudeModelFamily,
  composerModeLabel,
  composerModeOptions,
  createConfigsFromCatalog,
  defaultEffort,
  defaultModel,
  effortLabel,
  fetchCatalogCached,
  fetchModelsCached,
  fetchModesCached,
  getCatalogCached,
  getModelsCached,
  getModesCached,
  inputTypeAdvertised,
  modelLabel,
  modelsFromCatalog,
  displayModelsFromCatalog,
  optionByRole,
  optionEnabled,
  optionVisible,
  supportedEfforts,
  HOST_INTERNAL_CATALOG_OPTIONS,
} from '../components/composer/capabilities.js';
import type { ComposerCatalog } from '../components/composer/capabilities.js';
import type { ProxyModel } from '../components/composer/capabilities.js';
import {
  fetchWorkingTreeFilesCached,
  filterFileOptions,
} from '../components/composer/capabilities.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { ComposerBox } from '../components/composer/ComposerBox.js';
import { canAsk, kindsOf, pathOf, useLongWait, type DroppedFile } from '../components/composer/local-things.js';
import { catalogEntries, catalogSummary, ComposerOptions, type ComposerOption } from '../components/composer/composer-options.js';
import { pastedFiles } from '../components/composer/paste.js';
import { FileChip, ImageTile } from '../im-composer/ImChips.js';
import { AddButton, SendGroup, TranslateButton, useFormatting, WriteTools, type AddItem } from '../components/composer/write-tools.js';
import {
  ContextReferencePopover,
  REFERENCE_ICONS,
  ReferencePopover,
  ReferencePopoverHead,
  useHoverPreview,
} from '../components/composer/reference-popover.js';
import type { ReferenceAnchor } from '../components/composer/reference-popover.js';
import {
  asAttachments,
  composerReferenceIds,
  contextReferenceLabel,
  draftContextItems,
  EMPTY_DOCUMENT,
  legacyDocument,
} from '../components/composer/draft-document.js';
import { readStoredDraft, storeDraft } from '../components/composer/draft-store.js';
import { InlineComposerEditor } from '../components/composer/InlineComposerEditor.js';
import { joinDocuments, joinThings, useSharedDraft } from '../components/composer/shared-draft.js';
import { foldersInWords, inWords, useComposerDraft, useStoredDraft } from '../components/composer/use-composer-draft.js';
import { useSendingElsewhere } from '../other-pages.js';
import { addSessionReference, takeLongPaste, type MessageThings } from '../components/composer/message-things.js';
import { SessionReferencePicker } from '../components/composer/session-reference-picker.js';
import {
  useOperationDispatchOptional,
  useOperationStoreOptional,
  waitForRunSettle,
} from '../operations/use-operations.js';
import '../operations/context.js';
import { useLatestState } from '../utils/use-latest-state.js';
import {
  clearNewSessionDraftStorage,
  loadNewSessionScreenshotBlob,
  NEW_SESSION_SCREENSHOT_EVENT,
  newSessionDraftStorageKey,
  removeNewSessionScreenshot,
  screenshotEventMatchesScope,
  storeNewSessionAttachment,
  type NewSessionScreenshotDraftAttachment,
} from '../screenshot-drafts.js';
import { publishScreenshotTarget, startScreenshotCapture } from '../screenshot-target.js';
import { ImageZoomContext } from '../transcript/items.js';
import { translationRequest } from '../operations/translation.js';
import '../translation/translation.css';

export { newSessionDraftStorageKey } from '../screenshot-drafts.js';
import { Alert, Button, Checkbox, Input, Select, Status, tip, useMenuButton } from '../ui/index.js';

export interface NewSessionFirstAttachment extends NewSessionScreenshotDraftAttachment {
  blob: Blob;
}

export interface CreateSessionInput {
  workspaceId: string;
  name: string;
  /** Owning saved Agent — the Host resolves kind/path/defaults from it. */
  agentId?: string;
  executor: Executor;
  /** First user message — sent automatically once the session exists. The
   *  create payload itself stays free of it (ses-001 contract); App hands it
   *  to the `session:created` socket handler via pendingFirstMessageRef. */
  firstMessage: string;
  autoTranslate?: boolean;
  composerDocument?: ComposerDocument;
  /** Screenshots captured before the Session exists. They are uploaded into
   *  the newly-created Session before its first structured message is sent. */
  firstAttachments?: NewSessionFirstAttachment[];
  contextItems?: MessageContextItem[];
  /** Capability chips the user picked on the new-session composer; omitted
   *  fields fall back to the host's configured defaults. Kimi never carries
   *  approvalMode (executor-native configuration); serviceTier is Codex-only. */
  model?: string;
  thinkingEffort?: ThinkingEffort | null;
  approvalMode?: ApprovalMode | null;
  /** Codex-only Fast service tier. Omitted/null keeps the standard tier. */
  serviceTier?: 'fast' | null;
  sessionConfig?: Record<string, ConfigValue>;
  turnConfig?: Record<string, ConfigValue>;
}

export interface SessionCreateFormState {
  workspaceId: string;
  sessionName: string;
  agentId?: string;
  executor: Executor;
  model?: string;
  thinkingEffort?: ThinkingEffort | null;
  approvalMode?: ApprovalMode | null;
  serviceTier?: 'fast' | null;
  catalogOptions?: ConfigOption[];
  catalogValues?: Record<string, ConfigValue>;
}

export function buildSessionCreatePayload(
  form: SessionCreateFormState,
): Omit<CreateSessionInput, 'firstMessage'> {
  const catalog = form.catalogOptions && form.catalogOptions.length > 0
    ? createConfigsFromCatalog(form.executor, form.catalogOptions, form.catalogValues ?? {})
    : null;
  const nativeCatalogMode = form.catalogOptions?.some(option => (
    catalogOptionUsesProviderNativeMode(form.executor, option)
  )) ?? false;
  const catalogValues = form.catalogValues ?? {};
  const effortOption = form.catalogOptions?.find(option => option.role === 'effort');
  const fallbackThinkingEffort = form.thinkingEffort
    && (!effortOption || (
      optionVisible(effortOption, catalogValues)
      && optionEnabled(effortOption, catalogValues)
      && (!effortOption.choices?.length
        || effortOption.choices.some(choice => Object.is(choice.value, form.thinkingEffort)))
    ))
    ? form.thinkingEffort
    : undefined;
  const thinkingEffort = catalog?.thinkingEffort === null
    ? null
    : (catalog?.thinkingEffort && catalog.thinkingEffort !== ''
      ? catalog.thinkingEffort
      : fallbackThinkingEffort);
  return {
    workspaceId: form.workspaceId,
    name: form.sessionName.trim(),
    ...(form.agentId ? { agentId: form.agentId } : {}),
    executor: form.executor,
    ...((catalog?.model ?? form.model) ? { model: catalog?.model ?? form.model } : {}),
    ...(!usesNativeExecutorConfig(form.executor) && !nativeCatalogMode && (catalog?.approvalMode ?? form.approvalMode)
      ? { approvalMode: catalog?.approvalMode ?? form.approvalMode }
      : {}),
    ...(thinkingEffort !== undefined ? { thinkingEffort } : {}),
    ...(form.executor === 'codex' && (catalog?.serviceTier ?? form.serviceTier) === 'fast'
      ? { serviceTier: 'fast' as const }
      : {}),
    ...(catalog && Object.keys(catalog.session_config).length > 0
      ? { sessionConfig: catalog.session_config }
      : {}),
    ...(catalog && Object.keys(catalog.turn_config).length > 0
      ? { turnConfig: catalog.turn_config }
      : {}),
  };
}

/** Merge explicit chip state and saved Claude mode onto catalog values.
 *  Turn-bound model and effort replace resolved defaults. The mode chip owns
 *  either binding; other roles only fill gaps. */
export function overlayExplicitCatalogChoices(
  options: ConfigOption[],
  values: Record<string, ConfigValue>,
  explicit: {
    model?: string;
    effort?: ThinkingEffort | null;
    mode?: ApprovalMode | null;
    configuredMode?: ApprovalMode | null;
    serviceTier?: 'fast' | null;
    configuredOptions?: Record<string, ConfigValue>;
  },
): Record<string, ConfigValue> {
  const next: Record<string, ConfigValue> = { ...values };
  for (const option of options) {
    const validExplicitMode = option.role === 'approval_mode' && explicit.mode
      && (!option.choices || option.choices.some(choice => Object.is(choice.value, explicit.mode)))
      ? explicit.mode
      : null;
    const configuredMode = option.role === 'approval_mode' ? explicit.configuredMode : null;
    const selectedMode = validExplicitMode ?? configuredMode;
    if (option.role === 'model' && explicit.model
      && (option.binding === 'turn' || next[option.id] === undefined)) {
      next[option.id] = explicit.model;
    } else if (
      option.role === 'effort'
      && explicit.effort
      && (option.binding === 'turn' || next[option.id] === undefined)
      && option.choices?.some(choice => Object.is(choice.value, explicit.effort))
    ) {
      next[option.id] = explicit.effort;
    } else if (option.role === 'approval_mode' && selectedMode) {
      next[option.id] = selectedMode;
    } else if (option.role === 'fast' && next[option.id] === undefined) {
      next[option.id] = explicit.serviceTier === 'fast';
    } else if (!option.role && next[option.id] === undefined) {
      const configured = explicit.configuredOptions?.[option.id];
      if (configured !== undefined) next[option.id] = configured;
    }
  }
  return next;
}

/** Last-used new-session choices, remembered across opens (localStorage). */
const LAST_KEY = 'gian.new-session.last.v1';
/** Legacy one-shot draft key used before drafts were isolated per Task /
 *  Workspace. It is read once as a migration path for an already-open New
 *  Workspace round trip, but all new writes use DRAFT_KEY_PREFIX. */
const LEGACY_DRAFT_KEY = 'gian.new-session.draft.v1';
/** Persistent unsent drafts. A Workspace and a Task never share composer
 *  state; switching away only hides the form, while confirmed creation is
 *  the boundary that clears its owner draft. */
/** Most recently foregrounded Workspace draft. The header "+" has no
 *  explicit Workspace, so this pointer lets it reopen the draft the user
 *  actually left instead of falling back to the last successfully-created
 *  Session's Workspace. */
const ACTIVE_WORKSPACE_DRAFT_KEY = 'gian.new-session.draft.active-workspace.v1';
function rememberWorkspace(id: string): void {
  try { localStorage.setItem(ACTIVE_WORKSPACE_DRAFT_KEY, id); } catch { /* best-effort */ }
}
/** Set while the New Workspace sheet is open via the new-session page — App
 *  returns to a fresh new-session page (with the created workspace
 *  preselected) when the sheet reports a successful create. */
const RETURN_KEY = 'gian.new-session.return.v1';

interface StoredNewSession {
  workspaceId?: string;
  agentId?: string;
  executor?: Executor;
  model?: string;
  thinkingEffort?: ThinkingEffort | null;
  approvalMode?: ApprovalMode | null;
  serviceTier?: 'fast' | null;
}

interface NewSessionDraft extends StoredNewSession {
  sessionName?: string;
  message?: string;
  document?: ComposerDocument;
  autoTranslate?: boolean;
  screenshotAttachments?: NewSessionScreenshotDraftAttachment[];
  contextItems?: MessageContextItem[];
}

function newSessionComposerDocument(draft: NewSessionDraft | null): ComposerDocument {
  return normalizeComposerDocument(draft?.document) ?? legacyDocument(
    draft?.message ?? '',
    draft?.screenshotAttachments ?? [],
    draftContextItems(draft?.contextItems),
  );
}

export interface NewSessionDraftScope {
  environmentId?: string;
  kind: 'workspace' | 'task';
  id: string;
}

/** The message part of a draft: the document and the resources its chips stand for. */
type DraftParts = readonly [
  document: ComposerDocument,
  contextItems: MessageContextItem[],
  screenshots: NewSessionScreenshotDraftAttachment[],
];

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as T;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // localStorage unavailable — remembering defaults is best-effort.
  }
}

function writeNewSessionDraft(scope: NewSessionDraftScope, draft: NewSessionDraft): void {
  try { storeDraft(newSessionDraftStorageKey(scope), draft); } catch { /* No storage: the draft lives as long as the page. */ }
}

function readNewSessionDraft(scope: NewSessionDraftScope | null): NewSessionDraft | null {
  if (!scope) return null;
  try { return readStoredDraft(newSessionDraftStorageKey(scope)); } catch { return null; }
}

export function clearNewSessionDraft(scope: NewSessionDraftScope): void {
  clearNewSessionDraftStorage(scope);
}

/** Consume a v1 draft left by an older New Workspace round trip. */
function takeLegacyNewSessionDraft(): NewSessionDraft | null {
  const draft = readJson<NewSessionDraft>(LEGACY_DRAFT_KEY);
  if (draft) {
    try { localStorage.removeItem(LEGACY_DRAFT_KEY); } catch { /* best-effort */ }
  }
  return draft;
}

function NewSessionHeader({ onCancel, creating }: { onCancel(): void; creating: boolean }) {
  const t = useT();
  return <div className="main-head session-chat-head">
    <div className="main-head-l"><span className="main-title">{t('coding.new.title')}</span></div>
    <div className="main-head-r">
      <Button size="sm" variant="ghost" onClick={onCancel} disabled={creating}>{t('coding.new.cancel')}</Button>
    </div>
  </div>;
}

export function NewSessionView({
  workspaces,
  initialWorkspaceId,
  initialAgentId,
  initialMessage,
  draftScope,
  draftLabel,
  onCreate,
  onCancel,
  onNewWorkspace,
  creating,
  createError,
  createFailure = null,
  onOpenSignIn,
  createUnknown = false,
  verifyingCreate = false,
  onVerifyCreate,
}: {
  workspaces: Workspace[];
  /** Preselected workspace (sidebar workspace-row "+" entry point, or the
   *  auto-return from the New Workspace sheet). */
  initialWorkspaceId?: string;
  /** Preselected Agent (⌘J/⌘K "new subtask" shortcut carries the choice). */
  initialAgentId?: string;
  /** One-shot composer prefill (Timer's New scheduled task CTA). Seeds the message
   *  only when the restored draft carries no text of its own. */
  initialMessage?: string;
  /** Task-owned forms keep one persistent draft per Task. Session-mode forms
   *  omit this prop and are automatically keyed by the selected Workspace. */
  draftScope?: NewSessionDraftScope;
  /** Human-readable locked target shown by the Desktop capture overlay. */
  draftLabel?: string;
  onCreate: (input: CreateSessionInput) => void;
  onCancel: () => void;
  /** Open the New Repo dialog (the drop's "+ New Repo" row). The view
   *  stashes its draft first; App returns here with the created workspace
   *  preselected. */
  onNewWorkspace: () => void;
  creating: boolean;
  createError?: string | null;
  /** The request that failed, and the Agent it was for. */
  createFailure?: { id: string; agentId: string } | null;
  /** To where an Agent says how to sign in to it. */
  onOpenSignIn?: (agentId: string) => void;
  createUnknown?: boolean;
  verifyingCreate?: boolean;
  onVerifyCreate?: () => void;
}) {
  const t = useT();
  // Thumbnail click opens the app-level ImageLightbox (App.tsx provides this
  // context), same as the session Composer's pending-attachment chips.
  const zoomImage = useContext(ImageZoomContext);
  const operationDispatch = useOperationDispatchOptional();
  const operationStore = useOperationStoreOptional();
  const [last] = useState(() => readJson<StoredNewSession>(LAST_KEY));
  const [initial] = useState(() => {
    const usable = (id: string | undefined) =>
      id !== undefined && workspaces.some(w => w.id === id);
    let activeDraftWorkspaceId: string | undefined;
    if (draftScope?.kind !== 'task') {
      try { activeDraftWorkspaceId = localStorage.getItem(ACTIVE_WORKSPACE_DRAFT_KEY) ?? undefined; }
      catch { /* best-effort */ }
    }
    let workspaceId = '';
    if (usable(initialWorkspaceId)) workspaceId = initialWorkspaceId!;
    else if (usable(activeDraftWorkspaceId)) workspaceId = activeDraftWorkspaceId!;
    else if (usable(last?.workspaceId)) workspaceId = last!.workspaceId!;
    else workspaceId = workspaces.find(w => w.name !== '__gian_root__')?.id ?? '';
    const owner = draftScope?.kind === 'task'
      ? draftScope
      : workspaceId ? { kind: 'workspace' as const, id: workspaceId } : null;
    const own = readNewSessionDraft(owner);
    const restored = own ?? takeLegacyNewSessionDraft();
    // One-shot prefill (Timer's New scheduled task CTA): seeds the composer only
    // when the restored draft carries no text of its own.
    const restoredHasText = Boolean(restored?.message?.trim())
      || Boolean(restored?.document && restored.document.segments.length > 0);
    const saved = restoredHasText || !initialMessage
      ? restored
      : { ...(restored ?? {}), message: initialMessage };
    // A Task draft owns its Workspace choice too. A Workspace draft cannot
    // redirect the form to another Workspace because the storage key itself
    // is the ownership boundary.
    if (draftScope?.kind === 'task' && usable(saved?.workspaceId)) {
      workspaceId = saved!.workspaceId!;
    }
    return { draft: saved, workspaceId, composerDocument: newSessionComposerDocument(saved), kept: own !== null && saved === own };
  });
  const [draft, setDraft] = useState<NewSessionDraft | null>(initial.draft);
  const [selectedWs, setSelectedWs] = useState(initial.workspaceId);
  const [sessionName, setSessionName] = useState(draft?.sessionName ?? '');
  const composer = useComposerDraft(initial.composerDocument);
  const { editorRef, document: composerDocument } = composer;
  const [autoTranslate, setAutoTranslate] = useState(draft?.autoTranslate === true);
  const [checkingTranslation, setCheckingTranslation] = useState(false);
  const [translationSetupError, setTranslationSetupError] = useState('');
  const [contextItems, setContextItems, latestContextItems] = useLatestState<MessageContextItem[]>(
    () => draftContextItems(draft?.contextItems),
  );
  const [screenshotAttachments, setScreenshotAttachments, latestScreenshots] = useLatestState<
    NewSessionScreenshotDraftAttachment[]
  >(() => draft?.screenshotAttachments ?? []);
  /** Dropped or pasted, and the desktop still looks whether each is a file or a folder: a chip and a card with the name. */
  const [waiting, setWaiting, latestWaiting] = useLatestState<ReadonlyArray<{ id: string; name: string }>>([]);
  const latestParts = (): DraftParts => [composer.latest(), latestContextItems(), latestScreenshots()];
  const shownItems = (): MessageContextItem[] => inWords(composer.latest(), latestContextItems());
  const things: MessageThings = { editor: editorRef, shown: shownItems, add: item => setContextItems(previous => [...previous, item]), clearError: () => setAttachmentError(null) };
  const [screenshotPreviews, setScreenshotPreviews] = useState<Record<string, string>>({});
  const [preparingAttachments, setPreparingAttachments] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  /** Which agents exist and whether they're usable — driven by the host's
   *  /api/agents install status so the picker follows Settings, not a
   *  hardcoded list. Null while loading. */
  const [agents, setAgents] = useState<UserAgentStatus[] | null>(() => peekAgents());
  // The Agent it failed for says itself whether nobody is signed in to it.
  const refusedAgent = createFailure ? agents?.find(agent => agent.id === createFailure.agentId) : undefined;
  const signedOut = useSignedOut(refusedAgent ? [refusedAgent] : [], createFailure?.id);
  const requestedAgentId = initialAgentId ?? draft?.agentId ?? null;
  const [agentId, setAgentId] = useState<string | null>(requestedAgentId);
  const selectedAgent = agents?.find(agent => agent.id === agentId) ?? null;
  const executor = selectedAgent?.pluginId ?? null;
  const configuredDefaults = selectedAgent?.defaults;
  const catalogSourceKey = JSON.stringify([
    selectedAgent?.plugin.version, selectedAgent?.plugin.path,
    selectedAgent?.cli.version, selectedAgent?.cli.path,
    selectedAgent?.cli.contentFingerprint, selectedAgent?.home?.path,
  ]);
  // Capability chip state holds only explicit per-draft choices. Catalog-backed
  // native executors use the same state now that their options are available
  // before session.create; configured Agent defaults remain display and create
  // fallbacks.
  const [model, setModel] = useState(draft?.model ?? '');
  const [effort, setEffort] = useState<ThinkingEffort | null>(draft?.thinkingEffort ?? null);
  const [mode, setMode] = useState<ApprovalMode | null>(draft?.approvalMode ?? null);
  const [serviceTier, setServiceTier] = useState<'fast' | null>(draft?.serviceTier ?? null);
  const [initialCatalog] = useState(() => (
    executor ? getCatalogCached(executor, agentId) : undefined
  ));
  const [catalog, setCatalog] = useState<ComposerCatalog>(() => (
    initialCatalog ?? { configOptions: [], input: [], slashCommands: [] }
  ));
  const [catalogExecutor, setCatalogExecutor] = useState<Executor | null>(
    initialCatalog && executor ? executor : null,
  );
  const [catalogValues, setCatalogValues] = useState<Record<string, ConfigValue>>({});
  const [catalogResolveError, setCatalogResolveError] = useState<string | null>(null);
  const [catalogRefreshing, setCatalogRefreshing] = useState(Boolean(executor));
  const [models, setModels] = useState<ProxyModel[]>([]);
  const [proxyModes, setProxyModes] = useState<ProxyModeCapabilities[]>([]);
  const [sessionPickerAnchor, setSessionPickerAnchor] = useState<Element | null>(null);
  const [resourcePicking, setResourcePicking] = useState(false);
  const [activeReference, setActiveReference] = useState<{
    id: string;
    anchor: ReferenceAnchor;
    anchorEl: HTMLElement;
  } | null>(null);
  // Chips preview on hover/focus (2026-09-10 owner call); a plain click
  // performs no action, except image attachments which zoom straight out.
  const referenceHover = useHoverPreview();
  /** A create is being prepared or sent: a second Enter must not start another. */
  const submittingRef = useRef(false);
  const catalogResolveSignature = useRef('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const formatting = useFormatting();
  const screenshotAvailable = !!desktopBridge()?.screenshot;
  const resourcePickerAvailable = !!desktopBridge()?.resources;

  useEffect(() => {
    let cancelled = false;
    loadAgents()
      .then(list => { if (!cancelled) setAgents(list); })
      .catch(() => { if (!cancelled) setAgents([]); });
    return () => { cancelled = true; };
  }, []);

  // Agent default: explicit preselect (⌘J/⌘K) > restored draft > last-used
  // Agent (still ready) > legacy last-used kind's first ready Agent > the
  // single ready agent (auto-selected, picker static). With several ready
  // agents and no memory, nothing is selected and Send stays disabled.
  useEffect(() => {
    if (!agents || agentId) return;
    const ready = agents.filter(agent => agent.ready && agent.enabled !== false);
    const rememberedId = draft?.agentId ?? last?.agentId;
    if (rememberedId && ready.some(agent => agent.id === rememberedId)) {
      setAgentId(rememberedId);
      return;
    }
    const rememberedKind = draft?.executor ?? last?.executor;
    if (rememberedKind) {
      const ofKind = ready.find(agent => agent.pluginId === rememberedKind || agent.proxy === rememberedKind);
      if (ofKind) {
        setAgentId(ofKind.id);
        return;
      }
    }
    if (ready.length === 1) setAgentId(ready[0]!.id);
  }, [agents, agentId, draft, last]);

  // Chip state holds ONLY explicit choices (restored draft / last-used values
  // for this agent, or rows the user picks from a drop). Display falls back
  // to the Settings-managed proxy defaults, then the capability list's own
  // defaults; the create payload carries explicit chip choices and any saved
  // native Claude mode, with other defaults left to the Host. Models/modes load
  // lazily per executor (cached).
  useEffect(() => {
    if (!executor) {
      setModels([]);
      setProxyModes([]);
      setModel('');
      setEffort(null);
      setMode(null);
      setServiceTier(null);
      return;
    }
    const remembered = draft?.executor === executor
      ? draft
      : (last?.executor === executor ? last : null);
    setModel(remembered?.model ?? '');
    setEffort(remembered?.thinkingEffort ?? null);
    const rememberedMode = usesAgentScopedModePreferences(executor) && remembered?.agentId !== agentId
      ? null
      : remembered?.approvalMode ?? null;
    setMode(rememberedMode);
    if (usesNativeExecutorConfig(executor)) {
      setModels([]);
      setProxyModes([]);
      setServiceTier(null);
      return;
    }
    if (!usesCliCapabilitySurface(executor)) {
      // Catalog-driven agents (e.g. ZCode) resolve options through the
      // gian.proxy catalog, not the legacy per-CLI capability surface.
      setModels([]);
      setProxyModes([]);
      setServiceTier(null);
      return;
    }
    const cli = executor;
    setModels(getModelsCached(cli, agentId) ?? []);
    setProxyModes(getModesCached(cli, agentId) ?? []);
    setServiceTier(cli === 'codex' ? (remembered?.serviceTier ?? null) : null);

    let alive = true;
    void fetchModelsCached(cli, agentId)
      .then(list => { if (alive) setModels(list); })
      .catch(() => { /* chips keep the built-in fallbacks */ });
    void fetchModesCached(cli, agentId)
      .then(list => { if (alive) setProxyModes(list); })
      .catch(() => { /* built-in mode lists */ });
    return () => { alive = false; };
  }, [executor, agentId, draft, last]);

  useEffect(() => {
    // Config IDs are Proxy-owned. Never carry values across executors even
    // when two catalogs happen to reuse an ID such as `model` or `effort`.
    setCatalogValues({});
    catalogResolveSignature.current = '';
    if (!executor) {
      setCatalogRefreshing(false);
      setCatalog({ configOptions: [], input: [], slashCommands: [] });
      setCatalogExecutor(null);
      return;
    }
    const cached = getCatalogCached(executor, agentId);
    setCatalogRefreshing(true);
    if (cached) {
      setCatalog(cached);
      setCatalogExecutor(executor);
      const fromCatalog = modelsFromCatalog(optionByRole(cached.configOptions, 'model'));
      if (fromCatalog.length > 0) setModels(fromCatalog);
    }
    if (!cached) setCatalogExecutor(null);
    let alive = true;
    // Reopening creation or changing the Agent's Proxy/CLI must read the
    // current catalog, even if the earlier version left a permanent cache.
    void fetchCatalogCached(executor, agentId, { refresh: true })
      .then(next => {
        if (!alive) return;
        setCatalog(next);
        setCatalogExecutor(executor);
        setCatalogRefreshing(false);
        const fromCatalog = modelsFromCatalog(optionByRole(next.configOptions, 'model'));
        if (fromCatalog.length > 0) setModels(fromCatalog);
      })
      .catch(() => {
        if (alive) {
          setCatalog({ configOptions: [], input: [], slashCommands: [] });
          setCatalogExecutor(executor);
          setCatalogRefreshing(false);
        }
      });
    return () => { alive = false; };
  }, [executor, agentId, catalogSourceKey]);

  useEffect(() => {
    if (
      !executor
      || catalogExecutor !== executor
      || !catalog.resolveAdvertised
      || !catalog.catalogRevision
    ) {
      catalogResolveSignature.current = '';
      setCatalogResolveError(null);
      return;
    }
    const values = overlayExplicitCatalogChoices(catalog.configOptions, catalogValues, {
      model,
      effort,
      mode,
      configuredMode: usesAgentScopedModePreferences(executor)
        ? (configuredDefaults?.mode.trim() || null) as ApprovalMode | null
        : null,
      serviceTier,
      configuredOptions: configuredDefaults?.options,
    });
    const configs = createConfigsFromCatalog(executor, catalog.configOptions, values);
    const signature = JSON.stringify({
      executor,
      revision: catalog.catalogRevision,
      sessionConfig: configs.session_config,
      turnConfig: configs.turn_config,
    });
    if (!catalogResolveSignature.current) {
      catalogResolveSignature.current = signature;
      return;
    }
    if (catalogResolveSignature.current === signature) return;
    catalogResolveSignature.current = signature;
    let alive = true;
    void loadResolvedProxyCatalog(executor, {
      catalogRevision: catalog.catalogRevision,
      sessionConfig: configs.session_config,
      turnConfig: configs.turn_config,
    }, agentId).then((resolved) => {
      if (!alive) return;
      const nextSpecialCatalogs = resolved.specialCatalogs ?? catalog.specialCatalogs;
      const nextOptions = applySpecialCatalogRoles(
        resolved.configOptions,
        nextSpecialCatalogs,
        catalog.configOptions,
      );
      const nextDefaults = {
        ...resolved.resolvedDefaults.sessionConfig,
        ...resolved.resolvedDefaults.turnConfig,
      };
      setCatalog({
        catalogRevision: resolved.catalogRevision,
        configOptions: nextOptions,
        ...(nextSpecialCatalogs ? { specialCatalogs: nextSpecialCatalogs } : {}),
        input: resolved.input,
        slashCommands: resolved.slashCommands,
        resolveAdvertised: true,
      });
      const resolvedModel = optionByRole(nextOptions, 'model');
      const resolvedEffort = optionByRole(nextOptions, 'effort');
      const resolvedApproval = optionByRole(nextOptions, 'approval_mode');
      const resolvedFast = optionByRole(nextOptions, 'fast');
      const fromCatalog = modelsFromCatalog(resolvedModel);
      if (fromCatalog.length > 0) setModels(fromCatalog);
      const mergedDefaults = applyResolvedDefaults(catalogValues, nextDefaults);
      const modelValue = resolvedModel ? mergedDefaults[resolvedModel.id] : undefined;
      if (typeof modelValue === 'string') setModel(modelValue);
      const effortValue = resolvedEffort ? mergedDefaults[resolvedEffort.id] : undefined;
      if (typeof effortValue === 'string') setEffort(effortValue);
      const approvalValue = resolvedApproval ? nextDefaults[resolvedApproval.id] : undefined;
      if (isApprovalMode(approvalValue) && resolvedApproval
        && !catalogOptionUsesProviderNativeMode(executor, resolvedApproval)) setMode(approvalValue);
      const fastValue = resolvedFast ? nextDefaults[resolvedFast.id] : undefined;
      if (typeof fastValue === 'boolean') setServiceTier(fastValue ? 'fast' : null);
      setCatalogValues(current => applyResolvedDefaults(current, nextDefaults));
      setCatalogResolveError(null);
    }).catch((error: unknown) => {
      if (!alive) return;
      setCatalogResolveError(error instanceof Error ? error.message : String(error));
    });
    return () => { alive = false; };
  }, [executor, catalogExecutor, catalog, catalogValues, model, effort, mode, serviceTier, configuredDefaults]);

  function currentDraft([document, items, screenshots] = latestParts(), workspaceId = selectedWs): NewSessionDraft {
    const referenceIds = composerReferenceIds(document);
    const referencedItems = items.filter(item => referenceIds.has(item.id));
    const referencedScreenshots = screenshots.filter(item => referenceIds.has(item.id));
    return {
      workspaceId,
      sessionName,
      message: composerDocumentUserText(document),
      document,
      ...(autoTranslate ? { autoTranslate: true } : {}),
      ...(referencedItems.length > 0 ? { contextItems: referencedItems } : {}),
      ...(referencedScreenshots.length > 0 ? { screenshotAttachments: referencedScreenshots } : {}),
      ...(agentId ? { agentId } : {}),
      ...(executor ? { executor } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { thinkingEffort: effort } : {}),
      ...(mode ? { approvalMode: mode } : {}),
      ...(executor === 'codex' && serviceTier ? { serviceTier } : {}),
    };
  }

  function activeDraftScope(workspaceId = selectedWs): NewSessionDraftScope | null {
    return draftScope?.kind === 'task' ? draftScope
      : workspaceId ? { kind: 'workspace' as const, id: workspaceId } : null;
  }

  // Persist continuously, not only during the New Workspace detour. A normal
  // sidebar navigation unmounts this form, so every committed edit must
  // already be recoverable when the user comes back. With several windows only
  // the one where somebody does something: the model another one falls back to
  // on its own is not a choice.
  const stored = useStoredDraft<DraftParts>([composerDocument, contextItems, screenshotAttachments], latestParts, parts => {
    const owner = activeDraftScope();
    if (!owner) return;
    writeNewSessionDraft(owner, currentDraft(parts));
    if (owner.kind === 'workspace') rememberWorkspace(owner.id);
  }, [
    selectedWs,
    sessionName,
    autoTranslate,
    agentId,
    executor,
    model,
    effort,
    mode,
    serviceTier,
    draftScope?.kind,
    draftScope?.id,
  ], initial.kept);
  useEffect(() => {
    if (draftScope?.kind !== 'task' && selectedWs) rememberWorkspace(selectedWs);
  }, [selectedWs, draftScope?.kind]);

  // The same draft in the other windows.
  const draftOwner = activeDraftScope();
  const draftKey = draftOwner ? newSessionDraftStorageKey(draftOwner) : null;
  const sharedDraft = useSharedDraft<DraftParts>(draftKey, {
    latest: latestParts,
    read: () => {
      const theirs = readNewSessionDraft(draftOwner);
      return [newSessionComposerDocument(theirs), draftContextItems(theirs?.contextItems), theirs?.screenshotAttachments ?? []];
    },
    show: ([document, items, files], changed) => {
      const theirs = changed ? null : readNewSessionDraft(draftOwner);
      const coming = inWords(composer.latest(), latestWaiting()).map(({ id }) => id);
      const next: DraftParts = [joinDocuments(document, { version: 1, segments: composer.latest().segments.filter(segment => segment.type === 'reference' && coming.includes(segment.id)) }, false), items, files];
      if (!changed) stored.took(next);
      setContextItems(items);
      setScreenshotAttachments(files);
      if (theirs) showChoices(theirs); else if (!changed) setSessionName('');
      composer.replace(next[0]);
      if (changed) stored.again();
    },
    join: ([document, items, files], there, words) => [joinDocuments(document, there[0], words), joinThings(items, there[1]), joinThings(files, there[2])],
  });
  /** A second window makes no second session of the same draft. */
  const sentElsewhere = useSendingElsewhere(draftKey, creating || preparingAttachments);

  // A file that was taken out goes for good when the page does, and undo with it.
  const takenOut = useRef(new Set<string>());
  const dropTakenOut = useRef(() => {});
  dropTakenOut.current = () => {
    const owner = activeDraftScope();
    const shown = new Set(inWords(composer.latest(), latestScreenshots()).map(file => file.id));
    if (owner) for (const file of latestScreenshots()) if (takenOut.current.has(file.id) && !shown.has(file.id)) void removeNewSessionScreenshot(owner, file.id);
    takenOut.current.clear();
  };
  useEffect(() => () => dropTakenOut.current(), []);

  const currentScope = activeDraftScope();
  const currentScopeKey = currentScope ? `${currentScope.environmentId ?? 'local'}:${currentScope.kind}:${currentScope.id}` : '';
  const selectedWorkspace = workspaces.find(w => w.id === selectedWs) ?? null;

  // `@` file-reference popover: the future session runs in the workspace's
  // primary checkout (`ws:<id>`), which is also the tree the Host confines
  // `file` context items to once the session exists.
  const selectedWorkspaceId = selectedWorkspace?.id ?? null;
  const selectedWorkspacePath = selectedWorkspace?.path ?? null;
  const fileMentionEnabled = selectedWorkspaceId !== null
    && inWords(composerDocument, contextItems).length < MAX_MESSAGE_CONTEXT_ITEMS;
  const handleFileQuery = useCallback(async (query: string) => {
    if (!selectedWorkspaceId || !selectedWorkspacePath) return [];
    const files = await fetchWorkingTreeFilesCached(`ws:${selectedWorkspaceId}`);
    return filterFileOptions(files, query, selectedWorkspacePath);
  }, [selectedWorkspaceId, selectedWorkspacePath]);
  const handleFileReference = useCallback((file: { id: string; path: string; name: string }) => {
    setContextItems(previous => {
      if (previous.length >= MAX_MESSAGE_CONTEXT_ITEMS) return previous;
      if (previous.some(item => item.id === file.id)) return previous;
      return [...previous, { type: 'file', id: file.id, path: file.path, name: file.name }];
    });
  }, []);

  // The Desktop result is routed by its capture-time scope. A view that has
  // since switched Workspace ignores the event; that attachment remains in
  // the old Workspace's durable draft and appears when the user returns.
  useEffect(() => {
    if (!currentScope) return;
    const onScreenshot = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (!screenshotEventMatchesScope(detail, currentScope)) return;
      const known = new Set(latestScreenshots().map(item => item.id));
      const additions = detail.attachments.filter(item => !known.has(item.id));
      setScreenshotAttachments(detail.attachments);
      setAttachmentError(null);
      const waited = new Set(latestWaiting().map(item => item.id));
      for (const attachment of additions) {
        const chip = { id: attachment.id, referenceType: 'attachment' as const, label: attachment.name };
        if (waited.has(attachment.id)) editorRef.current?.turnReference(chip); else editorRef.current?.insertReference(chip);
      }
      setWaiting(previous => previous.filter(item => !detail.attachments.some(attachment => attachment.id === item.id)));
      requestAnimationFrame(() => editorRef.current?.focus());
    };
    window.addEventListener(NEW_SESSION_SCREENSHOT_EVENT, onScreenshot);
    return () => window.removeEventListener(NEW_SESSION_SCREENSHOT_EVENT, onScreenshot);
  }, [currentScopeKey]);

  useEffect(() => {
    if (!currentScope) {
      setScreenshotPreviews({});
      return;
    }
    let alive = true;
    const urls: string[] = [];
    void Promise.all(screenshotAttachments.map(async attachment => {
      if (!isNativeImageMime(attachment.mime)) return null;
      const blob = await loadNewSessionScreenshotBlob(currentScope, attachment.id);
      if (!blob) return null;
      const url = URL.createObjectURL(blob);
      urls.push(url);
      return [attachment.id, url] as const;
    })).then(entries => {
      if (!alive) return;
      setScreenshotPreviews(Object.fromEntries(entries.filter(
        (entry): entry is readonly [string, string] => entry !== null,
      )));
    });
    return () => {
      alive = false;
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, [currentScopeKey, screenshotAttachments]);

  useEffect(() => {
    if (!currentScope || !screenshotAvailable) return;
    const label = draftScope?.kind === 'task'
      ? (draftLabel?.trim() || t('tasks.detail.empty'))
      : (selectedWorkspace?.name || t('coding.new.title'));
    return publishScreenshotTarget({ kind: 'new-session', scope: currentScope, label });
  }, [currentScopeKey, draftLabel, draftScope?.kind, screenshotAvailable, selectedWorkspace?.name, t]);

  const readyAgents = (agents ?? []).filter(agent => agent.ready && agent.enabled !== false);
  // Exactly one usable agent: no choice to make — the chip shows it
  // statically (issue #57). Zero or 2+ ready agents get the picker drop
  // (not-ready rows render disabled).
  const showAgentPicker = readyAgents.length !== 1;
  const cliExecutor = executor && usesCliCapabilitySurface(executor) ? executor : null;
  const catalogReady = catalog.configOptions.length > 0;
  const catalogModel = optionByRole(catalog.configOptions, 'model');
  const catalogEffort = optionByRole(catalog.configOptions, 'effort');
  const catalogApproval = optionByRole(catalog.configOptions, 'approval_mode');
  const catalogFast = optionByRole(catalog.configOptions, 'fast');
  const displayModels = displayModelsFromCatalog(catalogModel, undefined, models);
  // Display fallbacks: explicit chip state > Settings proxy defaults >
  // capability-list defaults.
  const displayModel = model
    || configuredDefaults?.model.trim()
    || (cliExecutor ? defaultModel(displayModels, cliExecutor) : '')
    || (catalogModel?.defaultValue != null ? String(catalogModel.defaultValue) : '')
    || (displayModels.find(candidate => candidate.isDefault)?.model ?? displayModels[0]?.model ?? '');
  const currentModelMeta = displayModels.find(m => m.model === displayModel)
    ?? displayModels.find(m => m.isDefault)
    ?? displayModels[0];
  const catalogEffortChoices = new Set(
    (catalogEffort?.choices ?? []).map(choice => String(choice.value)),
  );
  const explicitEffort = effort
    && (catalogEffortChoices.size === 0 || catalogEffortChoices.has(effort))
    ? effort
    : null;
  const configuredEffort = (configuredDefaults?.thinking.trim() || null) as ThinkingEffort | null;
  const validConfiguredEffort = configuredEffort
    && (catalogEffortChoices.size === 0 || catalogEffortChoices.has(configuredEffort))
    ? configuredEffort
    : null;
  const displayEffort = explicitEffort
    ?? validConfiguredEffort
    ?? (catalogEffort?.defaultValue != null
      ? String(catalogEffort.defaultValue) as ThinkingEffort
      : null)
    ?? defaultEffort(currentModelMeta);
  const catalogDefaultMode = typeof catalogApproval?.defaultValue === 'string'
    && catalogApproval.defaultValue
    ? catalogApproval.defaultValue as ApprovalMode
    : null;
  const displayMode = mode
    ?? ((configuredDefaults?.mode.trim() || null) as ApprovalMode | null)
    ?? catalogDefaultMode
    ?? 'ask';
  const nativeDefaults = executor && usesNativeExecutorConfig(executor)
    ? configuredDefaults
    : undefined;
  const catalogModes: ProxyModeCapabilities[] = catalogApproval?.choices?.map((choice) => ({
    id: String(choice.value),
    label: choice.displayName,
    description: choice.description ?? '',
    isDefault: Object.is(choice.value, catalogApproval.defaultValue),
  })) ?? [];
  const advertisedModes = catalogModes.length > 0 ? catalogModes : proxyModes;
  const modeOptions = composerModeOptions(executor ?? 'claude', advertisedModes);
  const turnModel = catalogModel?.binding === 'turn' ? catalogModel : undefined;
  const turnEffort = catalogEffort?.binding === 'turn' ? catalogEffort : undefined;
  const turnFast = catalogFast?.binding === 'turn' ? catalogFast : undefined;
  const showModelChip = Boolean(cliExecutor || (catalogReady && turnModel));
  const showEffortChip = Boolean(cliExecutor || (catalogReady && turnEffort));
  const showApprovalChip = Boolean(cliExecutor || (catalogReady && catalogApproval));
  const showNativeStatic = Boolean(executor && usesNativeExecutorConfig(executor) && !officialAgent(executor)?.noModes && !catalogReady);
  const catalogViewValues: Record<string, ConfigValue> = { ...catalogValues };
  if (catalogModel && displayModel && catalogViewValues[catalogModel.id] === undefined) {
    catalogViewValues[catalogModel.id] = displayModel;
  }
  if (catalogEffort && displayEffort && catalogViewValues[catalogEffort.id] === undefined) {
    catalogViewValues[catalogEffort.id] = displayEffort;
  }
  if (catalogApproval && displayMode && catalogViewValues[catalogApproval.id] === undefined) {
    catalogViewValues[catalogApproval.id] = displayMode;
  }
  if (catalogFast && catalogViewValues[catalogFast.id] === undefined) {
    catalogViewValues[catalogFast.id] = serviceTier === 'fast';
  }
  const showFastChip = turnFast
    ? optionVisible(turnFast, catalogViewValues)
    : !catalogReady && executor === 'codex';
  const fastEnabled = !turnFast || optionEnabled(turnFast, catalogViewValues);
  const specialOptionIds = new Set(
    [catalogModel, catalogEffort, catalogFast, catalogApproval]
      .filter((option): option is ConfigOption => Boolean(option))
      .map((option) => option.id),
  );
  const sessionExtras = catalog.configOptions.filter((option) => (
    option.binding === 'session'
    && option.id !== catalogApproval?.id
    // Host-internal capability markers (the isolated translation session,
    // ADR-0091) are not end-user controls.
    && !HOST_INTERNAL_CATALOG_OPTIONS.has(option.id)
    && optionVisible(option, catalogViewValues)
  ));
  const turnExtras = catalog.configOptions.filter((option) => (
    option.binding === 'turn'
    && !specialOptionIds.has(option.id)
    && optionVisible(option, catalogViewValues)
  ));
  const canAttachLocalFile = catalog.input.length === 0
    || inputTypeAdvertised(catalog, 'localFile', catalogValues);

  const wsRows = workspaces.filter(w => w.name !== '__gian_root__');
  function commitTurnChoices(
    updates: Array<[ConfigOption | undefined, ConfigValue | null | undefined]>,
  ) {
    setCatalogValues(current => {
      let next: Record<string, ConfigValue> | null = null;
      for (const [option, value] of updates) {
        if (!option || option.binding !== 'turn') continue;
        if (value === undefined || value === null || value === '') continue;
        if (Object.is(current[option.id], value)) continue;
        next ??= { ...current };
        next[option.id] = value;
      }
      return next ?? current;
    });
  }

  function pickModel(next: string) {
    setModel(next);
    const meta = displayModels.find(m => m.model === next);
    const efforts = supportedEfforts(meta);
    // Keep an explicit effort only when the new model supports it.
    const replacement = effort && efforts.length > 0 && !efforts.includes(effort)
      ? defaultEffort(meta)
      : null;
    if (replacement) setEffort(replacement);
    commitTurnChoices([
      [catalogModel, next],
      ...(replacement ? [[catalogEffort, replacement] as [ConfigOption | undefined, ConfigValue]] : []),
    ]);
    if (turnFast && serviceTier === 'fast') {
      const nextValues = {
        ...catalogViewValues,
        ...(catalogModel ? { [catalogModel.id]: next } : {}),
      };
      if (!optionVisible(turnFast, nextValues) || !optionEnabled(turnFast, nextValues)) {
        setServiceTier(null);
      }
    }
  }

  function pickWorkspace(nextWorkspaceId: string) {
    if (nextWorkspaceId === selectedWs) return;

    if (draftScope?.kind === 'task') {
      // The Task is the owner; Workspace is simply one field inside that
      // Task's draft.
      setSelectedWs(nextWorkspaceId);
    } else {
      // Workspace-mode drafts switch owners. Snapshot the source before
      // loading the target so neither side can overwrite the other.
      const currentOwner = activeDraftScope();
      if (currentOwner) {
        writeNewSessionDraft(currentOwner, currentDraft(sharedDraft.outgoing()));
      }
      dropTakenOut.current();
      const nextOwner = { kind: 'workspace' as const, id: nextWorkspaceId };
      const savedNextDraft = readNewSessionDraft(nextOwner);
      // A never-opened Workspace starts with a blank goal/title but keeps the
      // current Agent/capability choices as convenient defaults. Once that
      // Workspace has its own draft, its complete choices win instead.
      const nextDraft = savedNextDraft ?? {
        ...currentDraft(latestParts(), nextWorkspaceId),
        sessionName: '',
        message: '',
        document: EMPTY_DOCUMENT,
      };
      const nextDocument = newSessionComposerDocument(nextDraft);
      setDraft(nextDraft);
      setSelectedWs(nextWorkspaceId);
      composer.replace(nextDocument);
      setContextItems(draftContextItems(nextDraft.contextItems));
      setScreenshotAttachments(nextDraft.screenshotAttachments ?? []);
      showChoices(nextDraft);
    }
  }

  /** Everything of a draft but its message. */
  function showChoices(next: NewSessionDraft) {
    setSessionName(next.sessionName ?? '');
    setAutoTranslate(next.autoTranslate === true);
    setAgentId(next.agentId ?? null);
    setModel(next.model ?? '');
    setEffort(next.thinkingEffort ?? null);
    setMode(next.approvalMode ?? null);
    setServiceTier(next.serviceTier ?? null);
  }

  const canCreate = !!selectedWorkspace
    && selectedAgent?.ready === true
    && !creating
    && !checkingTranslation
    && !preparingAttachments
    && !catalogRefreshing
    && !createUnknown
    && !sentElsewhere;
  const canSend = canCreate && composerDocument.segments.length > 0 && inWords(composerDocument, waiting).length === 0;

  async function translationSetupReady(): Promise<boolean> {
    try {
      const settings = await loadSettings();
      const preferences = settings?.translation ?? DEFAULT_TRANSLATION_PREFERENCES;
      if (!settings || !isTranslationConfigured(preferences)) {
        setTranslationSetupError(t('translation.configureFirst'));
        return false;
      }
      if (preferences.agent_id === OPENAI_TRANSLATION_AGENT_ID) {
        const status = await translationRequest<{ configured?: boolean }>('/api/translation/openai/key');
        if (!status.configured) {
          setTranslationSetupError(t('translation.configureFirst'));
          return false;
        }
        setTranslationSetupError('');
        return true;
      }
      const currentAgents = await loadAgents({ refresh: true });
      if (!currentAgents.some(agent => agent.id === preferences.agent_id && agent.ready && agent.enabled !== false)) {
        setTranslationSetupError(t('translation.agentMissing'));
        return false;
      }
      setTranslationSetupError('');
      return true;
    } catch (error) {
      setTranslationSetupError(String(error));
      return false;
    }
  }

  async function toggleAutoTranslate(): Promise<void> {
    if (autoTranslate) {
      setAutoTranslate(false);
      setTranslationSetupError('');
      return;
    }
    setCheckingTranslation(true);
    try {
      if (await translationSetupReady()) setAutoTranslate(true);
    } finally {
      setCheckingTranslation(false);
    }
  }

  async function submit() {
    if (!canCreate || !executor || submittingRef.current) return;
    // The draft as it is on screen now, not as last rendered: Enter may come
    // before React drew the last letter.
    const parts = latestParts();
    if (parts[0].segments.length === 0 || inWords(parts[0], latestWaiting()).length > 0) return;
    submittingRef.current = true;
    setPreparingAttachments(true);
    try {
      await createFrom(executor, parts);
    } finally {
      submittingRef.current = false;
      setPreparingAttachments(false);
    }
  }

  async function createFrom(executor: Executor, [document, items, screenshots]: DraftParts) {
    if (autoTranslate && !await translationSetupReady()) return;
    const owner = activeDraftScope();
    if (!owner) return;
    setAttachmentError(null);
    const referenceIds = composerReferenceIds(document);
    const referencedAttachments = screenshots.filter(item => referenceIds.has(item.id));
    const referencedContextItems = items.filter(item => referenceIds.has(item.id));
    const firstAttachments: NewSessionFirstAttachment[] = [];
    try {
      for (const attachment of referencedAttachments) {
        const blob = await loadNewSessionScreenshotBlob(owner, attachment.id);
        if (!blob) throw new Error(`missing screenshot blob: ${attachment.id}`);
        firstAttachments.push({ ...attachment, blob });
      }
    } catch {
      setAttachmentError(t('screenshot.restoreFailed'));
      return;
    }
    const catalogReady = catalog.configOptions.length > 0;
    const values = catalogReady
      ? overlayExplicitCatalogChoices(catalog.configOptions, catalogValues, {
        model,
        effort,
        mode,
        configuredMode: usesAgentScopedModePreferences(executor)
          ? (configuredDefaults?.mode.trim() || null) as ApprovalMode | null
          : null,
        serviceTier,
        configuredOptions: configuredDefaults?.options,
      })
      : catalogValues;
    const payload = buildSessionCreatePayload({
      workspaceId: selectedWs,
      sessionName,
      ...(selectedAgent ? { agentId: selectedAgent.id } : {}),
      executor,
      model: cliExecutor || catalogReady ? model : undefined,
      thinkingEffort: cliExecutor || catalogReady ? effort : undefined,
      approvalMode: cliExecutor ? mode : undefined,
      serviceTier: executor === 'codex' || optionByRole(catalog.configOptions, 'fast')
        ? serviceTier
        : undefined,
      ...(catalogReady
        ? { catalogOptions: catalog.configOptions, catalogValues: values }
        : {}),
    });
    writeJson(LAST_KEY, {
      workspaceId: selectedWs,
      ...(selectedAgent ? { agentId: selectedAgent.id } : {}),
      executor,
      ...(payload.model ? { model: payload.model } : {}),
      ...(payload.thinkingEffort ? { thinkingEffort: payload.thinkingEffort } : {}),
      ...(payload.approvalMode ? { approvalMode: payload.approvalMode } : {}),
      ...(payload.serviceTier ? { serviceTier: payload.serviceTier } : {}),
    });
    onCreate({
      ...payload,
      firstMessage: composerDocumentUserText(document).trim(),
      ...(autoTranslate ? { autoTranslate: true } : {}),
      ...(referenceIds.size > 0 ? { composerDocument: asAttachments(document, referencedAttachments) } : {}),
      ...(firstAttachments.length > 0 ? { firstAttachments } : {}),
      ...(referencedContextItems.length > 0 ? { contextItems: referencedContextItems } : {}),
    });
    // The text stays put on failure (the form stays open with the error);
    // CodingView unmounts this view once the create run confirms.
  }

  function startNewWorkspace() {
    // The continuous draft already owns the full form. Keep the return flag
    // so App can reopen the page with the newly created Workspace selected.
    const owner = activeDraftScope();
    if (owner) writeNewSessionDraft(owner, currentDraft());
    try { localStorage.setItem(RETURN_KEY, '1'); } catch { /* best-effort */ }
    onNewWorkspace();
  }

  function handleMessageKeyDown(event: KeyboardEvent): boolean {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void submit();
      return true;
    }
    return false;
  }

  function handleDocumentChange(nextDocument: ComposerDocument): void {
    composer.record(nextDocument);
    const referenceIds = composerReferenceIds(nextDocument);
    if (activeReference && !referenceIds.has(activeReference.id)) setActiveReference(null);
  }

  /** A file and its chip are one, as in a session: undo brings back both. */
  function removeResource(id: string): void {
    editorRef.current?.removeReference(id);
    takenOut.current.add(id);
    setAttachmentError(null);
  }

  const shownFiles = inWords(composerDocument, screenshotAttachments), shownFolders = foldersInWords(composerDocument, contextItems);
  const showWaiting = useLongWait(waiting.length > 0), shownWaiting = showWaiting ? inWords(composerDocument, waiting) : [];
  const activeContextItem = activeReference
    ? contextItems.find(item => item.id === activeReference.id) ?? null
    : null;
  const activeScreenshot = activeReference
    ? screenshotAttachments.find(item => item.id === activeReference.id) ?? null
    : null;
  const activeScreenshotThumb = activeScreenshot
    ? screenshotPreviews[activeScreenshot.id]
    : undefined;

  async function startNewSessionScreenshot(): Promise<void> {
    setAttachmentError(null);
    const result = await startScreenshotCapture();
    if (result.ok) return;
    // Other failures are broadcast through the bridge's screenshot error
    // event and surface as an app-level toast.
    if (result.error === 'busy') setAttachmentError(t('screenshot.busy'));
    else if (!result.error) setAttachmentError(t('screenshot.startFailed'));
  }

  async function pickComposerResources(): Promise<void> {
    setResourcePicking(true);
    setAttachmentError(null);
    try {
      if (!operationDispatch || !operationStore) {
        setAttachmentError(t('composer.context.pickerUnavailable'));
        return;
      }
      const run = operationDispatch('context.pickResources', {});
      const settled = await waitForRunSettle(operationStore, run.id);
      if (settled.phase !== 'confirmed') {
        setAttachmentError(t('composer.context.pickerUnavailable'));
        return;
      }
      const result = settled.result as PickComposerResourcesResult | undefined;
      if (!result) return;
      if (result.rejectedFiles.length > 0) {
        setAttachmentError(t('composer.context.filesRejected'));
      }
      const folders = result.resources.filter(resource => resource.type === 'folder');
      const paths = new Set(shownItems().flatMap(item => item.type === 'folder' ? [item.path] : []));
      const additions: MessageContextItem[] = folders
        .filter(folder => {
          if (paths.has(folder.path)) return false;
          paths.add(folder.path);
          return true;
        })
        .map(folder => ({
          type: 'folder' as const,
          id: crypto.randomUUID(),
          path: folder.path,
          name: folder.name,
        }))
        .slice(0, Math.max(0, MAX_MESSAGE_CONTEXT_ITEMS - shownItems().length));
      setContextItems(previous => [...previous, ...additions]);
      for (const item of additions) {
        editorRef.current?.insertReference({
          id: item.id,
          referenceType: 'context',
          label: contextReferenceLabel(item),
        });
      }
      const files = result.resources.flatMap(resource => resource.type === 'file'
        ? [new File([new Uint8Array(resource.data)], resource.name, { type: resource.mime })]
        : []);
      if (files.length > 0) await addFiles(files);
    } finally {
      setResourcePicking(false);
    }
  }

  /** Paste/picker entry point, mirroring the session Composer's pipeline but
   *  staged in the pre-session Blob store — the session does not exist yet, so
   *  there is nothing to upload to. `storeNewSessionAttachment` dispatches the
   *  screenshot event, which the listener above uses to refresh chip state. */
  async function addFiles(files: File[]): Promise<void> {
    if (files.length === 0) return;
    setAttachmentError(null);
    for (const file of files) await stage(file);
  }

  /** `id`: the chip that waits for it in the words; false: it is no part of the draft. */
  async function stage(file: File, id?: string): Promise<boolean> {
    const owner = activeDraftScope();
    if (!owner) return false;
    if (file.size > MAX_FILE_BYTES) {
      setAttachmentError(t('composer.attachment.tooLarge'));
      return false;
    }
    try {
      await storeNewSessionAttachment(owner, { name: file.name, blob: file, ...(id ? { id } : {}) });
      return true;
    } catch {
      setAttachmentError(t('screenshot.restoreFailed'));
      return false;
    }
  }

  function handlePaste(event: ClipboardEvent): boolean {
    const pasted = pastedFiles(event.clipboardData);
    if (pasted.length > 0) {
      event.preventDefault();
      const takenNames = new Set(latestScreenshots().map(attachment => attachment.name));
      addThings(pasted.map(file => ({ file, folder: false })), file => {
        const name = dedupeAttachmentName(file.name || `paste-${Date.now()}.png`, takenNames);
        takenNames.add(name);
        return new File([file], name, { type: file.type });
      });
      return true;
    }
    return takeLongPaste(things, event, { store: canAttachLocalFile ? file => { void addFiles([file]); } : null });
  }

  /** Files dropped on the page or pasted, as from "+". A folder goes by its place on disk, which only the app knows. */
  function addThings(things: readonly DroppedFile[], upload: (file: File) => File = file => file): void {
    setAttachmentError(null);
    const known = things.filter(({ file }) => !canAsk(file));
    void addFiles(known.filter(({ folder }) => !folder).map(({ file }) => upload(file)));
    for (const { file, folder } of known) if (folder) addFolder(file);
    // The desktop says what each of the others is; their chips and cards wait, and creating with them.
    const asked = things.filter(({ file }) => canAsk(file)).map(thing => ({ ...thing, id: crypto.randomUUID() }));
    if (asked.length > 0) {
      setWaiting(previous => [...previous, ...asked.map(({ id, file }) => ({ id, name: file.name }))]);
      for (const { id, file } of asked) editorRef.current?.insertReference({ id, referenceType: 'context', label: file.name });
      void kindsOf(asked).then(async kinds => {
        const settle = (id: string, added: boolean) => {
          if (!added) editorRef.current?.removeReference(id);
          setWaiting(previous => previous.filter(item => item.id !== id));
        };
        const gone: string[] = [], files: typeof asked = [];
        asked.forEach((thing, at) => {
          const { id, file } = thing;
          if (kinds[at] === 'folder') settle(id, addFolder(file, id));
          else if (kinds[at] === 'file') files.push(thing);
          else { gone.push(file.name); settle(id, false); }
        });
        for (const { id, file } of files) settle(id, await stage(upload(file), id));
        if (gone.length > 0) setAttachmentError(t('imComposer.pickRejected').replace('{names}', gone.join(', ')));
      });
    }
    requestAnimationFrame(() => editorRef.current?.focus());
  }

  /** A folder's card and chip. `id`: its chip waits in the words. False: it is there already, or there is no room for it. */
  function addFolder(file: File, id?: string): boolean {
    const path = pathOf(file), known = shownItems();
    if (!path) setAttachmentError(t('composer.context.foldersDesktopOnly'));
    else if (known.length >= MAX_MESSAGE_CONTEXT_ITEMS) setAttachmentError(t('composer.context.limitReached'));
    else if (!known.some(item => item.type === 'folder' && item.path === path)) {
      const item: MessageContextItem = { type: 'folder', id: id ?? crypto.randomUUID(), path, name: file.name };
      setContextItems(previous => [...previous, item]);
      if (!id) editorRef.current?.insertReference({ id: item.id, referenceType: 'context', label: item.name });
      return true;
    }
    return false;
  }

  function handleFileChange(event: React.ChangeEvent<HTMLInputElement>): void {
    void addFiles(Array.from(event.target.files ?? []));
    // Reset input so the same file can be re-selected.
    event.target.value = '';
  }

  function handleTitleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      editorRef.current?.focus();
    }
  }

  const agentMenu = useMenuButton(() => [
    { kind: 'header', id: 'title', label: t('coding.new.agent.title') },
    ...readyAgents.map(agent => ({
      id: agent.id,
      label: agent.name,
      detail: agent.runtimeProfile?.verification === 'unverified' ? `${agent.proxyName} · ${t('coding.new.agent.unverifiedShort')}` : agent.proxyName,
      picture: <AgentLogo proxy={agent.pluginId} size={24} />,
      radio: true, checked: agentId === agent.id, testId: `ns-agent-option-${agent.id}`,
      onSelect: () => setAgentId(agent.id),
    })),
  ], { label: t('coding.new.agent.title'), side: 'above' });
  const workspaceMenu = useMenuButton(() => [
    ...wsRows.map(workspace => ({
      id: workspace.id, label: workspace.name, detail: workspace.path, radio: true, checked: selectedWs === workspace.id,
      testId: `ns-workspace-option-${workspace.id}`, onSelect: () => pickWorkspace(workspace.id),
    })),
    ...(wsRows.length === 0 ? [{ kind: 'note' as const, id: 'none', label: t('coding.new.workspace.none') }] : []),
    { kind: 'separator', id: 'sep' },
    { id: 'new', label: t('coding.new.workspace.new'), icon: Plus, foot: true, testId: 'ns-workspace-new', onSelect: startNewWorkspace },
  ], {
    label: t('coding.new.workspace.title'), side: 'above',
    filter: { placeholder: t('coding.new.workspace.search'), empty: t('coding.new.workspace.empty') },
  });

  const about = { model: t('composer.model.section'), effort: t('composer.reasoning.effort'), fast: turnFast?.description ?? t('composer.fast.title'), mode: t('composer.approval.title') };
  const agentDefault = t('coding.new.chip.default');
  const options: ComposerOption[] = [];
  if (showModelChip && executor) {
    options.push({
      id: 'model', leaves: 4, about: about.model, label: modelLabel(displayModels, displayModel) || displayModel || about.model, testId: 'ns-model-chip', disabled: creating,
      choices: displayModels.filter(candidate => !candidate.hidden).map(candidate => ({
        id: candidate.model,
        label: candidate.displayName,
        detail: executor !== 'codex' ? candidate.description : null,
        checked: candidate.model === displayModel || claudeModelFamily(displayModel) === candidate.model,
        onSelect: () => pickModel(candidate.model),
      })),
    });
  } else if (showNativeStatic) options.push({ id: 'model', leaves: 4, about: about.model, label: nativeDefaults?.model.trim() || agentDefault, testId: 'ns-model-chip', still: true });
  if (showEffortChip && executor) {
    options.push({
      id: 'effort', leaves: 2, about: about.effort, label: effortLabel(executor, displayEffort) || about.effort, testId: 'ns-thinking-chip', disabled: creating,
      choices: (turnEffort?.choices?.map(choice => String(choice.value)) ?? supportedEfforts(currentModelMeta)).map(level => ({
        id: level,
        label: effortLabel(executor, level),
        checked: displayEffort === level,
        onSelect: () => { setEffort(level); commitTurnChoices([[catalogEffort, level]]); },
      })),
    });
  } else if (showNativeStatic) options.push({ id: 'effort', leaves: 2, about: about.effort, label: nativeDefaults?.thinking.trim() || agentDefault, testId: 'ns-thinking-chip', still: true });
  if (showFastChip) {
    options.push({
      id: 'fast', leaves: 1, about: about.fast, label: turnFast?.displayName ?? t('composer.fast.button'), testId: 'ns-fast-chip', disabled: creating || !fastEnabled,
      on: serviceTier === 'fast', onSwitch: () => setServiceTier(current => current === 'fast' ? null : 'fast'),
    });
  }
  if (showApprovalChip) {
    options.push({
      id: 'mode', leaves: 3, about: about.mode, label: composerModeLabel(executor ?? 'claude', displayMode, advertisedModes, t), testId: 'ns-mode-chip',
      choices: modeOptions.map(option => ({
        id: option.key,
        label: option.titleKey ? t(option.titleKey) : (option.label ?? option.key),
        detail: option.descKey ? t(option.descKey) : (!option.titleKey ? option.description : null),
        checked: displayMode === option.mode,
        onSelect: () => {
          setMode(option.mode);
          if (catalogApproval) setCatalogValues(current => ({ ...current, [catalogApproval.id]: option.mode }));
        },
      })),
    });
  } else if (showNativeStatic) options.push({ id: 'mode', leaves: 3, about: about.mode, label: nativeDefaults?.mode.trim() || agentDefault, testId: 'ns-mode-chip', still: true });

  const boxOff = creating || preparingAttachments || createUnknown || sentElsewhere;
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
    ...(screenshotAvailable ? [{ id: 'add-screenshot', label: t('screenshot.capture'), icon: Crop, onSelect: () => { void startNewSessionScreenshot(); } }] : []),
  ];

  return (
    <main className="main" data-composer-pane {...sharedDraft.writing} onPointerDownCapture={stored.mine}
          onKeyDownCapture={() => { stored.mine(); sharedDraft.writing.onKeyDownCapture(); }}>
      <NewSessionHeader onCancel={onCancel} creating={creating} />
      <div className="main-scroll">
        <div className="ns-center">
          {createError && (refusedAgent && signedOut.of(refusedAgent.id) ? (
            <SignedOutNotice name={refusedAgent.name} details={[createError]} onGo={onOpenSignIn && (() => onOpenSignIn(refusedAgent.id))} />
          ) : !(refusedAgent && signedOut.over(refusedAgent.id)) && (
            <Alert tone="danger" data-testid="session-create-error">{createError}</Alert>
          ))}
          {attachmentError && (
            <Alert tone="danger" data-testid="new-session-attachment-error">{attachmentError}</Alert>
          )}
          {translationSetupError && (
            <Alert tone="danger" data-testid="new-session-translation-error">{translationSetupError}</Alert>
          )}
          {catalogResolveError && (
            <Alert tone="danger" data-testid="new-session-catalog-error">{catalogResolveError}</Alert>
          )}
          {createUnknown && onVerifyCreate && (
            <Button size="sm" data-testid="session-create-refresh" disabled={verifyingCreate} onClick={onVerifyCreate}>
              {verifyingCreate ? 'Refreshing sessions…' : 'Refresh sessions before retrying'}
            </Button>
          )}
        </div>
      </div>

      <div className="composer-wrap">
        {/* Agent + workspace selection live ABOVE the message box (issue #57
            v2 review); the picked agent drives the chips inside the bar. */}
          <div className="ns-agent-row" data-testid="ns-agent-row">
          {agents === null ? (
            <span className="composer-option is-still" data-testid="ns-agent-loading">
              <span className="name">{t('common.loading')}</span>
            </span>
          ) : (agents?.length ?? 0) === 0 ? (
            <span className="composer-option is-still" data-testid="ns-agent-empty">
              <span className="name">{t('coding.new.executor.none')}</span>
            </span>
          ) : showAgentPicker ? (
            <button type="button" className="composer-option" data-testid="ns-agent-picker"
                    {...tip(t('coding.new.agent.title'))} {...agentMenu.button}>
              {selectedAgent && (
                <AgentLogo proxy={selectedAgent.proxy ?? selectedAgent.pluginId} size={18} />
              )}
              <span className="name">
                {selectedAgent ? selectedAgent.name : t('coding.new.agent.select')}
              </span>
              <ChevronDown className="composer-option-caret" aria-hidden />
            </button>
          ) : selectedAgent ? (
            <span className="composer-option is-still" data-testid="ns-agent-picker">
              <AgentLogo proxy={selectedAgent.proxy ?? selectedAgent.pluginId} size={18} />
              <span className="name">{selectedAgent.name}</span>
            </span>
          ) : null}

          {selectedAgent?.runtimeProfile?.verification === 'unverified' && (
            <p className="ns-runtime-warning" role="alert" data-testid="ns-runtime-unverified">
              {t('coding.new.agent.unverified')}
            </p>
          )}

          <button type="button" className="composer-option" data-testid="ns-workspace-chip"
                  {...tip(t('coding.new.workspace.title'))} {...workspaceMenu.button}>
            <Folder size={ICON_SIZE_SMALL} aria-hidden />
            <span className="name">
              {selectedWorkspace ? selectedWorkspace.name : t('coding.new.workspace.choose')}
            </span>
            <ChevronDown className="composer-option-caret" aria-hidden />
          </button>

            {sessionExtras.length > 0 && (
              <div className="composer-native-config ns-session-config" data-testid="ns-session-config">
                {sessionExtras.map(option => (
                  <SessionCatalogOptionControl
                    key={option.id}
                    option={option}
                    value={catalogValues[option.id] ?? option.defaultValue}
                    disabled={creating}
                    onChange={value => setCatalogValues(current => ({
                      ...current,
                      [option.id]: value,
                    }))}
                  />
                ))}
              </div>
            )}

          </div>
        {agentMenu.menu}
        {workspaceMenu.menu}

        <ComposerBox testId="ns-composer" onSubmit={() => { void submit(); }} onFiles={boxOff ? null : addThings} typing={composer.text !== ''} hint={t('composer.hint.newLine')}>
          {/* The file dialog of "+". */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            data-testid="ns-file-input"
            style={{ display: 'none' }}
            onChange={handleFileChange}
            aria-hidden="true"
            tabIndex={-1}
          />
          <div
            className="composer-text"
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
            <input
              className="ns-title-input"
              data-testid="ns-title-input"
              aria-label={t('coding.new.sessionTitle')}
              autoComplete="off"
              spellCheck={false}
              value={sessionName}
              onChange={event => setSessionName(event.target.value)}
              onKeyDown={handleTitleKeyDown}
              placeholder={t('coding.new.sessionTitle.placeholder')}
            />
            <InlineComposerEditor
              ref={editorRef}
              testId="ns-message-input"
              autoFocus
              initialDocument={initial.composerDocument}
              place="new-session"
              disabled={boxOff}
              formatRow={formatting ? 'ns-formatting' : null}
              onChange={handleDocumentChange}
              onKeyDown={handleMessageKeyDown}
              onPaste={handlePaste}
              {...(fileMentionEnabled
                ? { onFileQuery: handleFileQuery, onFileReference: handleFileReference }
                : {})}
              placeholder={t('coding.new.message.placeholder')}
              onReferenceActivate={(id, _referenceType, _anchorEl) => {
                // 2026-09-10 owner call: chips preview on hover/focus only —
                // a plain click performs no action, EXCEPT image attachments,
                // which zoom straight to the lightbox. (Remove stays on the
                // hover popover.)
                const shot = screenshotAttachments.find(item => item.id === id);
                if (shot && isNativeImageMime(shot.mime) && zoomImage) {
                  const thumb = screenshotPreviews[shot.id];
                  if (thumb) zoomImage(thumb, shot.name);
                }
              }}
            />
          </div>
          {activeReference && activeContextItem && (
            <ContextReferencePopover
              item={activeContextItem}
              anchor={activeReference.anchor}
              anchorEl={activeReference.anchorEl}
              onClose={() => setActiveReference(null)}
              onRemove={removeResource}
              onMouseEnter={referenceHover.cancelClose}
              onMouseLeave={() => referenceHover.scheduleClose(() => setActiveReference(null))}
            />
          )}
          {activeReference && activeScreenshot && (
            <ReferencePopover
              anchor={activeReference.anchor}
              anchorEl={activeReference.anchorEl}
              onClose={() => setActiveReference(null)}
              onMouseEnter={referenceHover.cancelClose}
              onMouseLeave={() => referenceHover.scheduleClose(() => setActiveReference(null))}
            >
              <ReferencePopoverHead
                icon={REFERENCE_ICONS.file}
                title={activeScreenshot.name}
                onRemove={() => removeResource(activeScreenshot.id)}
                removeLabel={t('composer.attachment.remove')}
                onClose={() => setActiveReference(null)}
              />
              <div className="ref-pop-body" data-testid="new-session-screenshots">
                {isNativeImageMime(activeScreenshot.mime) && (
                  activeScreenshotThumb ? (
                    <img
                      className="ref-pop-thumb"
                      src={activeScreenshotThumb}
                      alt={activeScreenshot.name}
                      onClick={() => zoomImage?.(activeScreenshotThumb, activeScreenshot.name)}
                    />
                  ) : (
                    <Status state="busy" as="dot">{t('common.loading')}</Status>
                  )
                )}
                <span className="ref-pop-meta">{fmtBytes(activeScreenshot.size)}</span>
              </div>
            </ReferencePopover>
          )}
          {shownFiles.length + shownWaiting.length + shownFolders.length > 0 && (
            <div className="composer-files" data-testid="ns-files">
              {shownFiles.map(file => (isNativeImageMime(file.mime)
                ? <ImageTile key={file.id} name={file.name} src={screenshotPreviews[file.id] ?? null} onOpen={() => { const thumb = screenshotPreviews[file.id]; if (thumb) zoomImage?.(thumb, file.name); }}
                             onRemove={() => removeResource(file.id)} testId={`ns-file-${file.id}`} />
                : <FileChip key={file.id} name={file.name} size={file.size} onRemove={() => removeResource(file.id)} testId={`ns-file-${file.id}`} />))}
              {shownWaiting.map(item => <FileChip key={item.id} name={item.name} waiting onRemove={() => removeResource(item.id)} testId={`ns-file-${item.id}`} />)}
              {shownFolders.map(folder => <FileChip key={folder.id} name={folder.name} path={folder.path} folder onRemove={() => removeResource(folder.id)} testId={`ns-folder-${folder.id}`} />)}
            </div>
          )}
          <div className="composer-bar">
            <AddButton items={adds} busy={resourcePicking} disabled={boxOff} testId="ns-attach-button" buttonRef={addRef} />
            <WriteTools box={editorRef} testId="ns" disabled={boxOff} mention={fileMentionEnabled ? t('composer.mention.file') : null} />
            <TranslateButton on={autoTranslate} label={t('translation.auto')} testId="ns-auto-translation" disabled={creating || createUnknown || checkingTranslation} onClick={() => { void toggleAutoTranslate(); }} />
            <ComposerOptions
              options={options}
              more={turnExtras.length > 0 ? () => catalogEntries(turnExtras, catalogViewValues, option => creating || !optionEnabled(option, catalogViewValues),
                (option, value) => setCatalogValues(current => ({ ...current, [option.id]: value }))) : null}
              moreHint={turnExtras.length > 0 ? catalogSummary(turnExtras, catalogViewValues) : undefined}
            />
            <SendGroup label={t('composer.send.button')} ready={canSend} busy={creating || preparingAttachments || sentElsewhere} testId="ns-send" />
          </div>
          {sessionPickerAnchor && (
            <SessionReferencePicker anchor={sessionPickerAnchor} onSelect={choice => { setSessionPickerAnchor(null); addSessionReference(things, choice); }} onClose={() => setSessionPickerAnchor(null)} />
          )}
        </ComposerBox>
      </div>
    </main>
  );
}

function SessionCatalogOptionControl({
  option,
  value,
  disabled,
  onChange,
}: {
  option: ConfigOption;
  value: ConfigValue | undefined;
  disabled: boolean;
  onChange: (value: ConfigValue) => void;
}) {
  if (option.control === 'boolean') {
    return (
      <Checkbox rowClass="composer-native-toggle" rowProps={tip(option.description)} checked={value === true} disabled={disabled} onCheckedChange={onChange}>
        {option.displayName}
      </Checkbox>
    );
  }
  if (option.control === 'select') {
    return (
      <span className="composer-native-select" {...tip(option.description)}>
        <span>{option.displayName}</span>
        <Select
          size="sm"
          aria-label={option.displayName}
          value={String(value ?? '')}
          disabled={disabled}
          onValueChange={next => {
            const selected = option.choices?.find(choice => String(choice.value ?? '') === next);
            onChange(selected ? selected.value : next);
          }}
          options={(option.choices ?? []).map(choice => ({ value: String(choice.value ?? ''), label: choice.displayName }))}
        />
      </span>
    );
  }
  return (
    <label className="composer-native-input" {...tip(option.description)}>
      <span>{option.displayName}</span>
      <Input
        size="sm"
        key={`${option.id}:${String(value)}`}
        type={option.presentation?.sensitive
          ? 'password'
          : option.control === 'number' ? 'number' : 'text'}
        defaultValue={String(value ?? '')}
        disabled={disabled}
        aria-label={option.displayName}
        placeholder={option.presentation?.placeholder}
        min={option.constraints?.minimum}
        max={option.constraints?.maximum}
        step={option.constraints?.step}
        onBlur={event => onChange(
          option.control === 'number' ? Number(event.target.value) : event.target.value,
        )}
      />
    </label>
  );
}
