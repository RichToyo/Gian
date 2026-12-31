import {
  AttentionBurstCoalescer,
  attentionBurstKey,
  formatAttentionBurstBody,
  type AttentionEvent,
  type AttentionMessage,
  type VisibleNotificationSurface,
} from '@gian/shared';
import { desktopBridge } from './desktop-bridge.js';
import { windowInUse } from './window-focus.js';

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

/** The session on screen, for a desktop main process that matches suppression
 *  by session id only. */
export function visibleSessionOf(surfaces: readonly VisibleNotificationSurface[]): string | null {
  for (const surface of surfaces) if (surface.kind === 'session') return surface.sessionId;
  return null;
}

/**
 * Whether the notification's subject is on screen (R-UI4;
 * workbench/on-screen.ts): its session, or, for a `channel_entry` target, the
 * messages of its conversation for a top-level post and that thread for a
 * reply in one. The desktop app has the same rule for its own notifications.
 */
export function surfaceShowsAttention(
  surfaces: readonly VisibleNotificationSurface[],
  message: Pick<AttentionMessage, 'target'> & { session_id?: string },
): boolean {
  const target = message.target;
  if (target?.type === 'channel_entry') {
    return surfaces.some(surface => surface.kind === 'conversation' && surface.channelId === target.channel_id
      && surface.threadRootId === target.root_id);
  }
  return surfaces.some(surface => surface.kind === 'session'
    && (surface.sessionId === message.session_id || (target?.type === 'side_chat' && surface.sessionId === target.sidechat_id)));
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
    /** What is on screen (workbench/on-screen.ts). */
    visible: readonly VisibleNotificationSurface[];
    onClick?: () => void;
    /** Semantic-event rendering (0.6.7): the client localizes the event and
     *  uses the safe conversation name; legacy title/body pass through
     *  unchanged when `event` is absent. */
    localizeEvent?: (event: AttentionEvent) => string;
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
    windowInUse()
    && surfaceShowsAttention(options.visible, message)
  ) {
    return false;
  }

  // A message has its own words: who wrote it, where, and what.
  const event = message.kind === 'message' ? undefined : message.event;
  const title = message.kind === 'message' || event === undefined ? message.title : message.session_name || options.untitledLabel || message.title;
  const baseBody = event !== undefined && options.localizeEvent ? options.localizeEvent(event) : message.body;

  const coalescer = options.burstCoalescer ?? defaultBurstCoalescer;
  const now = (options.now ?? Date.now)();
  const burstKey = attentionBurstKey(message);
  const burst = burstKey ? coalescer.evaluate(burstKey, message.id, now) : null;
  const tag = burst ? burst.notificationId : message.id;
  const body = burst?.coalesced ? formatAttentionBurstBody(burst.count) : baseBody;
  const shownTitle = burst?.coalesced && message.kind === 'message' ? message.conversation : title;
  const silent = burst?.coalesced ? true : !prefs.sound;

  try {
    const notification = new Notification(shownTitle, {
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
