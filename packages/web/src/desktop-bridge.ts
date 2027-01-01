import type {
  AttentionNavigationTarget,
  GianBrowserApi,
  GianResourcePickerApi,
  GianScreenshotApi,
  GianWindowsApi,
  VisibleNotificationSurface,
} from '@gian/shared';

export interface GianDesktopNotificationPreferences {
  /** Device-level only: OS consent and sound. User-level master/kind
   *  switches live in the Host config (`notifications` settings section)
   *  and gate the attention signal before it reaches any device. */
  desktop: boolean;
  sound: boolean;
}

export interface GianDesktopNotificationState {
  supported: boolean;
  preferences: GianDesktopNotificationPreferences;
  lastError: 'delivery_failed' | 'withdraw_failed' | null;
  /** Persistent registry write failure (0.6.7): delivered-notification ids
   *  could not be persisted; exact withdrawal may degrade until it heals. */
  registryError: 'persist_failed' | null;
}

export type GianDesktopNavigationTarget =
  | {
      type: 'session';
      sessionId: string;
      turn: number;
      kind: 'turn-completed' | 'approval' | 'question' | 'error';
      /** Canonical Inbox occurrence behind the notification (0.6.7 attention
       *  contract). Carried through untouched — the ack path compares the
       *  exact object, and main reads precisely this generation itself. */
      inboxRef?: { id: string; generation: number };
      /** Semantic navigation target from the Host attention frame (e.g.
       *  `channel_entry` for R-UI4 exact post/thread jumps, or `session` for
       *  Worker approvals). */
      target?: AttentionNavigationTarget;
    }
  | {
      type: 'schedule';
      scheduleId: string;
      runId: string;
    }
  /** A newly opened schedule confirmation (0.6.7): no turn — the exact
   *  confirmation id + control session + Inbox ref. The ack path compares
   *  the full object; Main reads precisely this generation itself. */
  | {
      type: 'schedule_confirmation';
      confirmationId: string;
      controlSessionId: string;
      sessionName?: string;
      inboxRef: { id: string; generation: number };
    }
  /** A message in the IM: its conversation, its thread and itself (v0.8.7). */
  | { type: 'message'; target: AttentionNavigationTarget; inboxRef: { id: string; generation: number } }
  | { type: 'settings'; section: 'updates' }
  /** The menu bar's commands for the window's tabs. */
  | { type: 'tab'; action: 'new' | 'reopen' | 'close' | 'previous' | 'next' };

export interface GianDesktopUpdateState {
  status: 'disabled' | 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'up-to-date' | 'error';
  trigger: 'manual' | 'automatic' | null;
  update: {
    version: string;
    releaseName: string | null;
    releaseDate: string | null;
  } | null;
  progress: {
    percent: number;
    transferred: number;
    total: number;
    bytesPerSecond: number;
  } | null;
  error: string | null;
}

export interface GianDesktopNavigationApi {
  ready: () => Promise<GianDesktopNavigationTarget | null>;
  acknowledge: (target: GianDesktopNavigationTarget) => Promise<boolean>;
  onTarget: (listener: (target: GianDesktopNavigationTarget) => void) => () => void;
}

export interface GianDesktopNotificationsApi {
  native: boolean;
  getState: () => Promise<GianDesktopNotificationState>;
  updatePreferences: (preferences: GianDesktopNotificationPreferences) => Promise<GianDesktopNotificationState>;
  /** `visibleSurfaces` (R-UI4) reports what is actually on screen
   *  (workbench/on-screen.ts): sessions, conversations and open threads;
   *  `locale` is the UI-selected language (0.6.7). Both are additive — older
   *  main processes ignore unknown fields. */
  setContext: (context: {
    visibleSessionId: string | null;
    visibleSurfaces?: readonly VisibleNotificationSurface[];
    locale?: string;
  }) => Promise<boolean>;
  openSystemSettings: () => Promise<boolean>;
  onStateChanged: (listener: (state: GianDesktopNotificationState) => void) => () => void;
}

export interface GianDesktopUpdaterApi {
  getState: () => Promise<GianDesktopUpdateState>;
  check: () => Promise<{ trigger: 'manual'; state: GianDesktopUpdateState }>;
  install: () => Promise<boolean>;
  onStateChanged: (listener: (state: GianDesktopUpdateState) => void) => () => void;
}

export interface GianDesktopZoomApi {
  get: () => Promise<number | null>;
  set: (percent: number) => Promise<number | null>;
  onChanged: (listener: (percent: number) => void) => () => void;
}

export interface GianDesktopRemoteTransportApi {
  request(input: {
    id: string; origin: string; method: 'GET' | 'POST' | 'DELETE'; path: string;
    headers: Record<string, string>; body?: string;
  }): Promise<{ status: number; headers: Array<[string, string]>; body: string }>;
  cancel(id: string): Promise<boolean>;
  openSocket(origin: string): Promise<string>;
  sendSocket(id: string, data: string): Promise<boolean>;
  closeSocket(id: string): Promise<boolean>;
  onSocketEvent(listener: (event: {
    id: string; type: 'open' | 'message' | 'error' | 'close'; data?: string; reason?: string;
  }) => void): () => void;
}

/** Local files by path in the desktop app (the IM composer never copies
 *  them): Electron's `webUtils.getPathForFile` (Electron 32+ has no
 *  `File.path`; '' for a file with no place on disk, e.g. made in the page). */
export interface GianDesktopFilesApi {
  pathForFile(file: File): string;
  /** What each of these files is on disk, a link what it leads to (v0.8.5).
   *  `none`: neither a file nor a folder, or gone; null: it can't be told. */
  kinds?(files: File[]): Promise<Array<'file' | 'folder' | 'none' | null> | null>;
  /** A native dialog for files and folders, answered with absolute paths
   *  only (nothing read or copied); null when it could not open. */
  pick?(): Promise<{
    paths: Array<{ kind: 'file' | 'folder'; path: string; name: string; mime: string | null }>;
    rejected: string[];
  } | null>;
  /** A native dialog for one program, with or without an ending (v0.8.5);
   *  null when it was cancelled. */
  pickProgram?(options?: { defaultPath?: string; title?: string }): Promise<string | null>;
  /** System Settings > Privacy & Security > Files and Folders. */
  openPrivacySettings?(): Promise<boolean>;
}

export interface GianDesktopComputerUseApi {
  requestPermissions(): Promise<{ supported: boolean }>;
  openPermissionSettings(): Promise<{ supported: boolean }>;
}

export interface GianDesktopBridge {
  appVariant?: 'production' | 'development';
  appVersion?: string;
  platform?: string;
  retryConnection?: () => Promise<boolean>;
  openLogs?: () => Promise<string>;
  /** The Host that the app just started answers. Returns the unsubscribe. */
  onHostReady?: (listener: () => void) => () => void;
  /** Whether the window has the focus, now and at every change (v0.8.7). */
  onWindowFocus?: (listener: (focused: boolean) => void) => () => void;
  /** Opens an http(s) URL in the OS default browser (0.8.3 WS-1). The main
   *  process re-validates the scheme; false when it refused the URL. */
  openExternalUrl?: (url: string) => Promise<boolean>;
  /** macOS Quick Look for a local file. */
  quickLook?: (path: string) => Promise<'shown' | 'denied' | 'unsupported' | 'invalid' | 'missing'>;
  restartApp?: () => Promise<boolean>;
  setDockIcon?: (dataUrl: string) => Promise<boolean>;
  setFrameVibrancy?: (theme: 'light' | 'warm' | 'dark', system: boolean) => Promise<boolean>;
  navigation?: GianDesktopNavigationApi;
  notifications?: GianDesktopNotificationsApi;
  updater?: GianDesktopUpdaterApi;
  browser?: GianBrowserApi;
  screenshot?: GianScreenshotApi;
  resources?: GianResourcePickerApi;
  computerUse?: GianDesktopComputerUseApi;
  files?: GianDesktopFilesApi;
  zoom?: GianDesktopZoomApi;
  remoteTransport?: GianDesktopRemoteTransportApi;
  /** The other windows (v0.8.8, workbench/this-window.ts). */
  windows?: GianWindowsApi;
  /** A light trackpad tap for something that snaps into place (v0.8.4). */
  haptics?: { align(): void };
}

declare global {
  interface Window {
    gianDesktop?: GianDesktopBridge;
  }
}

export function desktopBridge(): GianDesktopBridge | undefined {
  return window.gianDesktop;
}
