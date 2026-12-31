import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  Notification,
  nativeImage,
  nativeTheme,
  net,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  type BrowserWindowConstructorOptions,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron';
import type {
  GianBrowserBounds,
  GianBrowserProjectTarget,
  GianBrowserState,
  GianScreenshotCapture,
  GianScreenshotErrorCode,
  GianScreenshotTarget,
} from '@gian/shared';
import {
  OFFICIAL_APP_REPOSITORY,
  officialCatalogSourcePolicy,
} from '@gian/shared';
import electronUpdater from 'electron-updater';
import type { ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createOpenExternalLinkHandler,
  desktopRequestBoundaryUrls,
  isIsolatedMultiInstanceMode,
  isSafeExternalUrl,
  isTrustedDesktopUrl,
  resolveDesktopApplicationIdentity,
  resolveDesktopDisplayName,
  resolveDesktopTargets,
  resolveDesktopWindowChrome,
} from './config.js';
import { ensureHostAvailable, isHostHealthy, whenHostHealthy } from './host-service.js';
import { bundledRuntimeCount, HostStartupProgress } from './host-startup-progress.js';
import {
  isWindowUsable,
  loadLocalFileSafely,
  loadSurfaceUrlSafely,
  showWindowIfAlive,
} from './window-lifecycle.js';
import {
  FileGitHubCredentialStore,
  GitHubAuthService,
  isApprovedAssetUrl,
  resolveGitHubOAuthClientId,
} from './github-auth.js';
import {
  GITHUB_RELEASE_BROKER_SOCKET_ENV,
  GitHubReleaseMetadataBroker,
  resolveGitHubReleaseBrokerSocketPath,
} from './github-request-broker.js';
import {
  REMOTE_IDENTITY_BROKER_SOCKET_ENV,
  RemoteIdentityBroker,
  resolveRemoteIdentityBrokerSocketPath,
} from './remote-identity-broker.js';
import { FileRemoteIdentityStore } from './remote-identity-store.js';
import { TranslationKeyStore } from './translation-key-store.js';
import { fileOnlySecretCodec, migrateKeychainSecretFiles, type SecretCodec } from './secret-codec.js';
import {
  DesktopRemoteTransport,
  type RemoteNativeRequest,
} from './remote-transport.js';
import {
  DESKTOP_TOKEN_HEADER,
  resolveManagedHostPaths,
  resolveUnpackedAppPath,
  shouldProvisionPackagedDevRuntimes,
  startManagedHost,
} from './managed-host.js';
import { ManagedHostRestarter } from './managed-host-restart.js';
import {
  ManagedHostDrainCoordinator,
  ManagedHostQuitGate,
  ManagedHostReplacementGate,
  readDrainedMarker,
} from './managed-host-shutdown.js';
import { HeldQuit } from './held-quit.js';
import { PageRecovery } from './page-recovery.js';
import { ManagedHostProcessTree } from './process-tree.js';
import { retireLegacyHostLaunchAgent } from './legacy-host-retirement.js';
import { CLOCK_CHANGED_CHANNEL, CLOCK_CHANNEL, followMacClock } from './clock.js';
import { createAlignmentTap, HAPTICS_ADDON, listenForAlignment } from './haptics.js';
import { centreWindowControls, installDesktopTitlebar } from './titlebar.js';
import { BrowserController, registerBrowserScheme } from './browser-controller.js';
import { BrowserAutomationService } from './browser-automation.js';
import { AgentBrowserDriver } from './agent-browser-driver.js';
import { BrowserCdpEndpoint } from './browser-cdp-endpoint.js';
import {
  BROWSER_USE_BROKER_SOCKET_ENV,
  BrowserUseBroker,
  resolveBrowserUseBrokerSocketPath,
} from './browser-use-broker.js';
import { ComputerUseController, findCuaDriver, runDriver } from './computer-use.js';
import { CuaDriverInstaller } from './computer-use-installer.js';
import {
  openComputerUsePermissionSettings,
  requestComputerUsePermissions,
} from './computer-use-permissions.js';
import {
  COMPUTER_USE_BROKER_SOCKET_ENV,
  ComputerUseBroker,
  resolveComputerUseBrokerSocketPath,
} from './computer-use-broker.js';
import { FileBrowserStateStore } from './browser-state.js';
import { resolveBrowserSmokeDownloadDirectory } from './browser-download.js';
import {
  FileBrowserExtensionStore,
  resolveBrowserSmokeExtensionDirectory,
} from './browser-extension.js';
import {
  AppUpdateController,
  type AppUpdateState,
} from './app-updater.js';
import {
  AttentionClient,
  type AttentionSocket,
} from './attention-client.js';
import { DockBadge } from './dock-badge.js';
import {
  FileDesktopNotificationPreferenceStore,
  NativeNotificationService,
  deliveredInboxRead,
  desktopNavigationTargetsEqual,
  desktopNotificationContextFromIpc,
  desktopNotificationHostId,
  inboxMarkReadHeaders,
  formatNativeAttention,
  type DesktopNotificationState,
  type DesktopNotificationTarget,
  type NativeNotificationDelivery,
} from './native-notifications.js';
import {
  DEFAULT_ZOOM_PERCENT,
  normalizeZoomPercent,
  stepZoomPercent,
} from './zoom.js';
import {
  ScreenshotController,
  screenshotShortcutForPlatform,
  type ScreenPermissionStatus,
} from './screenshot/controller.js';
import { logTiming } from './screenshot/timing.js';
import {
  DEFAULT_SCREENSHOT_PREFERENCES,
  FileScreenshotPreferenceStore,
  sanitizeScreenshotPreferences,
  type ScreenshotPreferences,
} from './screenshot-preferences.js';
import { readPickedComposerResources } from './resource-picker.js';
import { pickProgram, readLocalPaths } from './local-files.js';
import { environmentSettings, productionHostIsOccupied, resolveDevStartupEnvironment } from './dev-environment.js';
import { MenubarController } from './menubar-controller.js';
import { localKinds } from './local-kinds.js';
import { isLocalMenubarOrigin, menubarRequestTimeout } from './menubar-state.js';

const { autoUpdater } = electronUpdater;
const currentDir = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const preloadPath = join(currentDir, 'preload.cjs');
const screenshotPreloadPath = join(currentDir, 'screenshot-preload.cjs');
const screenshotHtmlPath = join(app.getAppPath(), 'renderer', 'screenshot.html');
const screenshotPinPreloadPath = join(currentDir, 'screenshot-pin-preload.cjs');
const screenshotPinHtmlPath = join(app.getAppPath(), 'renderer', 'screenshot-pin.html');
const unavailablePage = join(app.getAppPath(), 'renderer', 'unavailable.html');
const titlebarCss = readFileSync(
  join(app.getAppPath(), 'renderer', 'titlebar.css'),
  'utf8',
);
const desktopPackageMetadata = JSON.parse(
  readFileSync(join(app.getAppPath(), 'package.json'), 'utf8'),
) as { gianReleaseChannel?: unknown };
const signedProductionRelease = app.isPackaged
  && desktopPackageMetadata.gianReleaseChannel === 'stable';
const devArtifact = app.isPackaged && desktopPackageMetadata.gianReleaseChannel === 'dev';

const applicationIdentity = resolveDesktopApplicationIdentity(
  app.isPackaged,
  app.getPath('appData'),
  process.env,
  devArtifact ? 'dev' : undefined,
  process.argv,
);
const applicationName = applicationIdentity.name;
let displayName = resolveDesktopDisplayName(applicationIdentity, process.env);
let environmentSelected = !devArtifact;
let productionDataSelected = false;

registerBrowserScheme();
app.setName(applicationName);
if (applicationIdentity.userDataPath) {
  // Keep the dev shell's Chromium profile and single-instance lock isolated
  // from the installed production app so both can run at the same time.
  app.setPath('userData', applicationIdentity.userDataPath);
}

const targets = resolveDesktopTargets({
  isPackaged: app.isPackaged,
  channel: devArtifact ? 'dev' : undefined,
  platform: process.platform,
});
// Packaged smoke has to follow a real app.relaunch() into a process that is no
// longer attached to Playwright. A harness-scoped stable token lets that test
// query the replacement Host directly. Production keeps a fresh random token;
// the override is accepted only alongside the existing packaged-smoke flag.
const smokeDesktopToken = isIsolatedMultiInstanceMode(process.env)
  ? process.env['GIAN_DESKTOP_SMOKE_TOKEN']?.trim()
  : undefined;
const desktopToken = app.isPackaged
  ? smokeDesktopToken || randomBytes(32).toString('base64url')
  : null;
const desktopInstanceId = app.isPackaged ? randomUUID() : null;

let mainWindow: BrowserWindow | null = null;
let menubarController: MenubarController | null = null;
let browserController: BrowserController | null = null;
let browserAutomationService: BrowserAutomationService | null = null;
let browserCdpEndpoint: BrowserCdpEndpoint | null = null;
let browserUseBroker: BrowserUseBroker | null = null;
let computerUseBroker: ComputerUseBroker | null = null;
let computerUseController: ComputerUseController | null = null;
let screenshotController: ScreenshotController | null = null;
let screenshotPreferencesStore: FileScreenshotPreferenceStore | null = null;
let screenshotPreferences: ScreenshotPreferences = { ...DEFAULT_SCREENSHOT_PREFERENCES };
let managedHost: ChildProcess | null = null;
/** Exit of the Host this Desktop last started, until it starts another. */
let managedHostExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
/** Startup lines of the Host this Desktop last started, for the starting page. */
let hostStartupProgress: HostStartupProgress | null = null;
let legacyHostRetirement: Promise<void> | null = null;
let githubAuthService: GitHubAuthService | null = null;
let githubReleaseBroker: GitHubReleaseMetadataBroker | null = null;
let remoteIdentityBroker: RemoteIdentityBroker | null = null;
let remoteTransport: DesktopRemoteTransport | null = null;
let loadingSurface:
  | { window: BrowserWindow; promise: Promise<boolean> }
  | null = null;
let replacementOperation: Promise<boolean> | null = null;
let rendererReady = false;
let rendererDocumentReady = false;
let pendingNavigationTarget: DesktopNavigationTarget | null = null;
let notificationService: NativeNotificationService | null = null;
let attentionClient: AttentionClient | null = null;
const dockBadge = new DockBadge(app);
let appUpdateController: AppUpdateController | null = null;
let updateReadyNotification: Notification | null = null;
let notifiedUpdateVersion: string | null = null;
let creatingMainWindow: Promise<BrowserWindow> | null = null;
/** Where the running Host reports that it finished shutting down. */
let managedHostDrainedMarker: string | null = null;
const managedHostTree = new ManagedHostProcessTree();
const managedHostDrainCoordinator = new ManagedHostDrainCoordinator({
  hooks: {
    onStopRequested: child => { managedHostTree.snapshot(child.pid); },
    drainedStatus: child => readDrainedMarker(managedHostDrainedMarker, child.pid),
    forceStop: child => {
      // The Host finished (or gave up on) its shutdown but its process is
      // still here — e.g. Node's exit stuck joining a worker thread. Stop it
      // rather than leave Gian unable to quit; SQLite (WAL) is crash-safe.
      managedHostTree.snapshot(child.pid);
      console.error('[desktop] managed Host did not exit after shutting down; stopping it');
      try { child.kill('SIGKILL'); } catch {}
    },
    afterExit: (_child, { forced, drained }) => {
      // A Host that reported a clean shutdown closed its own children;
      // otherwise stop the Proxies, Agent CLIs and shells it left running.
      if (forced || drained !== 'clean') {
        const reaped = managedHostTree.reap();
        if (reaped.length > 0) {
          console.error(`[desktop] stopped ${reaped.length} process(es) the Host left running`);
        }
      }
      if (managedHostDrainedMarker) rmSync(managedHostDrainedMarker, { force: true });
    },
  },
});
const managedHostQuitGate = new ManagedHostQuitGate(managedHostDrainCoordinator.stop);
const managedHostReplacementGate = new ManagedHostReplacementGate(
  managedHostDrainCoordinator.stop,
);
const heldQuit = new HeldQuit(() => app.quit());
const pageRecovery = new PageRecovery({
  allowed: () => !desktopReplacementPending() && isWindowUsable(mainWindow, desktopQuitting),
  gone: () => mainWindow!.webContents.isCrashed(),
  showsUnavailable: () => mainWindow!.webContents.getURL().startsWith(pathToFileURL(unavailablePage).href),
  loading: () => loadingSurface?.promise ?? null,
  load: () => loadGianSurface(mainWindow!),
  showUnavailable: () => showUnavailable(mainWindow!, 'crashed'),
});
const managedHostRestarter = new ManagedHostRestarter({
  allowed: () => targets.manageHost && !desktopQuitting
    && !managedHostQuitGate.isDraining() && !desktopReplacementPending(),
  restart: () => {
    // The Web app reconnects by itself and keeps what was typed. Only a window
    // with a local page (starting, unavailable) has to load it.
    if (mainWindow && isWindowUsable(mainWindow) && !loadingSurface
      && !isTrustedDesktopUrl(mainWindow.webContents.getURL(), targets)) void loadGianSurface(mainWindow);
    else startProductionHost();
  },
  giveUp: reason => {
    // A load in progress notices the exit and shows the page itself.
    if (mainWindow && isWindowUsable(mainWindow) && !loadingSurface) void showUnavailable(mainWindow, reason);
  },
  log: message => { console.error(`[desktop] ${message}`); },
});

type DesktopNavigationTarget =
  | DesktopNotificationTarget
  | { type: 'settings'; section: 'updates' }
  | { type: 'tab'; action: 'new' | 'reopen' | 'close' | 'previous' | 'next' };

const DISABLED_UPDATE_STATE: AppUpdateState = {
  status: 'disabled',
  trigger: null,
  update: null,
  progress: null,
  error: null,
};

const DISABLED_NOTIFICATION_STATE: DesktopNotificationState = {
  supported: false,
  preferences: {
    desktop: false,
    sound: false,
  },
  lastError: null,
  registryError: null,
};

function dataDirectory(): string {
  return process.env['GIAN_DATA_DIR'] ?? join(homedir(), '.gian');
}

function logDirectory(): string {
  if (app.isPackaged) return join(dataDirectory(), 'logs');
  return join(
    process.env['GIAN_DATA_DIR'] ?? join(homedir(), '.gian-dev'),
    'logs',
  );
}

/** Production Gian encrypts credentials with a Keychain key. GianDev keeps
 *  them in private files instead: each ad-hoc-signed build would otherwise
 *  ask for the login password again (see secret-codec.ts). */
const keychainSecrets: SecretCodec = {
  encryptionAvailable: () => safeStorage.isEncryptionAvailable(),
  encrypt: value => safeStorage.encryptString(value),
  decrypt: value => safeStorage.decryptString(value),
};
const credentialSecrets: SecretCodec = applicationIdentity.variant === 'development'
  ? fileOnlySecretCodec()
  : keychainSecrets;
let credentialMigration: Promise<void> | null = null;

function credentialPath(name: 'github-auth.json' | 'remote-identity.json' | 'translation-key.json'): string {
  return join(app.getPath('userData'), name);
}

/** GianDev: once, before any store reads them, convert credentials an older
 *  build saved with the Keychain. Folders without such files never touch it. */
function migrateDevCredentials(): Promise<void> {
  if (applicationIdentity.variant !== 'development') return Promise.resolve();
  credentialMigration ??= migrateKeychainSecretFiles({
    files: [
      { path: credentialPath('remote-identity.json'), field: 'encrypted' },
      { path: credentialPath('translation-key.json'), field: 'encrypted' },
      { path: credentialPath('github-auth.json'), field: 'encryptedToken' },
    ],
    keychain: keychainSecrets,
    fileOnly: credentialSecrets,
    log: message => console.log(`[desktop] credentials: ${message}`),
  }).then(
    () => undefined,
    error => { console.error('[desktop] credential migration failed', error); },
  );
  return credentialMigration;
}

function githubClientId(): string | null {
  return resolveGitHubOAuthClientId({
    env: process.env,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
  });
}

function getGitHubAuthService(): GitHubAuthService {
  if (githubAuthService) return githubAuthService;
  // Keep redirect checks isolated from OAuth and renderer requests.
  const assets = session.fromPartition('github-release-assets', { cache: false });
  assets.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isApprovedAssetUrl(details.url) });
  });
  githubAuthService = new GitHubAuthService({
    assetFetch: (input, init) => assets.fetch(input, init),
    clientId: githubClientId(),
    store: new FileGitHubCredentialStore({ path: credentialPath('github-auth.json'), ...credentialSecrets }),
    fetch: net.fetch,
  });
  return githubAuthService;
}

function releaseRepository(): string {
  return process.env['GIAN_RELEASE_REPOSITORY']?.trim() || OFFICIAL_APP_REPOSITORY;
}

function githubReleaseBrokerSocketPath(): string {
  const developmentSocket = !app.isPackaged
    ? process.env[GITHUB_RELEASE_BROKER_SOCKET_ENV]?.trim()
    : undefined;
  return developmentSocket || resolveGitHubReleaseBrokerSocketPath(
    desktopInstanceId ?? applicationIdentity.userDataPath ?? app.getPath('userData'),
  );
}

async function startGitHubReleaseBroker(): Promise<void> {
  if (githubReleaseBroker) return;
  const service = getGitHubAuthService();
  const catalogPolicy = officialCatalogSourcePolicy();
  const broker = new GitHubReleaseMetadataBroker({
    socketPath: githubReleaseBrokerSocketPath(),
    allowedRepository: releaseRepository(),
    allowedCatalogRepository: catalogPolicy.repository,
    allowedArtifactRepositories: catalogPolicy.artifactRepositories,
    fetchReleaseMetadata: (request, signal) => service.fetchReleaseMetadata(request, signal),
  });
  await broker.start();
  githubReleaseBroker = broker;
}

async function ensureGitHubReleaseBroker(): Promise<void> {
  try {
    await startGitHubReleaseBroker();
  } catch (error) {
    // The app remains usable offline and the Host retains its anonymous
    // GitHub fallback when the local credential broker cannot start.
    console.error('[desktop] GitHub release broker failed to start', error);
  }
}

function remoteIdentityBrokerSocketPath(): string {
  const developmentSocket = !app.isPackaged
    ? process.env[REMOTE_IDENTITY_BROKER_SOCKET_ENV]?.trim()
    : undefined;
  return developmentSocket || resolveRemoteIdentityBrokerSocketPath(
    desktopInstanceId ?? applicationIdentity.userDataPath ?? app.getPath('userData'),
  );
}

function translationKeyStore(): TranslationKeyStore {
  return new TranslationKeyStore({ path: credentialPath('translation-key.json'), ...credentialSecrets });
}

async function startRemoteIdentityBroker(): Promise<void> {
  if (remoteIdentityBroker) return;
  const broker = new RemoteIdentityBroker({
    socketPath: remoteIdentityBrokerSocketPath(),
    githubAccountId: async () => {
      const state = await getGitHubAuthService().getState();
      return state.status === 'signed_in' ? String(state.user.id) : null;
    },
    store: new FileRemoteIdentityStore({ path: credentialPath('remote-identity.json'), ...credentialSecrets }),
    translationKeyStore: translationKeyStore(),
  });
  await broker.start();
  remoteIdentityBroker = broker;
}

async function ensureRemoteIdentityBroker(): Promise<void> {
  try {
    await startRemoteIdentityBroker();
  } catch (error) {
    console.error('[desktop] Remote identity broker failed to start', error);
  }
}

function browserUseBrokerSocketPath(): string {
  const developmentSocket = !app.isPackaged
    ? process.env[BROWSER_USE_BROKER_SOCKET_ENV]?.trim()
    : undefined;
  return developmentSocket || resolveBrowserUseBrokerSocketPath(
    desktopInstanceId ?? applicationIdentity.userDataPath ?? app.getPath('userData'),
  );
}

async function startBrowserUseBroker(): Promise<void> {
  if (browserUseBroker) return;
  const broker = new BrowserUseBroker({
    socketPath: browserUseBrokerSocketPath(),
    handler: () => browserAutomationService,
  });
  await broker.start();
  browserUseBroker = broker;
}

async function ensureBrowserUseBroker(): Promise<void> {
  try {
    await startBrowserUseBroker();
  } catch (error) {
    console.error('[desktop] Browser Use broker failed to start', error);
  }
}

function computerUseBrokerSocketPath(): string {
  const developmentSocket = !app.isPackaged
    ? process.env[COMPUTER_USE_BROKER_SOCKET_ENV]?.trim()
    : undefined;
  return developmentSocket || resolveComputerUseBrokerSocketPath(
    desktopInstanceId ?? applicationIdentity.userDataPath ?? app.getPath('userData'),
  );
}

async function ensureComputerUseBroker(): Promise<void> {
  if (computerUseBroker) return;
  try {
    computerUseController ??= new ComputerUseController(findCuaDriver, runDriver,
      process.env['GIAN_CUA_DRIVER_PATH']?.trim() ? undefined : new CuaDriverInstaller(join(dataDirectory(), 'tools')));
    if (!isIsolatedMultiInstanceMode(process.env)) {
      globalShortcut.register('CommandOrControl+Shift+Escape', () => {
        computerUseController?.emergencyStop();
        // Revocation wakes the broker immediately, even if persistence fails.
        if (isLocalMenubarOrigin(targets.hostUrl)) {
          void session.defaultSession.fetch(new URL('/api/connectors/computer-use', targets.hostUrl).href, {
            method: 'PUT', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: false }),
          }).catch(() => undefined);
        }
      });
    }
    const broker = new ComputerUseBroker({
      socketPath: computerUseBrokerSocketPath(),
      handler: () => computerUseController,
    });
    await broker.start();
    computerUseBroker = broker;
  } catch (error) {
    console.error('[desktop] Computer Use broker failed to start', error);
  }
}

function isMainWindowSender(sender: WebContents): boolean {
  return !!mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents;
}

function desktopRemoteTransport(): DesktopRemoteTransport {
  if (remoteTransport) return remoteTransport;
  remoteTransport = new DesktopRemoteTransport(event => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('desktop:remote-transport:socket', event);
    }
  }, (input, init) => net.fetch(input instanceof URL ? input.toString() : input, init));
  return remoteTransport;
}

const ZOOM_CHANGED_CHANNEL = 'desktop:zoom-changed';

function currentMainWindowZoom(): number {
  if (!mainWindow || mainWindow.isDestroyed()) return DEFAULT_ZOOM_PERCENT;
  return normalizeZoomPercent(mainWindow.webContents.getZoomFactor() * 100);
}

function setMainWindowZoom(value: unknown): number {
  const percent = normalizeZoomPercent(value);
  if (!mainWindow || mainWindow.isDestroyed()) return percent;
  mainWindow.webContents.setZoomFactor(percent / 100);
  centreWindowControls(mainWindow);
  mainWindow.webContents.send(ZOOM_CHANGED_CHANNEL, percent);
  return percent;
}

function changeMainWindowZoom(direction: -1 | 1): number {
  return setMainWindowZoom(stepZoomPercent(currentMainWindowZoom(), direction));
}

function startProductionHost(): void {
  if (desktopReplacementPending()) return;
  if (!app.isPackaged || !desktopToken || !desktopInstanceId) return;
  if (!environmentSelected) return;
  if (managedHost && managedHost.exitCode === null && !managedHost.killed) return;

  const goHostBinary = process.env['GIAN_HOST_BIN']?.trim() || join(process.resourcesPath, 'runtime', 'gian-host');
  const useGoHost = existsSync(goHostBinary);
  const hostEntry = useGoHost ? '' : resolveUnpackedAppPath(require.resolve('@gian/host'));
  const sourceFirstDev = devArtifact && !productionDataSelected && !useGoHost;
  const paths = resolveManagedHostPaths({
    hostEntry,
    ...(useGoHost ? { hostBinary: goHostBinary } : {}),
    resourcesPath: process.resourcesPath,
    dataDir: dataDirectory(),
    sourceFirstDev,
  });
  const provisionDevRuntimes = !useGoHost && shouldProvisionPackagedDevRuntimes({
    devArtifact,
    productionDataSelected,
    smoke: isIsolatedMultiInstanceMode(process.env),
    dataDir: dataDirectory(),
    devDataDir: environmentSettings('dev', homedir()).dataDir,
  });
  // Follow only what this Host writes: its first launch copies the bundled
  // Runtimes before it listens, and the starting page reports that progress.
  hostStartupProgress = new HostStartupProgress(
    paths.logFile,
    provisionDevRuntimes && paths.devRuntimeAssetsDir
      ? bundledRuntimeCount(join(paths.devRuntimeAssetsDir, 'runtime-assets.json'))
      : null,
  );
  hostStartupProgress.start();
  managedHostExit = null;
  const hostRuntime = useGoHost ? goHostBinary : join(process.resourcesPath, 'runtime', 'node');
  const orphanPattern = useGoHost ? goHostBinary : `${hostRuntime} ${paths.hostEntry}`;
  const orphanedHosts = new ManagedHostProcessTree().reapOrphanedHosts(orphanPattern);
  if (orphanedHosts.length > 0) {
    console.error(`[desktop] stopped ${orphanedHosts.length} Host(s) left running by an earlier Gian`);
  }
  const runDir = join(paths.dataDir, 'run');
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  managedHostDrainedMarker = join(runDir, `host-${process.pid}.drained`);
  rmSync(managedHostDrainedMarker, { force: true });
  const child = startManagedHost({
    electronExecutable: hostRuntime,
    paths,
    host: new URL(targets.hostUrl).hostname,
    port: Number(new URL(targets.hostUrl).port),
    desktopToken,
    instanceId: desktopInstanceId,
    githubBrokerSocket: githubReleaseBrokerSocketPath(),
    remoteBrokerSocket: remoteIdentityBrokerSocketPath(),
    browserBrokerSocket: browserUseBrokerSocketPath(),
    computerBrokerSocket: computerUseBrokerSocketPath(),
    sourceFirstDev,
    env: {
      ...process.env,
      GIAN_RELEASE_VERSION: app.getVersion(),
      GIAN_RELEASE_REPOSITORY: releaseRepository(),
      GIAN_HOST_DRAINED_MARKER: managedHostDrainedMarker,
      ...(provisionDevRuntimes ? { GIAN_PROVISION_DEV_RUNTIMES: '1' } : {}),
      ...(sourceFirstDev && isIsolatedMultiInstanceMode(process.env)
        ? { GIAN_DEV_RUNTIME_PROVISION_MODE: 'isolated' } : {}),
    },
  });
  managedHost = child;
  managedHostRestarter.started();
  // What lost its connection to the last Host waits longer and longer between
  // attempts. This one answers, so nobody has to wait any more.
  void whenHostHealthy({
    alive: () => managedHost === child,
    healthy: () => isHostHealthy(targets.healthUrl, fetch, 1_500, desktopToken ? { [DESKTOP_TOKEN_HEADER]: desktopToken } : {},
      desktopInstanceId ?? undefined, app.getVersion()),
  }).then(healthy => {
    if (!healthy) return;
    attentionClient?.connectNow();
    if (mainWindow && isWindowUsable(mainWindow)) mainWindow.webContents.send('desktop:host-ready');
  });
  const startup = hostStartupProgress;
  const gone = (code: number | null, signal: NodeJS.Signals | null) => {
    if (managedHost !== child) return;
    managedHost = null;
    managedHostExit = { code, signal };
    startup.poll();
    managedHostRestarter.exited({ code, signal, listened: startup.hasListened(), migrated: startup.hasMigrated() });
  };
  child.once('error', error => {
    console.error('[desktop] managed host failed to start', error);
    // A process that never existed has no exit either.
    if (child.pid === undefined) gone(null, null);
  });
  child.once('exit', (code, signal) => {
    gone(code, signal);
    if (code !== 0 && signal !== 'SIGTERM') {
      console.error(`[desktop] managed host exited (${code ?? signal ?? 'unknown'})`);
    }
  });
}

function installDesktopRequestBoundary(): void {
  if (!desktopToken) return;
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: desktopRequestBoundaryUrls(targets.hostUrl) },
    (details, callback) => {
      details.requestHeaders[DESKTOP_TOKEN_HEADER] = desktopToken;
      callback({ requestHeaders: details.requestHeaders });
    },
  );
}

function rendererCanNavigate(): boolean {
  return !!mainWindow
    && !mainWindow.isDestroyed()
    && !mainWindow.webContents.isDestroyed()
    && rendererReady;
}

async function ensureMainWindow(): Promise<BrowserWindow> {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  if (creatingMainWindow) return creatingMainWindow;
  const creation = createMainWindow();
  creatingMainWindow = creation;
  try {
    return await creation;
  } finally {
    if (creatingMainWindow === creation) creatingMainWindow = null;
  }
}

async function activateDesktopNavigation(target: DesktopNavigationTarget): Promise<void> {
  if (desktopReplacementPending()) return;
  pendingNavigationTarget = target;
  let window: BrowserWindow;
  try {
    window = await ensureMainWindow();
  } catch (error) {
    console.warn('[desktop] navigation window was not created', error);
    return;
  }
  if (desktopReplacementPending() || pendingNavigationTarget !== target) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  // A cold renderer may already have claimed this target through
  // `desktop:navigation:ready` while createMainWindow was awaiting loadURL.
  if (!rendererCanNavigate() || pendingNavigationTarget !== target) return;
  try {
    window.webContents.send('desktop:navigation', target);
  } catch (error) {
    console.warn('[desktop] navigation delivery failed', error);
    return;
  }
  if (pendingNavigationTarget !== target) return;
  markDeliveredInboxRead(target);
}

function createNativeNotificationDelivery(): NativeNotificationDelivery {
  return {
    show(payload, callbacks) {
      const notification = new Notification({
        id: payload.id,
        title: payload.title,
        body: payload.body,
        silent: payload.silent,
      });
      notification.once('click', callbacks.onClick);
      notification.once('close', callbacks.onClose);
      notification.once('failed', callbacks.onFailed);
      notification.show();
      return { close: () => notification.close() };
    },
    remove(id) {
      // Electron's per-id delete is darwin-only. Other platforms keep the ref.
      if (process.platform !== 'darwin' || typeof Notification.remove !== 'function') return false;
      try {
        Notification.remove(id);
        return true;
      } catch (error) {
        console.warn('[desktop] notification remove failed', error);
        return false;
      }
    },
    async reclaim(id, callbacks) {
      if (process.platform !== 'darwin' || typeof Notification.getHistory !== 'function') return null;
      let history: Notification[];
      try {
        history = await Notification.getHistory();
      } catch (error) {
        console.warn('[desktop] notification history failed', error);
        return null;
      }
      const found = history.find(notification => notification.id === id);
      if (!found) return null;
      // A restored notification stays where it is. show() would dismiss and repost it.
      found.once('click', callbacks.onClick);
      found.once('close', callbacks.onClose);
      return { close: () => found.close() };
    },
  };
}

function markDeliveredInboxRead(target: DesktopNavigationTarget): void {
  if (target.type !== 'session' && target.type !== 'schedule_confirmation') return;
  const ref = deliveredInboxRead(target, target);
  if (!ref) return;
  void deliverInboxRead(ref);
}

async function deliverInboxRead(ref: { id: string; generation: number }): Promise<void> {
  // Packaged Main owns the desktop token. Unpackaged dev has no token and no
  // native OS notification path. Do not invent a credential or skip auth.
  if (!desktopToken) {
    console.warn('[desktop] inbox mark-read skipped because this process has no desktop token');
    return;
  }
  // The window uses the default session (no partition). Login stores
  // httpOnly SameSite=Strict `gian_session` there for the Host origin.
  // This fetch has no document origin, so do not rely on the cookie jar
  // attaching that Strict cookie. Read it and send it. requireAuth still
  // checks the cookie or Bearer; the desktop token only satisfies
  // requireDesktopClient.
  let sessionCookie: string | null = null;
  try {
    const cookies = await session.defaultSession.cookies.get({
      url: targets.hostUrl,
      name: 'gian_session',
    });
    const value = cookies.find(cookie => cookie.name === 'gian_session')?.value ?? '';
    sessionCookie = value.length > 0 ? value : null;
  } catch (error) {
    console.warn('[desktop] inbox mark-read could not read the session cookie', error);
    return;
  }
  const headers = inboxMarkReadHeaders({
    desktopToken,
    sessionCookie,
    desktopTokenHeader: DESKTOP_TOKEN_HEADER,
  });
  if (!headers) return;
  const url = new URL(`/api/inbox/${encodeURIComponent(ref.id)}/read`, targets.hostUrl);
  try {
    const response = await session.defaultSession.fetch(url.href, {
      method: 'POST',
      headers,
      body: JSON.stringify({ generation: ref.generation }),
    });
    if (!response.ok) {
      console.warn(`[desktop] inbox mark-read was not accepted status=${response.status}`);
    }
  } catch (error) {
    console.warn('[desktop] inbox mark-read failed', error);
  }
}

function showUpdateReadyNotification(state: AppUpdateState): void {
  const version = state.update?.version;
  // Update-ready alerts are independent of the session-notification consent
  // (preferences.desktop): turning off background Session alerts must not
  // silence an already-downloaded update. Sound still follows the device
  // preference.
  if (
    state.status !== 'downloaded'
    || !version
    || version === notifiedUpdateVersion
    || !app.isPackaged
    || process.platform !== 'darwin'
    || !Notification.isSupported()
  ) {
    return;
  }
  notifiedUpdateVersion = version;
  updateReadyNotification?.close();
  const notification = new Notification({
    title: `Gian ${version} is ready`,
    body: 'Open Updates when you are ready to restart and install.',
    silent: notificationService?.getState().preferences.sound !== true,
  });
  updateReadyNotification = notification;
  notification.once('click', () => {
    void activateDesktopNavigation({ type: 'settings', section: 'updates' });
  });
  notification.once('close', () => {
    if (updateReadyNotification === notification) updateReadyNotification = null;
  });
  notification.once('failed', () => {
    if (updateReadyNotification === notification) updateReadyNotification = null;
    console.warn('[desktop-updater] update-ready notification was not delivered');
  });
  notification.show();
}

function initializeDesktopServices(): void {
  const nativeNotificationSupported = app.isPackaged
    && signedProductionRelease
    && process.platform === 'darwin'
    && !isIsolatedMultiInstanceMode(process.env)
    && Notification.isSupported();
  const notificationHostId = desktopNotificationHostId(dataDirectory());
  const notificationStore = new FileDesktopNotificationPreferenceStore(
    join(app.getPath('userData'), 'notification-preferences.json'),
    notificationHostId,
  );
  notificationService = new NativeNotificationService({
    hostId: notificationHostId,
    supported: nativeNotificationSupported,
    store: notificationStore,
    refs: notificationStore,
    localeStore: notificationStore,
    delivery: createNativeNotificationDelivery(),
    format: formatNativeAttention,
    onActivate: target => { void activateDesktopNavigation(target); },
  });
  notificationService.subscribe(state => {
    if (rendererCanNavigate()) mainWindow?.webContents.send('desktop:notifications-state', state);
  });

  appUpdateController = new AppUpdateController({
    updater: autoUpdater,
    isPackaged: app.isPackaged,
    signedRelease: signedProductionRelease,
    platform: process.platform,
    variant: applicationIdentity.variant,
    disabled: process.env['GIAN_DISABLE_AUTO_UPDATE'] === '1'
      || isIsolatedMultiInstanceMode(process.env),
    logger: {
      warn: message => { console.warn(message); },
    },
    beforeInstall: disposeScreenshotController,
  });
  appUpdateController.subscribe(state => {
    if (rendererCanNavigate()) mainWindow?.webContents.send('desktop:updater-state', state);
    showUpdateReadyNotification(state);
  });
  appUpdateController.start();

  // The attention socket also carries the Dock badge, so it runs whenever
  // Main holds the desktop token; native alerts stay gated as before.
  if (desktopToken) {
    attentionClient = new AttentionClient({
      hostUrl: targets.hostUrl,
      token: desktopToken,
      tokenHeader: DESKTOP_TOKEN_HEADER,
      socketFactory: (url, init) => (
        new WebSocket(url, init) as unknown as AttentionSocket
      ),
      onAttention: message => {
        if (nativeNotificationSupported) notificationService?.handleAttention(message);
      },
      onControl: message => {
        if (nativeNotificationSupported) notificationService?.applyAttentionControl(message);
      },
      onBadge: count => {
        dockBadge.set(count);
        // The Host says this at the end of a turn, too: today's tokens have changed.
        menubarController?.refreshSoon();
      },
      lookupRefs: () => nativeNotificationSupported ? notificationService?.attentionLookupRefs() ?? [] : [],
    });
  }
}

function stopDesktopServicesForExit(): void {
  menubarController?.pause();
  attentionClient?.stop();
  appUpdateController?.stop();
}

function desktopReplacementPending(): boolean {
  return managedHostReplacementGate.isDraining() || managedHostReplacementGate.isArmed();
}

function resumeDesktopServicesAfterCancelledExit(restartManagedHost: boolean): void {
  if (restartManagedHost) startProductionHost();
  initializeScreenshotController();
  attentionClient?.start();
  menubarController?.resume();
  appUpdateController?.start();
  recoverPage(pageRecovery.resume());
}

function recoverPage(recovery: Promise<void>): void {
  void recovery.catch(error => {
    console.error('[desktop] failed to load the page again after a crash', error);
  });
}

function disposeScreenshotController(): void {
  // macOS quitAndInstall closes windows BEFORE before-quit. A prewarmed
  // screenshot panel is non-closable, so waiting for before-quit deadlocks it.
  screenshotController?.dispose();
  screenshotController = null;
}

function initializeScreenshotController(): void {
  if (screenshotController) return;
  screenshotController = createScreenshotController();
  screenshotController.registerShortcut();
  warmUpScreenshots();
}

/** Does nothing for overlays that are ready. */
function warmUpScreenshots(): void {
  void screenshotController?.warmUp().catch(error => {
    console.warn('[desktop] screenshot overlay warm-up failed', error);
  });
}

function showUnsafeExitBlocked(): void {
  console.error('[desktop] managed Host did not exit; cancelling unsafe replacement');
  dialog.showErrorBox(
    'Gian could not restart safely',
    'The managed Host and CLI processes did not finish shutting down. Gian did not start a replacement or install the update. Wait a moment, then try again.',
  );
}

function showUnsafeQuitBlocked(): void {
  console.error('[desktop] managed Host did not exit; cancelling unsafe quit');
  dialog.showErrorBox(
    'Gian could not quit safely',
    'The managed Host and CLI processes did not finish shutting down. Gian cancelled the quit to avoid starting a replacement against the same data and port. Wait a moment, then quit again.',
  );
}

function showReplacementStartFailed(): void {
  console.error('[desktop] replacement could not be started after the managed Host exited');
  dialog.showErrorBox(
    'Gian could not restart',
    'Gian could not complete the restart or update. Its services have been restored. Check Updates for an error, then try again.',
  );
}

function showReplacementBusy(): void {
  console.error('[desktop] restart rejected because a normal quit is already draining the managed Host');
  dialog.showErrorBox(
    'Gian is already quitting',
    'Gian is already waiting for the managed Host and CLI processes to stop. If the App remains open, wait a moment and try Restart again.',
  );
}

/**
 * A replacement must never be armed before the managed Host has actually
 * exited. Electron's relaunch helper and Squirrel updater both remember their
 * launch intent even when a later before-quit event is prevented.
 */
function runAfterManagedHostExit(startReplacement: () => boolean | Promise<boolean>): Promise<boolean> {
  if (replacementOperation) return replacementOperation;
  if (managedHostReplacementGate.isArmed()) return Promise.resolve(true);
  // A normal OS quit owns the existing drain attempt. Do not attach a second
  // replacement continuation to the same process exit.
  if (managedHostQuitGate.isDraining()) {
    showReplacementBusy();
    return Promise.resolve(false);
  }

  stopDesktopServicesForExit();
  const child = managedHost;
  const hadLiveManagedHost = !!child
    && child.exitCode === null
    && child.signalCode === null;

  let operation!: Promise<boolean>;
  operation = managedHostReplacementGate.run(child, () => heldQuit.quitOr(startReplacement)).then(result => {
    if (result === 'started') return true;
    if (result === 'blocked') {
      resumeDesktopServicesAfterCancelledExit(false);
      if (heldQuit.cancel()) showUnsafeQuitBlocked();
      else showUnsafeExitBlocked();
      return false;
    }
    // The Host was confirmed gone, but the updater/relauncher itself failed.
    // Restore a packaged Host so the current window does not become stranded.
    resumeDesktopServicesAfterCancelledExit(hadLiveManagedHost);
    // Native installation may have closed the main window before failing.
    if (!mainWindow || mainWindow.isDestroyed()) {
      void ensureMainWindow().catch(error => {
        console.error('[desktop] failed to restore window after cancelled replacement', error);
      });
    }
    showReplacementStartFailed();
    return false;
  }).finally(() => {
    if (replacementOperation === operation) replacementOperation = null;
  });
  replacementOperation = operation;
  return operation;
}

async function openExternal(candidate: string): Promise<void> {
  if (isSafeExternalUrl(candidate)) await shell.openExternal(candidate);
}

// Match the web shell's theme backgrounds (styles/tokens.css): light is
// #f7f7f5, dark is oklch(0.140 0.004 265) ≈ #08090b (Air-matched ramp). A
// hardcoded light background made dark-theme users see a bright flash on
// launch and reload before the renderer applied body[data-theme]. macOS
// skips this entirely: createMainWindow uses a fully transparent base over
// the system vibrancy instead, so this only serves non-macOS launches.
function windowBackground(): string {
  return nativeTheme.shouldUseDarkColors ? '#08090b' : '#f7f7f5';
}

interface MainWindowCaptureState {
  window: BrowserWindow;
  wasVisible: boolean;
  wasMinimized: boolean;
  wasFocused: boolean;
}

function revealMainWindow(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  if (process.platform === 'darwin') app.focus({ steal: true });
  window.focus();
}

async function showScreenPermissionHelp(): Promise<void> {
  const result = await dialog.showMessageBox({
    type: 'warning',
    title: 'Screen Capture Unavailable',
    message: 'Gian cannot capture the screen yet.',
    detail: 'If Gian is disabled under Privacy & Security → Screen & System Audio Recording, enable it. If it is already enabled, quit Gian completely and reopen it before retrying.',
    buttons: ['Open System Settings', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (result.response === 0 && process.platform === 'darwin') {
    await shell.openExternal(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    );
  }
}

/** Overlays and pins show one local page each: no navigation, no other
 * windows, no permissions. */
function createScreenshotWindow(options: BrowserWindowConstructorOptions): BrowserWindow {
  const window = new BrowserWindow(options);
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.session.setPermissionRequestHandler(
    (_webContents, _permission, callback) => callback(false),
  );
  return window;
}

function createScreenshotController(): ScreenshotController {
  return new ScreenshotController({
    platform: process.platform,
    initialShortcut: screenshotPreferences.shortcut,
    overlayHtmlPath: screenshotHtmlPath,
    overlayPreloadPath: screenshotPreloadPath,
    pinHtmlPath: screenshotPinHtmlPath,
    pinPreloadPath: screenshotPinPreloadPath,
    listDisplays: () => screen.getAllDisplays().map(display => ({
      id: display.id,
      bounds: { ...display.bounds },
      workArea: { ...display.workArea },
      scaleFactor: display.scaleFactor,
    })),
    getCursorPoint: () => screen.getCursorScreenPoint(),
    captureScreens: thumbnailSize => desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize,
      fetchWindowIcons: false,
    }),
    createOverlayWindow: createScreenshotWindow,
    createPinWindow: createScreenshotWindow,
    getScreenPermissionStatus: () => {
      if (process.platform !== 'darwin') return 'granted';
      return systemPreferences.getMediaAccessStatus('screen') as ScreenPermissionStatus;
    },
    showScreenPermissionHelp,
    prepareMainWindow: async () => {
      const window = mainWindow;
      if (!window || window.isDestroyed()) return null;
      if (!screenshotPreferences.hideMainWindowDuringCapture) {
        // Keep the Gian window visible: the frozen desktop then includes it,
        // so the user can capture Gian's own surface too.
        return { window, wasVisible: false, wasMinimized: false, wasFocused: false };
      }
      const state: MainWindowCaptureState = {
        window,
        wasVisible: window.isVisible(),
        wasMinimized: window.isMinimized(),
        wasFocused: window.isFocused(),
      };
      if (state.wasVisible) window.hide();
      return state;
    },
    restoreMainWindow: async (token, outcome) => {
      const state = token as MainWindowCaptureState | null;
      if (!state || state.window.isDestroyed()) return;
      if (outcome === 'success') {
        revealMainWindow(state.window);
        return;
      }
      if (!state.wasVisible) return;
      if (state.wasMinimized) {
        state.window.minimize();
        return;
      }
      if (state.wasFocused) revealMainWindow(state.window);
      else state.window.showInactive();
    },
    waitForDesktopToSettle: token => {
      const state = token as MainWindowCaptureState | null;
      return state?.wasVisible
        ? new Promise(resolve => setTimeout(resolve, 100))
        : Promise.resolve();
    },
    watchDisplayChanges: listener => {
      screen.on('display-added', listener);
      screen.on('display-removed', listener);
      screen.on('display-metrics-changed', listener);
      return () => {
        screen.removeListener('display-added', listener);
        screen.removeListener('display-removed', listener);
        screen.removeListener('display-metrics-changed', listener);
      };
    },
    registerGlobalShortcut: (accelerator, listener) =>
      globalShortcut.register(accelerator, listener),
    unregisterGlobalShortcut: accelerator => globalShortcut.unregister(accelerator),
    randomId: randomUUID,
    now: () => new Date(),
    writePngToClipboard: bytes => {
      const clipboardImage = nativeImage.createFromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      if (clipboardImage.isEmpty()) return null;
      clipboard.writeImage(clipboardImage);
      return clipboardImage;
    },
    onImCancelled: () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('desktop:screenshot:im-cancelled');
    },
    onCaptured: (capture: GianScreenshotCapture) => {
      const window = mainWindow;
      if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
      revealMainWindow(window);
      window.webContents.send('desktop:screenshot:captured', capture);
    },
    onError: (error: GianScreenshotErrorCode) => {
      const window = mainWindow;
      if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
      if (error === 'no-target' || error === 'capture-failed') revealMainWindow(window);
      window.webContents.send('desktop:screenshot:error', error);
    },
    onTiming: line => { void logTiming(logDirectory(), line); },
  });
}

function hardenWebContents(contents: WebContents): void {
  contents.on('will-navigate', (event, url) => {
    if (isTrustedDesktopUrl(url, targets)) return;
    event.preventDefault();
    void openExternal(url);
  });

  contents.setWindowOpenHandler(({ url }) => {
    if (isTrustedDesktopUrl(url, targets)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          backgroundColor: windowBackground(),
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
          },
        },
      };
    }
    void openExternal(url);
    return { action: 'deny' };
  });
}

let desktopQuitting = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    // While a restart or an update waits for the Host, before-quit keeps the quit.
    if (!managedHostReplacementGate.isDraining()) desktopQuitting = true;
    app.quit();
  });
}

/** Local page shown while the Host starts, so the window never opens on an
 *  error just because the Host is still preparing (first-run Runtime copy). */
async function showStarting(window: BrowserWindow): Promise<void> {
  const loaded = await loadLocalFileSafely(
    window,
    join(app.getAppPath(), 'renderer', 'starting.html'),
    { isQuitting: () => desktopQuitting },
  );
  if (loaded && mainWindow === window) {
    notificationService?.setContext({ visibleSessionId: null, visibleSurfaces: [] });
  }
}

async function showUnavailable(
  window: BrowserWindow,
  reason: 'host' | 'web' | 'exited' | 'stopped' | 'crashed',
): Promise<void> {
  if (mainWindow === window) browserController?.hideViews();
  const loaded = await loadLocalFileSafely(window, unavailablePage, {
    isQuitting: () => desktopQuitting,
    query: {
      host: targets.hostUrl,
      reason,
      web: targets.webUrl,
    },
  });
  // No Gian renderer will perform the visibility handshake on this local
  // error page. Treat every Session as background so attention is not queued
  // indefinitely while the Host/Web surface is unavailable.
  if (loaded && mainWindow === window) {
    notificationService?.setContext({ visibleSessionId: null, visibleSurfaces: [] });
  }
}

async function loadGianSurface(window: BrowserWindow): Promise<boolean> {
  if (desktopQuitting || desktopReplacementPending() || !isWindowUsable(window, desktopQuitting)) return false;
  if (loadingSurface?.window === window) return loadingSurface.promise;
  if (mainWindow === window) screenshotController?.invalidateTarget();

  const promise = (async () => {
    const isolatedDataOverride = Boolean(process.env['GIAN_DATA_DIR']?.trim())
      || isIsolatedMultiInstanceMode(process.env);
    if (app.isPackaged && !devArtifact && !isolatedDataOverride) {
      legacyHostRetirement ??= retireLegacyHostLaunchAgent({
        homeDir: app.getPath('home'),
      }).then(result => {
        if (result.retired) console.log(`[desktop] retired legacy Host LaunchAgent: ${result.sourcePath}`);
      });
      await legacyHostRetirement;
    }
    await migrateDevCredentials();
    await ensureGitHubReleaseBroker();
    await ensureRemoteIdentityBroker();
    await ensureBrowserUseBroker();
    await ensureComputerUseBroker();
    if (!isWindowUsable(window, desktopQuitting)) return false;
    if (productionDataSelected && await productionHostIsOccupied()) {
      dialog.showErrorBox('GianDev', 'Quit production Gian completely first (port 8990 is still in use).');
      return false;
    }
    const requestHeaders = desktopToken ? { [DESKTOP_TOKEN_HEADER]: desktopToken } : undefined;
    const managedInstanceId = desktopInstanceId ?? undefined;
    // A running Host loads at once. Otherwise show the starting page first:
    // the Host may need minutes (first-run Runtime copy) before it listens.
    const healthyNow = await isHostHealthy(targets.healthUrl, fetch, 1_500, requestHeaders ?? {},
      targets.manageHost ? managedInstanceId : undefined, app.getVersion());
    let startingShown = false;
    if (!healthyNow && isWindowUsable(window, desktopQuitting)) {
      await showStarting(window).then(() => { startingShown = true; }, () => undefined);
    }
    const emitStartupStatus = () => {
      if (!hostStartupProgress) return;
      const status = hostStartupProgress.poll();
      if (!startingShown || !isWindowUsable(window, desktopQuitting)) return;
      if (window.webContents.isDestroyed()) return;
      window.webContents.send('desktop:startup-status', status);
    };
    const reportProgress = setInterval(emitStartupStatus, 500);
    let readiness: Awaited<ReturnType<typeof ensureHostAvailable>>;
    try {
      readiness = await ensureHostAvailable({
        healthUrl: targets.healthUrl,
        manageHost: targets.manageHost,
        startHost: startProductionHost,
        ...(requestHeaders ? { requestHeaders } : {}),
        ...(managedInstanceId ? { managedInstanceId } : {}),
        expectedVersion: app.getVersion(),
        hostStarting: () => managedHost !== null && managedHost.exitCode === null && !managedHost.killed,
        hostExited: () => managedHost === null && managedHostExit !== null,
        onPoll: emitStartupStatus,
        migrationActive: () => hostStartupProgress?.isMigrationActive() ?? false,
        lastMigrationActivityAt: () => hostStartupProgress?.getLastMigrationActivityAt() ?? null,
      });
    } finally {
      clearInterval(reportProgress);
    }
    if (!isWindowUsable(window, desktopQuitting)) return false;

    if (!readiness.ready) {
      await showUnavailable(window, readiness.exited ? 'exited' : 'host');
      return false;
    }

    return loadSurfaceUrlSafely(window, targets.webUrl, {
      isQuitting: () => desktopQuitting,
      onUnavailable: () => showUnavailable(window, 'web'),
    });
  })();
  loadingSurface = { window, promise };

  try {
    return await promise;
  } finally {
    if (loadingSurface?.promise === promise) loadingSurface = null;
  }
}

function buildApplicationMenu(): void {
  // The page has the shortcuts, which can be changed there; only ⌘T is fixed.
  const tab = (label: string, action: Extract<DesktopNavigationTarget, { type: 'tab' }>['action']): MenuItemConstructorOptions => ({
    label,
    click: () => { void activateDesktopNavigation({ type: 'tab', action }); },
  });
  const template: MenuItemConstructorOptions[] = [
    {
      label: applicationName,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: 'Reconnect',
          accelerator: 'CmdOrCtrl+R',
          click: () => {
            if (isWindowUsable(mainWindow, desktopQuitting) && mainWindow) void loadGianSurface(mainWindow);
          },
        },
        {
          label: 'Screenshot',
          accelerator: screenshotPreferences.shortcut
            ?? screenshotShortcutForPlatform(process.platform),
          registerAccelerator: false,
          click: () => { void screenshotController?.start(); },
        },
        {
          label: 'Open Logs',
          click: () => {
            void shell.openPath(logDirectory());
          },
        },
        {
          label: 'Check for Updates…',
          enabled: appUpdateController?.isEnabled() ?? false,
          click: () => {
            void activateDesktopNavigation({ type: 'settings', section: 'updates' });
            void appUpdateController?.checkForUpdates('manual');
          },
        },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        { ...tab('New Tab', 'new'), accelerator: 'CmdOrCtrl+T', registerAccelerator: false },
        { ...tab('Reopen Closed Tab', 'reopen'), accelerator: 'CmdOrCtrl+Shift+T', registerAccelerator: false },
        { type: 'separator' },
        tab('Close Tab', 'close'),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Actual Size',
          accelerator: 'CmdOrCtrl+0',
          click: () => { setMainWindowZoom(DEFAULT_ZOOM_PERCENT); },
        },
        {
          label: 'Zoom In',
          accelerator: 'CmdOrCtrl+Plus',
          click: () => { changeMainWindowZoom(1); },
        },
        {
          label: 'Zoom Out',
          accelerator: 'CmdOrCtrl+-',
          click: () => { changeMainWindowZoom(-1); },
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(!app.isPackaged
          ? ([
              { type: 'separator' },
              { role: 'toggleDevTools' },
            ] satisfies MenuItemConstructorOptions[])
          : []),
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        tab('Show Previous Tab', 'previous'),
        tab('Show Next Tab', 'next'),
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Whether the owner has the window in front of them: what it shows is then read,
 *  and no notification says it (v0.8.7). */
function reportWindowFocus(window: BrowserWindow): void {
  if (mainWindow !== window || window.isDestroyed()) return;
  const focused = window.isFocused();
  notificationService?.setWindowFocused(focused);
  if (rendererReady) window.webContents.send('desktop:window-focus', focused);
}

async function createMainWindow(): Promise<BrowserWindow> {
  rendererReady = false;
  rendererDocumentReady = false;
  notificationService?.resetContext();
  const window = new BrowserWindow({
    ...resolveDesktopWindowChrome(process.platform),
    width: 1440,
    height: 960,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: displayName,
    // macOS gets the liquid-glass frame: a fully transparent base over the
    // system under-window vibrancy; the renderer's --bg-frame carries the
    // theme tint at the user's opacity. Other platforms keep the
    // theme-matched opaque flash color.
    backgroundColor: process.platform === 'darwin' ? '#00000000' : windowBackground(),
    ...(process.platform === 'darwin'
      // Initial material; the renderer corrects both material and
      // nativeTheme.themeSource to the resolved theme via
      // desktop:set-frame-vibrancy right after load.
      ? { vibrancy: 'under-window' as const, visualEffectState: 'active' as const }
      : {}),
    webPreferences: {
      preload: preloadPath,
      additionalArguments: [
        `--gian-desktop-variant=${applicationIdentity.variant}`,
        `--gian-desktop-signed-release=${signedProductionRelease ? 'true' : 'false'}`,
        `--gian-desktop-version=${app.getVersion()}`,
      ],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
      spellcheck: true,
    },
  });
  window.on('page-title-updated', event => {
    event.preventDefault();
    window.setTitle(displayName);
  });
  if (applicationIdentity.name !== 'Gian') {
    window.webContents.on('did-finish-load', () => {
      void window.webContents.executeJavaScript(`document.title = ${JSON.stringify(applicationIdentity.name)}`).catch(() => {});
    });
  }
  mainWindow = window;
  const reportFocus = () => { reportWindowFocus(window); };
  window.on('focus', reportFocus);
  window.on('blur', reportFocus);
  window.on('show', reportFocus);
  window.on('hide', reportFocus);
  window.on('minimize', reportFocus);
  window.on('restore', reportFocus);
  const controller = new BrowserController({
    window,
    hostUrl: targets.hostUrl,
    desktopToken,
    stateStore: new FileBrowserStateStore(join(app.getPath('userData'), 'browser-state.json')),
    extensionStore: new FileBrowserExtensionStore(
      join(app.getPath('userData'), 'browser-extensions.json'),
    ),
    pickExtensionDirectory: async () => {
      const smokeExtension = resolveBrowserSmokeExtensionDirectory({
        packaged: app.isPackaged,
        userDataPath: app.getPath('userData'),
        candidate: process.env.GIAN_DESKTOP_SMOKE_EXTENSION_DIR,
      });
      if (smokeExtension) return smokeExtension;
      const result = await dialog.showOpenDialog(window, {
        title: 'Load unpacked Browser extension',
        properties: ['openDirectory'],
      });
      return result.canceled ? null : result.filePaths[0] ?? null;
    },
    prepareDownload: (item, filename) => {
      const smokeTarget = resolveBrowserSmokeDownloadDirectory({
        packaged: app.isPackaged,
        userDataPath: app.getPath('userData'),
        candidate: process.env.GIAN_DESKTOP_SMOKE_DOWNLOAD_DIR,
      });
      if (smokeTarget) {
        item.setSavePath(join(smokeTarget, filename));
        return;
      }
      item.setSaveDialogOptions({
        title: 'Save Download',
        defaultPath: join(app.getPath('downloads'), filename),
      });
    },
    revealPath: path => shell.showItemInFolder(path),
    openExternalUrl: openExternal,
    onTabsChanged: tabs => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('desktop:browser:tabs', tabs);
      }
    },
    onState: (tabId, state) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('desktop:browser:state', tabId, state);
      }
    },
    onFind: (tabId, result) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('desktop:browser:find-result', tabId, result);
      }
    },
    onFindRequested: tabId => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('desktop:browser:find-requested', tabId);
      }
    },
    onAddressRequested: tabId => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('desktop:browser:address-requested', tabId);
      }
    },
    onTabCycleRequested: (tabId, direction) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('desktop:browser:tab-cycle-requested', tabId, direction);
      }
    },
    onDownloadsChanged: snapshot => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('desktop:browser:downloads', snapshot);
      }
    },
    onPermissionsChanged: snapshot => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('desktop:browser:permissions', snapshot);
      }
    },
    onExtensionsChanged: snapshot => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('desktop:browser:extensions', snapshot);
      }
    },
    onPresentationRequested: tabId => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('desktop:browser:presentation-requested', tabId);
      }
    },
    onElement: (tabId, capture) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('desktop:browser:element', tabId, capture);
      }
    },
  });
  browserController = controller;
  const cdpEndpoint = new BrowserCdpEndpoint(controller);
  const agentBrowser = new AgentBrowserDriver({
    cdpEndpoint: tabId => cdpEndpoint.websocketForTab(tabId),
    artifactDirectory: join(app.getPath('userData'), 'browser-artifacts'),
    resourcesDirectory: process.resourcesPath,
  });
  if (await agentBrowser.available()) {
    await cdpEndpoint.start();
    browserCdpEndpoint = cdpEndpoint;
  }
  browserAutomationService = new BrowserAutomationService(controller, agentBrowser);

  hardenWebContents(window.webContents);
  installDesktopTitlebar(window, titlebarCss, error => {
    console.error('[desktop] failed to install titlebar styles', error);
  });
  window.webContents.on(
    'did-start-navigation',
    (_event, url, _isInPlace, isMainFrame) => {
      if (
        isMainFrame
        && (isTrustedDesktopUrl(url, targets) || url.startsWith('file:'))
      ) {
        screenshotController?.invalidateTarget();
      }
      if (mainWindow === window && isMainFrame) {
        rendererReady = false;
        rendererDocumentReady = false;
        notificationService?.resetContext();
      }
    },
  );
  window.webContents.on('dom-ready', () => {
    if (mainWindow === window) rendererDocumentReady = true;
    // The start pages have a zoom of their own.
    centreWindowControls(window);
  });
  window.webContents.on('render-process-gone', () => {
    screenshotController?.invalidateTarget();
    if (mainWindow !== window) return;
    rendererReady = false;
    rendererDocumentReady = false;
    notificationService?.setContext({ visibleSessionId: null, visibleSurfaces: [] });
    // Not inside this event: a load that starts here takes the whole app down.
    setImmediate(() => { recoverPage(pageRecovery.crashed()); });
  });
  window.on('unresponsive', () => {
    if (mainWindow !== window) return;
    notificationService?.setContext({ visibleSessionId: null, visibleSurfaces: [] });
  });
  window.webContents.on('did-create-window', child => {
    hardenWebContents(child.webContents);
  });
  window.once('ready-to-show', () => { showWindowIfAlive(window, desktopQuitting); });
  window.on('closed', () => {
    screenshotController?.invalidateTarget();
    remoteTransport?.close();
    remoteTransport = null;
    if (browserCdpEndpoint) void browserCdpEndpoint.close().catch(() => {});
    browserCdpEndpoint = null;
    controller.destroy();
    if (browserAutomationService) browserAutomationService = null;
    if (browserController === controller) browserController = null;
    if (mainWindow === window) mainWindow = null;
    if (mainWindow === null) {
      rendererReady = false;
      rendererDocumentReady = false;
      notificationService?.setWindowFocused(false);
    }
    notificationService?.setContext({ visibleSessionId: null, visibleSurfaces: [] });
  });

  await loadGianSurface(window);
  showWindowIfAlive(window, desktopQuitting);
  return window;
}

ipcMain.handle('desktop:remote-transport:request', async (event, input: RemoteNativeRequest) => {
  if (!isMainWindowSender(event.sender)) throw new Error('remote caller denied');
  return desktopRemoteTransport().request(input);
});
ipcMain.handle('desktop:remote-transport:cancel', (event, id: unknown) => {
  if (!isMainWindowSender(event.sender) || typeof id !== 'string') return false;
  return desktopRemoteTransport().cancelRequest(id);
});
ipcMain.handle('desktop:remote-transport:open-socket', async (event, origin: unknown) => {
  if (!isMainWindowSender(event.sender) || typeof origin !== 'string') throw new Error('remote caller denied');
  return desktopRemoteTransport().openSocket(origin);
});
ipcMain.handle('desktop:remote-transport:send-socket', (event, id: unknown, data: unknown) => {
  if (!isMainWindowSender(event.sender) || typeof id !== 'string' || typeof data !== 'string') return false;
  return desktopRemoteTransport().sendSocket(id, data);
});
ipcMain.handle('desktop:remote-transport:close-socket', (event, id: unknown) => {
  if (!isMainWindowSender(event.sender) || typeof id !== 'string') return false;
  return desktopRemoteTransport().closeSocket(id);
});

ipcMain.handle('desktop:retry-connection', async event => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return false;
  return loadGianSurface(mainWindow);
});

ipcMain.handle('desktop:open-logs', async event => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return 'denied';
  return shell.openPath(logDirectory());
});

// Option-click on a web link (0.8.3 WS-1). The handler parses the URL again
// and hands only http(s) to the OS; everything else is refused.
ipcMain.handle('desktop:open-external-url', createOpenExternalLinkHandler({
  isTrustedSender: isMainWindowSender,
  openExternal: url => shell.openExternal(url),
  onError: error => console.error('[desktop] failed to open a link in the default browser', error),
}));

// Quick Look (0.7.0): the macOS previewer shows documents the app cannot
// render itself (spreadsheets, slides, PDFs, media). Only an existing local
// regular file is ever handed over; nothing else is opened or executed.
ipcMain.handle('desktop:quick-look', (event, path: unknown) => {
  if (!mainWindow || !isMainWindowSender(event.sender)) return 'denied';
  if (process.platform !== 'darwin') return 'unsupported';
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return 'invalid';
  try {
    if (!statSync(path).isFile()) return 'invalid';
  } catch {
    return 'missing';
  }
  mainWindow.previewFile(path, basename(path));
  return 'shown';
});

ipcMain.handle('desktop:restart-app', async event => {
  if (!isMainWindowSender(event.sender)) {
    console.error('[desktop] restart rejected from a non-main renderer');
    return false;
  }
  return runAfterManagedHostExit(() => {
    // Reply to the renderer before quitting. GianDev's Host is externally
    // owned, so the drain above is an immediate no-op in development.
    app.relaunch();
    setTimeout(() => { app.quit(); }, 100);
    return true;
  });
});

ipcMain.handle('desktop:zoom:get', event => {
  if (!isMainWindowSender(event.sender)) return null;
  return currentMainWindowZoom();
});

ipcMain.handle('desktop:zoom:set', (event, percent: unknown) => {
  if (!isMainWindowSender(event.sender)) return null;
  return setMainWindowZoom(percent);
});

const computerUsePermissionDependencies = {
  openSettings: (pane: 'Privacy_ScreenCapture' | 'Privacy_Accessibility') =>
    shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`),
};

ipcMain.handle('desktop:computer-use:request-permissions', event => {
  if (!isMainWindowSender(event.sender)) return { supported: false };
  return requestComputerUsePermissions(process.platform, findCuaDriver, computerUseController?.runProbe);
});

ipcMain.handle('desktop:computer-use:open-permission-settings', event => {
  if (!isMainWindowSender(event.sender)) return { supported: false };
  return openComputerUsePermissionSettings(computerUsePermissionDependencies);
});

ipcMain.handle('desktop:resources:pick', async event => {
  if (!mainWindow || !isMainWindowSender(event.sender)) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Add files and folders',
    buttonLabel: 'Add',
    properties: ['openFile', 'openDirectory', 'multiSelections', 'createDirectory'],
  });
  if (result.canceled) return { resources: [], rejectedFiles: [] };
  return readPickedComposerResources(result.filePaths);
});

// The IM composer's "+": files and folders as their absolute paths (nothing
// read or copied; see local-files.ts).
ipcMain.handle('desktop:files:pick', async event => {
  if (!mainWindow || !isMainWindowSender(event.sender)) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Add files and folders',
    buttonLabel: 'Add',
    properties: ['openFile', 'openDirectory', 'multiSelections'],
  });
  if (result.canceled) return { paths: [], rejected: [] };
  return readLocalPaths(result.filePaths);
});

ipcMain.handle('desktop:files:pick-program', (event, options: unknown) => {
  const parent = mainWindow;
  if (!parent) return null;
  return pickProgram(event, options, isMainWindowSender, settings => dialog.showOpenDialog(parent, settings));
});

// Where somebody lets Gian read Desktop, Documents and Downloads after all.
ipcMain.handle('desktop:files:open-privacy-settings', async event => {
  if (!isMainWindowSender(event.sender) || process.platform !== 'darwin') return false;
  await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders');
  return true;
});

// A dropped or pasted thing: a file or a folder (see local-kinds.ts).
ipcMain.handle('desktop:files:kinds', (event, paths: unknown) => (isMainWindowSender(event.sender) ? localKinds(paths) : null));

ipcMain.handle('desktop:screenshot:set-target', (event, value: unknown) => {
  if (!isMainWindowSender(event.sender) || !screenshotController) return false;
  if (value === null) {
    screenshotController.setTarget(null);
    return true;
  }
  const target = normalizeScreenshotTarget(value);
  if (!target) return false;
  screenshotController.setTarget(target);
  return true;
});

ipcMain.handle('desktop:screenshot:start', (event, value?: unknown) => {
  if (!isMainWindowSender(event.sender) || !screenshotController) {
    return { ok: false, error: 'capture-failed' };
  }
  if (value === undefined) return screenshotController.start();
  if (value && typeof value === 'object') {
    const { kind, channelId, rootId } = value as Record<string, unknown>;
    if (kind === 'im' && isScreenshotText(channelId, 512) && (rootId == null || isScreenshotText(rootId, 512))) {
      return screenshotController.start({ kind, channelId, rootId: rootId ?? null });
    }
  }
  return { ok: false, error: 'no-target' };
});

ipcMain.handle('desktop:screenshot:get-state', event => {
  if (!isMainWindowSender(event.sender)) return null;
  return screenshotController?.getState() ?? {
    shortcut: screenshotShortcutForPlatform(process.platform),
    shortcutRegistered: false,
    capturing: false,
  };
});

ipcMain.handle('desktop:screenshot:get-preferences', event => {
  if (!isMainWindowSender(event.sender)) return null;
  return { ...screenshotPreferences };
});

ipcMain.handle('desktop:screenshot:set-preferences', (event, value: unknown) => {
  if (!isMainWindowSender(event.sender) || !screenshotPreferencesStore) {
    return { ...screenshotPreferences };
  }
  const previousShortcut = screenshotPreferences.shortcut;
  screenshotPreferences = sanitizeScreenshotPreferences(value, screenshotPreferences);
  screenshotPreferencesStore.save(screenshotPreferences);
  // A remap (or reset to the platform default, null) rebinds the live
  // controller; the renderer learns the outcome through getState().
  if (screenshotController && screenshotPreferences.shortcut !== previousShortcut) {
    screenshotController.setShortcut(
      screenshotPreferences.shortcut ?? screenshotShortcutForPlatform(process.platform),
    );
  }
  return { ...screenshotPreferences };
});

ipcMain.on('desktop:screenshot-overlay:painted', (event, report: unknown) => {
  screenshotController?.markOverlayPainted(event.sender.id, report);
});

ipcMain.handle('desktop:screenshot-overlay:claim', (event, captureId: unknown) =>
  screenshotController?.claimFromOverlay(event.sender.id, captureId) ?? false);

ipcMain.handle('desktop:screenshot-overlay:cancel', event =>
  screenshotController?.cancelFromOverlay(event.sender.id) ?? false);

ipcMain.handle(
  'desktop:screenshot-overlay:complete',
  (event, captureId: unknown, bytes: unknown) =>
    screenshotController?.completeFromOverlay(event.sender.id, captureId, bytes) ?? false,
);

ipcMain.handle('desktop:screenshot-pin:get-image', event =>
  screenshotController?.pins.takeImage(event.sender.id) ?? null);

ipcMain.on('desktop:screenshot-pin:ready', event => {
  screenshotController?.pins.markReady(event.sender.id);
});

ipcMain.on('desktop:screenshot-pin:drag', (event, phase: unknown) => {
  screenshotController?.pins.drag(event.sender.id, phase);
});

ipcMain.on('desktop:screenshot-pin:close', event => {
  screenshotController?.pins.close(event.sender.id);
});

ipcMain.handle('desktop:set-dock-icon', (event, dataUrl: unknown) => {
  if (devArtifact) return false; // Keep the packaged DEV badge instead of the Web theme icon.
  const dock = app.dock;
  if (
    process.platform !== 'darwin'
    || !dock
    || !mainWindow
    || event.sender !== mainWindow.webContents
    || typeof dataUrl !== 'string'
    || dataUrl.length > 4_000_000
    || !dataUrl.startsWith('data:image/png;base64,')
  ) {
    return false;
  }

  const icon = nativeImage.createFromDataURL(dataUrl);
  if (icon.isEmpty()) return false;
  dock.setIcon(icon);
  return true;
});

// The glass frame's vibrancy follows the resolved APP theme, not the OS:
// themeSource pins the window material's appearance (adaptive materials like
// 'sidebar'/'under-window' otherwise track the OS — OS dark muddied
// Light/Warm, OS light washed Dark to grey; Owner 2026-09-24), and 'sidebar'
// gives Dark its deep glass while 'under-window' stays a light frost.
// A System app theme is the exception: themeSource stays 'system' so the
// renderer's prefers-color-scheme keeps tracking the OS.
ipcMain.handle('desktop:set-frame-vibrancy', (event, theme: unknown, system: unknown) => {
  if (
    process.platform !== 'darwin'
    || !mainWindow
    || event.sender !== mainWindow.webContents
    || (theme !== 'light' && theme !== 'warm' && theme !== 'dark')
    || typeof system !== 'boolean'
  ) {
    return false;
  }
  nativeTheme.themeSource = system ? 'system' : theme === 'dark' ? 'dark' : 'light';
  mainWindow.setVibrancy(theme === 'dark' ? 'sidebar' : 'under-window');
  return true;
});

ipcMain.handle('desktop:navigation:ready', event => {
  if (!isMainWindowSender(event.sender) || !rendererDocumentReady) return null;
  rendererReady = true;
  if (mainWindow) reportWindowFocus(mainWindow);
  const delivered = pendingNavigationTarget;
  // Returning this object is delivery. A newer pending target is a different
  // object, so an older click cannot mark that newer generation read.
  if (delivered) markDeliveredInboxRead(delivered);
  return delivered;
});

ipcMain.handle('desktop:navigation:ack', (event, target: unknown) => {
  if (!isMainWindowSender(event.sender)) return false;
  if (navigationTargetsEqual(pendingNavigationTarget, target)) {
    pendingNavigationTarget = null;
    return true;
  }
  return false;
});

ipcMain.handle('desktop:notifications:get-state', event => {
  if (!isMainWindowSender(event.sender)) return DISABLED_NOTIFICATION_STATE;
  return notificationService?.getState() ?? DISABLED_NOTIFICATION_STATE;
});

ipcMain.handle('desktop:notifications:update-preferences', (event, value: unknown) => {
  if (!isMainWindowSender(event.sender)) return DISABLED_NOTIFICATION_STATE;
  try {
    return notificationService?.updatePreferences(value) ?? DISABLED_NOTIFICATION_STATE;
  } catch {
    console.warn('[desktop] failed to persist notification preferences');
    return notificationService?.getState() ?? DISABLED_NOTIFICATION_STATE;
  }
});

ipcMain.handle('desktop:notifications:set-context', (event, value: unknown) => {
  if (
    !isMainWindowSender(event.sender)
    || !rendererReady
    || !value
    || typeof value !== 'object'
  ) return false;
  // Focus is computed here in the main process; the renderer only reports
  // which Session is visible (a renderer-supplied focus flag would be dead
  // state overwritten at this boundary).
  notificationService?.setWindowFocused(mainWindow?.isFocused() ?? false);
  const record = value as Record<string, unknown>;
  // `visibleSurfaces` (R-UI4) and `locale` (0.6.7) are additive on this existing
  // channel. Omitted or invalid locale keeps the persisted choice; when
  // `visibleSurfaces` is provided, Main suppresses exclusively by what is on screen.
  notificationService?.setContext(desktopNotificationContextFromIpc(record));
  return true;
});

ipcMain.handle('desktop:notifications:open-settings', async event => {
  if (!isMainWindowSender(event.sender) || process.platform !== 'darwin') return false;
  await shell.openExternal(
    'x-apple.systempreferences:com.apple.Notifications-Settings.extension',
  );
  return true;
});

ipcMain.handle('desktop:updater:get-state', event => {
  if (!isMainWindowSender(event.sender)) return DISABLED_UPDATE_STATE;
  return appUpdateController?.getState() ?? DISABLED_UPDATE_STATE;
});

ipcMain.handle('desktop:updater:check', async event => {
  if (!isMainWindowSender(event.sender)) {
    return { trigger: 'manual', state: DISABLED_UPDATE_STATE };
  }
  return appUpdateController?.checkForUpdates('manual')
    ?? { trigger: 'manual', state: DISABLED_UPDATE_STATE };
});

ipcMain.handle('desktop:updater:install', async event => {
  if (!isMainWindowSender(event.sender)) return false;
  const controller = appUpdateController;
  if (!controller || controller.getState().status !== 'downloaded') return false;
  return runAfterManagedHostExit(() => controller.install());
});

const EMPTY_BROWSER_STATE: GianBrowserState = {
  url: '',
  title: '',
  loading: false,
  canGoBack: false,
  canGoForward: false,
  canOpenExternal: false,
  inspecting: false,
  zoomFactor: 1,
};

ipcMain.handle('desktop:browser:get-state', (event, tabId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return EMPTY_BROWSER_STATE;
  return browserController?.getState(tabId) ?? EMPTY_BROWSER_STATE;
});

ipcMain.handle('desktop:browser:create-tab', (event, input: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserCreateTabInput(input)) return null;
  return browserController?.createTab(input ?? {}) ?? null;
});

ipcMain.handle('desktop:browser:list-tabs', event => {
  if (!isMainWindowSender(event.sender)) return { revision: 0, tabs: [] };
  return browserController?.listTabs() ?? { revision: 0, tabs: [] };
});

ipcMain.handle('desktop:browser:list-downloads', event => {
  if (!isMainWindowSender(event.sender)) return { revision: 0, downloads: [] };
  return browserController?.listDownloads() ?? { revision: 0, downloads: [] };
});

ipcMain.handle('desktop:browser:cancel-download', (event, downloadId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(downloadId)) return false;
  return browserController?.cancelDownload(downloadId) ?? false;
});

ipcMain.handle('desktop:browser:reveal-download', (event, downloadId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(downloadId)) return false;
  return browserController?.revealDownload(downloadId) ?? false;
});

ipcMain.handle('desktop:browser:list-permission-requests', event => {
  if (!isMainWindowSender(event.sender)) return { revision: 0, requests: [] };
  return browserController?.listPermissionRequests() ?? { revision: 0, requests: [] };
});

ipcMain.handle(
  'desktop:browser:respond-permission',
  (event, requestId: unknown, decision: unknown) => {
    if (!isMainWindowSender(event.sender)
      || !isBrowserTabId(requestId)
      || typeof decision !== 'string'
      || !['allow_once', 'allow_always', 'deny'].includes(decision)) return false;
    return browserController?.respondPermission(
      requestId,
      decision as import('@gian/shared').GianBrowserPermissionDecision,
    ) ?? false;
  },
);

ipcMain.handle('desktop:browser:list-extensions', event => {
  if (!isMainWindowSender(event.sender)) return { revision: 0, extensions: [] };
  return browserController?.listExtensions() ?? { revision: 0, extensions: [] };
});

ipcMain.handle('desktop:browser:install-extension', async event => {
  if (!isMainWindowSender(event.sender)) return null;
  return browserController?.installExtension() ?? null;
});

ipcMain.handle(
  'desktop:browser:set-extension-enabled',
  async (event, extensionKey: unknown, enabled: unknown) => {
    if (!isMainWindowSender(event.sender)
      || !isBrowserTabId(extensionKey)
      || typeof enabled !== 'boolean') return false;
    return browserController?.setExtensionEnabled(extensionKey, enabled) ?? false;
  },
);

ipcMain.handle('desktop:browser:remove-extension', async (event, extensionKey: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(extensionKey)) return false;
  return browserController?.removeExtension(extensionKey) ?? false;
});

ipcMain.handle('desktop:browser:configure', (event, preferences: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserPreferences(preferences)) return false;
  return browserController?.configure(preferences) ?? false;
});

ipcMain.handle('desktop:browser:navigate', async (event, tabId: unknown, url: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId) || typeof url !== 'string' || url.length > 16_384) {
    return EMPTY_BROWSER_STATE;
  }
  return browserController?.navigate(tabId, url) ?? EMPTY_BROWSER_STATE;
});

ipcMain.handle('desktop:browser:open-project', async (event, tabId: unknown, target: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId) || !isBrowserProjectTarget(target)) {
    return EMPTY_BROWSER_STATE;
  }
  return browserController?.openProject(tabId, target) ?? EMPTY_BROWSER_STATE;
});

ipcMain.handle('desktop:browser:back', (event, tabId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return EMPTY_BROWSER_STATE;
  return browserController?.goBack(tabId) ?? EMPTY_BROWSER_STATE;
});

ipcMain.handle('desktop:browser:forward', (event, tabId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return EMPTY_BROWSER_STATE;
  return browserController?.goForward(tabId) ?? EMPTY_BROWSER_STATE;
});

ipcMain.handle('desktop:browser:reload', (event, tabId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return EMPTY_BROWSER_STATE;
  return browserController?.reload(tabId) ?? EMPTY_BROWSER_STATE;
});

ipcMain.handle('desktop:browser:recover', async (event, tabId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return EMPTY_BROWSER_STATE;
  return browserController?.recover(tabId) ?? EMPTY_BROWSER_STATE;
});

ipcMain.handle('desktop:browser:stop', (event, tabId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return EMPTY_BROWSER_STATE;
  return browserController?.stop(tabId) ?? EMPTY_BROWSER_STATE;
});

const alignmentTap = createAlignmentTap(join(process.resourcesPath, 'runtime', HAPTICS_ADDON));
listenForAlignment(ipcMain, isMainWindowSender, alignmentTap);
followMacClock({
  read: (key, type) => (process.platform === 'darwin' ? systemPreferences.getUserDefault(key, type) : undefined),
  systemLocale: () => app.getSystemLocale(),
  send: hours => { for (const window of BrowserWindow.getAllWindows()) window.webContents.send(CLOCK_CHANGED_CHANNEL, hours); },
  signals: [
    check => { if (process.platform === 'darwin') systemPreferences.subscribeLocalNotification('NSCurrentLocaleDidChangeNotification', check); },
    check => app.on('browser-window-focus', check),
  ],
  answer: hours => ipcMain.on(CLOCK_CHANNEL, event => { event.returnValue = hours(); }),
});
// Once the start is over, and before a drag needs it.
void app.whenReady().then(() => setTimeout(alignmentTap.prepare, 5_000));

ipcMain.on('desktop:browser:find', (event, tabId: unknown, text: unknown, options: unknown) => {
  if (!isMainWindowSender(event.sender)
    || !isBrowserTabId(tabId)
    || typeof text !== 'string'
    || text.length > 2_048
    || !isBrowserFindOptions(options)) return;
  browserController?.findInPage(tabId, text, options ?? {});
});

ipcMain.handle('desktop:browser:stop-find', (event, tabId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return false;
  return browserController?.stopFindInPage(tabId) ?? false;
});

ipcMain.handle('desktop:browser:open-devtools', (event, tabId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return false;
  return browserController?.openDevTools(tabId) ?? false;
});

ipcMain.handle('desktop:browser:set-layout', (event, tabId: unknown, bounds: unknown, visible: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId) || !isBrowserBounds(bounds) || typeof visible !== 'boolean') {
    return null;
  }
  return browserController?.setLayout(tabId, bounds, visible) ?? null;
});

ipcMain.handle('desktop:browser:capture-frame', (event, tabId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return null;
  return browserController?.captureFrame(tabId) ?? null;
});

// Composer-context captures run through the Browser automation service so the
// renderer receives the same bounded, main-sanitized artifacts the agent's
// browser.snapshot / browser.screenshot tools produce (ADR-0039). Any failure
// (no page, DevTools/inspection holding the page, capture error) becomes null.
ipcMain.handle('desktop:browser:capture-page-snapshot', async (event, tabId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return null;
  if (!browserAutomationService) return null;
  try {
    const result = await browserAutomationService.call(
      'browser.snapshot',
      { tab_id: tabId },
      { callerId: 'browser-panel', sessionId: null },
    );
    return {
      url: result.url,
      title: result.title,
      tree: result.tree,
      truncated: result.truncated,
      snapshotId: result.snapshot_id,
    };
  } catch {
    return null;
  }
});

ipcMain.handle('desktop:browser:capture-page-screenshot', async (event, tabId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return null;
  if (!browserAutomationService) return null;
  try {
    const result = await browserAutomationService.call(
      'browser.screenshot',
      { tab_id: tabId },
      { callerId: 'browser-panel', sessionId: null },
    );
    return {
      mimeType: result.mime_type,
      base64: result.base64,
      width: result.width,
      height: result.height,
    };
  } catch {
    return null;
  }
});

ipcMain.handle('desktop:browser:open-external', async (event, tabId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return false;
  return browserController?.openExternal(tabId) ?? false;
});

ipcMain.handle('desktop:browser:set-background', (event, tabId: unknown, color: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return false;
  if (typeof color !== 'string' || color.length === 0 || color.length > 128) return false;
  return browserController?.setBackground(tabId, color) ?? false;
});

ipcMain.handle('desktop:browser:set-zoom', (event, tabId: unknown, factor: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return EMPTY_BROWSER_STATE;
  if (typeof factor !== 'number' || !Number.isFinite(factor)) return EMPTY_BROWSER_STATE;
  return browserController?.setZoom(tabId, factor) ?? EMPTY_BROWSER_STATE;
});

ipcMain.handle('desktop:browser:close-tab', (event, tabId: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId)) return false;
  return browserController?.closeTab(tabId) ?? false;
});

ipcMain.handle('desktop:browser:clear-data', async event => {
  if (!isMainWindowSender(event.sender)) return false;
  return browserController?.clearData() ?? false;
});

ipcMain.handle('desktop:browser:set-inspect-mode', async (event, tabId: unknown, enabled: unknown) => {
  if (!isMainWindowSender(event.sender) || !isBrowserTabId(tabId) || typeof enabled !== 'boolean') {
    return EMPTY_BROWSER_STATE;
  }
  return browserController?.setInspectMode(tabId, enabled) ?? EMPTY_BROWSER_STATE;
});

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (desktopReplacementPending()) return;
    if (!environmentSelected) return;
    if (screenshotController?.getState().capturing) return;
    if (!mainWindow || mainWindow.isDestroyed()) {
      void ensureMainWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    if (devArtifact) {
      // Packaged GianDev boots directly in dev mode without an environment picker,
      // while preserving explicit isolated multi-instance overrides and never
      // touching production ~/.gian.
      const resolvedDev = resolveDevStartupEnvironment(process.env, homedir());
      process.env['GIAN_DATA_DIR'] = resolvedDev.dataDir;
      displayName = resolvedDev.title;
      productionDataSelected = resolvedDev.productionDataSelected;
      environmentSelected = true;
    }
    installDesktopRequestBoundary();
    initializeDesktopServices();
    screenshotPreferencesStore = new FileScreenshotPreferenceStore(
      join(app.getPath('userData'), 'screenshot-preferences.json'),
    );
    screenshotPreferences = screenshotPreferencesStore.load();
    screenshotController = createScreenshotController();
    buildApplicationMenu();
    const opening = ensureMainWindow();
    // While the Host is starting. Making the overlays blocks this process for a
    // moment, so the first page gets on screen before that.
    mainWindow?.once('ready-to-show', () => { setTimeout(warmUpScreenshots, 250); });
    await opening;
    if (process.platform === 'darwin' && isLocalMenubarOrigin(targets.hostUrl) && isLocalMenubarOrigin(targets.webUrl)) {
      menubarController = new MenubarController({
        webUrl: targets.webUrl,
        hostUrl: targets.hostUrl,
        preloadPath: join(currentDir, 'menubar-preload.cjs'),
        iconPath: join(app.getAppPath(), 'resources', 'gian-menubarTemplate.png'),
        preferencesPath: join(app.getPath('userData'), 'menubar-preferences.json'),
        desktopToken, tokenHeader: DESKTOP_TOKEN_HEADER,
        request: async (path, body) => {
          const url = new URL(path, targets.hostUrl);
          if (url.origin !== new URL(targets.hostUrl).origin || !url.pathname.startsWith('/api/')) {
            throw new Error('Invalid menubar Host route');
          }
          const headers: Record<string, string> = {};
          if (desktopToken) headers[DESKTOP_TOKEN_HEADER] = desktopToken;
          const cookies = await session.defaultSession.cookies.get({ url: targets.hostUrl, name: 'gian_session' });
          const cookie = cookies.find(item => item.name === 'gian_session');
          if (cookie) headers.Cookie = `gian_session=${cookie.value}`;
          if (body !== undefined) headers['Content-Type'] = 'application/json';
          const response = await session.defaultSession.fetch(url.href, { method: body === undefined ? 'GET' : 'POST',
            headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            redirect: 'error', signal: AbortSignal.timeout(menubarRequestTimeout(url.pathname, body === undefined ? 'GET' : 'POST')) });
          if (!response.ok) throw new Error('Menubar Host unavailable');
          return response.json();
        },
        navigate: async target => {
          if (target.turn === null || desktopReplacementPending()) throw new Error('Navigation unavailable');
          await activateDesktopNavigation({ type: 'session', sessionId: target.session_id,
            turn: target.turn, kind: target.interaction_id === null ? 'turn-completed' : 'approval', target });
          if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Navigation unavailable');
        },
        quit: () => app.quit(),
      });
    }
    screenshotController.registerShortcut();
    warmUpScreenshots();
    attentionClient?.start();

    app.on('activate', () => {
      // Do not recreate windows or restart the Host during native staging.
      if (desktopReplacementPending()) return;
      if (screenshotController?.getState().capturing) return;
      if (!mainWindow || mainWindow.isDestroyed()) void ensureMainWindow();
    });
  }).catch(error => {
    console.error('[desktop] failed to start', error);
    app.quit();
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', event => {
  // An OS quit arriving while a restart/update preflight is draining must not
  // start a second shutdown path. It is kept until the Host has ended. Once
  // armed, the Host is already confirmed gone and the replacement-triggered
  // quit may proceed normally.
  if (managedHostReplacementGate.isDraining()) {
    heldQuit.hold();
    event.preventDefault();
    return;
  }
  desktopQuitting = true;
  stopDesktopServicesForExit();
  const disposeDesktopResources = () => {
    disposeScreenshotController();
    const broker = githubReleaseBroker;
    githubReleaseBroker = null;
    if (broker) void broker.close();
    const browserBroker = browserUseBroker;
    browserUseBroker = null;
    if (browserBroker) void browserBroker.close();
    computerUseController?.emergencyStop();
    computerUseController = null;
    const computerBroker = computerUseBroker;
    computerUseBroker = null;
    if (computerBroker) void computerBroker.close();
  };
  const preventQuit = managedHostQuitGate.intercept(managedHost, {
    onReleased: () => {
      disposeDesktopResources();
      app.quit();
    },
    onBlocked: () => {
      desktopQuitting = false;
      attentionClient?.start();
      menubarController?.resume();
      appUpdateController?.start();
      recoverPage(pageRecovery.resume());
      showUnsafeQuitBlocked();
    },
  });
  if (preventQuit) event.preventDefault();
  else disposeDesktopResources();
});

app.on('will-quit', () => {
  menubarController?.dispose();
  menubarController = null;
  // before-quit can still be cancelled and then resumes this service.
  // Handles close only once quit actually proceeds.
  notificationService?.close();
  appUpdateController?.confirmInstallQuit();
});

function isBrowserBounds(value: unknown): value is GianBrowserBounds {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<GianBrowserBounds>;
  return typeof candidate.x === 'number'
    && typeof candidate.y === 'number'
    && typeof candidate.width === 'number'
    && typeof candidate.height === 'number';
}

function navigationTargetsEqual(
  expected: DesktopNavigationTarget | null,
  actual: unknown,
): boolean {
  if (!expected || !actual || typeof actual !== 'object') return false;
  const candidate = actual as Record<string, unknown>;
  if (expected.type !== candidate.type) return false;
  if (expected.type === 'settings') return candidate.section === expected.section;
  if (expected.type === 'tab') return candidate.action === expected.action;
  return desktopNavigationTargetsEqual(expected, actual);
}

function isBrowserTabId(value: unknown): value is string {
  return typeof value === 'string'
    && value === value.trim()
    && value.length > 0
    && value.length <= 256;
}

function isBrowserCreateTabInput(
  value: unknown,
): value is import('@gian/shared').GianBrowserCreateTabInput | undefined {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !['tabId', 'activate', 'sourceSessionId'].includes(key))) return false;
  if (input.tabId !== undefined && !isBrowserTabId(input.tabId)) return false;
  if (input.activate !== undefined && typeof input.activate !== 'boolean') return false;
  return input.sourceSessionId === undefined
    || input.sourceSessionId === null
    || isBrowserTabId(input.sourceSessionId);
}

function isBrowserFindOptions(
  value: unknown,
): value is import('@gian/shared').GianBrowserFindOptions | undefined {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const options = value as Record<string, unknown>;
  if (Object.keys(options).some(key => !['forward', 'findNext', 'matchCase'].includes(key))) return false;
  return Object.values(options).every(item => typeof item === 'boolean');
}

function isBrowserPreferences(
  value: unknown,
): value is import('@gian/shared').GianBrowserPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const preferences = value as Record<string, unknown>;
  if (Object.keys(preferences).some(key => ![
    'home_page',
    'restore_last_page',
    'external_links',
  ].includes(key))) return false;
  return typeof preferences.home_page === 'string'
    && preferences.home_page.length <= 4_096
    && typeof preferences.restore_last_page === 'boolean'
    && (preferences.external_links === 'gian' || preferences.external_links === 'system');
}

function isBrowserProjectTarget(value: unknown): value is GianBrowserProjectTarget {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.absolutePath === 'string') {
    return candidate.absolutePath.length > 0
      && candidate.absolutePath.length <= 16_384
      && candidate.absolutePath.startsWith('/')
      && candidate.workingTreeId === undefined
      && candidate.path === undefined;
  }
  return typeof candidate.workingTreeId === 'string'
    && candidate.workingTreeId.length > 0
    && candidate.workingTreeId.length <= 512
    && typeof candidate.path === 'string'
    && candidate.path.length > 0
    && candidate.path.length <= 16_384;
}

function isScreenshotText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.length <= maxLength;
}

function normalizeScreenshotTarget(value: unknown): GianScreenshotTarget | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (!isScreenshotText(candidate['label'], 256)) return null;

  if (candidate['kind'] === 'session') {
    if (!isScreenshotText(candidate['sessionId'], 512)) return null;
    return {
      kind: 'session',
      sessionId: candidate['sessionId'],
      label: candidate['label'],
    };
  }

  if (
    candidate['kind'] !== 'new-session'
    || !candidate['scope']
    || typeof candidate['scope'] !== 'object'
    || Array.isArray(candidate['scope'])
  ) return null;
  const scope = candidate['scope'] as Record<string, unknown>;
  if (
    (scope['kind'] !== 'workspace' && scope['kind'] !== 'task')
    || !isScreenshotText(scope['id'], 512)
    || (scope['environmentId'] !== undefined && !isScreenshotText(scope['environmentId'], 128))
  ) return null;
  return {
    kind: 'new-session',
    scope: { kind: scope['kind'], id: scope['id'],
      ...(typeof scope['environmentId'] === 'string' ? { environmentId: scope['environmentId'] } : {}) },
    label: candidate['label'],
  };
}
