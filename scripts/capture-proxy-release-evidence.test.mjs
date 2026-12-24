import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { proxyReleaseNote } from './capture-proxy-release-evidence.mjs';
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
