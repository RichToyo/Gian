import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { capture, proxyReleaseNote } from './capture-proxy-release-evidence.mjs';
import { scanPublicEntries } from './public-english.mjs';

test('capture authors English RichToyo release notes without rewriting historical evidence', () => {
  const source = readFileSync(new URL('./capture-proxy-release-evidence.mjs', import.meta.url));
  const scanned = scanPublicEntries([{ path: 'scripts/capture-proxy-release-evidence.mjs', bytes: source }], new Map());
  assert.equal(scanned.ok, true, JSON.stringify(scanned.violations));
  assert.equal(source.includes('history-copy'), false);
  assert.match(source.toString(), /const repository = 'RichToyo\/Gian-Proxies'/);
  assert.match(source.toString(), /assert.equal\(certificate.repository, repository\)/);
  assert.match(source.toString(), /packages\/proxies\/dsh-bridge\/package\.json/);
});

test('notes use the selected manifest and certified Runtime instead of historical versions', () => {
  const packages = new URL('../packages/proxies/', import.meta.url);
  const json = path => JSON.parse(readFileSync(new URL(path, packages), 'utf8'));
  const bridge = json('dsh-bridge/package.json').version;
  for (const provider of ['claude', 'codex', 'dsh', 'kimi', 'grok', 'antigravity']) {
    const manifest = json(`${provider === 'claude' ? 'cc' : provider}-proxy/manifest.json`);
    const format = ['claude', 'grok'].includes(provider) ? 'raw' : 'tar.gz';
    const runtime = { version: manifest.runtime.verifiedVersions[0], format };
    const record = { provider, manifest, version: manifest.pluginVersion, pluginId: manifest.id, runtime };
    const text = proxyReleaseNote(record, bridge);
    assert.ok(text.includes(`Proxy ${record.version} ships`));
    assert.ok(text.includes(runtime.version));
    assert.match(text, format === 'raw' ? /raw binary/ : /strict POSIX USTAR/);
    if (provider === 'dsh') assert.ok(text.includes(`bundled Bridge ${bridge}`));
    assert.match(text, /acceptance are not claimed/);
    assert.throws(() => proxyReleaseNote({ ...record, version: '0.0.0' }, bridge));
    assert.throws(() => proxyReleaseNote({ ...record, runtime: { version: '0.0.0' } }, bridge));
  }
});

const zcode = 'com.zhipu.zcode';
const minimax = 'io.minimax.code';
const six = {
  claude: 'claude', codex: 'codex', kimi: 'kimi',
  dsh: 'ai.deepseek.harness', grok: 'grok', antigravity: 'io.gian.antigravity',
};
const providerIds = { ...six, zcode, minimax };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = path => JSON.parse(readFileSync(path));
const put = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.isBuffer(value) ? value : JSON.stringify(value));
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'capture-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const info = join(root, 'catalog/proxy-information');
  const evidence = join(info, 'evidence');
  const source = join(root, 'catalog/official-source/plugins');
  const current = join(evidence, 'current-combinations.json');
  const base = json(new URL('../catalog/proxy-information/evidence/current-combinations.json', import.meta.url));
  base.plugins = Object.values(six).map(id => base.plugins.find(p => p.id === id));
  put(current, base);
  put(join(evidence, 'releases.json'), { releases: [] });
  put(join(evidence, 'manifests.json'), []);
  put(join(evidence, 'dsh-bridge-versions.json'), []);
  put(join(root, 'packages/proxies/dsh-bridge/package.json'), { version: '1.0.0' });
  for (const { id, version, displayName } of base.plugins) {
    put(join(info, id, 'changelog.json'), { schemaVersion: 1, pluginId: id, currentVersion: version, entries: [{ version }] });
    put(join(source, id, 'entry.json'), { schemaVersion: 1, pluginId: id, displayName, featuredOrder: 1, channels: { stable: { pluginVersion: version } } });
    const sidecar = json(new URL(`../catalog/official-source/plugins/${id}/sidecar.json`, import.meta.url));
    put(join(source, id, 'sidecar.json'), Buffer.from(JSON.stringify({ ...sidecar, pluginVersion: version }, null, 4) + '\n'));
  }
  const files = id => [
    join(info, id, 'changelog.json'), join(source, id, 'entry.json'), join(source, id, 'sidecar.json'),
  ].map(path => readFileSync(path));
  const certificatePath = join(root, 'certificate.json');
  const repository = 'RichToyo/Gian-Proxies';
  const prepare = (...providers) => {
    const assets = [];
    const proxies = providers.map(provider => {
      const version = '1.0.0';
      const pluginId = providerIds[provider];
      const tag = `proxy-${provider}-v${version}`;
      const archive = `gian-proxy-${provider}-${version}-darwin-arm64.tar.gz`;
      const manifest = {
        ...json(new URL('../packages/proxies/cc-proxy/manifest.json', import.meta.url)),
        schemaVersion: 4, id: pluginId, displayName: provider, pluginVersion: version,
        entry: `${provider}-proxy`, protocol: { name: 'gian.proxy', range: '>=2.2 <3.0' }, process: { scope: 'shared' },
        runtime: { kind: 'external', id: provider, displayName: provider, verifiedVersions: ['2.0.0'] },
      };
      const bytes = Buffer.from(JSON.stringify(manifest, null, 4) + '\n');
      put(join(root, archive + '.manifest.json'), bytes);
      assets.push({ name: archive, size: 123, sha256: hash(archive) },
        { name: archive + '.manifest.json', size: bytes.length, sha256: hash(bytes) });
      const runtime = { kind: 'native-binary', runtimeId: provider, version: '2.0.0', format: 'raw',
        entryRelativePath: 'bin/cli', asset: {
          url: `https://github.com/${repository}/releases/download/${tag}/cli`, size: 11, sha256: hash(provider),
        } };
      return { provider, pluginId, version, tag, archive, manifest, runtime, publishRuntime: false };
    });
    put(certificatePath, { status: 'PASS', repository, proxies, assets, certificateId: 'fixture' });
    const bytes = readFileSync(certificatePath);
    for (const { tag, archive } of proxies) {
      const published = [...assets.filter(item => item.name.startsWith(archive)),
        { name: 'certificate.json', size: bytes.length, sha256: hash(bytes) }];
      put(join(root, tag + '.release.json'), {
        tag_name: tag, draft: false, prerelease: false, published_at: '2026-12-20T12:00:00Z',
        html_url: `https://github.com/${repository}/releases/tag/${tag}`,
        assets: published.map(({ name, size, sha256 }) => ({
          name, size, digest: 'sha256:' + sha256,
          browser_download_url: `https://github.com/${repository}/releases/download/${tag}/${name}`,
        })),
      });
    }
    return () => capture(json(current).sequence + 1, certificatePath, current, root, providers, root);
  };
  return { root, evidence, current, base, files, prepare };
}

test('a six-provider release replaces six existing entries without appending any', t => {
  const { current, base, files, prepare, evidence } = fixture(t);
  prepare(...Object.keys(six).reverse())();
  const next = json(current);
  assert.deepEqual(next.plugins.map(p => p.id), base.plugins.map(p => p.id));
  for (const plugin of next.plugins) {
    assert.equal(plugin.version, '1.0.0');
    assert.deepEqual(JSON.parse(files(plugin.id)[1]).channels.stable.combination, plugin.combination);
  }
  assert.equal(json(join(evidence, 'dsh-bridge-versions.json')).length, 1);
});

test('updates one normalized stable tuple and preserves all five unselected plugins', t => {
  const { current, base, files, prepare } = fixture(t);
  const retained = base.plugins.slice(1).map(p => files(p.id));
  put(current, { ...base, plugins: base.plugins.map(({ id, displayName, version, ...rest }) =>
    ({ pluginId: id, displayName, stable: { pluginVersion: version, ...rest } })) });
  prepare('claude')();
  const next = json(current);
  assert.equal(next.plugins[0].version, '1.0.0');
  assert.equal(JSON.stringify(next.plugins.slice(1)), JSON.stringify(base.plugins.slice(1)));
  assert.deepEqual(next.plugins.slice(1).map(p => files(p.id)), retained);
  assert.equal(JSON.parse(files('claude')[0]).entries.length, 2);
});

test('raw Slim v2 grows from six to seven to eight with exact sidecar bytes and stable history', t => {
  const { root, current, base, files, evidence, prepare } = fixture(t);
  const retained = base.plugins.map(p => files(p.id));
  put(current, { ...base, schemaVersion: 2, plugins: base.plugins.map(({ version, combination, ...rest }) => {
    const { format, entryRelativePath, asset, ...runtime } = combination.runtime;
    return { ...rest, proxyVersion: version, ...combination, runtime: { ...runtime, asset: { ...asset, format, entryRelativePath } } };
  }) });
  let prior = base.plugins;
  for (const provider of ['zcode', 'minimax']) {
    prepare(provider)();
    const next = json(current).plugins;
    assert.equal(next.length, prior.length + 1);
    assert.deepEqual(next.slice(0, -1), prior);
    assert.deepEqual(next.slice(0, -1).map(p => files(p.id)), retained);
    const id = providerIds[provider];
    assert.equal(next.at(-1).id, id);
    const [history, entry, sidecar] = files(id);
    retained.push([history, entry, sidecar]);
    assert.equal(JSON.parse(history).entries[0].version, '1.0.0');
    const stable = JSON.parse(entry).channels.stable;
    assert.deepEqual(stable.combination, next.at(-1).combination);
    assert.equal(stable.manifest.sha256, hash(sidecar));
    assert.deepEqual(sidecar, readFileSync(join(root, `gian-proxy-${provider}-1.0.0-darwin-arm64.tar.gz.manifest.json`)));
    assert.equal(json(join(evidence, 'manifests.json')).at(-1).pluginId, id);
    prior = next;
  }
});

test('one certificate can update and append both selected additions in order', t => {
  const { current, base, prepare } = fixture(t);
  prepare('minimax', 'claude', 'zcode')();
  const next = json(current).plugins;
  assert.deepEqual(next.map(p => p.id), [...base.plugins.map(p => p.id), minimax, zcode]);
  assert.equal(next[0].version, '1.0.0');
  assert.deepEqual(next.slice(1, 6), base.plugins.slice(1));
});

test('a corrupt second sidecar or duplicate base fails before any evidence is written', t => {
  const { root, base, current, evidence, files, prepare } = fixture(t);
  const before = files('claude');
  const run = prepare('claude', 'zcode');
  put(join(root, 'gian-proxy-zcode-1.0.0-darwin-arm64.tar.gz.manifest.json'), {});
  assert.throws(run);
  assert.deepEqual(files('claude'), before);
  assert.deepEqual(json(current), base);
  assert.deepEqual(json(join(evidence, 'manifests.json')), []);
  put(current, { ...base, plugins: [...base.plugins, base.plugins[0]] });
  assert.throws(prepare('zcode'), /Duplicate base plugin/);
});

test('a retained certified sidecar must still match byte for byte, including whitespace', t => {
  const { root, current, files, prepare } = fixture(t);
  prepare('zcode')();
  const before = readFileSync(current);
  const path = join(root, 'catalog/official-source/plugins', zcode, 'sidecar.json');
  put(path, JSON.parse(files(zcode)[2]));
  assert.throws(prepare('minimax'), /Retained manifest digest differs/);
  assert.deepEqual(readFileSync(current), before);
});
