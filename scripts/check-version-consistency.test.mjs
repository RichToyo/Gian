import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APP_MANIFESTS,
  INDEPENDENT_MANIFESTS,
  loadProxyVersionSources,
  parseBundledProxyVersions,
  validateProxyVersionConsistency,
  validateVersionConsistency,
} from './check-version-consistency.mjs';

function manifests(appVersion = '1.2.3') {
  return Object.fromEntries([
    ...APP_MANIFESTS.map(path => [path, appVersion]),
    ...INDEPENDENT_MANIFESTS.map((path, index) => [path, `2.0.${index}`]),
  ]);
}

test('version gate keeps app manifests aligned while allowing independent Proxy versions', () => {
  assert.deepEqual(validateVersionConsistency({
    manifests: manifests(),
    changelog: '# Changelog\n\n## [1.2.3] - 2026-08-11\n',
    releaseRef: 'v1.2.3',
  }), []);
});

test('bundled Tool CLI and MCP follow the App version rather than independent releases', () => {
  for (const path of ['packages/tool-cli/package.json', 'packages/tool-mcp/package.json']) {
    assert.ok(APP_MANIFESTS.includes(path));
    const values = { ...manifests(), [path]: '0.6.1' };
    assert.ok(validateVersionConsistency({ manifests: values, changelog: '## [1.2.3]\n' })
      .some(error => error.includes(path)));
  }
});

test('version gate accepts exact Dev Proxy suffixes without accepting prerelease protocol versions', () => {
  const values = manifests();
  values['packages/proxies/grok-proxy/package.json'] = '0.3.8-Dev';
  assert.deepEqual(validateVersionConsistency({ manifests: values, changelog: '## [1.2.3]\n' }), []);
  values['packages/proxy-protocol/package.json'] = '2.0.0-Dev';
  assert.match(validateVersionConsistency({ manifests: values, changelog: '## [1.2.3]\n' }).join('\n'), /invalid independent version/);
});

test('version gate rejects manifest, changelog, and release-ref drift', () => {
  const values = manifests();
  values['packages/web/package.json'] = '1.2.2';
  const errors = validateVersionConsistency({
    manifests: values,
    changelog: '## [1.2.2] - 2026-08-10\n',
    releaseRef: 'v1.2.1',
  });
  assert.equal(errors.length, 3);
  assert.match(errors.join('\n'), /packages\/web\/package\.json/);
  assert.match(errors.join('\n'), /CHANGELOG/);
  assert.match(errors.join('\n'), /release ref/);
});

test('hotfix gate rejects unavailable baselines and Proxy or protocol changes', () => {
  const errors = validateVersionConsistency({
    manifests: manifests('1.2.3-hotfix'),
    changelog: '## [1.2.3-hotfix] - 2026-08-11\n',
    hotfixBaseAvailable: false,
    hotfixChangedFiles: [
      'packages/host/src/index.ts',
      'packages/proxies/codex-proxy/src/core/service.ts',
      'packages/proxy-protocol/src/schema.ts',
      'packages/shared/src/proxy.ts',
    ],
  });
  assert.equal(errors.length, 2);
  assert.match(errors[0], /base tag v1\.2\.3/);
  assert.match(errors[1], /codex-proxy.*proxy-protocol.*shared/);
});

test('hotfix gate allows app-only changes against the exact base tag', () => {
  assert.deepEqual(validateVersionConsistency({
    manifests: manifests('1.2.3-hotfix'),
    changelog: '## [1.2.3-hotfix] - 2026-08-11\n',
    hotfixBaseAvailable: true,
    hotfixChangedFiles: ['packages/host/src/index.ts', 'packages/web/src/App.tsx'],
  }), []);
});

test('version gate accepts prerelease app versions for beta packages', () => {
  assert.deepEqual(validateVersionConsistency({
    manifests: manifests('1.2.3-beta1'),
    changelog: '## [1.2.3-beta1] - 2026-09-14\n',
    releaseRef: 'v1.2.3-beta1',
  }), []);
  assert.deepEqual(validateVersionConsistency({
    manifests: manifests('1.2.3-rc.1'),
    changelog: '## [1.2.3-rc.1] - 2026-09-14\n',
  }), []);
});

test('version gate rejects malformed prerelease suffixes', () => {
  for (const appVersion of ['1.2.3-', '1.2.3+', '1.2.3-beta 1', '1.2.3beta1']) {
    const errors = validateVersionConsistency({
      manifests: manifests(appVersion),
      changelog: `## [${appVersion}] - 2026-09-14\n`,
    });
    assert.equal(errors.length, 1, appVersion);
    assert.match(errors[0], /invalid app version/);
  }
});

function sampleProxyVersions(overrides = {}) {
  const codex = {
    id: 'codex',
    pluginId: 'codex',
    directory: 'codex-proxy',
    packageVersion: '0.8.0',
    manifestVersion: '0.8.0',
    goPluginVersion: '0.8.0',
    goPluginFile: 'packages/proxies-go/internal/codex/discover.go',
    goPluginError: null,
    bundledVersion: '0.8.0',
    ...overrides,
  };
  return {
    proxies: [codex],
    bundledPluginIds: ['codex'],
  };
}

test('proxy version gate passes when package, manifest, Go PluginVersion, and bundled map match', () => {
  assert.deepEqual(validateProxyVersionConsistency(sampleProxyVersions()), []);
  assert.deepEqual(validateVersionConsistency({
    manifests: manifests(),
    changelog: '## [1.2.3]\n',
    proxyVersions: sampleProxyVersions(),
  }), []);
});

test('proxy version gate rejects drift in any proxy version source', () => {
  for (const field of ['packageVersion', 'manifestVersion', 'goPluginVersion', 'bundledVersion']) {
    const errors = validateProxyVersionConsistency(sampleProxyVersions({ [field]: '0.7.9' }));
    assert.equal(errors.length, 1, field);
    assert.match(errors[0], /proxy version mismatch/);
  }
});

test('proxy version gate rejects missing Go PluginVersion, missing bundled entry, and unknown bundled entry', () => {
  const missingGo = validateProxyVersionConsistency(sampleProxyVersions({
    goPluginVersion: null,
    goPluginError: 'packages/proxies-go/internal/codex is missing PluginVersion constant',
  }));
  assert.equal(missingGo.length, 1);
  assert.match(missingGo[0], /missing PluginVersion/);

  const missingBundled = validateProxyVersionConsistency({
    proxies: [{ ...sampleProxyVersions().proxies[0], bundledVersion: null }],
    bundledPluginIds: [],
  });
  assert.equal(missingBundled.length, 1);
  assert.match(missingBundled[0], /missing version/);

  const extraBundled = validateProxyVersionConsistency({
    proxies: sampleProxyVersions().proxies,
    bundledPluginIds: ['codex', 'io.gian.unknown'],
  });
  assert.equal(extraBundled.length, 1);
  assert.match(extraBundled[0], /unknown BundledProxyVersions entry io\.gian\.unknown/);
});

test('parseBundledProxyVersions parses Go map entries and rejects malformed input', () => {
  const parsed = parseBundledProxyVersions(`
package catalog
var BundledProxyVersions = map[string]string{
  "claude": "0.8.0",
  "io.gian.antigravity": "0.8.0",
}
`);
  assert.deepEqual(parsed, { claude: '0.8.0', 'io.gian.antigravity': '0.8.0' });
  assert.throws(() => parseBundledProxyVersions('package catalog'), /missing BundledProxyVersions/);
  assert.throws(() => parseBundledProxyVersions(`
var BundledProxyVersions = map[string]string{
  "codex": "0.8.0",
  "codex": "0.8.0",
}
`), /duplicate BundledProxyVersions/);
});

test('repository proxy version sources stay aligned across all 6 proxies', () => {
  const sources = loadProxyVersionSources();
  assert.equal(sources.proxies.length, 6);
  assert.deepEqual(validateProxyVersionConsistency(sources), []);
});
