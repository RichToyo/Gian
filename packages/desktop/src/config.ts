import { join } from 'node:path';

export const PROD_HOST_URL = 'http://127.0.0.1:8990';
export const DEV_HOST_URL = 'http://127.0.0.1:8992';
export const DEV_WEB_URL = 'http://127.0.0.1:5192';
export const DEV_PACKAGE_HOST_URL = 'http://127.0.0.1:8991';
export type DesktopBuildChannel = 'stable' | 'dev' | 'source';

export interface DesktopTargets {
  hostUrl: string;
  healthUrl: string;
  webUrl: string;
  manageHost: boolean;
}

export interface DesktopWindowChrome {
  titleBarStyle?: 'hiddenInset';
  titleBarOverlay?: true;
  trafficLightPosition?: { x: number; y: number };
}

export interface DesktopApplicationIdentity {
  name: 'Gian' | 'GianDev';
  userDataPath: string | null;
  variant: 'production' | 'development';
}

export interface ResolveDesktopTargetsOptions {
  isPackaged: boolean;
  channel?: DesktopBuildChannel;
  platform: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
}

function normalizeHttpOrigin(value: string, label: string): string {
  const parsed = new URL(value);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http or https`);
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error(`${label} must be an origin without a path, query, or fragment`);
  }
  return parsed.origin;
}

export function isIsolatedMultiInstanceMode(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return (
    env['GIAN_DESKTOP_SMOKE_MANAGE_HOST'] === '1'
    || env['GIAN_DEV_MULTI_INSTANCE'] === '1'
  );
}

export function parseUserDataDirArg(argv: readonly string[]): string | null {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg.startsWith('--user-data-dir=')) {
      const value = arg.slice('--user-data-dir='.length).trim();
      if (value) return value;
    } else if (arg === '--user-data-dir') {
      const value = (argv[index + 1] ?? '').trim();
      if (value && !value.startsWith('--')) return value;
    }
  }
  return null;
}

function resolveHostUrlFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  defaultHostUrl: string,
  allowPortOverride: boolean,
): string {
  const explicitUrl = env['GIAN_DESKTOP_HOST_URL']?.trim();
  if (explicitUrl) return explicitUrl;
  const rawPort = allowPortOverride ? env['GIAN_HOST_PORT']?.trim() : undefined;
  if (rawPort) {
    if (!/^\d{1,5}$/.test(rawPort)) {
      throw new Error('GIAN_HOST_PORT must be a valid TCP port (1-65535)');
    }
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('GIAN_HOST_PORT must be a valid TCP port (1-65535)');
    }
    return `http://127.0.0.1:${port}`;
  }
  return defaultHostUrl;
}

export function resolveDesktopTargets({
  isPackaged,
  channel,
  platform,
  env = process.env,
}: ResolveDesktopTargetsOptions): DesktopTargets {
  const isolatedMultiInstance = isIsolatedMultiInstanceMode(env);
  if (channel === 'dev' && !isolatedMultiInstance) env = {};
  const defaultHostUrl = channel === 'dev' ? DEV_PACKAGE_HOST_URL : isPackaged ? PROD_HOST_URL : DEV_HOST_URL;
  const hostUrl = normalizeHttpOrigin(
    resolveHostUrlFromEnv(env, defaultHostUrl, isolatedMultiInstance),
    'GIAN_DESKTOP_HOST_URL',
  );
  const webUrl = normalizeHttpOrigin(
    env['GIAN_DESKTOP_WEB_URL'] ?? (isPackaged ? hostUrl : DEV_WEB_URL),
    'GIAN_DESKTOP_WEB_URL',
  );
  const managementDisabled = env['GIAN_DESKTOP_DISABLE_HOST_MANAGEMENT'] === '1';
  // The packaged-app harness and multi-instance dev runs must exercise the real
  // bundled Host without touching production 8990. Keep this override loopback-only
  // and explicit.
  const smokeManagesCustomHost = (
    isolatedMultiInstance
    && new URL(hostUrl).hostname === '127.0.0.1'
  );

  return {
    hostUrl,
    healthUrl: `${hostUrl}/health`,
    webUrl,
    manageHost:
      isPackaged &&
      platform === 'darwin' &&
      (hostUrl === PROD_HOST_URL || (channel === 'dev' && hostUrl === DEV_PACKAGE_HOST_URL) || smokeManagesCustomHost) &&
      !managementDisabled,
  };
}

export function isTrustedDesktopUrl(
  candidate: string,
  targets: Pick<DesktopTargets, 'hostUrl' | 'webUrl'>,
): boolean {
  try {
    const origin = new URL(candidate).origin;
    return origin === targets.hostUrl || origin === targets.webUrl;
  } catch {
    return false;
  }
}

export function desktopRequestBoundaryUrls(hostUrl: string): string[] {
  const websocketUrl = new URL(hostUrl);
  websocketUrl.protocol = websocketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  return [`${hostUrl}/*`, `${websocketUrl.origin}/*`];
}

export function isSafeExternalUrl(candidate: string): boolean {
  try {
    const protocol = new URL(candidate).protocol;
    return protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:';
  } catch {
    return false;
  }
}

// Option-click on a web link (0.8.3 WS-1): the renderer asks the main
// process to open an http(s) URL in the OS default browser. The renderer
// already filters the scheme, but the main process never trusts it: the URL
// is parsed again here and only http: and https: reach shell.openExternal.
// mailto:, file:, javascript:, data:, custom app schemes and relative or
// malformed input are refused (unlike isSafeExternalUrl, mailto: is out).

/** Longest URL handed to the OS; longer input is refused. */
export const MAX_EXTERNAL_URL_LENGTH = 32 * 1024;

/** The canonical http(s) URL, or null when the candidate is not allowed. */
export function parseExternalWebUrl(candidate: unknown): string | null {
  if (typeof candidate !== 'string') return null;
  if (!candidate || candidate.length > MAX_EXTERNAL_URL_LENGTH) return null;
  // URL repairs missing slashes and silently strips embedded tabs/newlines.
  if (/[\x00-\x1f\x7f]/u.test(candidate) || !/^https?:\/\/[^/\\\s]/iu.test(candidate.trim())) return null;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname || parsed.href.length > MAX_EXTERNAL_URL_LENGTH) return null;
  return parsed.href;
}

export interface OpenExternalLinkDeps<Sender> {
  /** True only for the main Gian window's renderer. */
  isTrustedSender: (sender: Sender) => boolean;
  /** shell.openExternal in production. */
  openExternal: (url: string) => Promise<void>;
  onError?: (error: unknown) => void;
}

/** The `desktop:open-external-url` IPC handler: true when the URL was
 *  handed to the OS, false when it was refused or the OS call failed. */
export function createOpenExternalLinkHandler<Sender>(deps: OpenExternalLinkDeps<Sender>) {
  return async (event: { sender: Sender }, candidate: unknown): Promise<boolean> => {
    if (!deps.isTrustedSender(event.sender)) return false;
    const url = parseExternalWebUrl(candidate);
    if (!url) return false;
    try {
      await deps.openExternal(url);
      return true;
    } catch (error) {
      deps.onError?.(error);
      return false;
    }
  };
}

/** `zoom` is the interface zoom's factor: the bar grows with it, the window
 *  controls are the system's and don't. */
export function resolveDesktopWindowChrome(
  platform: NodeJS.Platform,
  zoom = 1,
): DesktopWindowChrome {
  if (platform !== 'darwin') return {};
  return {
    titleBarStyle: 'hiddenInset',
    titleBarOverlay: true,
    /* The traffic lights sit in the middle of the web shell's top bar, which
       is 40px high: each button's frame is 14px, so 13px above it. */
    trafficLightPosition: { x: 16, y: Math.round(20 * zoom) - 7 },
  };
}

export function resolveDesktopApplicationIdentity(
  isPackaged: boolean,
  appDataPath: string,
  env: Readonly<Record<string, string | undefined>> = {},
  channel?: DesktopBuildChannel,
  argv: readonly string[] = [],
): DesktopApplicationIdentity {
  const isolatedDataDir = isIsolatedMultiInstanceMode(env)
    ? env['GIAN_DATA_DIR']?.trim()
    : undefined;
  const userDataOverride = env['GIAN_DESKTOP_USER_DATA_DIR']?.trim()
    || parseUserDataDirArg(argv)
    || (isolatedDataDir ? join(isolatedDataDir, 'electron-user-data') : null);
  return isPackaged && channel !== 'dev'
    ? { name: 'Gian', userDataPath: userDataOverride, variant: 'production' }
    : {
        name: 'GianDev',
        userDataPath: userDataOverride ?? join(appDataPath, 'GianDev'),
        variant: 'development',
      };
}

export function resolveDesktopDisplayName(
  identity: DesktopApplicationIdentity,
  env: Readonly<Record<string, string | undefined>> = {},
): string {
  return env['GIAN_DESKTOP_LABEL']?.trim() || identity.name;
}
