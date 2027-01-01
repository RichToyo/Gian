const { contextBridge, ipcRenderer, webUtils } = require('electron') as typeof import('electron');
import type {
  GianClockBridge,
  GianBrowserBounds,
  GianBrowserCreateTabInput,
  GianBrowserElementCapture,
  GianBrowserFindOptions,
  GianBrowserFindResult,
  GianBrowserDownloadsSnapshot,
  GianBrowserExtension,
  GianBrowserExtensionsSnapshot,
  GianBrowserPageSnapshotCapture,
  GianBrowserPageScreenshotCapture,
  GianBrowserPreferences,
  GianBrowserPermissionDecision,
  GianBrowserPermissionsSnapshot,
  GianBrowserProjectTarget,
  GianBrowserState,
  GianBrowserTabsSnapshot,
  PickComposerResourcesResult,
  GianScreenshotCapture,
  GianScreenshotErrorCode,
  GianScreenshotPreferences,
  GianScreenshotTarget,
  GianTabDragApi,
  GianWindowInfo,
  GianWindowsApi,
} from '@gian/shared';

const appVariant = process.argv.includes('--gian-desktop-variant=development')
  ? 'development'
  : 'production';
const signedRelease = process.argv.includes('--gian-desktop-signed-release=true');
/** Where a dropped, pasted or picked `File` is on disk; '' when it is nowhere. */
const pathForFile = (file: File): string => {
  try { return webUtils.getPathForFile(file); } catch { return ''; }
};
const versionArgument = process.argv.find(argument =>
  argument.startsWith('--gian-desktop-version='));
const appVersion = versionArgument?.slice('--gian-desktop-version='.length) || undefined;
const dragStep = (step: string, value?: unknown) => ipcRenderer.invoke('desktop:windows:drag', step, value);
const windowId = process.argv.find(argument => argument.startsWith('--gian-window-id='))?.slice('--gian-window-id='.length) ?? '';

// 12 or 24 hours, as the Mac is set. The same in menubar-preload.cts and preload.cts:
// a sandboxed preload can't share a file.
contextBridge.exposeInMainWorld('gianClock', Object.freeze({
  hours: () => ipcRenderer.sendSync('desktop:clock'),
  onChanged: listener => {
    const handler = (_event: Electron.IpcRendererEvent, hours: Parameters<typeof listener>[0]) => listener(hours);
    ipcRenderer.on('desktop:clock-changed', handler);
    return () => ipcRenderer.removeListener('desktop:clock-changed', handler);
  },
} satisfies GianClockBridge));

contextBridge.exposeInMainWorld(
  'gianDesktop',
  Object.freeze({
    appVariant,
    appVersion,
    platform: process.platform,
    onHostReady: (listener: () => void) => {
      const handler = () => listener();
      ipcRenderer.on('desktop:host-ready', handler);
      return () => ipcRenderer.removeListener('desktop:host-ready', handler);
    },
    onWindowFocus: (listener: (focused: boolean) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, focused: unknown) => listener(focused === true);
      ipcRenderer.on('desktop:window-focus', handler);
      return () => ipcRenderer.removeListener('desktop:window-focus', handler);
    },
    // The other windows (v0.8.8): what their pages ask of this one, and this one of them.
    windows: Object.freeze({
      id: windowId,
      small: process.argv.includes('--gian-window-small'),
      ask: (to, what, args, how) => ipcRenderer.invoke('desktop:windows:ask', to, what, args, how),
      listen: asked => {
        ipcRenderer.on('desktop:windows:asked', (_event, id: number, what: string, args: unknown[]) => { asked(id, what, args); });
        return ipcRenderer.invoke('desktop:windows:listen') as ReturnType<GianWindowsApi['listen']>;
      },
      answer: (id, value) => { ipcRenderer.send('desktop:windows:answer', id, value); },
      onChanged: listener => {
        const handler = (_event: Electron.IpcRendererEvent, windows: GianWindowInfo[]) => listener(windows);
        ipcRenderer.on('desktop:windows:changed', handler);
        return () => ipcRenderer.removeListener('desktop:windows:changed', handler);
      },
      report: (tabs, name, terminals) => { ipcRenderer.send('desktop:windows:report', tabs, name, terminals); },
      close: (busy = false) => { ipcRenderer.send('desktop:windows:close', busy); },
      drag: Object.freeze({
        start: held => dragStep('start', held),
        picture: part => dragStep('picture', part),
        sign: () => { void dragStep('sign'); },
        back: () => { void dragStep('back'); },
        drop: () => dragStep('drop'),
        end: moved => { void dragStep('end', moved); },
        places: report => { void dragStep('places', report); },
      } satisfies GianTabDragApi),
    } satisfies GianWindowsApi),
    retryConnection: () => ipcRenderer.invoke('desktop:retry-connection'),
    // The local starting page listens while the Host is not listening yet.
    startup: Object.freeze({
      onStatus: (listener: (status: unknown) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, status: unknown) => listener(status);
        ipcRenderer.on('desktop:startup-status', handler);
        return () => ipcRenderer.removeListener('desktop:startup-status', handler);
      },
    }),
    openLogs: () => ipcRenderer.invoke('desktop:open-logs'),
    /** Option-click on a web link: the OS default browser (http/https only;
     *  the main process re-validates the URL). */
    openExternalUrl: (url: string) =>
      ipcRenderer.invoke('desktop:open-external-url', url) as Promise<boolean>,
    /** macOS Quick Look for a local file the app cannot show itself. */
    quickLook: (path: string) => ipcRenderer.invoke('desktop:quick-look', path),
    restartApp: () => ipcRenderer.invoke('desktop:restart-app'),
    setDockIcon: (dataUrl: string) => ipcRenderer.invoke('desktop:set-dock-icon', dataUrl),
    setFrameVibrancy: (theme: string, system: boolean) => ipcRenderer.invoke('desktop:set-frame-vibrancy', theme, system),
    resources: Object.freeze({
      pick: () => ipcRenderer.invoke('desktop:resources:pick') as Promise<PickComposerResourcesResult | null>,
    }),
    computerUse: Object.freeze({
      requestPermissions: () => ipcRenderer.invoke('desktop:computer-use:request-permissions'),
      openPermissionSettings: () => ipcRenderer.invoke('desktop:computer-use:open-permission-settings'),
    }),
    // Local files by path (the IM composer never copies them): a dropped or
    // picked File's absolute path ('' when it has none), and a native dialog
    // for files and folders that answers with paths only.
    files: Object.freeze({
      pathForFile,
      /** Whether each is a file or a folder: the main process looks, by the path only this side knows. */
      kinds: (files: File[]) => ipcRenderer.invoke('desktop:files:kinds', files.map(pathForFile)) as Promise<Array<'file' | 'folder' | 'none' | null> | null>,
      pick: () => ipcRenderer.invoke('desktop:files:pick') as Promise<{
        paths: Array<{ kind: 'file' | 'folder'; path: string; name: string; mime: string | null }>;
        rejected: string[];
      } | null>,
      pickProgram: (options?: { defaultPath?: string; title?: string }) =>
        ipcRenderer.invoke('desktop:files:pick-program', options) as Promise<string | null>,
      openPrivacySettings: () => ipcRenderer.invoke('desktop:files:open-privacy-settings') as Promise<boolean>,
    }),
    screenshot: Object.freeze({
      setTarget: (target: GianScreenshotTarget | null) =>
        ipcRenderer.invoke('desktop:screenshot:set-target', target),
      start: (target?: Extract<GianScreenshotTarget, { kind: 'im' }>) =>
        ipcRenderer.invoke('desktop:screenshot:start', target),
      onImCancelled: (listener: () => void) => {
        const handler = () => listener();
        ipcRenderer.on('desktop:screenshot:im-cancelled', handler);
        return () => ipcRenderer.removeListener('desktop:screenshot:im-cancelled', handler);
      },
      getState: () => ipcRenderer.invoke('desktop:screenshot:get-state'),
      getPreferences: () => ipcRenderer.invoke('desktop:screenshot:get-preferences'),
      setPreferences: (preferences: GianScreenshotPreferences) =>
        ipcRenderer.invoke('desktop:screenshot:set-preferences', preferences),
      onCaptured: (listener: (capture: GianScreenshotCapture) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, capture: GianScreenshotCapture) =>
          listener(capture);
        ipcRenderer.on('desktop:screenshot:captured', handler);
        return () => ipcRenderer.removeListener('desktop:screenshot:captured', handler);
      },
      onError: (listener: (error: GianScreenshotErrorCode) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, error: GianScreenshotErrorCode) =>
          listener(error);
        ipcRenderer.on('desktop:screenshot:error', handler);
        return () => ipcRenderer.removeListener('desktop:screenshot:error', handler);
      },
    }),
    navigation: Object.freeze({
      ready: () => ipcRenderer.invoke('desktop:navigation:ready'),
      acknowledge: (target: unknown) => ipcRenderer.invoke('desktop:navigation:ack', target),
      onTarget: (listener: (target: unknown) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, target: unknown) => listener(target);
        ipcRenderer.on('desktop:navigation', handler);
        return () => ipcRenderer.removeListener('desktop:navigation', handler);
      },
    }),
    notifications: Object.freeze({
      native: appVariant === 'production' && signedRelease,
      getState: () => ipcRenderer.invoke('desktop:notifications:get-state'),
      updatePreferences: (preferences: unknown) =>
        ipcRenderer.invoke('desktop:notifications:update-preferences', preferences),
      setContext: (context: unknown) =>
        ipcRenderer.invoke('desktop:notifications:set-context', context),
      openSystemSettings: () => ipcRenderer.invoke('desktop:notifications:open-settings'),
      onStateChanged: (listener: (state: unknown) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, state: unknown) => listener(state);
        ipcRenderer.on('desktop:notifications-state', handler);
        return () => ipcRenderer.removeListener('desktop:notifications-state', handler);
      },
    }),
    updater: Object.freeze({
      getState: () => ipcRenderer.invoke('desktop:updater:get-state'),
      check: () => ipcRenderer.invoke('desktop:updater:check'),
      install: () => ipcRenderer.invoke('desktop:updater:install'),
      onStateChanged: (listener: (state: unknown) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, state: unknown) => listener(state);
        ipcRenderer.on('desktop:updater-state', handler);
        return () => ipcRenderer.removeListener('desktop:updater-state', handler);
      },
    }),
    browser: Object.freeze({
      /** Whether this window has the Browser. Another one has it if not. */
      here: () => ipcRenderer.sendSync('desktop:browser:here') === true,
      onHere: (listener: (here: boolean) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, here: unknown) => listener(here === true);
        ipcRenderer.on('desktop:browser:here', handler);
        return () => ipcRenderer.removeListener('desktop:browser:here', handler);
      },
      /** The Browser comes to this window. */
      bring: () => ipcRenderer.invoke('desktop:browser:bring'),
      /** The page that lies over this window's note may go. */
      left: () => ipcRenderer.send('desktop:browser:left'),
      getFind: (tabId: string) => ipcRenderer.invoke('desktop:browser:get-find', tabId),
      createTab: (input?: GianBrowserCreateTabInput) =>
        ipcRenderer.invoke('desktop:browser:create-tab', input),
      listTabs: () => ipcRenderer.invoke('desktop:browser:list-tabs'),
      listDownloads: () => ipcRenderer.invoke('desktop:browser:list-downloads'),
      cancelDownload: (downloadId: string) =>
        ipcRenderer.invoke('desktop:browser:cancel-download', downloadId),
      revealDownload: (downloadId: string) =>
        ipcRenderer.invoke('desktop:browser:reveal-download', downloadId),
      listPermissionRequests: () =>
        ipcRenderer.invoke('desktop:browser:list-permission-requests'),
      respondPermission: (requestId: string, decision: GianBrowserPermissionDecision) =>
        ipcRenderer.invoke('desktop:browser:respond-permission', requestId, decision),
      listExtensions: () => ipcRenderer.invoke('desktop:browser:list-extensions'),
      installExtension: (): Promise<GianBrowserExtension | null> =>
        ipcRenderer.invoke('desktop:browser:install-extension'),
      setExtensionEnabled: (extensionKey: string, enabled: boolean) =>
        ipcRenderer.invoke('desktop:browser:set-extension-enabled', extensionKey, enabled),
      removeExtension: (extensionKey: string) =>
        ipcRenderer.invoke('desktop:browser:remove-extension', extensionKey),
      configure: (preferences: GianBrowserPreferences) =>
        ipcRenderer.invoke('desktop:browser:configure', preferences),
      getState: (tabId: string) => ipcRenderer.invoke('desktop:browser:get-state', tabId),
      navigate: (tabId: string, url: string) => ipcRenderer.invoke('desktop:browser:navigate', tabId, url),
      openProject: (tabId: string, target: GianBrowserProjectTarget) =>
        ipcRenderer.invoke('desktop:browser:open-project', tabId, target),
      goBack: (tabId: string) => ipcRenderer.invoke('desktop:browser:back', tabId),
      goForward: (tabId: string) => ipcRenderer.invoke('desktop:browser:forward', tabId),
      reload: (tabId: string) => ipcRenderer.invoke('desktop:browser:reload', tabId),
      recover: (tabId: string) => ipcRenderer.invoke('desktop:browser:recover', tabId),
      stop: (tabId: string) => ipcRenderer.invoke('desktop:browser:stop', tabId),
      findInPage: (tabId: string, text: string, options?: GianBrowserFindOptions) =>
        ipcRenderer.send('desktop:browser:find', tabId, text, options),
      stopFindInPage: (tabId: string) => ipcRenderer.invoke('desktop:browser:stop-find', tabId),
      openDevTools: (tabId: string) => ipcRenderer.invoke('desktop:browser:open-devtools', tabId),
      setLayout: (tabId: string, bounds: GianBrowserBounds, visible: boolean) =>
        ipcRenderer.invoke('desktop:browser:set-layout', tabId, bounds, visible),
      captureFrame: (tabId: string) =>
        ipcRenderer.invoke('desktop:browser:capture-frame', tabId) as Promise<string | null>,
      capturePageSnapshot: (tabId: string) =>
        ipcRenderer.invoke('desktop:browser:capture-page-snapshot', tabId) as Promise<GianBrowserPageSnapshotCapture | null>,
      capturePageScreenshot: (tabId: string) =>
        ipcRenderer.invoke('desktop:browser:capture-page-screenshot', tabId) as Promise<GianBrowserPageScreenshotCapture | null>,
      setBackground: (tabId: string, cssColor: string) =>
        ipcRenderer.invoke('desktop:browser:set-background', tabId, cssColor),
      setZoom: (tabId: string, factor: number) =>
        ipcRenderer.invoke('desktop:browser:set-zoom', tabId, factor),
      openExternal: (tabId: string) => ipcRenderer.invoke('desktop:browser:open-external', tabId),
      closeTab: (tabId: string) => ipcRenderer.invoke('desktop:browser:close-tab', tabId),
      clearData: () => ipcRenderer.invoke('desktop:browser:clear-data'),
      setInspectMode: (tabId: string, enabled: boolean) =>
        ipcRenderer.invoke('desktop:browser:set-inspect-mode', tabId, enabled),
      subscribeTabs: (listener: (snapshot: GianBrowserTabsSnapshot) => void) => {
        const wrapped = (_event: Electron.IpcRendererEvent, snapshot: GianBrowserTabsSnapshot) =>
          listener(snapshot);
        ipcRenderer.on('desktop:browser:tabs', wrapped);
        return () => ipcRenderer.removeListener('desktop:browser:tabs', wrapped);
      },
      subscribePresentationRequested: (listener: (tabId: string) => void) => {
        const wrapped = (_event: Electron.IpcRendererEvent, tabId: string) => listener(tabId);
        ipcRenderer.on('desktop:browser:presentation-requested', wrapped);
        return () => ipcRenderer.removeListener('desktop:browser:presentation-requested', wrapped);
      },
      subscribe: (listener: (tabId: string, state: GianBrowserState) => void) => {
        const wrapped = (_event: Electron.IpcRendererEvent, tabId: string, state: GianBrowserState) =>
          listener(tabId, state);
        ipcRenderer.on('desktop:browser:state', wrapped);
        return () => ipcRenderer.removeListener('desktop:browser:state', wrapped);
      },
      subscribeFind: (listener: (tabId: string, result: GianBrowserFindResult) => void) => {
        const wrapped = (
          _event: Electron.IpcRendererEvent,
          tabId: string,
          result: GianBrowserFindResult,
        ) => listener(tabId, result);
        ipcRenderer.on('desktop:browser:find-result', wrapped);
        return () => ipcRenderer.removeListener('desktop:browser:find-result', wrapped);
      },
      subscribeFindRequested: (listener: (tabId: string) => void) => {
        const wrapped = (_event: Electron.IpcRendererEvent, tabId: string) => listener(tabId);
        ipcRenderer.on('desktop:browser:find-requested', wrapped);
        return () => ipcRenderer.removeListener('desktop:browser:find-requested', wrapped);
      },
      subscribeAddressRequested: (listener: (tabId: string) => void) => {
        const wrapped = (_event: Electron.IpcRendererEvent, tabId: string) => listener(tabId);
        ipcRenderer.on('desktop:browser:address-requested', wrapped);
        return () => ipcRenderer.removeListener('desktop:browser:address-requested', wrapped);
      },
      subscribeTabCycleRequested: (listener: (tabId: string, direction: -1 | 1) => void) => {
        const wrapped = (_event: Electron.IpcRendererEvent, tabId: string, direction: -1 | 1) =>
          listener(tabId, direction === -1 ? -1 : 1);
        ipcRenderer.on('desktop:browser:tab-cycle-requested', wrapped);
        return () => ipcRenderer.removeListener('desktop:browser:tab-cycle-requested', wrapped);
      },
      subscribeDownloads: (listener: (snapshot: GianBrowserDownloadsSnapshot) => void) => {
        const wrapped = (
          _event: Electron.IpcRendererEvent,
          snapshot: GianBrowserDownloadsSnapshot,
        ) => listener(snapshot);
        ipcRenderer.on('desktop:browser:downloads', wrapped);
        return () => ipcRenderer.removeListener('desktop:browser:downloads', wrapped);
      },
      subscribePermissions: (listener: (snapshot: GianBrowserPermissionsSnapshot) => void) => {
        const wrapped = (
          _event: Electron.IpcRendererEvent,
          snapshot: GianBrowserPermissionsSnapshot,
        ) => listener(snapshot);
        ipcRenderer.on('desktop:browser:permissions', wrapped);
        return () => ipcRenderer.removeListener('desktop:browser:permissions', wrapped);
      },
      subscribeExtensions: (listener: (snapshot: GianBrowserExtensionsSnapshot) => void) => {
        const wrapped = (
          _event: Electron.IpcRendererEvent,
          snapshot: GianBrowserExtensionsSnapshot,
        ) => listener(snapshot);
        ipcRenderer.on('desktop:browser:extensions', wrapped);
        return () => ipcRenderer.removeListener('desktop:browser:extensions', wrapped);
      },
      subscribeElement: (listener: (tabId: string, capture: GianBrowserElementCapture) => void) => {
        const wrapped = (
          _event: Electron.IpcRendererEvent,
          tabId: string,
          capture: GianBrowserElementCapture,
        ) => listener(tabId, capture);
        ipcRenderer.on('desktop:browser:element', wrapped);
        return () => ipcRenderer.removeListener('desktop:browser:element', wrapped);
      },
    }),
    zoom: Object.freeze({
      get: () => ipcRenderer.invoke('desktop:zoom:get'),
      set: (percent: number) => ipcRenderer.invoke('desktop:zoom:set', percent),
      onChanged: (listener: (percent: number) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, percent: number) => listener(percent);
        ipcRenderer.on('desktop:zoom-changed', handler);
        return () => ipcRenderer.removeListener('desktop:zoom-changed', handler);
      },
    }),
    haptics: Object.freeze({ align: () => ipcRenderer.send('desktop:haptics:align') }),
    remoteTransport: Object.freeze({
      request: (input: unknown) => ipcRenderer.invoke('desktop:remote-transport:request', input),
      cancel: (id: string) => ipcRenderer.invoke('desktop:remote-transport:cancel', id) as Promise<boolean>,
      openSocket: (origin: string) => ipcRenderer.invoke('desktop:remote-transport:open-socket', origin) as Promise<string>,
      sendSocket: (id: string, data: string) => ipcRenderer.invoke('desktop:remote-transport:send-socket', id, data) as Promise<boolean>,
      closeSocket: (id: string) => ipcRenderer.invoke('desktop:remote-transport:close-socket', id) as Promise<boolean>,
      onSocketEvent: (listener: (event: unknown) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, value: unknown) => listener(value);
        ipcRenderer.on('desktop:remote-transport:socket', handler);
        return () => ipcRenderer.removeListener('desktop:remote-transport:socket', handler);
      },
    }),
  }),
);
