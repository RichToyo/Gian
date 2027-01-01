import { createHash } from 'node:crypto';
import {
  ATTENTION_EVENT_LABELS,
  AttentionBurstCoalescer,
  attentionBurstKey,
  formatAttentionBurstBody,
  isMessageRefId,
  messageRefCovers,
} from '@gian/shared';
import type {
  AttentionChannelEntryTarget,
  AttentionControlItem,
  AttentionControlMessage,
  AttentionEvent,
  AttentionInboxRef,
  AttentionKind,
  AttentionMessage,
  AttentionNavigationTarget,
  MessageAttentionMessage,
  ScheduleConfirmationAttentionMessage,
  SessionAttentionMessage,
  VisibleNotificationSurface,
} from '@gian/shared';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

export interface DesktopNotificationPreferences {
  /** Device-level OS consent. User-level master/kind switches live in the
   *  Host config and gate the attention signal before it ever reaches this
   *  process — they are deliberately NOT duplicated here. */
  desktop: boolean;
  sound: boolean;
}

export interface DesktopNotificationContext {
  windowFocused: boolean;
  visibleSessionId: string | null;
  /** Active on-screen surfaces reported by the renderer (R-UI4). When provided,
   *  suppression matches exclusively against these surfaces, never a stale `visibleSessionId`. */
  visibleSurfaces?: readonly VisibleNotificationSurface[];
}

/** Session fields stay camelCase on the existing `desktop:navigation` object.
 *  `event`, `sessionName`, `inboxRef`, and `target` are additive. Completion
 *  and failure omit `inboxRef`. Schedule and settings targets are unchanged.
 *  `schedule_confirmation` is additive: confirmation id, control session, and
 *  the Inbox ref. It has no turn. */
export type DesktopNotificationTarget =
  | {
      type: 'session';
      sessionId: string;
      turn: number;
      kind: AttentionKind;
      event?: AttentionEvent;
      sessionName?: string;
      inboxRef?: { id: string; generation: number } | null;
      target?: AttentionNavigationTarget;
    }
  | {
      type: 'schedule';
      scheduleId: string;
      runId: string;
    }
  | {
      type: 'schedule_confirmation';
      confirmationId: string;
      controlSessionId: string;
      sessionName?: string;
      inboxRef: { id: string; generation: number };
    }
  | MessageNavigationTarget;

/** A message in the IM: its conversation, its thread and itself (v0.8.7). */
export interface MessageNavigationTarget {
  type: 'message';
  target: AttentionChannelEntryTarget;
  inboxRef: { id: string; generation: number };
}

export interface DesktopNotificationState {
  supported: boolean;
  preferences: DesktopNotificationPreferences;
  lastError: 'delivery_failed' | 'withdraw_failed' | null;
  /** Registry write failed. In-memory refs stay until a later save rewrites them. */
  registryError: 'persist_failed' | null;
}

/** User interface language. Matches `SystemConfig.locale`. Null means unset. */
export type DesktopAttentionLocale = 'zh-CN' | 'en';

export interface DesktopAttentionLocaleStore {
  loadLocale(): DesktopAttentionLocale | null;
  saveLocale(locale: DesktopAttentionLocale): void;
}

export const DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES: DesktopNotificationPreferences = {
  // Native delivery must begin with an explicit renderer-side permission
  // gesture. Existing Browser Notification users are migrated only when that
  // permission is already granted.
  desktop: false,
  sound: false,
};

export interface DesktopNotificationPreferenceStore {
  load(): DesktopNotificationPreferences;
  save(preferences: DesktopNotificationPreferences): void;
}

export interface NativeNotificationPayload {
  /** Stable non-empty Electron `Notification` id. An empty id becomes a random UUID. */
  id: string;
  title: string;
  body: string;
  silent: boolean;
}

export interface NativeNotificationHandle {
  close?(): void;
}

export interface NativeNotificationCallbacks {
  onClick: () => void;
  onClose: () => void;
  onFailed: () => void;
}

export interface NativeNotificationDelivery {
  show(
    payload: NativeNotificationPayload,
    callbacks: NativeNotificationCallbacks,
  ): NativeNotificationHandle;
  /** Per-id OS delete. `false` keeps the ref. The service retries that os id
   *  on its own bounded schedule. Must not call `removeAll` or `removeGroup`. */
  remove?(id: string): boolean | Promise<boolean>;
  /** Reattach a notification still in Notification Center. Must not call `show()`.
   *  `null` means it was not in history, including an unsigned empty `getHistory()`. */
  reclaim?(
    id: string,
    callbacks: Pick<NativeNotificationCallbacks, 'onClick' | 'onClose'>,
  ): NativeNotificationHandle | null | Promise<NativeNotificationHandle | null>;
}

/** Click payload persisted with the Inbox ref so a restart can withdraw and navigate.
 *  A schedule confirmation keeps the confirmation id and does not store a turn.
 *  An older client that only accepts `type: 'session'` drops that record. */
export type DesktopAttentionActivation =
  | {
      type: 'session';
      sessionId: string;
      turn: number;
      kind: AttentionKind;
      event?: AttentionEvent;
      sessionName?: string;
      inboxRef: { id: string; generation: number };
      target?: AttentionNavigationTarget;
    }
  | {
      type: 'schedule_confirmation';
      confirmationId: string;
      controlSessionId: string;
      sessionName?: string;
      inboxRef: { id: string; generation: number };
    }
  | MessageNavigationTarget;

/** One shown OS notification and the Inbox ref that can withdraw it. */
export interface DesktopAttentionRefRecord {
  hostId: string;
  osId: string;
  notificationId: string;
  id: string;
  generation: number;
  revision: number;
  activation?: DesktopAttentionActivation;
}

/** Persisted click target for a shown non-inbox `channel_entry` notification
 *  (e.g. bot DM or group-channel `turn_complete`) so a restart can reclaim and
 *  navigate to the exact conversation or thread without inventing an Inbox ref. */
export interface DesktopChannelActivationRecord {
  hostId: string;
  osId: string;
  notificationId: string;
  sessionId: string;
  turn: number;
  kind: AttentionKind;
  event?: AttentionEvent;
  sessionName?: string;
  target: AttentionChannelEntryTarget;
}

export interface DesktopAttentionRefStore {
  loadRefs(): readonly DesktopAttentionRefRecord[];
  saveRefs(refs: readonly DesktopAttentionRefRecord[]): void;
  loadChannelActivations?(): readonly DesktopChannelActivationRecord[];
  saveChannelActivations?(records: readonly DesktopChannelActivationRecord[]): void;
}

export interface NativeNotificationServiceOptions {
  /** Host data-directory identity. Another Host's refs in the same file are ignored. */
  hostId: string;
  supported: boolean;
  store: DesktopNotificationPreferenceStore;
  /** Durable exact refs. Omitted in tests that do not reconcile withdrawals. */
  refs?: DesktopAttentionRefStore;
  delivery: NativeNotificationDelivery;
  onActivate: (target: DesktopNotificationTarget) => void;
  /** Native title/body. The service stays Electron-free; Main supplies locale.
   *  `locale` is the persisted user choice, or null when the choice has not arrived. */
  format?: (
    message: AttentionMessage,
    locale: DesktopAttentionLocale | null,
  ) => { title: string; body: string };
  /** Last user language. Omitted locale updates must not fall through to the OS. */
  localeStore?: DesktopAttentionLocaleStore;
  /** Failed-remove retry. Independent of the next attention control. */
  scheduleWithdrawRetry?: (run: () => void) => () => void;
  /** Failed removes of one os id before this process stops retrying it. */
  maxWithdrawFailures?: number;
  maxRememberedIds?: number;
  maxActiveNotifications?: number;
  /** Runs `run` a moment later; gives back what cancels it. For a joined notification that grew. */
  scheduleRedraw?: (run: () => void) => () => void;
  /** Clock used for burst coalescing. Defaults to `Date.now`. */
  now?: () => number;
  /** Sliding cooldown window (ms) for coalescing rapid sequential completion notifications. */
  burstWindowMs?: number;
}

const MAX_PLACE_REFS = 128;
const DEFAULT_WITHDRAW_FAILURES = 4;
const DEFAULT_WITHDRAW_RETRY_MS = 1000;
/** A joined notification says its new number at most this often: a thousand messages are a few updates. */
const JOINED_REDRAW_MS = 500;

function defaultScheduleWithdrawRetry(run: () => void): () => void {
  const timer = setTimeout(run, DEFAULT_WITHDRAW_RETRY_MS);
  timer.unref();
  return () => clearTimeout(timer);
}

function defaultScheduleRedraw(run: () => void): () => void {
  const timer = setTimeout(run, JOINED_REDRAW_MS);
  timer.unref();
  return () => clearTimeout(timer);
}

/** Legacy stored choices remain readable without restoring non-English UI. */
export function attentionLocaleOf(value: unknown): DesktopAttentionLocale | null {
  return value === 'zh-CN' || value === 'en' ? 'en' : null;
}

export function formatNativeAttention(message: AttentionMessage): { title: string; body: string } {
  if (message.kind === 'message' || !message.event) return { title: message.title, body: message.body };
  const sessionName = message.session_name;
  return {
    title: sessionName?.trim() ? sessionName : 'Untitled',
    body: ATTENTION_EVENT_LABELS[message.event],
  };
}

/**
 * Mark-read uses the Desktop token and, when the window session has one, the
 * existing `gian_session` cookie. The token is not a user session. A missing
 * token does not send. A missing cookie still sends so an auth-off Host works.
 */
export function inboxMarkReadHeaders(input: {
  desktopToken: string;
  sessionCookie: string | null;
  desktopTokenHeader: string;
}): Record<string, string> | null {
  if (input.desktopToken.length === 0 || input.desktopTokenHeader.length === 0) return null;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    [input.desktopTokenHeader]: input.desktopToken,
  };
  if (input.sessionCookie && /^[A-Za-z0-9_-]{16,256}$/.test(input.sessionCookie)) {
    headers.cookie = `gian_session=${input.sessionCookie}`;
  }
  return headers;
}

const ATTENTION_EVENT_OK: Record<AttentionEvent, true> = {
  turn_complete: true,
  answer_needed: true,
  approval_needed: true,
  plan_review_needed: true,
  turn_failed: true,
};

function isAttentionKind(value: unknown): value is AttentionKind {
  return value === 'turn-completed'
    || value === 'approval'
    || value === 'question'
    || value === 'error';
}

/**
 * A missing or old-generation lookup is revision 0 and terminal. That sentinel
 * withdraws the exact ref even when this client already stored a higher
 * revision. A smaller non-zero revision is stale and must not win.
 */
export function attentionControlWithdraws(
  item: { revision: number; read: boolean; terminal: boolean },
  storedRevision: number,
): boolean {
  if (item.revision === 0 && item.terminal) return true;
  if (item.revision < storedRevision) return false;
  return item.read || item.terminal;
}

/** Stable across restarts for one Host data directory. Not a filesystem path. */
export function desktopNotificationHostId(dataDirectory: string): string {
  return createHash('sha256').update(`gian-notification-host\0${dataDirectory}`).digest('base64url');
}

/** Same id across restarts so `Notification.remove` hits the delivered notification. */
export function desktopNotificationOsId(
  hostId: string,
  identity: { kind: 'inbox'; id: string; generation: number } | { kind: 'attention'; notificationId: string },
): string {
  const parts = identity.kind === 'inbox'
    ? ['inbox', hostId, identity.id, String(identity.generation)]
    : ['attention', hostId, identity.notificationId];
  return createHash('sha256').update(parts.join('\0')).digest('base64url');
}

/**
 * Mark read only for the navigation object that was actually delivered.
 * A later object, a Timer target, or a completion without `inboxRef` does not match.
 * A schedule confirmation matches only that same delivered object.
 */
export function deliveredInboxRead(
  delivered: DesktopNotificationTarget | null,
  sent: DesktopNotificationTarget,
): { id: string; generation: number } | null {
  if (delivered !== sent) return null;
  if (sent.type === 'schedule_confirmation') {
    return { id: sent.inboxRef.id, generation: sent.inboxRef.generation };
  }
  if (sent.type !== 'session' || !sent.inboxRef) return null;
  return { id: sent.inboxRef.id, generation: sent.inboxRef.generation };
}

/** Ack equality for session, Timer, and schedule-confirmation navigation. */
export function desktopNavigationTargetsEqual(
  expected: DesktopNotificationTarget,
  actual: unknown,
): boolean {
  if (!actual || typeof actual !== 'object') return false;
  const candidate = actual as Record<string, unknown>;
  if (candidate.type !== expected.type) return false;
  if (expected.type === 'schedule') {
    return candidate.scheduleId === expected.scheduleId
      && candidate.runId === expected.runId;
  }
  if (expected.type === 'schedule_confirmation') {
    return candidate.confirmationId === expected.confirmationId
      && candidate.controlSessionId === expected.controlSessionId
      && inboxRefsEqual(expected.inboxRef, candidate.inboxRef);
  }
  if (expected.type === 'message') {
    return channelEntryTargetsEqual(expected.target, candidate.target);
  }
  if (candidate.type !== 'session') return false;
  const expectedIsChannelEntry = expected.target?.type === 'channel_entry';
  const actualIsChannelEntry = Boolean(
    candidate.target
    && typeof candidate.target === 'object'
    && !Array.isArray(candidate.target)
    && (candidate.target as Record<string, unknown>).type === 'channel_entry',
  );
  if (expectedIsChannelEntry || actualIsChannelEntry) {
    if (!expectedIsChannelEntry || !channelEntryTargetsEqual(expected.target as AttentionChannelEntryTarget, candidate.target)) {
      return false;
    }
  }
  return candidate.sessionId === expected.sessionId
    && candidate.turn === expected.turn
    && candidate.kind === expected.kind
    && inboxRefsEqual(expected.inboxRef, candidate.inboxRef);
}

function channelEntryTargetsEqual(
  expected: AttentionChannelEntryTarget,
  actual: unknown,
): boolean {
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false;
  const target = actual as Record<string, unknown>;
  return target.type === 'channel_entry'
    && target.channel_id === expected.channel_id
    && target.epoch === expected.epoch
    && target.root_id === expected.root_id
    && target.entry_id === expected.entry_id;
}

/** Extract renderer visibility context from the `desktop:notifications:set-context` IPC payload (R-UI4). */
export function desktopNotificationContextFromIpc(
  record: Record<string, unknown>,
): {
  visibleSessionId: unknown;
  visibleSurfaces?: unknown;
  locale?: DesktopAttentionLocale;
} {
  return {
    visibleSessionId: record.visibleSessionId,
    ...(record.visibleSurfaces !== undefined ? { visibleSurfaces: record.visibleSurfaces } : {}),
    ...(record.locale === 'zh-CN' || record.locale === 'en' ? { locale: record.locale } : {}),
  };
}

/** Match an attention notification against the renderer's active visible surface(s) (R-UI4).
 *  The one place that says whether a window already shows what a notification is about. */
export function attentionMatchesVisibleSurface(
  message: AttentionMessage,
  context: DesktopNotificationContext,
): boolean {
  if (!context.windowFocused) return false;
  const surfaces = context.visibleSurfaces;
  if (message.target?.type === 'channel_entry') {
    if (!surfaces) return false;
    const target = message.target;
    return surfaces.some(surface => (
      surface.kind === 'conversation'
      && surface.channelId === target.channel_id
      // v0.8.5: one surface for its messages (null) and one for an open thread.
      // A conversation under its thread on a narrow page isn't on the screen.
      && surface.threadRootId === target.root_id
    ));
  }
  if (message.kind === 'message') return false;
  if (surfaces !== undefined) {
    if (message.target?.type === 'session') {
      const targetSessionId = message.target.session_id;
      return surfaces.some(surface => surface.kind === 'session' && surface.sessionId === targetSessionId);
    }
    if (message.target?.type === 'side_chat') {
      const sidechatId = message.target.sidechat_id;
      return surfaces.some(surface => (
        surface.kind === 'session'
        && (surface.sessionId === sidechatId || surface.sessionId === message.session_id)
      ));
    }
    return surfaces.some(surface => surface.kind === 'session' && surface.sessionId === message.session_id);
  }
  return context.visibleSessionId === message.session_id;
}

function inboxRefsEqual(
  expected: { id: string; generation: number } | null | undefined,
  actual: unknown,
): boolean {
  if (expected == null) return actual == null;
  if (!actual || typeof actual !== 'object') return false;
  const ref = actual as { id?: unknown; generation?: unknown };
  return ref.id === expected.id && ref.generation === expected.generation;
}

/** Electron-free core so privacy, suppression, preference, and dedupe rules
 * can be tested without launching a GUI process. */
export class NativeNotificationService {
  private readonly options: NativeNotificationServiceOptions;
  private readonly hostId: string;
  private readonly maxRememberedIds: number;
  private readonly maxActiveNotifications: number;
  private preferences: DesktopNotificationPreferences;
  /** What each of Gian's windows shows. `known`: its page has said it. */
  private readonly windows = new Map<string, DesktopNotificationContext & { known: boolean }>();
  /** There was a window, so that nothing waits any more when the last one is gone. */
  private hadWindow = false;
  private lastError: DesktopNotificationState['lastError'] = null;
  private registryError: DesktopNotificationState['registryError'] = null;
  private attentionLocale: DesktopAttentionLocale | null = null;
  private localeDirty = false;
  private disposed = false;
  private readonly maxWithdrawFailures: number;
  private readonly scheduleWithdrawRetry: (run: () => void) => () => void;
  private readonly now: () => number;
  private readonly burstCoalescer: AttentionBurstCoalescer;
  /** Latest message id owning a burst-eligible OS notification id. */
  private burstOwnerByOsId = new Map<string, string>();
  /** Failed remove attempts per os id. A successful remove clears that id only. */
  private withdrawFailures = new Map<string, number>();
  private withdrawRetryCancels = new Map<string, () => void>();
  /** Joined notifications of messages drawn a moment ago, with the newest message since. */
  private readonly redraws = new Map<string, { newest: AttentionMessage | null; cancel: () => void }>();
  private rememberedIds = new Set<string>();
  private pendingAttention = new Map<string, AttentionMessage>();
  private listeners = new Set<(state: DesktopNotificationState) => void>();
  private active = new Map<string, NativeNotificationHandle>();
  private shownRefs: DesktopAttentionRefRecord[] = [];
  private channelActivations: DesktopChannelActivationRecord[] = [];
  /** Exact `{host, inbox id, generation}` values that must not pop later. */
  private withdrawnKeys = new Set<string>();
  /** How far a conversation or thread was read, so that a late message doesn't pop. */
  private readThrough = new Map<string, number>();
  /** OS ids that were shown or restored. Pending-only refs are absent. */
  private posted = new Set<string>();
  private withdrawingOsIds = new Set<string>();

  constructor(options: NativeNotificationServiceOptions) {
    if (!isBoundedString(options.hostId, 1, 128)) {
      throw new Error('notification host id is required');
    }
    this.options = options;
    this.hostId = options.hostId;
    this.maxRememberedIds = Math.max(32, options.maxRememberedIds ?? 512);
    this.maxActiveNotifications = Math.max(1, options.maxActiveNotifications ?? 64);
    this.maxWithdrawFailures = Math.max(1, options.maxWithdrawFailures ?? DEFAULT_WITHDRAW_FAILURES);
    this.scheduleWithdrawRetry = options.scheduleWithdrawRetry ?? defaultScheduleWithdrawRetry;
    this.now = options.now ?? Date.now;
    this.burstCoalescer = new AttentionBurstCoalescer({
      ...(options.burstWindowMs !== undefined ? { windowMs: options.burstWindowMs } : {}),
      maxEntries: this.maxRememberedIds,
    });
    this.preferences = sanitizeDesktopNotificationPreferences(options.store.load());
    try {
      const loaded = options.localeStore?.loadLocale() ?? null;
      this.attentionLocale = attentionLocaleOf(loaded);
    } catch (error) {
      this.noteRegistryFailure(error);
    }
    this.shownRefs = sanitizeAttentionRefs(options.refs?.loadRefs() ?? [])
      .filter(ref => ref.hostId === this.hostId)
      .slice(0, this.maxRememberedIds);
    this.channelActivations = sanitizeChannelActivations(
      options.refs?.loadChannelActivations?.() ?? [],
    )
      .filter(record => record.hostId === this.hostId)
      .slice(-this.maxActiveNotifications);
    for (const ref of this.shownRefs) this.posted.add(ref.osId);
    this.reclaimRestored();
  }

  getState(): DesktopNotificationState {
    return {
      supported: this.options.supported,
      preferences: { ...this.preferences },
      lastError: this.lastError,
      registryError: this.registryError,
    };
  }

  updatePreferences(value: unknown): DesktopNotificationState {
    this.preferences = sanitizeDesktopNotificationPreferences(value, this.preferences);
    this.options.store.save(this.preferences);
    this.emit();
    return this.getState();
  }

  /** Another page comes into the window, or its first one: it hasn't said yet what it shows. */
  resetContext(windowId: string): void {
    this.windows.set(windowId, { ...this.contextOf(windowId), known: false });
  }

  /** The window is closed: it shows nothing any more. */
  forgetWindow(windowId: string): void {
    this.hadWindow ||= this.windows.has(windowId);
    this.windows.delete(windowId);
    this.flushPendingAttention();
  }

  setContext(value: unknown, windowId: string): void {
    // The renderer reports only what is currently visible. Window focus is
    // owned by the main process (setWindowFocused) — a renderer-reported
    // focus flag would be dead state overwritten at the IPC boundary.
    if (!value || typeof value !== 'object') return;
    const candidate = value as {
      visibleSessionId?: unknown;
      visibleSurfaces?: unknown;
      locale?: unknown;
    };
    const hasSurfaces = candidate.visibleSurfaces !== undefined;
    if (hasSurfaces && !Array.isArray(candidate.visibleSurfaces)) return;
    if (
      !hasSurfaces
      && candidate.visibleSessionId !== null
      && typeof candidate.visibleSessionId !== 'string'
    ) return;
    if (
      hasSurfaces
      && candidate.visibleSessionId !== undefined
      && candidate.visibleSessionId !== null
      && typeof candidate.visibleSessionId !== 'string'
    ) return;
    const visibleSurfaces = hasSurfaces
      ? sanitizeVisibleSurfaces(candidate.visibleSurfaces as unknown[])
      : undefined;
    this.windows.set(windowId, {
      windowFocused: this.contextOf(windowId).windowFocused,
      visibleSessionId: typeof candidate.visibleSessionId === 'string'
        ? candidate.visibleSessionId.slice(0, 512)
        : null,
      ...(visibleSurfaces !== undefined ? { visibleSurfaces } : {}),
      known: true,
    });
    if (candidate.locale === 'zh-CN' || candidate.locale === 'en') {
      this.rememberAttentionLocale('en');
    }
    this.flushPendingAttention();
  }

  setWindowFocused(focused: boolean, windowId: string): void {
    const context = this.contextOf(windowId);
    if (context.windowFocused === focused) return;
    this.windows.set(windowId, { ...context, windowFocused: focused });
    this.flushPendingAttention();
  }

  private contextOf(windowId: string): DesktopNotificationContext & { known: boolean } {
    return this.windows.get(windowId) ?? { windowFocused: false, visibleSessionId: null, known: false };
  }

  /**
   * Whether it can be told now if the owner sees what a message is about. Only
   * the window with the focus can show it to them, so only that one is waited
   * for. While none has it, one page that has spoken is enough: the app's first
   * page may be about to get the focus.
   */
  private windowsKnown(): boolean {
    if (this.windows.size === 0) return this.hadWindow;
    const all = [...this.windows.values()];
    const focused = all.filter(context => context.windowFocused);
    return (focused.length > 0 ? focused : all).some(context => context.known);
  }

  subscribe(listener: (state: DesktopNotificationState) => void): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => this.listeners.delete(listener);
  }

  handleAttention(message: AttentionMessage): boolean {
    if (this.rememberedIds.has(message.id)) return false;
    if (this.refWithdrawn(message.inbox_ref)) {
      this.remember(message.id);
      return false;
    }
    if (!this.options.supported || !this.preferences.desktop) {
      this.forgetShownNotification(message.id);
      return false;
    }
    // A newly created renderer has not supplied visibility context yet. Keep
    // the low-frequency signal bounded until it does, so an active Session is
    // never notified merely because IPC initialization lost a race.
    if (!this.windowsKnown()) {
      this.pendingAttention.set(message.id, message);
      if (!placeRefOf(message)) this.trackShownRef(message, 0, false);
      while (this.pendingAttention.size > this.maxRememberedIds) {
        const oldest = this.pendingAttention.keys().next().value as string | undefined;
        if (!oldest) break;
        this.pendingAttention.delete(oldest);
        this.forgetShownNotification(oldest);
      }
      return false;
    }
    return this.deliverAttention(message);
  }

  /** Exact `{id, generation}` read/terminal state from the attention socket. */
  applyAttentionControl(message: AttentionControlMessage): void {
    let revisionChanged = false;
    for (const item of message.items) {
      if (isPlaceRefId(item.id)) {
        this.applyPlaceControl(item);
        continue;
      }
      const index = this.shownRefs.findIndex(ref => (
        ref.hostId === this.hostId
        && ref.id === item.id
        && ref.generation === item.generation
      ));
      if (index < 0) {
        // Control won the race. Suppress this generation only; a later
        // generation of the same id, and every other session, can still show.
        if (item.read || item.terminal) this.noteWithdrawn(item.id, item.generation);
        continue;
      }
      const stored = this.shownRefs[index]!;
      if (!attentionControlWithdraws(item, stored.revision)) {
        if (item.revision > stored.revision) {
          this.shownRefs[index] = { ...stored, revision: item.revision };
          revisionChanged = true;
        }
        continue;
      }
      this.withdrawShown(stored);
    }
    if (revisionChanged) this.persistRefs();
  }

  /**
   * A session, a conversation or a thread. Several notifications can be about
   * one, so what was read goes by how far: `read` takes all up to `generation`,
   * `terminal` alone the one message that was deleted, and both together
   * everything in a conversation that is gone or muted, with its threads.
   */
  private applyPlaceControl(item: AttentionControlItem): void {
    const isSession = !isMessageRefId(item.id);
    // A Host from before v0.8.7 knows no sessions here and calls them terminal.
    if (isSession && !item.read) return;
    const covers = (ref: AttentionInboxRef): boolean => {
      if (isSession) return ref.id === item.id;
      if (item.read && item.terminal) return messageRefCovers(item.id, ref.id);
      if (ref.id !== item.id) return false;
      return item.read ? ref.generation <= item.generation : item.terminal && ref.generation === item.generation;
    };
    for (const [notificationId, pending] of this.pendingAttention) {
      const ref = placeRefOf(pending);
      if (!ref || !covers(ref)) continue;
      this.pendingAttention.delete(notificationId);
      this.remember(notificationId);
    }
    if (item.read && !isSession) {
      const through = Math.max(item.generation, this.readThrough.get(item.id) ?? 0);
      this.readThrough.delete(item.id);
      this.readThrough.set(item.id, through);
      if (this.readThrough.size > this.maxRememberedIds) {
        this.readThrough.delete(this.readThrough.keys().next().value!);
      }
    }
    for (const ref of this.shownRefs.filter(shown => shown.hostId === this.hostId && covers(shown))) {
      this.withdrawShown(ref);
    }
  }

  attentionLookupRefs(): AttentionInboxRef[] {
    return this.shownRefs
      .filter(ref => ref.hostId === this.hostId)
      .map(ref => ({ id: ref.id, generation: ref.generation }));
  }

  private deliverAttention(message: AttentionMessage, redraw = false): boolean {
    if (!redraw && this.rememberedIds.has(message.id)) return false;
    if (this.refWithdrawn(message.inbox_ref)) {
      this.remember(message.id);
      this.forgetShownNotification(message.id);
      return false;
    }
    this.remember(message.id);
    const target = navigationTargetFor(message);
    if (!target) {
      this.forgetShownNotification(message.id);
      return false;
    }
    if ([...this.windows.values()].some(context => attentionMatchesVisibleSurface(message, context))) {
      this.forgetShownNotification(message.id);
      return false;
    }

    const defaultOsId = osIdForMessage(this.hostId, message);
    const now = this.now();
    const burstKey = attentionBurstKey(message);
    let burst = burstKey ? this.burstCoalescer.evaluate(burstKey, defaultOsId, now) : null;
    if (burstKey && burst?.coalesced && message.kind === 'message') {
      if (redraw) burst = { ...burst, count: burst.count - 1 };
      const drawn = this.redraws.get(burst.notificationId);
      if (drawn) {
        drawn.newest = message;
        this.burstCoalescer.record(burstKey, burst, now);
        return true;
      }
      this.redrawLater(burst.notificationId);
    }
    const osId = burst ? burst.notificationId : defaultOsId;
    const copy = this.copyFor(message);
    const title = burst?.coalesced && message.kind === 'message' ? message.conversation : copy.title;
    const body = burst?.coalesced ? formatAttentionBurstBody(burst.count) : copy.body;
    const silent = burst?.coalesced ? true : !this.preferences.sound;
    const isCurrentBurstOwner = (): boolean => (
      !burstKey || !this.burstOwnerByOsId.has(osId) || this.burstOwnerByOsId.get(osId) === message.id
    );
    const releaseBurstOwnership = (clearCoalescer: boolean): void => {
      if (!burstKey) return;
      if (this.burstOwnerByOsId.get(osId) === message.id) {
        this.burstOwnerByOsId.delete(osId);
      }
      if (clearCoalescer && burst) {
        this.burstCoalescer.clearIfMatches(burstKey, osId, burst.count);
      }
    };
    try {
      const handle = this.options.delivery.show({
        id: osId,
        title,
        body,
        silent,
      }, {
        onClick: () => {
          // Some Electron/macOS versions do not emit `close` after `click`.
          // Drop the strong handle here. The OS notification is removed by id;
          // the persisted ref stays until that remove succeeds.
          this.active.delete(message.id);
          if (isCurrentBurstOwner()) {
            releaseBurstOwnership(true);
            this.forgetChannelActivation(osId);
            this.withdrawOsId(osId);
          }
          this.options.onActivate(target);
        },
        onClose: () => {
          this.active.delete(message.id);
          if (isCurrentBurstOwner()) {
            releaseBurstOwnership(!this.disposed);
            if (!this.disposed) this.forgetChannelActivation(osId);
          }
        },
        onFailed: () => {
          this.active.delete(message.id);
          if (isCurrentBurstOwner()) {
            releaseBurstOwnership(true);
            this.forgetChannelActivation(osId);
          }
          this.lastError = 'delivery_failed';
          this.emit();
        },
      });
      if (burstKey && burst) {
        const previousMessageId = this.burstOwnerByOsId.get(osId);
        if (previousMessageId && previousMessageId !== message.id) {
          this.active.delete(previousMessageId);
        }
        this.burstOwnerByOsId.delete(osId);
        this.burstOwnerByOsId.set(osId, message.id);
        while (this.burstOwnerByOsId.size > this.maxActiveNotifications) {
          const oldestOsId = this.burstOwnerByOsId.keys().next().value as string | undefined;
          if (!oldestOsId) break;
          this.burstOwnerByOsId.delete(oldestOsId);
        }
        this.burstCoalescer.record(burstKey, burst, now);
      }
      this.posted.add(osId);
      this.active.set(message.id, handle);
      const place = placeRefOf(message);
      if (place) this.trackPlace(message, place, osId);
      else this.trackShownRef(message, this.storedRevision(message), true);
      if (!message.inbox_ref && target.type === 'session' && target.target?.type === 'channel_entry') {
        this.trackChannelActivation(message, { ...target, target: target.target }, osId);
      }
      while (this.active.size > this.maxActiveNotifications) {
        const oldestId = this.active.keys().next().value as string | undefined;
        if (!oldestId) break;
        const oldest = this.active.get(oldestId);
        this.active.delete(oldestId);
        oldest?.close?.();
      }
      const nextError = this.hasWithdrawFailure() ? 'withdraw_failed' : null;
      if (this.lastError !== nextError) {
        this.lastError = nextError;
        this.emit();
      }
      return true;
    } catch {
      this.forgetShownNotification(message.id);
      this.lastError = 'delivery_failed';
      this.emit();
      return false;
    }
  }

  private redrawLater(osId: string): void {
    const cancel = (this.options.scheduleRedraw ?? defaultScheduleRedraw)(() => {
      const newest = this.redraws.get(osId)?.newest;
      this.redraws.delete(osId);
      if (newest && !this.disposed) this.deliverAttention(newest, true);
    });
    this.redraws.set(osId, { newest: null, cancel });
  }

  private flushPendingAttention(): void {
    if (!this.windowsKnown()) return;
    const messages = [...this.pendingAttention.values()];
    this.pendingAttention.clear();
    // Consent/preferences may have changed while renderer context was not
    // ready. Re-enter the full eligibility gate instead of blindly showing a
    // notification that the user has since disabled.
    for (const message of messages) this.handleAttention(message);
  }

  close(): void {
    this.disposed = true;
    for (const cancel of this.withdrawRetryCancels.values()) cancel();
    this.withdrawRetryCancels.clear();
    for (const { cancel } of this.redraws.values()) cancel();
    this.redraws.clear();
    for (const notification of this.active.values()) notification.close?.();
    this.active.clear();
    this.burstOwnerByOsId.clear();
    this.burstCoalescer.clear();
    this.pendingAttention.clear();
    this.listeners.clear();
  }

  private reclaimRestored(): void {
    const reclaim = this.options.delivery.reclaim;
    if (!reclaim) return;
    for (const ref of [...this.shownRefs]) this.attachRestored(ref, reclaim);
    for (const record of [...this.channelActivations]) {
      this.attachRestoredChannelActivation(record, reclaim);
    }
  }

  private attachRestoredChannelActivation(
    record: DesktopChannelActivationRecord,
    reclaim: NonNullable<NativeNotificationDelivery['reclaim']>,
  ): void {
    let outcome: NativeNotificationHandle | null | Promise<NativeNotificationHandle | null>;
    try {
      outcome = reclaim(record.osId, {
        onClick: () => {
          this.active.delete(record.notificationId);
          this.forgetChannelActivation(record.osId);
          this.withdrawOsId(record.osId);
          this.options.onActivate(channelActivationToNavigationTarget(record));
        },
        onClose: () => {
          this.active.delete(record.notificationId);
          if (!this.disposed) this.forgetChannelActivation(record.osId);
        },
      });
    } catch {
      return;
    }
    const store = (handle: NativeNotificationHandle | null): void => {
      if (this.disposed) {
        handle?.close?.();
        return;
      }
      if (!handle) {
        this.forgetChannelActivation(record.osId);
        return;
      }
      const stillTracked = this.channelActivations.some(item => (
        item.hostId === record.hostId && item.osId === record.osId
      ));
      if (!stillTracked) {
        handle.close?.();
        return;
      }
      if (!this.active.has(record.notificationId)) this.active.set(record.notificationId, handle);
    };
    if (isPromise(outcome)) {
      void outcome.then(store, () => undefined);
      return;
    }
    store(outcome);
  }

  private attachRestored(
    ref: DesktopAttentionRefRecord,
    reclaim: NonNullable<NativeNotificationDelivery['reclaim']>,
  ): void {
    let outcome: NativeNotificationHandle | null | Promise<NativeNotificationHandle | null>;
    try {
      outcome = reclaim(ref.osId, {
        onClick: () => {
          this.active.delete(ref.notificationId);
          this.withdrawShown(ref);
          const target = storedNavigationTarget(ref);
          if (target) this.options.onActivate(target);
        },
        onClose: () => { this.active.delete(ref.notificationId); },
      });
    } catch {
      return;
    }
    const store = (handle: NativeNotificationHandle | null): void => {
      if (!handle) return;
      const stillShown = this.shownRefs.some(item => (
        item.hostId === ref.hostId && item.osId === ref.osId
      ));
      if (!stillShown) {
        handle.close?.();
        return;
      }
      if (!this.active.has(ref.notificationId)) this.active.set(ref.notificationId, handle);
    };
    if (isPromise(outcome)) {
      void outcome.then(store, () => undefined);
      return;
    }
    store(outcome);
  }

  private withdrawOsId(osId: string): void {
    const stored = this.shownRefs.find(ref => (
      ref.hostId === this.hostId && ref.osId === osId
    ));
    if (stored) {
      this.withdrawShown(stored);
      return;
    }
    try {
      const outcome = this.requestRemove(osId);
      if (isPromise(outcome)) void outcome.then(() => undefined, () => undefined);
    } catch {
      // A completion has no persisted ref to retry. The click still navigates.
    }
  }

  private withdrawShown(stored: DesktopAttentionRefRecord): void {
    if (this.disposed) return;
    if (!this.posted.has(stored.osId)) {
      this.completeWithdraw(stored);
      return;
    }
    if (this.withdrawingOsIds.has(stored.osId)) return;
    this.withdrawingOsIds.add(stored.osId);
    let outcome: boolean | Promise<boolean>;
    try {
      outcome = this.requestRemove(stored.osId);
    } catch {
      this.withdrawingOsIds.delete(stored.osId);
      this.failWithdraw(stored.osId);
      return;
    }
    if (isPromise(outcome)) {
      void outcome.then(
        removed => { this.settleWithdraw(stored, removed === true); },
        () => { this.settleWithdraw(stored, false); },
      );
      return;
    }
    this.withdrawingOsIds.delete(stored.osId);
    if (outcome) this.completeWithdraw(stored);
    else this.failWithdraw(stored.osId);
  }

  private settleWithdraw(stored: DesktopAttentionRefRecord, removed: boolean): void {
    this.withdrawingOsIds.delete(stored.osId);
    try {
      if (removed) this.completeWithdraw(stored);
      else this.failWithdraw(stored.osId);
    } catch (error) {
      this.noteRegistryFailure(error);
    }
  }

  private requestRemove(osId: string): boolean | Promise<boolean> {
    const remove = this.options.delivery.remove;
    if (!remove) return false;
    return remove(osId);
  }

  private completeWithdraw(stored: DesktopAttentionRefRecord): void {
    const index = this.shownRefs.findIndex(ref => (
      ref.hostId === stored.hostId && ref.osId === stored.osId
    ));
    if (index >= 0) this.shownRefs.splice(index, 1);
    this.posted.delete(stored.osId);
    this.noteWithdrawn(stored.id, stored.generation);
    this.remember(stored.notificationId);
    this.dropPending(stored.id, stored.generation);
    this.closeHandle(stored.notificationId);
    this.withdrawFailures.delete(stored.osId);
    this.cancelWithdrawRetry(stored.osId);
    this.persistRefs();
    if (this.lastError === 'withdraw_failed' && !this.hasWithdrawFailure()) {
      this.lastError = null;
      this.emit();
    }
  }

  private failWithdraw(osId: string): void {
    if (this.lastError !== 'withdraw_failed') {
      this.lastError = 'withdraw_failed';
      this.emit();
    }
    if (this.disposed || !this.options.delivery.remove) return;
    const failures = (this.withdrawFailures.get(osId) ?? 0) + 1;
    this.withdrawFailures.set(osId, failures);
    if (failures >= this.maxWithdrawFailures) return;
    if (this.withdrawRetryCancels.has(osId)) return;
    const cancel = this.scheduleWithdrawRetry(() => {
      this.withdrawRetryCancels.delete(osId);
      if (this.disposed) return;
      const stored = this.shownRefs.find(ref => ref.hostId === this.hostId && ref.osId === osId);
      if (!stored || !this.posted.has(osId)) return;
      this.withdrawShown(stored);
    });
    this.withdrawRetryCancels.set(osId, cancel);
  }

  private hasWithdrawFailure(): boolean {
    for (const osId of this.withdrawFailures.keys()) {
      if (this.shownRefs.some(ref => ref.hostId === this.hostId && ref.osId === osId)) return true;
    }
    return false;
  }

  private cancelWithdrawRetry(osId: string): void {
    const cancel = this.withdrawRetryCancels.get(osId);
    if (!cancel) return;
    this.withdrawRetryCancels.delete(osId);
    cancel();
  }

  private copyFor(message: AttentionMessage): { title: string; body: string } {
    let formatted: { title?: unknown; body?: unknown } | undefined;
    try {
      formatted = this.options.format?.(message, this.attentionLocale);
    } catch {
      formatted = undefined;
    }
    return {
      title: displayText(formatted?.title) ?? displayText(message.title) ?? 'Untitled',
      body: displayText(formatted?.body) ?? displayText(message.body) ?? '',
    };
  }

  private storedRevision(message: AttentionMessage): number {
    const ref = message.inbox_ref;
    if (!ref) return 0;
    return this.shownRefs.find(item => (
      item.hostId === this.hostId && item.id === ref.id && item.generation === ref.generation
    ))?.revision ?? 0;
  }

  private trackShownRef(message: AttentionMessage, revision: number, posted: boolean): void {
    const ref = message.inbox_ref;
    if (!ref) return;
    const osId = desktopNotificationOsId(this.hostId, {
      kind: 'inbox',
      id: ref.id,
      generation: ref.generation,
    });
    if (posted) this.posted.add(osId);
    const activation = activationFor(message, ref);
    const existing = this.shownRefs.findIndex(item => (
      item.hostId === this.hostId && item.id === ref.id && item.generation === ref.generation
    ));
    if (existing >= 0) {
      const previous = this.shownRefs[existing]!;
      if (previous.notificationId !== message.id) {
        if (previous.osId !== osId) this.closeHandle(previous.notificationId);
        else this.active.delete(previous.notificationId);
      }
      this.shownRefs[existing] = {
        hostId: this.hostId,
        osId,
        notificationId: message.id,
        id: ref.id,
        generation: ref.generation,
        revision: Math.max(previous.revision, revision),
        ...(activation ? { activation } : {}),
      };
    } else {
      this.shownRefs.push({
        hostId: this.hostId,
        osId,
        notificationId: message.id,
        id: ref.id,
        generation: ref.generation,
        revision,
        ...(activation ? { activation } : {}),
      });
    }
    while (this.shownRefs.length > this.maxRememberedIds) {
      const oldest = this.shownRefs.shift();
      if (!oldest) break;
      this.posted.delete(oldest.osId);
      this.pendingAttention.delete(oldest.notificationId);
      this.closeHandle(oldest.notificationId);
      this.withdrawFailures.delete(oldest.osId);
      this.cancelWithdrawRetry(oldest.osId);
    }
    this.persistRefs();
  }

  /** Remember a notification about a session, conversation or thread. A joined one
   *  has the first one's OS id and leads to the newest message. */
  private trackPlace(message: AttentionMessage, ref: AttentionInboxRef, osId: string): void {
    const activation = activationFor(message, ref);
    this.shownRefs = this.shownRefs.filter(item => !(item.hostId === this.hostId && item.osId === osId));
    this.shownRefs.push({
      hostId: this.hostId, osId, notificationId: message.id, id: ref.id, generation: ref.generation, revision: 0,
      ...(activation ? { activation } : {}),
    });
    // They must not push out approvals, which wait for an answer.
    const places = this.shownRefs.filter(item => isPlaceRefId(item.id));
    if (places.length > MAX_PLACE_REFS) this.forgetShownNotification(places[0]!.notificationId);
    this.persistRefs();
  }

  private forgetShownNotification(notificationId: string | undefined): void {
    if (!notificationId) return;
    const dropped = this.shownRefs.filter(item => item.notificationId === notificationId);
    const next = this.shownRefs.filter(item => item.notificationId !== notificationId);
    if (next.length === this.shownRefs.length) return;
    this.shownRefs = next;
    for (const ref of dropped) {
      this.posted.delete(ref.osId);
      this.withdrawFailures.delete(ref.osId);
      this.cancelWithdrawRetry(ref.osId);
    }
    this.persistRefs();
  }

  private dropPending(id: string, generation: number): void {
    for (const [notificationId, pending] of this.pendingAttention) {
      if (pending.inbox_ref?.id !== id || pending.inbox_ref.generation !== generation) continue;
      this.pendingAttention.delete(notificationId);
      this.remember(notificationId);
    }
  }

  private closeHandle(notificationId: string): void {
    const handle = this.active.get(notificationId);
    if (!handle) return;
    this.active.delete(notificationId);
    handle.close?.();
  }

  private refWithdrawn(ref: AttentionMessage['inbox_ref']): boolean {
    if (!ref) return false;
    if (isMessageRefId(ref.id) && ref.generation <= (this.readThrough.get(ref.id) ?? 0)) return true;
    return this.withdrawnKeys.has(attentionRefKey(this.hostId, ref.id, ref.generation));
  }

  private noteWithdrawn(id: string, generation: number): void {
    const key = attentionRefKey(this.hostId, id, generation);
    this.withdrawnKeys.delete(key);
    this.withdrawnKeys.add(key);
    while (this.withdrawnKeys.size > this.maxRememberedIds) {
      const oldest = this.withdrawnKeys.values().next().value as string | undefined;
      if (!oldest) break;
      this.withdrawnKeys.delete(oldest);
    }
  }

  private rememberAttentionLocale(locale: DesktopAttentionLocale): void {
    if (this.attentionLocale === locale && !this.localeDirty) return;
    this.attentionLocale = locale;
    if (!this.options.localeStore) {
      this.localeDirty = false;
      return;
    }
    this.localeDirty = true;
    this.persistLocale();
  }

  private persistLocale(): void {
    if (!this.localeDirty || !this.attentionLocale || !this.options.localeStore) return;
    try {
      this.options.localeStore.saveLocale(this.attentionLocale);
      this.localeDirty = false;
      this.clearRegistryErrorIfClean();
    } catch (error) {
      this.noteRegistryFailure(error);
    }
  }

  private trackChannelActivation(
    message: AttentionMessage,
    target: Extract<DesktopNotificationTarget, { type: 'session' }> & { target: AttentionChannelEntryTarget },
    osId: string,
  ): void {
    const record = sanitizeChannelActivation({
      hostId: this.hostId,
      osId,
      notificationId: message.id,
      sessionId: target.sessionId,
      turn: target.turn,
      kind: target.kind,
      ...(target.event ? { event: target.event } : {}),
      ...(target.sessionName !== undefined ? { sessionName: target.sessionName.slice(0, 120) } : {}),
      target: { ...target.target },
    });
    if (!record) return;
    const existing = this.channelActivations.findIndex(item => (
      item.hostId === this.hostId && item.osId === osId
    ));
    if (existing >= 0) {
      this.channelActivations[existing] = record;
    } else {
      this.channelActivations.push(record);
    }
    while (this.channelActivations.length > this.maxActiveNotifications) {
      this.channelActivations.shift();
    }
    this.persistChannelActivations();
  }

  private forgetChannelActivation(osId: string): void {
    const next = this.channelActivations.filter(item => !(
      item.hostId === this.hostId && item.osId === osId
    ));
    if (next.length === this.channelActivations.length) return;
    this.channelActivations = next;
    this.persistChannelActivations();
  }

  private persistChannelActivations(): void {
    if (!this.options.refs?.saveChannelActivations) return;
    try {
      this.options.refs.saveChannelActivations(
        this.channelActivations.map(record => ({ ...record, target: { ...record.target } })),
      );
      this.clearRegistryErrorIfClean();
    } catch (error) {
      this.noteRegistryFailure(error);
    }
  }

  private persistRefs(): void {
    this.persistLocale();
    if (!this.options.refs) {
      this.clearRegistryErrorIfClean();
      return;
    }
    try {
      this.options.refs.saveRefs(this.shownRefs.map(ref => ({ ...ref })));
      this.clearRegistryErrorIfClean();
    } catch (error) {
      this.noteRegistryFailure(error);
    }
  }

  private noteRegistryFailure(error: unknown): void {
    console.warn('[desktop] notification registry persist failed', error);
    if (this.registryError === 'persist_failed') return;
    this.registryError = 'persist_failed';
    this.emit();
  }

  private clearRegistryErrorIfClean(): void {
    if (this.localeDirty || this.registryError === null) return;
    this.registryError = null;
    this.emit();
  }

  private remember(id: string): void {
    this.rememberedIds.add(id);
    while (this.rememberedIds.size > this.maxRememberedIds) {
      const oldest = this.rememberedIds.values().next().value as string | undefined;
      if (!oldest) break;
      this.rememberedIds.delete(oldest);
    }
  }

  private emit(): void {
    const state = this.getState();
    for (const listener of this.listeners) listener(state);
  }
}

interface NotificationProfileFile {
  desktop?: unknown;
  sound?: unknown;
  attentionRefs?: unknown;
  channelActivations?: unknown;
  locale?: unknown;
}

export class FileDesktopNotificationPreferenceStore
  implements DesktopNotificationPreferenceStore, DesktopAttentionRefStore {
  constructor(
    private readonly path: string,
    private readonly hostId?: string,
  ) {}

  load(): DesktopNotificationPreferences {
    return sanitizeDesktopNotificationPreferences(this.read());
  }

  save(preferences: DesktopNotificationPreferences): void {
    const file = this.read();
    this.writeProfile(
      preferences,
      sanitizeAttentionRefs(file.attentionRefs),
      attentionLocaleOf(file.locale),
      sanitizeChannelActivations(file.channelActivations),
    );
  }

  loadRefs(): readonly DesktopAttentionRefRecord[] {
    const refs = sanitizeAttentionRefs(this.read().attentionRefs);
    return this.hostId ? refs.filter(ref => ref.hostId === this.hostId) : refs;
  }

  loadChannelActivations(): readonly DesktopChannelActivationRecord[] {
    const records = sanitizeChannelActivations(this.read().channelActivations);
    return this.hostId ? records.filter(record => record.hostId === this.hostId) : records;
  }

  loadLocale(): DesktopAttentionLocale | null {
    return attentionLocaleOf(this.read().locale);
  }

  saveLocale(locale: DesktopAttentionLocale): void {
    const file = this.read();
    this.writeProfile(
      sanitizeDesktopNotificationPreferences(file),
      sanitizeAttentionRefs(file.attentionRefs),
      locale,
      sanitizeChannelActivations(file.channelActivations),
    );
  }

  saveRefs(refs: readonly DesktopAttentionRefRecord[]): void {
    const file = this.read();
    const existing = sanitizeAttentionRefs(file.attentionRefs);
    const clean = sanitizeAttentionRefs(refs);
    const merged = this.hostId
      ? [
          ...existing.filter(ref => ref.hostId !== this.hostId),
          ...clean.filter(ref => ref.hostId === this.hostId),
        ]
      : clean;
    this.writeProfile(
      sanitizeDesktopNotificationPreferences(file),
      merged,
      attentionLocaleOf(file.locale),
      sanitizeChannelActivations(file.channelActivations),
    );
  }

  saveChannelActivations(records: readonly DesktopChannelActivationRecord[]): void {
    const file = this.read();
    const existing = sanitizeChannelActivations(file.channelActivations);
    const clean = sanitizeChannelActivations(records);
    const merged = this.hostId
      ? [
          ...existing.filter(record => record.hostId !== this.hostId),
          ...clean.filter(record => record.hostId === this.hostId),
        ]
      : clean;
    this.writeProfile(
      sanitizeDesktopNotificationPreferences(file),
      sanitizeAttentionRefs(file.attentionRefs),
      attentionLocaleOf(file.locale),
      merged,
    );
  }

  private writeProfile(
    preferences: DesktopNotificationPreferences,
    refs: readonly DesktopAttentionRefRecord[],
    locale: DesktopAttentionLocale | null,
    channelActivations: readonly DesktopChannelActivationRecord[],
  ): void {
    const payload: NotificationProfileFile = { ...preferences };
    if (refs.length > 0) payload.attentionRefs = refs;
    if (locale) payload.locale = locale;
    if (channelActivations.length > 0) payload.channelActivations = channelActivations;
    this.write(payload);
  }

  private read(): NotificationProfileFile {
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return parsed as NotificationProfileFile;
    } catch {
      return {};
    }
  }

  private write(value: unknown): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.path}.${process.pid}.tmp`;
    try {
      writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(temporaryPath, this.path);
    } catch (error) {
      try { unlinkSync(temporaryPath); } catch {}
      throw error;
    }
  }
}

export function sanitizeAttentionRefs(value: unknown): DesktopAttentionRefRecord[] {
  if (!Array.isArray(value)) return [];
  const refs: DesktopAttentionRefRecord[] = [];
  for (const item of value) {
    const ref = sanitizeAttentionRef(item);
    if (!ref) continue;
    refs.push(ref);
    if (refs.length >= 4096) break;
  }
  return refs;
}

const CHANNEL_ACTIVATION_KEYS = new Set([
  'hostId',
  'osId',
  'notificationId',
  'sessionId',
  'turn',
  'kind',
  'event',
  'sessionName',
  'target',
]);

export function sanitizeChannelActivations(value: unknown): DesktopChannelActivationRecord[] {
  if (!Array.isArray(value)) return [];
  const records: DesktopChannelActivationRecord[] = [];
  for (const item of value) {
    const record = sanitizeChannelActivation(item);
    if (!record) continue;
    records.push(record);
    if (records.length >= 256) break;
  }
  return records;
}

function sanitizeChannelActivation(item: unknown): DesktopChannelActivationRecord | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const record = item as Record<string, unknown>;
  if (Object.keys(record).some(key => !CHANNEL_ACTIVATION_KEYS.has(key))) return null;
  const candidate = item as Partial<DesktopChannelActivationRecord>;
  const turn = candidate.turn;
  if (
    !isBoundedString(candidate.hostId, 1, 128)
    || !isBoundedString(candidate.osId, 1, 128)
    || !isBoundedString(candidate.notificationId, 1, 512)
    || !isBoundedString(candidate.sessionId, 1, 512)
    || !isSafeInteger(turn)
    || turn < 1
    || !isAttentionKind(candidate.kind)
  ) return null;
  if (candidate.event !== undefined && !isAttentionEvent(candidate.event)) return null;
  if (
    candidate.sessionName !== undefined
    && (typeof candidate.sessionName !== 'string' || candidate.sessionName.length > 120)
  ) return null;
  const target = sanitizeNavigationTarget(candidate.target);
  if (target?.type !== 'channel_entry') return null;
  return {
    hostId: candidate.hostId,
    osId: candidate.osId,
    notificationId: candidate.notificationId,
    sessionId: candidate.sessionId,
    turn,
    kind: candidate.kind,
    ...(candidate.event ? { event: candidate.event } : {}),
    ...(candidate.sessionName !== undefined ? { sessionName: candidate.sessionName } : {}),
    target,
  };
}

function channelActivationToNavigationTarget(
  record: DesktopChannelActivationRecord,
): DesktopNotificationTarget {
  return {
    type: 'session',
    sessionId: record.sessionId,
    turn: record.turn,
    kind: record.kind,
    ...(record.event ? { event: record.event } : {}),
    ...(record.sessionName !== undefined ? { sessionName: record.sessionName } : {}),
    target: { ...record.target },
  };
}

function sanitizeAttentionRef(item: unknown): DesktopAttentionRefRecord | null {
  if (!item || typeof item !== 'object') return null;
  const candidate = item as Partial<DesktopAttentionRefRecord>;
  const generation = candidate.generation;
  const revision = candidate.revision;
  if (
    !isBoundedString(candidate.hostId, 1, 128)
    || !isBoundedString(candidate.osId, 1, 128)
    || !isBoundedString(candidate.notificationId, 1, 512)
    || !isBoundedString(candidate.id, 1, 128)
    || !isSafeInteger(generation)
    || generation < 1
    || !isSafeInteger(revision)
    || revision < 0
  ) return null;
  const activation = sanitizeActivation(candidate.activation, candidate.id, generation);
  return {
    hostId: candidate.hostId,
    osId: candidate.osId,
    notificationId: candidate.notificationId,
    id: candidate.id,
    generation,
    revision,
    ...(activation ? { activation } : {}),
  };
}

function sanitizeActivation(
  value: unknown,
  id: string,
  generation: number,
): DesktopAttentionActivation | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.type === 'schedule_confirmation') {
    return sanitizeScheduleConfirmationActivation(record, id, generation);
  }
  if (record.type === 'message') {
    const target = sanitizeNavigationTarget(record.target);
    const ref = record.inboxRef as { id?: unknown; generation?: unknown } | null | undefined;
    if (target?.type !== 'channel_entry' || ref?.id !== id || ref.generation !== generation) return undefined;
    return { type: 'message', target, inboxRef: { id, generation } };
  }
  const candidate = value as Partial<Extract<DesktopAttentionActivation, { type: 'session' }>>;
  const turn = candidate.turn;
  if (
    candidate.type !== 'session'
    || !isBoundedString(candidate.sessionId, 1, 512)
    || !isSafeInteger(turn)
    || turn < 1
    || !isAttentionKind(candidate.kind)
    || !candidate.inboxRef
    || candidate.inboxRef.id !== id
    || candidate.inboxRef.generation !== generation
  ) return undefined;
  if (candidate.event !== undefined && !isAttentionEvent(candidate.event)) return undefined;
  if (
    candidate.sessionName !== undefined
    && (typeof candidate.sessionName !== 'string' || candidate.sessionName.length > 120)
  ) return undefined;
  const target = sanitizeNavigationTarget(candidate.target);
  return {
    type: 'session',
    sessionId: candidate.sessionId,
    turn,
    kind: candidate.kind,
    ...(candidate.event ? { event: candidate.event } : {}),
    ...(candidate.sessionName !== undefined ? { sessionName: candidate.sessionName } : {}),
    inboxRef: { id, generation },
    ...(target ? { target } : {}),
  };
}

function sanitizeNavigationTarget(value: unknown): AttentionNavigationTarget | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const target = value as Record<string, unknown>;
  if (target.type === 'channel_entry') {
    if (!isBoundedString(target.channel_id, 1, 128)) return undefined;
    if (!isBoundedString(target.epoch, 1, 128)) return undefined;
    if (target.root_id !== null && !isBoundedString(target.root_id, 1, 128)) return undefined;
    if (!isBoundedString(target.entry_id, 1, 128)) return undefined;
    const keys = Object.keys(target);
    if (keys.some(key => (
      key !== 'type'
      && key !== 'channel_id'
      && key !== 'epoch'
      && key !== 'root_id'
      && key !== 'entry_id'
    ))) {
      return undefined;
    }
    return {
      type: 'channel_entry',
      channel_id: target.channel_id,
      epoch: target.epoch,
      root_id: target.root_id as string | null,
      entry_id: target.entry_id,
    };
  }
  if (target.type !== 'session') return undefined;
  if (!isBoundedString(target.session_id, 1, 512)) return undefined;
  if (!isSafeInteger(target.turn) || target.turn < 1) return undefined;
  if (target.interaction_id !== null && !isBoundedString(target.interaction_id, 1, 4096)) return undefined;
  const keys = Object.keys(target);
  if (keys.some(key => key !== 'type' && key !== 'session_id' && key !== 'turn' && key !== 'interaction_id')) {
    return undefined;
  }
  return {
    type: 'session',
    session_id: target.session_id,
    turn: target.turn,
    interaction_id: target.interaction_id as string | null,
  };
}

function sanitizeVisibleSurfaces(items: readonly unknown[]): VisibleNotificationSurface[] {
  const surfaces: VisibleNotificationSurface[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const candidate = item as Record<string, unknown>;
    if (candidate.kind === 'session') {
      if (!isBoundedString(candidate.sessionId, 1, 512)) continue;
      surfaces.push({ kind: 'session', sessionId: candidate.sessionId });
    } else if (candidate.kind === 'conversation') {
      if (!isBoundedString(candidate.channelId, 1, 128)) continue;
      if (candidate.threadRootId !== null && !isBoundedString(candidate.threadRootId, 1, 128)) continue;
      surfaces.push({
        kind: 'conversation',
        channelId: candidate.channelId,
        threadRootId: candidate.threadRootId as string | null,
      });
    }
    if (surfaces.length >= 32) break;
  }
  return surfaces;
}

function attentionRefKey(hostId: string, id: string, generation: number): string {
  return `${hostId}\0${generation}\0${id}`;
}

function osIdForMessage(hostId: string, message: AttentionMessage): string {
  const ref = message.inbox_ref;
  if (ref) {
    return desktopNotificationOsId(hostId, {
      kind: 'inbox',
      id: ref.id,
      generation: ref.generation,
    });
  }
  return desktopNotificationOsId(hostId, {
    kind: 'attention',
    notificationId: message.id,
  });
}

const SESSION_REF = 'session:';
const isPlaceRefId = (id: string): boolean => isMessageRefId(id) || id.startsWith(SESSION_REF);

/** What a notification is about when that isn't one thing to answer but a place
 *  that is read: a message's conversation or thread, or the session a turn ended in. */
function placeRefOf(message: AttentionMessage): AttentionInboxRef | null {
  if (message.kind === 'message') return message.inbox_ref;
  if (message.inbox_ref || !hasSessionTurn(message)) return null;
  if (message.kind !== 'turn-completed' && message.kind !== 'error') return null;
  if (message.target && message.target.type !== 'session') return null;
  const id = `${SESSION_REF}${message.session_id}`;
  return id.length <= 128 ? { id, generation: message.turn } : null;
}

const SCHEDULE_CONFIRMATION_ACTIVATION_KEYS = new Set([
  'type', 'confirmationId', 'controlSessionId', 'sessionName', 'inboxRef',
]);

function sanitizeScheduleConfirmationActivation(
  candidate: Record<string, unknown>,
  id: string,
  generation: number,
): DesktopAttentionActivation | undefined {
  if (Object.keys(candidate).some(key => !SCHEDULE_CONFIRMATION_ACTIVATION_KEYS.has(key))) {
    return undefined;
  }
  if (!isBoundedString(candidate.confirmationId, 1, 128)) return undefined;
  if (!isBoundedString(candidate.controlSessionId, 1, 512)) return undefined;
  const sessionName = candidate.sessionName;
  if (
    sessionName !== undefined
    && (typeof sessionName !== 'string' || sessionName.length > 120)
  ) return undefined;
  if (!candidate.inboxRef || typeof candidate.inboxRef !== 'object' || Array.isArray(candidate.inboxRef)) {
    return undefined;
  }
  const ref = candidate.inboxRef as { id?: unknown; generation?: unknown };
  if (ref.id !== id || ref.generation !== generation) return undefined;
  return {
    type: 'schedule_confirmation',
    confirmationId: candidate.confirmationId,
    controlSessionId: candidate.controlSessionId,
    ...(typeof sessionName === 'string' ? { sessionName } : {}),
    inboxRef: { id, generation },
  };
}

/**
 * Local narrowing. This module does not value-import `@gian/shared`.
 * `isScheduleConfirmationAttentionMessage` is the shared wire guard.
 * A present `turn` stays on the session arm and cannot open a confirmation.
 */
function isScheduleConfirmationAttention(
  message: AttentionMessage,
): message is ScheduleConfirmationAttentionMessage {
  if (message.kind === 'message' || 'turn' in message) return false;
  if (message.target.type !== 'schedule_confirmation') return false;
  return message.target.confirmation_id.length > 0
    && message.inbox_ref.id.length > 0
    && Number.isInteger(message.inbox_ref.generation)
    && message.inbox_ref.generation >= 1;
}

function hasSessionTurn(message: AttentionMessage): message is SessionAttentionMessage {
  if (message.target?.type === 'schedule_confirmation') return false;
  if (!('turn' in message)) return false;
  return Number.isInteger(message.turn) && message.turn >= 1;
}

function scheduleConfirmationNavigation(
  message: ScheduleConfirmationAttentionMessage,
): Extract<DesktopNotificationTarget, { type: 'schedule_confirmation' }> {
  return {
    type: 'schedule_confirmation',
    confirmationId: message.target.confirmation_id,
    controlSessionId: message.session_id,
    sessionName: message.session_name,
    inboxRef: {
      id: message.inbox_ref.id,
      generation: message.inbox_ref.generation,
    },
  };
}

const messageNavigation = (message: MessageAttentionMessage): MessageNavigationTarget => ({
  type: 'message',
  target: message.target,
  inboxRef: { id: message.inbox_ref.id, generation: message.inbox_ref.generation },
});

function navigationTargetFor(message: AttentionMessage): DesktopNotificationTarget | null {
  if (message.kind === 'message') return messageNavigation(message);
  if (isScheduleConfirmationAttention(message)) return scheduleConfirmationNavigation(message);
  if (!hasSessionTurn(message)) return null;
  if (message.schedule) {
    return {
      type: 'schedule',
      scheduleId: message.schedule.schedule_id,
      runId: message.schedule.run_id,
    };
  }
  return {
    type: 'session',
    sessionId: message.session_id,
    turn: message.turn,
    kind: message.kind,
    ...(message.event ? { event: message.event } : {}),
    ...(message.session_name !== undefined ? { sessionName: message.session_name } : {}),
    ...(message.inbox_ref
      ? { inboxRef: { id: message.inbox_ref.id, generation: message.inbox_ref.generation } }
      : {}),
    ...(message.target ? { target: message.target } : {}),
  };
}

function activationFor(
  message: AttentionMessage,
  ref: AttentionInboxRef,
): DesktopAttentionActivation | undefined {
  if (message.kind === 'message') return messageNavigation(message);
  if (isScheduleConfirmationAttention(message)) {
    const target = scheduleConfirmationNavigation(message);
    if (target.confirmationId !== message.target.confirmation_id) return undefined;
    if (target.inboxRef.id !== ref.id || target.inboxRef.generation !== ref.generation) return undefined;
    return sanitizeActivation(target, ref.id, ref.generation);
  }
  if (!hasSessionTurn(message)) return undefined;
  return sanitizeActivation({
    type: 'session',
    sessionId: message.session_id,
    turn: message.turn,
    kind: message.kind,
    ...(message.event ? { event: message.event } : {}),
    ...(message.session_name !== undefined ? { sessionName: message.session_name } : {}),
    inboxRef: { id: ref.id, generation: ref.generation },
    ...(message.target ? { target: message.target } : {}),
  }, ref.id, ref.generation);
}

/** Reclaim uses the stored confirmation id. A missing id does not become a session turn. */
function storedNavigationTarget(ref: DesktopAttentionRefRecord): DesktopNotificationTarget | null {
  const activation = ref.activation;
  if (!activation) return null;
  if (activation.inboxRef.id !== ref.id || activation.inboxRef.generation !== ref.generation) return null;
  if (activation.type === 'schedule_confirmation') {
    if (activation.confirmationId.length === 0) return null;
    return {
      type: 'schedule_confirmation',
      confirmationId: activation.confirmationId,
      controlSessionId: activation.controlSessionId,
      ...(activation.sessionName !== undefined ? { sessionName: activation.sessionName } : {}),
      inboxRef: { id: ref.id, generation: ref.generation },
    };
  }
  if (activation.type === 'message') return activation;
  if (!Number.isInteger(activation.turn) || activation.turn < 1) return null;
  // The place it is about is no Inbox item that could be marked as read.
  if (isPlaceRefId(ref.id)) {
    const { inboxRef: _place, ...target } = activation;
    return target;
  }
  return activation;
}

function isAttentionEvent(value: unknown): value is AttentionEvent {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ATTENTION_EVENT_OK, value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isBoundedString(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string'
    && !value.includes('\0')
    && value.length >= min
    && value.length <= max;
}

function displayText(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return value.length > 180 ? value.slice(0, 180) : value;
}

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as Promise<T> | null)?.then === 'function';
}

export function sanitizeDesktopNotificationPreferences(
  value: unknown,
  fallback: DesktopNotificationPreferences = DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
): DesktopNotificationPreferences {
  const candidate = value && typeof value === 'object'
    ? value as Partial<DesktopNotificationPreferences>
    : {};
  // Legacy 0.6.x files carry the retired user-level kind switches
  // (sessionDone/approvalNeeded/errors). They now live in the Host config;
  // only the device-level fields migrate forward.
  return {
    desktop: typeof candidate.desktop === 'boolean' ? candidate.desktop : fallback.desktop,
    sound: typeof candidate.sound === 'boolean' ? candidate.sound : fallback.sound,
  };
}
