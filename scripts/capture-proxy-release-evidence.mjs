import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { certifiedStable } from '../delivery/proxies/scripts/catalog-docs-policy.mjs';
import { proxyDefinitions } from './build-proxy-artifacts.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const repository = 'RichToyo/Gian-Proxies';
const providersByName = {
  ...Object.fromEntries(proxyDefinitions.filter(def => def.shipping)
    .map(def => [def.id, { id: def.pluginId, cli: def.displayName }])),
  claude: { id: 'claude', cli: 'Claude Code' },
  codex: { id: 'codex', cli: 'Codex' },
  dsh: { id: 'ai.deepseek.harness', cli: 'DeepSeek Harness' },
  kimi: { id: 'kimi', cli: 'Kimi Code' },
  grok: { id: 'grok', cli: 'Grok CLI' },
  antigravity: { id: 'io.gian.antigravity', cli: 'Antigravity CLI (agy)' },
  zcode: { id: 'com.zhipu.zcode', cli: 'ZCode' },
  minimax: { id: 'io.minimax.code', cli: 'MiniMax Code' },
};

export function proxyReleaseNote(record, bridgeVersion) {
  const { provider, pluginId, version, runtime, manifest } = record;
  const info = providersByName[provider];
  assert.ok(Object.hasOwn(providersByName, provider) && info.id === pluginId && manifest.id === pluginId, 'Unexpected Proxy identity');
  assert.equal(manifest.pluginVersion, version);
  assert.ok(manifest.runtime.verifiedVersions.includes(runtime.version));
  const packaging = runtime.format === 'tar.gz'
    ? 'a strict POSIX USTAR archive' : 'the original raw binary';
  const bridge = provider === 'dsh' ? ` with bundled Bridge ${bridgeVersion}` : '';
  return `Proxy ${version} ships ${info.cli} ${runtime.version}${bridge} as ${packaging}. Real account, Provider and Desktop acceptance are not claimed.`;
}

function releaseEvidence(release) {
  return {
    tag: release.tag_name,
    date: release.published_at,
    url: release.html_url,
    body: release.body,
    assets: release.assets.map(asset => ({
      name: asset.name,
      url: asset.browser_download_url,
      size: asset.size,
      digest: asset.digest,
    })),
  };
}

// The release verifier returns stable tuples. Raw Slim v2 puts the runtime
// format and entry path on the asset, not the distribution.
function baseEvidence(plugin) {
  if (plugin.proxyVersion !== undefined) {
    let { runtime } = plugin;
    if (runtime?.kind === 'native-binary') {
      const { format, entryRelativePath, ...asset } = runtime.asset;
      runtime = { ...runtime, asset, format, entryRelativePath };
    }
    return {
      id: plugin.id, displayName: plugin.displayName, version: plugin.proxyVersion,
      protocolRange: plugin.protocolRange, processScope: plugin.processScope,
      combination: {
        certificate: plugin.certificate, companions: plugin.companions ?? [],
        generationId: plugin.generationId, runtime,
      },
    };
  }
  if (!plugin.stable) return plugin;
  const { pluginId: id, displayName, stable } = plugin;
  return {
    id, displayName, version: stable.pluginVersion ?? stable.version, protocolRange: stable.protocolRange,
    processScope: stable.processScope, combination: stable.combination,
  };
}

function checkId(id) {
  assert.match(id, /^(?:claude|codex|kimi|grok|[a-z0-9]+(?:[.-][a-z0-9]+)+)$/, 'Invalid Catalog plugin ID');
  assert.ok(id.length <= 128);
}

function unique(items, matches, label) {
  const found = items.filter(matches);
  assert.equal(found.length, 1, `Missing or duplicate ${label}`);
  return found[0];
}

export function capture(sequence, certificatePath, baseIndexPath, releaseDir, providers, root = repoRoot) {
  const evidenceRoot = join(root, 'catalog/proxy-information/evidence');
  const pluginRoot = join(root, 'catalog/official-source/plugins');
  assert.ok(Number.isSafeInteger(sequence) && sequence > 0);
  assert.ok(providers.length > 0 && new Set(providers).size === providers.length);
  const certificateBytes = readFileSync(certificatePath);
  const certificate = JSON.parse(certificateBytes);
  assert.equal(certificate.repository, repository);
  const ownerDirect = certificate.releaseMode === 'owner-authorized-no-tests';
  assert.equal(certificate.status, ownerDirect ? 'NOT_RUN' : 'PASS');
  if (ownerDirect) {
    assert.deepEqual(providers, ['claude']);
    assert.equal(certificate.proxies.length, 1);
    assert.ok(['0.3.4', '0.3.5'].includes(certificate.proxies[0].version));
  }
  const certificateDigest = sha256(certificateBytes);
  assert.equal(new Set(certificate.proxies.map(record => record.pluginId)).size, certificate.proxies.length, 'Duplicate certified plugin');
  assert.equal(new Set(certificate.assets.map(asset => asset.name)).size, certificate.assets.length, 'Duplicate certified asset');
  const base = json(baseIndexPath);
  assert.equal(base.sourceId, 'gian-official');
  assert.ok(Number.isSafeInteger(base.sequence) && base.sequence < sequence);
  const original = base.plugins.map(baseEvidence);
  const plugins = new Map();
  for (const plugin of original) {
    checkId(plugin.id);
    assert.ok(!plugins.has(plugin.id), 'Duplicate base plugin');
    assert.ok(plugin.version && plugin.combination, 'Incomplete base plugin');
    plugins.set(plugin.id, plugin);
  }
  const releaseRecord = json(join(evidenceRoot, 'releases.json'));
  const manifestRecords = json(join(evidenceRoot, 'manifests.json'));
  const bridgeRecords = json(join(evidenceRoot, 'dsh-bridge-versions.json'));
  // The DSH archive bundles the Bridge built from this source; record its real version.
  const bridgeVersion = json(join(root, 'packages/proxies/dsh-bridge/package.json')).version;
  assert.match(bridgeVersion, /^\d+\.\d+\.\d+$/);
  const selected = new Set();
  const pending = new Map();
  let additions = 0;

  for (const provider of providers) {
    const record = unique(certificate.proxies, item => item.provider === provider, provider);
    const text = proxyReleaseNote(record, bridgeVersion);
    const id = record.pluginId;
    checkId(id);
    assert.ok(!selected.has(id), 'Duplicate selected plugin');
    selected.add(id);
    const prior = plugins.get(id);
    if (!prior) {
      assert.ok(!ownerDirect, 'Adding a plugin requires qualification');
      additions++;
    }
    assert.match(record.version, /^\d+\.\d+\.\d+$/);
    assert.equal(record.tag, `proxy-${provider}-v${record.version}`);
    assert.equal(record.archive, `gian-proxy-${provider}-${record.version}-darwin-arm64.tar.gz`);
    const stable = certifiedStable(record, certificate, certificateDigest);
    const release = json(join(releaseDir, `${record.tag}.release.json`));
    assert.equal(release.tag_name, record.tag);
    assert.equal(release.draft, false);
    assert.equal(release.prerelease, false);
    const releaseUrl = release.html_url;
    assert.equal(releaseUrl, `https://github.com/${repository}/releases/tag/${record.tag}`);
    const asset = name => {
      const found = unique(release.assets, item => item.name === name, name);
      assert.match(found.digest, /^sha256:[a-f0-9]{64}$/);
      assert.equal(found.browser_download_url, `https://github.com/${repository}/releases/download/${record.tag}/${name}`);
      return found;
    };
    const certificateAsset = asset('certificate.json');
    assert.equal(certificateAsset.digest, `sha256:${certificateDigest}`);
    assert.equal(certificateAsset.size, certificateBytes.length);
    const archiveAsset = asset(record.archive);
    const qualifiedArchive = stable.artifacts['darwin-arm64'];
    assert.equal(archiveAsset.digest, `sha256:${qualifiedArchive.sha256}`);
    assert.equal(archiveAsset.size, qualifiedArchive.size);
    const manifestAsset = asset(`${record.archive}.manifest.json`);
    const manifestBytes = readFileSync(join(releaseDir, manifestAsset.name));
    assert.equal(manifestAsset.digest, `sha256:${sha256(manifestBytes)}`);
    assert.equal(stable.manifest.sha256, sha256(manifestBytes));
    assert.equal(manifestAsset.size, manifestBytes.length);
    assert.equal(stable.manifest.size, manifestBytes.length);
    const manifest = JSON.parse(manifestBytes);
    assert.deepEqual(manifest, record.manifest);
    assert.equal(manifest.schemaVersion, 4);
    assert.equal(manifest.runtime.id, record.runtime.runtimeId);
    if (record.publishRuntime) {
      const runtimeAsset = asset(record.runtimeAsset);
      assert.equal(runtimeAsset.digest, `sha256:${record.runtime.asset.sha256}`);
      assert.equal(runtimeAsset.size, record.runtime.asset.size);
      assert.equal(runtimeAsset.browser_download_url, record.runtime.asset.url);
    }

    assert.ok(!releaseRecord.releases.some(item => item.url === releaseUrl));
    releaseRecord.releases.push(releaseEvidence(release));
    assert.ok(!manifestRecords.some(item => item.url === releaseUrl));
    manifestRecords.push({
      tag: record.tag,
      url: releaseUrl,
      manifestUrl: manifestAsset.browser_download_url,
      digest: manifestAsset.digest,
      assetDigestVerified: true,
      schemaVersion: manifest.schemaVersion,
      pluginId: manifest.id,
      pluginVersion: manifest.pluginVersion,
      protocol: manifest.protocol,
      runtime: manifest.runtime,
      process: manifest.process,
    });

    const historyPath = join(root, 'catalog/proxy-information', record.pluginId, 'changelog.json');
    const history = !prior && !existsSync(historyPath)
      ? { schemaVersion: 1, pluginId: id, entries: [] } : json(historyPath);
    assert.equal(history.pluginId, id);
    assert.ok(!history.entries.some(item => item.version === record.version));
    history.currentVersion = record.version;
    history.entries.unshift({
      version: record.version,
      firstPublishedAt: release.published_at,
      evidenceCoverage: 'detailed',
      distributions: [{
        repository,
        tag: record.tag,
        publishedAt: release.published_at,
        releaseUrl,
        manifestUrl: manifestAsset.browser_download_url,
        manifestSha256: sha256(manifestBytes),
        archive: {
          url: archiveAsset.browser_download_url,
          sha256: qualifiedArchive.sha256,
          size: qualifiedArchive.size,
        },
        runtimeDeclaration: {
          id: manifest.runtime.id,
          versions: manifest.runtime.verifiedVersions,
          basis: 'verified-declaration',
        },
        companionDeclarations: provider === 'dsh'
          ? [{ id: '@gian/dsh-bridge', version: bridgeVersion, basis: 'bundled-package-source' }]
          : [],
        protocolRange: manifest.protocol.range,
        manifestSchema: manifest.schemaVersion,
        processScope: manifest.process.scope,
      }],
      changes: [{
        category: 'changed',
        text,
        evidence: [releaseUrl, manifestAsset.browser_download_url],
      }],
      unknowns: ownerDirect ? ['All tests, Runtime probes and archive self-tests are NOT_RUN by Owner instruction.'] : [],
    });
    pending.set(historyPath, history);
    if (provider === 'dsh') {
      assert.ok(!bridgeRecords.some(item => item.tag === record.tag));
      bridgeRecords.push({ tag: record.tag, version: bridgeVersion, evidence: 'bundled-package-source' });
    }
    const directory = join(pluginRoot, id);
    const entryPath = join(directory, 'entry.json');
    const entry = !prior && !existsSync(entryPath) ? {
      schemaVersion: 1, pluginId: id, displayName: manifest.displayName,
      featuredOrder: (plugins.size + 1) * 10, channels: {},
    } : json(entryPath);
    assert.equal(entry.pluginId, id);
    assert.ok(entry.displayName);
    entry.channels.stable = stable;
    pending.set(entryPath, entry);
    pending.set(join(directory, 'sidecar.json'), manifestBytes);
    plugins.set(id, {
      id, displayName: prior?.displayName ?? entry.displayName, version: record.version,
      protocolRange: manifest.protocol.range, processScope: manifest.process.scope,
      combination: stable.combination,
    });
  }

  const current = {
    catalog: `https://github.com/${repository}/releases/tag/catalog-v1.${sequence}.0`,
    sequence,
    sourceId: base.sourceId,
    plugins: [...plugins.values()],
  };
  assert.equal(current.plugins.length, base.plugins.length + additions);
  assert.equal(selected.size, providers.length);
  const retained = new Map();
  const retainedPlugins = new Map();
  for (const [index, old] of original.entries()) {
    if (selected.has(old.id)) continue;
    retainedPlugins.set(index, JSON.stringify(old));
    const entryPath = join(pluginRoot, old.id, 'entry.json');
    const sidecarPath = join(pluginRoot, old.id, 'sidecar.json');
    const entryBytes = readFileSync(entryPath);
    const sidecar = readFileSync(sidecarPath);
    const entry = JSON.parse(entryBytes);
    assert.equal(entry.pluginId, old.id);
    // A source template may predate certification. When a certified
    // coordinate exists, retaining already-damaged bytes is not sufficient.
    const ref = entry.channels.stable.manifest;
    if (ref) {
      const plugin = base.plugins[index];
      const signed = plugin.stable?.manifest ?? plugin.manifest;
      if (signed) assert.deepEqual(ref, signed, `Base manifest differs: ${old.id}`);
      assert.equal(ref.sha256, sha256(sidecar), `Retained manifest digest differs: ${old.id}`);
      assert.equal(ref.size, sidecar.length);
    }
    retained.set(entryPath, entryBytes);
    retained.set(sidecarPath, sidecar);
  }
  // Validate the whole selection before changing even the first history.
  for (const [path, value] of pending) {
    mkdirSync(dirname(path), { recursive: true });
    if (Buffer.isBuffer(value)) writeFileSync(path, value);
    else write(path, value);
  }
  releaseRecord.capturedAt = new Date().toISOString();
  releaseRecord.selection = 'Public stable Proxy Releases represented by the retained version histories; withdrawn or prerelease identities are excluded.';
  write(join(evidenceRoot, 'releases.json'), releaseRecord);
  write(join(evidenceRoot, 'manifests.json'), manifestRecords);
  if (providers.includes('dsh')) write(join(evidenceRoot, 'dsh-bridge-versions.json'), bridgeRecords);
  const currentPath = join(evidenceRoot, 'current-combinations.json');
  write(currentPath, current);
  const captured = json(currentPath);
  for (const [index, bytes] of retainedPlugins) {
    assert.equal(JSON.stringify(captured.plugins[index]), bytes, `Base plugin changed: ${original[index].id}`);
  }
  for (const [path, bytes] of retained) assert.deepEqual(readFileSync(path), bytes, `Retained file changed: ${path}`);
  console.log(`Captured ${providers.join(', ')} for Catalog ${sequence}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [sequenceText, certificatePath, baseIndexPath, releaseDir, ...providers] = process.argv.slice(2);
  if (!sequenceText || !certificatePath || !baseIndexPath || !releaseDir) {
    throw new Error('Usage: capture-proxy-release-evidence <sequence> <certificate> <base-index> <release-dir> <provider...>');
  }
  capture(Number(sequenceText), certificatePath, baseIndexPath, releaseDir, providers);
}
