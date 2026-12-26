import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

export const DESKTOP_TOKEN_HEADER = 'X-Gian-Desktop-Token';

export interface ManagedHostPaths {
  hostEntry: string;
  hostBinary?: string;
  bundledProxiesDir?: string;
  webDist: string;
  dshBridgePackageDir: string;
  dataDir: string;
  logFile: string;
  devProxyPackagesDir?: string;
  devRuntimeAssetsDir?: string;
}

export interface ResolveManagedHostPathsOptions {
  hostEntry: string;
  hostBinary?: string;
  resourcesPath: string;
  dataDir: string;
  sourceFirstDev?: boolean;
}

export interface StartManagedHostOptions {
  electronExecutable: string;
  paths: ManagedHostPaths;
  host: string;
  port: number;
  desktopToken: string;
  instanceId: string;
  githubBrokerSocket: string;
  remoteBrokerSocket: string;
  browserBrokerSocket: string;
  computerBrokerSocket: string;
  sourceFirstDev?: boolean;
  env?: NodeJS.ProcessEnv;
  spawnProcess?: typeof spawn;
}

export function resolveManagedHostPaths({
  hostEntry,
  hostBinary,
  resourcesPath,
  dataDir,
  sourceFirstDev = false,
}: ResolveManagedHostPathsOptions): ManagedHostPaths {
  // Only this bundle can supply proxies, even when another desktop launched it.
  const bundledProxiesDir = join(resourcesPath, 'proxies');
  return {
    hostEntry,
    ...(hostBinary ? { hostBinary } : {}),
    ...(existsSync(bundledProxiesDir) ? { bundledProxiesDir } : {}),
    webDist: join(resourcesPath, 'web'),
    dshBridgePackageDir: join(resourcesPath, 'dsh-bridge'),
    dataDir,
    logFile: join(dataDir, 'logs', 'desktop-host.log'),
    ...(sourceFirstDev ? {
      devProxyPackagesDir: join(resourcesPath, 'giandev', 'proxies'),
      devRuntimeAssetsDir: join(resourcesPath, 'giandev', 'runtime-assets'),
    } : {}),
  };
}

export function resolveUnpackedAppPath(path: string): string {
  return path.replace(
    `${sep}app.asar${sep}`,
    `${sep}app.asar.unpacked${sep}`,
  );
}

export function validateManagedHostPaths(paths: ManagedHostPaths): void {
  if (paths.hostBinary) {
    if (!existsSync(paths.hostBinary)) {
      throw new Error(`Bundled Gian Go Host binary is missing: ${paths.hostBinary}`);
    }
  } else if (!existsSync(paths.hostEntry)) {
    throw new Error(`Bundled Gian Host is missing: ${paths.hostEntry}`);
  }
  if (!existsSync(join(paths.webDist, 'index.html'))) {
    throw new Error(`Bundled Gian Web assets are missing: ${paths.webDist}`);
  }
  if (paths.dshBridgePackageDir && !existsSync(join(paths.dshBridgePackageDir, 'package.json'))) {
    throw new Error(`Bundled Gian DSH bridge is missing: ${paths.dshBridgePackageDir}`);
  }
  if (paths.dshBridgePackageDir && !existsSync(join(paths.dshBridgePackageDir, 'presets', 'standard.patch.yml'))) {
    throw new Error(`Bundled Gian DSH bridge presets are missing: ${paths.dshBridgePackageDir}`);
  }
  if (paths.bundledProxiesDir && !existsSync(paths.bundledProxiesDir)) {
    throw new Error(`Bundled Gian Go proxies directory is missing: ${paths.bundledProxiesDir}`);
  }
  if (paths.devProxyPackagesDir && (!existsSync(paths.devProxyPackagesDir)
    || !paths.devRuntimeAssetsDir || !existsSync(join(paths.devRuntimeAssetsDir, 'runtime-assets.json')))) {
    throw new Error('GianDev source Proxy or complete Runtime assets are missing from the package.');
  }
}

export function shouldProvisionPackagedDevRuntimes(input: {
  devArtifact: boolean;
  productionDataSelected: boolean;
  smoke: boolean;
  dataDir: string;
  devDataDir: string;
}): boolean {
  return input.devArtifact
    && !input.productionDataSelected
    && (input.smoke ? input.dataDir !== input.devDataDir : input.dataDir === input.devDataDir);
}

export function buildManagedHostEnv({
  paths,
  host,
  port,
  desktopToken,
  instanceId,
  githubBrokerSocket,
  remoteBrokerSocket,
  browserBrokerSocket,
  computerBrokerSocket,
  sourceFirstDev = false,
  env = process.env,
}: Omit<StartManagedHostOptions, 'electronExecutable' | 'spawnProcess'>): NodeJS.ProcessEnv {
  const { GIAN_BUNDLED_PROXIES_DIR: _bundled, GIAN_DEV_RUNTIME_BINS: _bins, GIAN_DEV_RUNTIME_ASSETS_DIR: _assetsDir,
    GIAN_PROVISION_DEV_RUNTIMES: provision, GIAN_DEV_RUNTIME_PROVISION_MODE: mode, ...parentEnv } = env;
  for (const key of Object.keys(parentEnv)) {
    if (key.startsWith('GIAN_DEV_PROXY_')) delete parentEnv[key];
  }
  const bundledNode = paths.hostBinary ? join(dirname(paths.hostBinary), 'node') : undefined;
  const resolvedNodeBin = env.GIAN_NODE_BIN || (bundledNode && existsSync(bundledNode) ? bundledNode : undefined);
  return {
    ...parentEnv,
    GIAN_DATA_DIR: paths.dataDir,
    GIAN_HOST: host,
    GIAN_PORT: String(port),
    GIAN_WEB_DIST: paths.webDist,
    GIAN_DSH_BRIDGE_PACKAGE_DIR: paths.dshBridgePackageDir,
    ...(resolvedNodeBin ? { GIAN_NODE_BIN: resolvedNodeBin } : {}),
    GIAN_DESKTOP_TOKEN: desktopToken,
    GIAN_DESKTOP_INSTANCE_ID: instanceId,
    GIAN_DESKTOP_GITHUB_BROKER_SOCKET: githubBrokerSocket,
    GIAN_DESKTOP_REMOTE_BROKER_SOCKET: remoteBrokerSocket,
    GIAN_DESKTOP_BROWSER_BROKER_SOCKET: browserBrokerSocket,
    ...(computerBrokerSocket ? { GIAN_DESKTOP_COMPUTER_BROKER_SOCKET: computerBrokerSocket } : {}),
    GIAN_PARENT_MANAGED: '1',
    GIAN_MANAGED_PLUGINS: sourceFirstDev ? '0' : '1',
    // Bootstrap the signed catalog even if the Desktop broker is unavailable.
    ...(paths.hostBinary && !sourceFirstDev ? { GIAN_CATALOG_AUTO_SYNC: '1' } : {}),
    ...(paths.bundledProxiesDir ? { GIAN_BUNDLED_PROXIES_DIR: paths.bundledProxiesDir } : {}),
    ...(sourceFirstDev ? { GIAN_DEV_PROXY_PACKAGES_DIR: paths.devProxyPackagesDir,
      GIAN_DEV_RUNTIME_ASSETS_DIR: paths.devRuntimeAssetsDir,
      ...(provision === '1' ? { GIAN_PROVISION_DEV_RUNTIMES: '1' } : {}),
      ...(mode === 'isolated' && env.GIAN_DESKTOP_SMOKE_MANAGE_HOST === '1'
        ? { GIAN_DEV_RUNTIME_PROVISION_MODE: 'isolated' } : {}) } : {}),
  };
}

export function startManagedHost({
  electronExecutable,
  paths,
  host,
  port,
  desktopToken,
  instanceId,
  githubBrokerSocket,
  remoteBrokerSocket,
  browserBrokerSocket,
  computerBrokerSocket,
  sourceFirstDev = false,
  env = process.env,
  spawnProcess = spawn,
}: StartManagedHostOptions): ChildProcess {
  validateManagedHostPaths(paths);
  mkdirSync(join(paths.dataDir, 'logs'), { recursive: true });

  const logFd = openSync(paths.logFile, 'a');
  try {
    const command = paths.hostBinary ?? electronExecutable;
    const args = paths.hostBinary ? [] : [paths.hostEntry];
    return spawnProcess(command, args, {
      env: buildManagedHostEnv({
        paths,
        host,
        port,
        desktopToken,
        instanceId,
        githubBrokerSocket,
        remoteBrokerSocket,
        browserBrokerSocket,
        computerBrokerSocket,
        sourceFirstDev,
        env,
      }),
      stdio: ['pipe', logFd, logFd],
      windowsHide: true,
    });
  } finally {
    closeSync(logFd);
  }
}
