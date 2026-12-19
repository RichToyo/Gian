import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { proxyDefinitions } from './build-proxy-artifacts.mjs';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
export const APP_MANIFESTS = [
  'package.json',
  'packages/chat-ui/package.json',
  'packages/desktop/package.json',
  'packages/host/package.json',
  'packages/tool-cli/package.json',
  'packages/tool-mcp/package.json',
  'packages/shared/package.json',
  'packages/web/package.json',
];
export const INDEPENDENT_MANIFESTS = [
  'packages/proxy-protocol/package.json',
  'packages/proxies/dsh-bridge/package.json',
  ...proxyDefinitions.map(definition => (
    `packages/proxies/${definition.directory}/package.json`
  )),
  'packages/remote-protocol/package.json',
  'packages/remote-server/package.json',
];
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const INDEPENDENT_VERSION_RE = /^\d+\.\d+\.\d+$/;
const DEV_PROXY_VERSION_RE = /^\d+\.\d+\.\d+(?:-Dev)?$/;
const PROXY_MANIFESTS = new Set(proxyDefinitions.map(definition => `packages/proxies/${definition.directory}/package.json`));
export const BUNDLED_PROXY_VERSIONS_PATH = 'packages/host-go/internal/catalog/bundled.go';
const GO_PLUGIN_VERSION_RE = /^\s*PluginVersion\s*=\s*"([^"]+)"/gm;
const BUNDLED_MAP_RE = /var\s+BundledProxyVersions\s*=\s*map\[string\]string\s*\{([\s\S]*?)\}/;
const BUNDLED_ENTRY_RE = /"([^"]+)"\s*:\s*"([^"]+)"/g;
const HOTFIX_PROTECTED_PREFIXES = [
  'packages/proxies/',
  'packages/proxy-protocol/',
  'packages/shared/',
];

export function parseBundledProxyVersions(source) {
  const blockMatch = source.match(BUNDLED_MAP_RE);
  if (!blockMatch) {
    throw new Error(`${BUNDLED_PROXY_VERSIONS_PATH} is missing BundledProxyVersions map`);
  }
  const versions = {};
  for (const match of blockMatch[1].matchAll(BUNDLED_ENTRY_RE)) {
    const [, pluginId, version] = match;
    if (Object.hasOwn(versions, pluginId)) {
      throw new Error(`${BUNDLED_PROXY_VERSIONS_PATH} has duplicate BundledProxyVersions entry for ${pluginId}`);
    }
    versions[pluginId] = version;
  }
  return versions;
}

export function loadGoProxyPluginVersion(repoRoot, proxyId) {
  const dirRel = `packages/proxies-go/internal/${proxyId}`;
  const dirAbs = join(repoRoot, dirRel);
  const matches = [];
  let entries;
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { version: null, file: null, error: `${dirRel} directory is missing` };
    }
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.go') || entry.name.endsWith('_test.go')) continue;
    const fileRel = `${dirRel}/${entry.name}`;
    const content = readFileSync(join(dirAbs, entry.name), 'utf8');
    for (const match of content.matchAll(GO_PLUGIN_VERSION_RE)) {
      matches.push({ version: match[1], file: fileRel });
    }
  }
  if (matches.length === 0) {
    return { version: null, file: null, error: `${dirRel} is missing PluginVersion constant` };
  }
  if (matches.length > 1) {
    return {
      version: null,
      file: null,
      error: `${dirRel} defines multiple PluginVersion constants (${matches.map(m => m.file).join(', ')})`,
    };
  }
  return { version: matches[0].version, file: matches[0].file, error: null };
}

export function loadProxyVersionSources(repoRoot = rootDir, definitions = proxyDefinitions) {
  const bundledSource = readFileSync(join(repoRoot, BUNDLED_PROXY_VERSIONS_PATH), 'utf8');
  const bundled = parseBundledProxyVersions(bundledSource);
  const proxies = definitions.map(definition => {
    const pkgPath = `packages/proxies/${definition.directory}/package.json`;
    const manifestPath = `packages/proxies/${definition.directory}/manifest.json`;
    const packageVersion = JSON.parse(readFileSync(join(repoRoot, pkgPath), 'utf8')).version ?? null;
    const manifestVersion = JSON.parse(readFileSync(join(repoRoot, manifestPath), 'utf8')).pluginVersion ?? null;
    const goInfo = loadGoProxyPluginVersion(repoRoot, definition.id);
    return {
      id: definition.id,
      pluginId: definition.pluginId,
      directory: definition.directory,
      packageVersion,
      manifestVersion,
      goPluginVersion: goInfo.version,
      goPluginFile: goInfo.file,
      goPluginError: goInfo.error,
      bundledVersion: Object.hasOwn(bundled, definition.pluginId) ? bundled[definition.pluginId] : null,
    };
  });
  return {
    proxies,
    bundledPluginIds: Object.keys(bundled).sort(),
  };
}

export function validateProxyVersionConsistency(proxyVersions) {
  const errors = [];
  const proxies = proxyVersions?.proxies ?? [];
  const knownPluginIds = new Set();
  for (const proxy of proxies) {
    knownPluginIds.add(proxy.pluginId);
    const label = `${proxy.id} (${proxy.pluginId})`;
    if (proxy.goPluginError) {
      errors.push(`${label}: ${proxy.goPluginError}`);
      continue;
    }
    const sources = [
      [`packages/proxies/${proxy.directory}/package.json`, proxy.packageVersion],
      [`packages/proxies/${proxy.directory}/manifest.json`, proxy.manifestVersion],
      [proxy.goPluginFile ?? `packages/proxies-go/internal/${proxy.id}`, proxy.goPluginVersion],
      [`${BUNDLED_PROXY_VERSIONS_PATH}[${proxy.pluginId}]`, proxy.bundledVersion],
    ];
    const missing = sources.filter(([, value]) => typeof value !== 'string' || value.length === 0);
    if (missing.length > 0) {
      errors.push(`${label} is missing version in ${missing.map(([path]) => path).join(', ')}`);
      continue;
    }
    const distinct = new Set(sources.map(([, value]) => value));
    if (distinct.size > 1) {
      const details = sources.map(([path, value]) => `${path}=${value}`).join(', ');
      errors.push(`${label} proxy version mismatch: ${details}`);
    }
  }
  for (const pluginId of proxyVersions?.bundledPluginIds ?? []) {
    if (!knownPluginIds.has(pluginId)) {
      errors.push(`${BUNDLED_PROXY_VERSIONS_PATH} contains unknown BundledProxyVersions entry ${pluginId}`);
    }
  }
  return errors;
}

export function validateVersionConsistency({
  manifests,
  changelog,
  releaseRef,
  hotfixChangedFiles,
  hotfixBaseAvailable = true,
  proxyVersions,
}) {
  const errors = [];
  const appVersion = manifests['package.json'];
  if (!VERSION_RE.test(appVersion ?? '')) errors.push(`invalid app version: ${appVersion ?? '<missing>'}`);
  for (const path of APP_MANIFESTS) {
    if (manifests[path] !== appVersion) {
      errors.push(`${path} version ${manifests[path] ?? '<missing>'} does not match ${appVersion}`);
    }
  }
  for (const path of INDEPENDENT_MANIFESTS) {
    const pattern = PROXY_MANIFESTS.has(path) ? DEV_PROXY_VERSION_RE : INDEPENDENT_VERSION_RE;
    if (!pattern.test(manifests[path] ?? '')) {
      errors.push(`${path} has invalid independent version ${manifests[path] ?? '<missing>'}`);
    }
  }
  const latestChangelog = changelog.match(/^## \[([^\]]+)\]/m)?.[1];
  if (latestChangelog !== appVersion) {
    errors.push(`latest CHANGELOG version ${latestChangelog ?? '<missing>'} does not match ${appVersion}`);
  }
  if (releaseRef && releaseRef !== `v${appVersion}`) {
    errors.push(`release ref ${releaseRef} does not match v${appVersion}`);
  }
  if (appVersion?.endsWith('-hotfix')) {
    if (!hotfixBaseAvailable) errors.push(`hotfix base tag v${appVersion.slice(0, -'-hotfix'.length)} is unavailable`);
    const protectedChanges = (hotfixChangedFiles ?? [])
      .filter(path => HOTFIX_PROTECTED_PREFIXES.some(prefix => path.startsWith(prefix)));
    if (protectedChanges.length > 0) {
      errors.push(`hotfix changes Proxy/protocol inputs: ${protectedChanges.join(', ')}`);
    }
  }
  if (proxyVersions !== undefined) {
    errors.push(...validateProxyVersionConsistency(proxyVersions));
  }
  return errors;
}

function git(args) {
  return spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' });
}

function loadManifestVersions() {
  return Object.fromEntries([...APP_MANIFESTS, ...INDEPENDENT_MANIFESTS].map(path => [
    path,
    JSON.parse(readFileSync(join(rootDir, path), 'utf8')).version,
  ]));
}

export function main(argv = process.argv.slice(2)) {
  const releaseIndex = argv.indexOf('--release-ref');
  const releaseRef = releaseIndex >= 0 ? argv[releaseIndex + 1] : undefined;
  if (releaseIndex >= 0 && !releaseRef) throw new Error('--release-ref requires a value');
  const manifests = loadManifestVersions();
  const appVersion = manifests['package.json'];
  let hotfixBaseAvailable = true;
  let hotfixChangedFiles = [];
  if (appVersion.endsWith('-hotfix')) {
    const baseTag = `v${appVersion.slice(0, -'-hotfix'.length)}`;
    hotfixBaseAvailable = git(['rev-parse', '--verify', `${baseTag}^{commit}`]).status === 0;
    if (hotfixBaseAvailable) {
      const diff = git(['diff', '--name-only', baseTag, '--']);
      if (diff.status !== 0) throw new Error(diff.stderr.trim() || 'unable to inspect hotfix changes');
      hotfixChangedFiles = diff.stdout.split('\n').filter(Boolean);
    }
  }
  const errors = validateVersionConsistency({
    manifests,
    changelog: readFileSync(join(rootDir, 'CHANGELOG.md'), 'utf8'),
    releaseRef,
    hotfixBaseAvailable,
    hotfixChangedFiles,
    proxyVersions: loadProxyVersionSources(),
  });
  if (errors.length > 0) throw new Error(`version consistency failed:\n- ${errors.join('\n- ')}`);
  console.log(`version consistency: ${appVersion}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
