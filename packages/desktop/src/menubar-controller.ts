import { app, BrowserWindow, ipcMain, Menu, nativeImage, nativeTheme, powerMonitor, screen, session, Tray } from 'electron';
import {
  DEFAULT_DARK_SKIN, DEFAULT_LIGHT_SKIN, isAppearanceMode, isAttentionNavigationTarget, isDarkSkinId,
  isLightSkinId, isMenubarAppearance, isMenubarId, isMenubarNavigation,
  isMenubarPreferences, isMenubarSnapshot, isOfficialQuotaSnapshot, isSidebarTranslucency,
  isUsageClearRequest, isUsageSelection, lookupSkin, resolveSkinFrameState,
  type MenubarAppearance, type MenubarChange, type MenubarPreferences, type SkinId,
} from '@gian/shared';
import { FileMenubarPreferences, formatTrayTitle, isMenubarResource, isMenubarSnapshotV2, menubarBounds, MenubarPanelAnchor, menubarTheme, MENUBAR_MAX_HEIGHT, MENUBAR_WIDTH } from './menubar-state.js';

/** How often the Host is asked while the panel is open, and at most when it has news. */
const OPEN_REFRESH_MS = 2_000;
/** While it is closed only the number in the menu bar shows; `refreshSoon` brings most changes. */
const CLOSED_REFRESH_MS = 30_000;
const CHANNELS = ['snapshot', 'snapshot-v2', 'pending', 'quota', 'quota-refresh', 'preferences', 'preferences-set', 'appearance', 'navigate', 'clear', 'hide'];

export class MenubarController {
  private panel: BrowserWindow | null = null;
  private tray: Tray;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private soon: ReturnType<typeof setTimeout> | null = null;
  private refreshing = false;
  private refreshAgain = false;
  private lastRefresh = -Infinity;
  private suspended = false;
  private disposed = false;
  private lifecycleRevision = 0;
  private preferredHeight = 640;
  private panelMaxHeight = 0;
  private panelLimitStyle: string | null = null;
  private lastLocalKey = '';
  private lastPanelMinute = 0;
  private lastTitle = '';
  private preferences: MenubarPreferences;
  private appearance: MenubarAppearance = { skin: DEFAULT_LIGHT_SKIN, glass: false, opacity: 100 };
  private readonly entry: URL;
  private readonly partition: Electron.Session;
  private readonly panelAnchor = new MenubarPanelAnchor();
  private opening: { display: number | null } | null = null;
  private readonly resumed = () => { void this.refreshLocal(); };
  private readonly denyDownload = (event: Electron.Event) => event.preventDefault();
  private readonly displayChanged = () => { if (this.panel?.isVisible()) this.positionPanel(); };

  constructor(private readonly options: {
    webUrl: string; hostUrl: string; preloadPath: string; iconPath: string; preferencesPath: string;
    desktopToken: string | null; tokenHeader: string;
    request: (path: string, body?: unknown) => Promise<unknown>;
    navigate: (target: Extract<import('@gian/shared').AttentionNavigationTarget, { type: 'session' }>) => Promise<void>;
    quit: () => void;
  }) {
    this.entry = new URL('/menubar.html', options.webUrl);
    const store = new FileMenubarPreferences(options.preferencesPath);
    this.preferences = store.load();
    this.partition = session.fromPartition('gian-menubar');
    this.partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    this.partition.setPermissionCheckHandler(() => false);
    this.partition.on('will-download', this.denyDownload);
    this.partition.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !isMenubarResource(details.url, this.entry) });
    });
    this.partition.webRequest.onBeforeSendHeaders((details, callback) => {
      const url = new URL(details.url);
      const trustedHost = url.origin === new URL(options.hostUrl).origin && isMenubarResource(details.url, this.entry);
      if (options.desktopToken && trustedHost) {
        details.requestHeaders[options.tokenHeader] = options.desktopToken;
      }
      if (trustedHost && /^\/api\/proxies\/[^/]+\/logo\/(light|dark)$/u.test(url.pathname)) {
        void session.defaultSession.cookies.get({ url: options.hostUrl, name: 'gian_session' }).then(cookies => {
          const cookie = cookies.find(item => item.name === 'gian_session');
          if (cookie) details.requestHeaders.Cookie = `gian_session=${cookie.value}`;
          callback({ requestHeaders: details.requestHeaders });
        }).catch(() => callback({ requestHeaders: details.requestHeaders }));
        return;
      }
      callback({ requestHeaders: details.requestHeaders });
    });
    this.partition.webRequest.onHeadersReceived((details, callback) => {
      const headers = { ...details.responseHeaders };
      if (new URL(details.url).pathname === this.entry.pathname) {
        headers['Content-Security-Policy'] = [`default-src 'none'; script-src 'self'${app.isPackaged ? '' : " 'unsafe-inline'"}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`];
      }
      callback({ responseHeaders: headers });
    });
    // Dedicated 20pt Dragon-G PNGs, not the full-color App ICNS. macOS tints
    // the template for the actual menu-bar background, including dark mode.
    const icon = nativeImage.createFromPath(options.iconPath);
    if (icon.isEmpty()) throw new Error('Gian menu bar template icon is missing');
    icon.setTemplateImage(true);
    this.tray = new Tray(icon);
    this.tray.setToolTip('Gian');
    // macOS can blur the panel between the tray press and the click on release.
    let pressedDisplay: number | undefined;
    if (process.platform === 'darwin') {
      this.tray.setIgnoreDoubleClickEvents(true);
      this.tray.on('mouse-down', () => { pressedDisplay = this.visiblePanelDisplay(); });
    }
    this.tray.on('click', (_event, bounds) => {
      void this.toggle(bounds, pressedDisplay);
      pressedDisplay = undefined;
    });
    this.tray.on('right-click', () => this.tray.popUpContextMenu(Menu.buildFromTemplate([
      { label: 'Show Today Tokens', type: 'checkbox', checked: this.preferences.showTokens,
        click: item => { this.preferences.showTokens = item.checked; store.save(this.preferences); void this.refreshLocal(); } },
      { type: 'separator' }, { label: 'Quit Gian', click: options.quit },
    ])));
    for (const name of CHANNELS) ipcMain.handle(`menubar:${name}`, async (event, value: unknown) => {
      if (!this.panel || this.panel.isDestroyed() || event.sender !== this.panel.webContents
        || event.senderFrame !== this.panel.webContents.mainFrame
        || event.senderFrame.url !== this.entry.href || this.suspended) throw new Error('Menubar request rejected');
      switch (name) {
        case 'snapshot-v2':
          if (!isUsageSelection(value)) throw new Error('Invalid selection');
          return this.checked(`/api/menubar/snapshot?version=2&mode=${value.mode}&period=${value.period}`, isMenubarSnapshotV2);
        case 'snapshot':
          if (!isUsageSelection(value)) throw new Error('Invalid selection');
          return this.checked(`/api/menubar/snapshot?mode=${value.mode}&period=${value.period}`, isMenubarSnapshot);
        case 'pending': return { pendingTotal: 0, pending: [] };
        case 'quota': return this.checked('/api/agents/official-quota', isOfficialQuotaSnapshot);
        case 'quota-refresh':
          if (!isMenubarId(value)) throw new Error('Invalid Agent');
          try { return await this.checked(`/api/agents/${encodeURIComponent(value)}/official-quota/refresh`, isOfficialQuotaSnapshot, {}); }
          finally { this.changed({ type: 'quota' }); }
        case 'preferences': return structuredClone(this.preferences);
        case 'preferences-set':
          if (!isMenubarPreferences(value)) throw new Error('Invalid preferences');
          store.save(value);
          this.preferences = structuredClone(value);
          void this.refreshLocal();
          return structuredClone(value);
        case 'appearance': return { ...this.appearance };
        case 'navigate': {
          if (!isMenubarNavigation(value)) throw new Error('Invalid navigation');
          const result = await options.request('/api/menubar/navigate', value) as { valid?: unknown; target?: unknown };
          if (result.valid !== true || !isAttentionNavigationTarget(result.target) || result.target.type !== 'session'
            || result.target.session_id !== value.sessionId) { this.changed({ type: 'local' }); return false; }
          await options.navigate(result.target);
          this.panel.hide();
          return true;
        }
        case 'clear': {
          // The panel has asked. The Host refuses a generation that is not the present one.
          if (!isUsageClearRequest(value)) throw new Error('Invalid clear request');
          const response = await options.request('/api/usage/clear', value);
          if (!response || typeof response !== 'object' || Array.isArray(response)
            || Object.keys(response).length !== 1 || !('generation' in response)
            || typeof response.generation !== 'number' || !Number.isSafeInteger(response.generation) || response.generation < 1) {
            throw new Error('Invalid clear response');
          }
          void this.refreshLocal();
          return { generation: response.generation };
        }
        case 'hide': this.panel.hide(); return;
      }
    });
    powerMonitor.on('resume', this.resumed);
    nativeTheme.on('updated', this.resumed);
    screen.on('display-metrics-changed', this.displayChanged);
    this.resume();
  }

  pause(): void {
    this.lifecycleRevision++;
    this.suspended = true;
    if (this.opening) this.opening.display = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.panel?.hide();
  }

  resume(): void {
    if (this.disposed) return;
    this.suspended = false;
    this.schedule();
    void this.refreshLocal();
  }

  /** The Host had news: the number in the menu bar may be another one. */
  refreshSoon(): void {
    if (this.soon) return;
    const wait = Math.max(0, this.lastRefresh + OPEN_REFRESH_MS - Date.now());
    this.soon = setTimeout(() => { this.soon = null; void this.refreshLocal(); }, wait);
    this.soon.unref();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.schedule(); if (!this.refreshing) void this.refreshLocal(); }, this.panel?.isVisible() ? OPEN_REFRESH_MS : CLOSED_REFRESH_MS);
    this.timer.unref();
  }

  dispose(): void {
    this.pause();
    this.disposed = true;
    powerMonitor.removeListener('resume', this.resumed);
    nativeTheme.removeListener('updated', this.resumed);
    screen.removeListener('display-metrics-changed', this.displayChanged);
    for (const name of CHANNELS) ipcMain.removeHandler(`menubar:${name}`);
    this.panel?.destroy();
    this.partition.removeListener('will-download', this.denyDownload);
    this.tray.destroy();
  }

  private changed(change: MenubarChange): void {
    if (this.panel && !this.panel.isDestroyed()) this.panel.webContents.send('menubar:changed', change);
  }

  private async checked<T>(path: string, guard: (value: unknown) => value is T, body?: unknown): Promise<T> {
    const value = await this.options.request(path, body);
    if (!guard(value)) throw new Error('Invalid menubar response');
    return value;
  }

  private visiblePanelDisplay(): number | undefined {
    const panel = this.panel;
    if (!panel || panel.isDestroyed() || !panel.isVisible()) return undefined;
    if (process.platform === 'darwin' && !panel.isFocused()) return undefined;
    return screen.getDisplayMatching(panel.getBounds()).id;
  }

  private async toggle(clickedBounds: Electron.Rectangle, pressedDisplay?: number): Promise<void> {
    if (this.suspended || this.disposed) return;
    const display = screen.getDisplayMatching(clickedBounds).id;
    if (this.opening) {
      // A second click can cancel or retarget the initial load.
      this.opening.display = this.opening.display === display ? null : display;
      this.panelAnchor.capture(clickedBounds);
      return;
    }
    if ((pressedDisplay ?? this.visiblePanelDisplay()) === display) {
      this.panel?.hide();
      return;
    }
    this.panelAnchor.capture(clickedBounds);
    if (!this.panel || this.panel.isDestroyed()) {
      const initialVibrancy = this.appearance.glass ? lookupSkin(this.appearance.skin)?.vibrancy ?? null : null;
      const panel = new BrowserWindow({ width: MENUBAR_WIDTH, height: MENUBAR_MAX_HEIGHT, show: false, frame: false, resizable: false,
        minimizable: false, maximizable: false, skipTaskbar: true, fullscreenable: false, transparent: true,
        ...(process.platform === 'darwin' ? { type: 'panel', hiddenInMissionControl: true, hasShadow: true } : {}),
        ...(process.platform === 'darwin' && initialVibrancy ? { vibrancy: initialVibrancy } : {}),
        webPreferences: { preload: this.options.preloadPath, session: this.partition, contextIsolation: true,
          sandbox: true, nodeIntegration: false, webSecurity: true, enablePreferredSizeMode: true, devTools: !app.isPackaged } });
      this.panel = panel;
      panel.excludedFromShownWindowsMenu = true;
      this.panelMaxHeight = 0;
      this.panelLimitStyle = null;
      panel.webContents.on('dom-ready', () => { this.panelMaxHeight = 0; this.positionPanel(); });
      panel.on('closed', () => {
        if (this.panel === panel) {
          this.panel = null;
          this.opening = null;
        }
      });
      panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      panel.setAlwaysOnTop(true, 'pop-up-menu');
      panel.webContents.on('preferred-size-changed', (_event, size) => {
        if (this.panel !== panel || panel.isDestroyed() || !Number.isFinite(size.height)) return;
        this.preferredHeight = size.height;
        this.positionPanel();
      });
      panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      panel.webContents.on('will-navigate', (event, url) => { if (url !== this.entry.href) event.preventDefault(); });
      panel.webContents.on('will-redirect', event => event.preventDefault());
      panel.webContents.on('will-attach-webview', event => event.preventDefault());
      panel.webContents.on('before-input-event', (event, input) => { if (input.key === 'Escape') { event.preventDefault(); panel.hide(); } });
      panel.on('blur', () => { if (!panel.isDestroyed()) panel.hide(); });
      this.opening = { display };
      try {
        await panel.loadURL(this.entry.href);
        if (this.panel !== panel || this.opening.display === null) return;
      } catch {
        if (!panel.isDestroyed()) panel.destroy();
        return;
      } finally {
        if (this.panel === panel) this.opening = null;
      }
    }
    if (this.disposed || this.suspended || !this.panel) return;
    this.positionPanel();
    // Electron 43 makes an NSPanel key without activating the app. showInactive()
    // would leave Escape and the next blur with the previously focused window.
    this.panel.show();
    if (process.platform !== 'darwin') this.panel.focus();
    this.changed({ type: 'opened' });
    this.schedule();
    void this.refreshLocal();
  }

  private positionPanel(): void {
    if (!this.panel || this.panel.isDestroyed()) return;
    const trayBounds = this.panelAnchor.current(this.tray.getBounds());
    const area = screen.getDisplayMatching(trayBounds).workArea;
    const panel = this.panel;
    const maxHeight = Math.min(MENUBAR_MAX_HEIGHT, area.height);
    if (this.panelMaxHeight !== maxHeight) {
      this.panelMaxHeight = maxHeight;
      void panel.webContents.insertCSS(`:root { --mb-panel-max-height: ${maxHeight}px; }`).then(key => {
        if (panel.isDestroyed()) return;
        if (this.panel !== panel || this.panelMaxHeight !== maxHeight) {
          void panel.webContents.removeInsertedCSS(key).catch(() => {});
          return;
        }
        const previous = this.panelLimitStyle;
        this.panelLimitStyle = key;
        if (previous) void panel.webContents.removeInsertedCSS(previous).catch(() => {});
      }).catch(() => { if (this.panel === panel) this.panelMaxHeight = 0; });
    }
    const bounds = menubarBounds(trayBounds, area, this.preferredHeight);
    const current = this.panel.getBounds();
    if (Object.entries(bounds).some(([key, value]) => current[key as keyof typeof bounds] !== value)) this.panel.setBounds(bounds);
  }

  private async refreshLocal(): Promise<void> {
    if (this.suspended || this.disposed) return;
    // The answer that is on its way may be too old.
    if (this.refreshing) { this.refreshAgain = true; return; }
    this.refreshing = true;
    this.lastRefresh = Date.now();
    const revision = this.lifecycleRevision;
    try {
      const snapshot = await this.checked('/api/menubar/snapshot?mode=calendar&period=day', isMenubarSnapshot);
      if (this.disposed || this.suspended || revision !== this.lifecycleRevision) return;
      const reads = snapshot.today.cacheReadTokens ?? 0;
      const tokens = Math.max(0, snapshot.today.totalTokens - reads);
      const title = formatTrayTitle(tokens, this.preferences);
      if (title !== this.lastTitle) { this.tray.setTitle(title, { fontType: 'monospacedDigit' }); this.lastTitle = title; }
      this.tray.setToolTip(`Gian: ${tokens.toLocaleString('en')} active tokens today, ${reads.toLocaleString('en')} cache reads`);
      const localKey = JSON.stringify([snapshot.today.generation, snapshot.today.revision, snapshot.today.from]);
      const minute = Math.floor(snapshot.asOf / 60_000);
      if (this.panel?.isVisible() && (localKey !== this.lastLocalKey || minute !== this.lastPanelMinute)) {
        this.changed({ type: 'local' });
        this.lastPanelMinute = minute;
      }
      this.lastLocalKey = localKey;
      const settings = await this.options.request('/api/settings') as {
        appearance_mode?: unknown;
        skin_light?: unknown;
        skin_dark?: unknown;
        sidebar_translucency?: unknown;
        frame_opacity?: unknown;
        theme?: unknown;
        custom_theme?: unknown;
        window_gradient?: unknown;
        rail_scrims?: unknown;
      };
      if (this.disposed || this.suspended || revision !== this.lifecycleRevision) return;
      const mode = isAppearanceMode(settings.appearance_mode)
        ? settings.appearance_mode
        : settings.theme === 'dark'
          ? 'dark'
          : settings.theme === 'light' || settings.theme === 'warm'
            ? 'light'
            : 'system';
      const resolvedDark = mode === 'dark' || (mode === 'system' && nativeTheme.shouldUseDarkColors);
      const skin: SkinId = resolvedDark
        ? (isDarkSkinId(settings.skin_dark) ? settings.skin_dark : DEFAULT_DARK_SKIN)
        : (isLightSkinId(settings.skin_light) ? settings.skin_light : DEFAULT_LIGHT_SKIN);
      const storedTrans = isSidebarTranslucency(settings.sidebar_translucency)
        ? settings.sidebar_translucency
        : undefined;
      const storedOpacity = typeof settings.frame_opacity === 'number' && Number.isInteger(settings.frame_opacity)
        ? settings.frame_opacity
        : undefined;
      const frame = resolveSkinFrameState(skin, storedTrans, storedOpacity);
      // A Slack theme or the custom theme paints an opaque frame, as in the app.
      const theme = menubarTheme(settings, resolvedDark ? 'dark' : 'light');
      const glass = process.platform === 'darwin' && frame.glass && !theme;
      const next: MenubarAppearance = { skin, glass, opacity: glass ? frame.opacity : 100, ...(theme ? { theme } : {}) };
      if (isMenubarAppearance(next) && JSON.stringify(next) !== JSON.stringify(this.appearance)) {
        this.appearance = next;
        if (process.platform === 'darwin') this.panel?.setVibrancy(glass ? frame.vibrancy : null);
        this.changed({ type: 'appearance', appearance: { ...next } });
      }
    } catch {
      if (!this.disposed && !this.suspended && revision === this.lifecycleRevision) {
        this.tray.setToolTip('Gian: local Host unavailable');
      }
    } finally {
      this.refreshing = false;
      if (this.refreshAgain) { this.refreshAgain = false; this.refreshSoon(); }
    }
  }
}
