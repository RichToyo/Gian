import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const evidenceRoot = join(root, 'catalog/proxy-information/evidence');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const repository = 'RichToyo/Gian-Proxies';
export const proxyReleaseNotes = {
  claude: {
    id: 'claude', directory: 'claude',
    text: 'Upgrade the managed Claude Code Runtime from 2.1.330 to 2.1.334 with independently verified official binary bytes. Retain background-task lifecycle handling, streaming-input mode, native control requests, and turn.steer. Use Proxy Protocol SDK 1.0.5 and the shared proxy-kit wire server. Exact artifacts pass hosted qualification; real account, Provider and Desktop acceptance are not claimed.',
  },
  codex: {
    id: 'codex', directory: 'codex',
    text: 'Upgrade the managed Codex Runtime from 0.171.0 to official 0.173.0 with pinned archive bytes. Retain per-session lanes, bounded interrupts, CODEX_HOME mapping, and read-only ChatGPT subscription quota inspection. Use Proxy Protocol SDK 1.0.5 and the shared proxy-kit wire server. Exact artifacts pass hosted qualification; real account, Provider and Desktop acceptance are not claimed.',
  },
  dsh: {
    id: 'ai.deepseek.harness', directory: 'ai.deepseek.harness',
    text: 'Give DeepSeek conversations, including bots and their Workers, Gian tools on DeepSeek Harness 0.2.2-rc.5: the bundled Bridge 0.1.13 mounts each conversation\'s own Gian tool server on that session\'s DSH Agent with DSH\'s own MCP client, so other sessions never see its tools or headers, and a server that cannot connect fails the request instead of being dropped. A conversation the Proxy closed earlier and that is opened again now starts fresh instead of failing with a conflict. The managed Runtime stays 0.2.2-rc.5. Use Proxy Protocol SDK 1.0.5 and the shared proxy-kit wire server. Exact artifacts pass hosted qualification; real account, Provider and Desktop acceptance are not claimed.',
  },
  kimi: {
    id: 'kimi', directory: 'kimi',
    text: 'Give bots and their Workers Gian tools: their conversations run on a per-session kimi acp lane that gives each conversation only its own Gian tool server, and a conversation whose tools do not connect fails to start instead of running without them. That lane has no rename, fork, Side Chat, history replay or skills, and a steered message is sent when Kimi\'s current reply ends. Conversations without Gian tools stay on kimi web, unchanged. The managed Runtime stays Kimi Code 2.8.1. Use Proxy Protocol SDK 1.0.5 and the shared proxy-kit wire server. Exact artifacts pass hosted qualification; real account, Provider and Desktop acceptance are not claimed.',
  },
  grok: {
    id: 'grok', directory: 'grok',
    text: 'Give bots and their Workers Gian tools on the real Grok CLI 1.0.98: the Proxy accepts the Gian server as Grok lists it and, for every session, turns off each MCP server Grok would load from its own config, imported configs or plugins. Plain Grok conversations no longer reach MCP servers from the user\'s Grok config either. The managed Runtime stays Grok CLI 1.0.98. Use Proxy Protocol SDK 1.0.5 and the shared proxy-kit wire server. Exact artifacts pass hosted qualification; real account, Provider and Desktop acceptance are not claimed.',
  },
  antigravity: {
    id: 'io.gian.antigravity', directory: 'io.gian.antigravity',
    text: 'Add three Agent options for agy\'s own permissions: Terminal sandbox, Tool permission (Ask, Run sandboxed without asking or Never ask) and Files outside the project. Each starts at Use my agy settings, which passes nothing; an explicit choice runs the chat in an agy started with a private copy of the user\'s agy settings, and the user\'s agy settings file is never written. A chat keeps its options and no running chat restarts when they change. Bots and their Workers run in an agy that never asks for approval. agy now runs in a folder of the Proxy\'s own, so files outside the chat\'s folder follow the user\'s agy setting. Reopening a session after Gian closes it no longer reports a conflict. The managed Runtime stays agy 1.5.24. Use Proxy Protocol SDK 1.0.5. Exact artifacts pass hosted qualification; real account, Provider and Desktop acceptance are not claimed.',
  },
  zcode: {
    id: 'com.zhipu.zcode', directory: 'com.zhipu.zcode',
    text: 'Give bots and their Workers Gian tools: the Proxy now declares Host MCP and gives each session its own Gian tool server with its own headers. A new credential on re-attach restarts an idle session runtime so it applies; restored and forked sessions get their own Gian tools; a second fork or create no longer gets the first one\'s answer; and a missing native session reports NATIVE_SESSION_NOT_FOUND so Gian starts a fresh one. A session with Gian tools does not load MCP servers from ZCode config files. The Gian-built ZCode Runtime stays App-source v3.18.2 at commit fec9759 (CLI 0.17.1), built without altering original upstream source or notices. Use Proxy Protocol SDK 1.0.5 and the shared proxy-kit wire server. Exact artifacts pass hosted qualification; real account, Provider and Desktop acceptance are not claimed.',
  },
};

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

function capture(sequence, certificatePath, baseIndexPath, releaseDir, providers) {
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
  const base = json(baseIndexPath);
  assert.equal(base.sourceId, 'gian-official');
  assert.ok(base.sequence < sequence);
  const releaseRecord = json(join(evidenceRoot, 'releases.json'));
  const manifestRecords = json(join(evidenceRoot, 'manifests.json'));
  const bridgeRecords = json(join(evidenceRoot, 'dsh-bridge-versions.json'));
  // The DSH archive bundles the Bridge built from this source; record its real version.
  const bridgeVersion = json(join(root, 'packages/proxies/dsh-bridge/package.json')).version;
  assert.match(bridgeVersion, /^\d+\.\d+\.\d+$/);
  const selected = new Map();

  for (const provider of providers) {
    const note = proxyReleaseNotes[provider];
    assert.ok(note, `Unknown provider ${provider}`);
    const record = certificate.proxies.find(item => item.provider === provider);
    assert.ok(record && record.pluginId === note.id);
    const release = json(join(releaseDir, `${record.tag}.release.json`));
    assert.equal(release.tag_name, record.tag);
    assert.equal(release.draft, false);
    assert.equal(release.prerelease, false);
    const releaseUrl = release.html_url;
    assert.equal(releaseUrl, `https://github.com/${repository}/releases/tag/${record.tag}`);
    const asset = name => {
      const found = release.assets.find(item => item.name === name);
      assert.ok(found && found.digest?.startsWith('sha256:'));
      return found;
    };
    const certificateAsset = asset('certificate.json');
    assert.equal(certificateAsset.digest, `sha256:${certificateDigest}`);
    const archiveAsset = asset(record.archive);
    const qualifiedArchive = certificate.assets.find(item => item.name === record.archive);
    assert.equal(archiveAsset.digest, `sha256:${qualifiedArchive?.sha256}`);
    assert.equal(archiveAsset.size, qualifiedArchive.size);
    const manifestAsset = asset(`${record.archive}.manifest.json`);
    const manifestBytes = readFileSync(join(releaseDir, manifestAsset.name));
    assert.equal(manifestAsset.digest, `sha256:${sha256(manifestBytes)}`);
    const manifest = JSON.parse(manifestBytes);
    assert.deepEqual(manifest, record.manifest);
    if (record.publishRuntime) {
      const runtimeAsset = asset(record.runtimeAsset);
      assert.equal(runtimeAsset.digest, `sha256:${record.runtime.asset.sha256}`);
      assert.equal(runtimeAsset.size, record.runtime.asset.size);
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

    const historyPath = join(root, 'catalog/proxy-information', note.directory, 'changelog.json');
    const history = json(historyPath);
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
        text: note.text,
        evidence: [releaseUrl, `https://github.com/${repository}/blob/${record.tag}/${provider === 'claude'
          ? 'packages/proxies/cc-proxy/src/protocol/v2-adapter.ts'
          : `packages/proxies/${provider}-proxy/README.md`}`],
      }],
      unknowns: ownerDirect ? ['All tests, Runtime probes and archive self-tests are NOT_RUN by Owner instruction.'] : [],
    });
    write(historyPath, history);
    if (provider === 'dsh') {
      assert.ok(!bridgeRecords.some(item => item.tag === record.tag));
      bridgeRecords.push({ tag: record.tag, version: bridgeVersion, evidence: 'bundled-package-source' });
    }
    selected.set(note.id, record);
  }

  const current = {
    catalog: `https://github.com/${repository}/releases/tag/catalog-v1.${sequence}.0`,
    sequence,
    sourceId: base.sourceId,
    plugins: base.plugins.map(plugin => {
      const pluginId = plugin.pluginId ?? plugin.id;
      const record = selected.get(pluginId);
      const stable = plugin.stable ?? plugin;
      return {
        id: pluginId,
        displayName: plugin.displayName,
        version: record?.version ?? stable.version ?? stable.pluginVersion,
        protocolRange: record?.manifest.protocol.range ?? stable.protocolRange,
        processScope: record?.manifest.process.scope ?? stable.processScope,
        combination: record ? {
          certificate: { id: certificate.certificateId, sha256: certificateDigest },
          companions: [],
          generationId: `${record.provider}-${record.version}-runtime-${record.runtime.version}`,
          runtime: record.runtime,
        } : stable.combination,
      };
    }),
  };
  assert.equal(current.plugins.length, base.plugins.length);
  assert.equal(selected.size, providers.length);
  releaseRecord.capturedAt = new Date().toISOString();
  releaseRecord.selection = 'Public stable Proxy Releases represented by the retained version histories; withdrawn or prerelease identities are excluded.';
  write(join(evidenceRoot, 'releases.json'), releaseRecord);
  write(join(evidenceRoot, 'manifests.json'), manifestRecords);
  if (providers.includes('dsh')) write(join(evidenceRoot, 'dsh-bridge-versions.json'), bridgeRecords);
  write(join(evidenceRoot, 'current-combinations.json'), current);
  console.log(`Captured ${providers.join(', ')} for Catalog ${sequence}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [sequenceText, certificatePath, baseIndexPath, releaseDir, ...providers] = process.argv.slice(2);
  if (!sequenceText || !certificatePath || !baseIndexPath || !releaseDir) {
    throw new Error('Usage: capture-proxy-release-evidence <sequence> <certificate> <base-index> <release-dir> <provider...>');
  }
  capture(Number(sequenceText), certificatePath, baseIndexPath, releaseDir, providers);
}
