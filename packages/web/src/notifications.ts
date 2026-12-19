import {
  AttentionBurstCoalescer,
  attentionBurstKey,
  formatAttentionBurstBody,
  type AttentionMessage,
  type VisibleNotificationSurface,
} from '@gian/shared';
import type { WorkbenchState } from './workbench/model.js';
import { desktopBridge } from './desktop-bridge.js';

// v2 stores device-level fields only. The user-level master/kind switches
// moved into the Host config (`notifications` settings section), where the
// Host gates the attention signal before broadcasting — keeping them in
// localStorage would drift between devices.
const PREFS_KEY_V2 = 'gian.notificationPrefs.v2';
const PREFS_KEY_V1 = 'gian.notificationPrefs.v1';

export interface DeviceNotificationPrefs {
  desktop: boolean;
  sound: boolean;
}

export const DEFAULT_DEVICE_NOTIFICATION_PREFS: DeviceNotificationPrefs = {
  desktop: true,
  sound: false,
};

export type BrowserNotificationPermission = NotificationPermission | 'unsupported';

/**
 * What is actually on screen (R-UI4), for notification suppression: the
 * front tab of each workbench pane (the focused pane first) — a chat tab's
 * session, or a conversation tab with the thread open in its right sidebar.
 * A tab behind another one, or the last-selected session while a
 * conversation, Settings or anything else is in front, is not visible.
 */
export function visibleNotificationSurfaces(
  workbench: Pick<WorkbenchState, 'panes' | 'focusedPaneId'>,
  threadRootOf: (channelId: string) => string | null,
): VisibleNotificationSurface[] {
  const panes = [...workbench.panes].sort((a, b) => Number(b.id === workbench.focusedPaneId) - Number(a.id === workbench.focusedPaneId));
  const surfaces: VisibleNotificationSurface[] = [];
  for (const pane of panes) {
    const ref = pane.tabs.find(tab => tab.id === pane.activeTabId)?.ref;
    if (ref?.kind === 'chat') surfaces.push({ kind: 'session', sessionId: ref.sessionId });
    if (ref?.kind === 'conversation') surfaces.push({ kind: 'conversation', channelId: ref.channelId, threadRootId: threadRootOf(ref.channelId) });
  }
  return surfaces;
}

/** The session on screen (the focused pane's first), for a desktop main
 *  process that matches suppression by session id only. */
export function visibleSessionOf(surfaces: readonly VisibleNotificationSurface[]): string | null {
  for (const surface of surfaces) if (surface.kind === 'session') return surface.sessionId;
  return null;
}

/**
 * Whether the notification's subject is on screen: its session in a chat
 * tab; or, for a `channel_entry` target, its conversation — a top-level post
 * when the conversation shows, a thread reply only while that thread is
 * open in the right sidebar.
 */
export function surfaceShowsAttention(
  surfaces: readonly VisibleNotificationSurface[],
  message: Pick<AttentionMessage, 'session_id' | 'target'>,
): boolean {
  const target = message.target;
  if (target?.type === 'channel_entry') {
    return surfaces.some(surface => surface.kind === 'conversation' && surface.channelId === target.channel_id
      && (target.root_id === null || surface.threadRootId === target.root_id));
  }
  return surfaces.some(surface => surface.kind === 'session' && surface.sessionId === message.session_id);
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function browserNotificationPermission(): BrowserNotificationPermission {
  if (!('Notification' in globalThis)) return 'unsupported';
  return Notification.permission;
}

export function loadDeviceNotificationPrefs(): DeviceNotificationPrefs {
  const store = storage();
  const rawV2 = store?.getItem(PREFS_KEY_V2);
  if (rawV2) {
    try {
      const parsed = JSON.parse(rawV2) as Partial<DeviceNotificationPrefs>;
      return {
        desktop: typeof parsed.desktop === 'boolean'
          ? parsed.desktop
          : DEFAULT_DEVICE_NOTIFICATION_PREFS.desktop,
        sound: typeof parsed.sound === 'boolean'
          ? parsed.sound
          : DEFAULT_DEVICE_NOTIFICATION_PREFS.sound,
      };
    } catch {
      return { ...DEFAULT_DEVICE_NOTIFICATION_PREFS };
    }
  }
  // One-way v1 → v2 migration: only the device-level fields come forward;
  // the retired kind switches are dropped (Host config owns them now).
  const rawV1 = store?.getItem(PREFS_KEY_V1);
  if (rawV1) {
    try {
      const parsed = JSON.parse(rawV1) as Partial<Record<string, unknown>>;
      const migrated: DeviceNotificationPrefs = {
        desktop: typeof parsed.desktop === 'boolean'
          ? parsed.desktop
          : DEFAULT_DEVICE_NOTIFICATION_PREFS.desktop,
        sound: typeof parsed.sound === 'boolean'
          ? parsed.sound
          : DEFAULT_DEVICE_NOTIFICATION_PREFS.sound,
      };
      saveDeviceNotificationPrefs(migrated);
      return migrated;
    } catch {
      return { ...DEFAULT_DEVICE_NOTIFICATION_PREFS };
    }
  }
  return { ...DEFAULT_DEVICE_NOTIFICATION_PREFS };
}

export function saveDeviceNotificationPrefs(prefs: DeviceNotificationPrefs): DeviceNotificationPrefs {
  storage()?.setItem(PREFS_KEY_V2, JSON.stringify(prefs));
  return prefs;
}

export function nativeNotificationPreferencesForMigration(): DeviceNotificationPrefs {
  const preferences = loadDeviceNotificationPrefs();
  return {
    ...preferences,
    // Carry forward only consent already granted through the renderer. A
    // fresh signed install still requires an explicit user gesture.
    desktop: preferences.desktop && browserNotificationPermission() === 'granted',
  };
}

export async function requestDesktopNotificationPermission(): Promise<BrowserNotificationPermission> {
  if (!('Notification' in globalThis)) return 'unsupported';
  if (Notification.permission === 'granted' || Notification.permission === 'denied') {
    return Notification.permission;
  }
  return Notification.requestPermission();
}

const defaultBurstCoalescer = new AttentionBurstCoalescer();

/** Clear module-level burst coalescing state (intended for tests). */
export function resetAttentionBurstState(): void {
  defaultBurstCoalescer.clear();
}

/**
 * Renderer fallback delivery (Browser / GianDev): presents the Host's
 * `attention` message as-is — the title/body/privacy level and the stable
 * dedupe id are exactly what the native path delivers. Suppression: a focused
 * window already showing the notification's subject — its session, or (R-UI4)
 * its conversation / open thread — stays quiet.
 */
export function maybeNotifyForAttention(
  message: AttentionMessage,
  options: {
    /** What is on screen (`visibleNotificationSurfaces`). */
    visible: readonly VisibleNotificationSurface[];
    onClick?: () => void;
    /** Semantic-event rendering (0.6.7): the client localizes the event and
     *  uses the safe conversation name; legacy title/body pass through
     *  unchanged when `event` is absent. */
    localizeEvent?: (event: NonNullable<AttentionMessage['event']>) => string;
    untitledLabel?: string;
    /** Clock used for burst coalescing. Defaults to `Date.now`. */
    now?: () => number;
    /** Optional coalescer instance override for deterministic tests. */
    burstCoalescer?: AttentionBurstCoalescer;
  },
): boolean {
  // Signed desktop builds receive global, privacy-bounded `attention`
  // messages in Electron main. Keeping the renderer path active as well
  // would double-notify. Browser/GianDev surfaces retain this fallback.
  if (desktopBridge()?.notifications?.native) return false;
  const prefs = loadDeviceNotificationPrefs();
  if (!prefs.desktop || browserNotificationPermission() !== 'granted') return false;
  if (
    document.hasFocus()
    && document.visibilityState === 'visible'
    && surfaceShowsAttention(options.visible, message)
  ) {
    return false;
  }

  const title = message.event !== undefined
    ? message.session_name || options.untitledLabel || message.title
    : message.title;
  const baseBody = message.event !== undefined && options.localizeEvent
    ? options.localizeEvent(message.event)
    : message.body;

  const coalescer = options.burstCoalescer ?? defaultBurstCoalescer;
  const now = (options.now ?? Date.now)();
  const burstKey = attentionBurstKey(message);
  const burst = burstKey ? coalescer.evaluate(burstKey, message.id, now) : null;
  const tag = burst ? burst.notificationId : message.id;
  const body = burst?.coalesced ? formatAttentionBurstBody(burst.count) : baseBody;
  const silent = burst?.coalesced ? true : !prefs.sound;

  try {
    const notification = new Notification(title, {
      body,
      // The Host id is stable across replay, so the OS itself de-duplicates
      // a re-broadcast of the same display event. Coalesced burst updates
      // reuse the first message's tag so the notification updates in place.
      tag,
      silent,
    });
    if (burstKey && burst) coalescer.record(burstKey, burst, now);
    notification.onclick = () => {
      if (burstKey && burst) coalescer.clearIfMatches(burstKey, burst.notificationId, burst.count);
      try {
        window.focus();
      } catch {
        // Browser focus can be denied; the notification itself still worked.
      }
      options.onClick?.();
      notification.close();
    };
    notification.onclose = () => {
      if (burstKey && burst) coalescer.clearIfMatches(burstKey, burst.notificationId, burst.count);
    };
    notification.onerror = () => {
      if (burstKey && burst) coalescer.clearIfMatches(burstKey, burst.notificationId, burst.count);
    };
    return true;
  } catch {
    return false;
  }
}
