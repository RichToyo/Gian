import type {
  GianDesktopNavigationApi,
  GianDesktopNavigationTarget,
} from './desktop-bridge.js';
import type { Mode } from './components/Topbar.js';
import { resolveSettingsLink, type SettingsLinkTarget } from './settings/aliases.js';

/**
 * `settled` — the target was applied, or it is confirmed missing/archived.
 * `pending` — the session snapshot is not ready, or a reload failed; do not
 * acknowledge, or the desktop process drops the target permanently.
 * `dropped` — a newer target replaced this one. Do not acknowledge it.
 */
export type DesktopNavigationDelivery = 'settled' | 'pending' | 'dropped';

export interface DesktopNavigationRetry {
  retry: (() => void) | null;
}

/**
 * Join the cold-start ready handshake with live navigation pushes without
 * allowing an older ready result to overwrite a newer notification click.
 * A pending delivery is not acknowledged. `retry.current()` runs the newest
 * pending target again after the session snapshot is ready.
 */
export function subscribeDesktopNavigation(
  navigation: GianDesktopNavigationApi,
  handle: (
    target: GianDesktopNavigationTarget,
    isCurrent: () => boolean,
  ) => DesktopNavigationDelivery | Promise<DesktopNavigationDelivery> | void,
  retry?: DesktopNavigationRetry,
): () => void {
  let disposed = false;
  let liveRevision = 0;
  let deliveryId = 0;
  let deferred: { target: GianDesktopNavigationTarget; revision: number } | null = null;

  const consume = (target: GianDesktopNavigationTarget, revision: number) => {
    if (disposed || liveRevision !== revision) return;
    const currentDelivery = ++deliveryId;
    const isCurrent = () => !disposed && liveRevision === revision && deliveryId === currentDelivery;
    const finish = (disposition: DesktopNavigationDelivery | void) => {
      if (!isCurrent()) return;
      if (disposition === 'pending') {
        deferred = { target, revision };
        return;
      }
      if (deferred?.revision === revision) deferred = null;
      if (disposition === 'dropped') return;
      void navigation.acknowledge(target).catch(() => undefined);
    };
    const outcome = handle(target, isCurrent);
    if (outcome && typeof (outcome as Promise<DesktopNavigationDelivery>).then === 'function') {
      void (outcome as Promise<DesktopNavigationDelivery>).then(finish).catch(() => {
        if (isCurrent()) deferred = { target, revision };
      });
      return;
    }
    finish(outcome as DesktopNavigationDelivery | void);
  };

  const retryPending = () => {
    if (disposed || !deferred || deferred.revision !== liveRevision) return;
    const target = deferred.target;
    const revision = deferred.revision;
    deferred = null;
    consume(target, revision);
  };
  if (retry) retry.retry = retryPending;

  const unsubscribe = navigation.onTarget(target => {
    liveRevision += 1;
    consume(target, liveRevision);
  });
  const readyRevision = liveRevision;
  void navigation.ready().then(target => {
    if (!target || disposed || liveRevision !== readyRevision) return;
    consume(target, readyRevision);
  }).catch(() => undefined);

  return () => {
    disposed = true;
    deferred = null;
    if (retry && retry.retry === retryPending) retry.retry = null;
    unsubscribe();
  };
}

/**
 * A desktop Settings target (menu bar, update notification) opens the item
 * the Settings alias table names for its key, so keys the desktop app sends
 * keep working after the v0.8.2 Settings flattening (WS-3a).
 */
export function settingsLinkForDesktopTarget(
  target: Extract<GianDesktopNavigationTarget, { type: 'settings' }>,
): SettingsLinkTarget {
  return resolveSettingsLink(target.section);
}

/** The conversation list (Messages, mode `sessions`). The Tasks list is
 *  gone (owner 2026-12-07), so this is the only one. */
export type ConversationListMode = Extract<Mode, 'sessions'>;

export type SessionNavigationAction =
  /** Messages: select the session in place. */
  | { kind: 'select-in-sessions'; sessionId: string }
  /** A non-conversation page with no explicit list choice: Messages. */
  | { kind: 'fallback-sessions'; sessionId: string }
  /** Missing or archived. Callers must keep the current selection. */
  | { kind: 'unavailable'; sessionId: string; reason: 'missing' | 'archived' };

export interface SessionNavigationContext {
  mode: Mode;
  /**
   * Whether the user explicitly chose the conversation list before.
   * Null (or omitted) means there is no record.
   */
  explicitListMode?: ConversationListMode | null;
  /**
   * The list whose row the user just activated. When set, that list is the
   * surface even if the current page is Agents, Timer, or Custom.
   */
  requestedListMode?: ConversationListMode | null;
  /** Null when the id is not in the active read model. */
  session: { archived?: 0 | 1 } | null;
  /** Search/Inbox/notification deep links may open an archived session
   *  read-only (Issue #168): the session renders with send/approval
   *  disabled; canonical archive state is never changed by opening it. */
  allowArchivedReadOnly?: boolean;
}

function conversationSurface(
  context: SessionNavigationContext,
): ConversationListMode | 'fallback' {
  if (context.requestedListMode === 'sessions') return 'sessions';
  if (context.mode === 'sessions') return 'sessions';
  if (context.explicitListMode === 'sessions') return 'sessions';
  return 'fallback';
}

/**
 * Decide how an existing session opens.
 *
 * Messages selects it in place; any other page falls back to Messages. A
 * missing target is unavailable everywhere. An archived target is
 * unavailable unless the caller opted into read-only opening (search/Inbox/
 * notification deep links) — it then selects like an active session and the
 * transcript renders read-only.
 */
export function resolveSessionNavigation(
  target: { sessionId: string },
  context: SessionNavigationContext,
): SessionNavigationAction {
  if (!context.session) {
    return { kind: 'unavailable', sessionId: target.sessionId, reason: 'missing' };
  }
  if (context.session.archived === 1 && !context.allowArchivedReadOnly) {
    return { kind: 'unavailable', sessionId: target.sessionId, reason: 'archived' };
  }
  const surface = conversationSurface(context);
  if (surface === 'fallback') {
    return { kind: 'fallback-sessions', sessionId: target.sessionId };
  }
  return { kind: 'select-in-sessions', sessionId: target.sessionId };
}
