import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test, { before } from 'node:test';

import {
  assertPackagedProxySelfTest,
  assertRuntimeManifest,
  buildGoProxyBinary,
  hostPlatformId,
  buildProxyBundle,
  discoverProxyDefinitions,
  expectedProxyManifest,
  isJavaScriptProxyEntry,
  proxyDefinitions,
  shippingProxyIds,
} from './build-proxy-artifacts.mjs';
import { expectedProxyManifest as policyExpectedProxyManifest } from '../delivery/proxies/scripts/catalog-docs-policy.mjs';
import { prepareDevProxyPackages } from './prepare-dev-package-inputs.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

before(async () => {
  // Source bundles now consume the shared MCP input guard at runtime.
  await execFileAsync('pnpm', ['--filter', '@gian/shared', 'build'], { cwd: repoRoot });
});

test('the candidate set follows all self-describing Proxy packages', () => {
  assert.deepEqual([...shippingProxyIds].sort(), ['antigravity', 'claude', 'codex', 'dsh', 'grok', 'kimi', 'minimax', 'pi', 'zcode']);
  assert.equal(proxyDefinitions.find(item => item.id === 'grok')?.shipping, true);
});

test('Dev input packages include every source identity, referenced asset and declared companion', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gian-dev-proxy-inputs-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await execFileAsync('pnpm', ['--filter', '@gian/dsh-bridge', 'build'], { cwd: repoRoot });
  const inventory = await prepareDevProxyPackages(directory, 'a'.repeat(40), {
    sourceEntry: definition => join(repoRoot, 'packages/proxies', definition.directory, 'src/cli/spawn.ts'),
  });
  const legacy = proxyDefinitions.filter(item => !item.goOnly);
  assert.equal(inventory.proxies.length, legacy.length);
  for (const definition of legacy) {
    const pkg = JSON.parse(await readFile(join(directory, definition.directory, 'package.json'), 'utf8'));
    const manifest = JSON.parse(await readFile(join(directory, definition.directory, 'manifest.json'), 'utf8'));
    assert.equal(pkg.main, './proxy.mjs');
    assert.equal(pkg.version, definition.pluginVersion);
    assert.equal(manifest.pluginVersion, pkg.version);
    for (const reference of [...Object.values(manifest.branding?.logo ?? {}), ...(manifest.skills ?? [])].filter(Boolean)) {
      assert.ok((await readFile(join(directory, definition.directory, reference.path))).length > 0);
    }
    for (const companion of definition.bundlePackages) {
      assert.ok((await readFile(join(directory, definition.directory, companion.path, 'package.json'))).length > 0);
    }
  }
});

test('a new self-describing Proxy package needs no release registry edit', async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), 'gian-proxy-discovery-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const directory = join(fixture, 'packages', 'proxies', 'fixture-proxy');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    name: '@gian/fixture-proxy',
    version: '1.2.3',
    main: './dist/spawn.js',
    gianProxy: {
      releaseId: 'fixture',
      shipping: true,
      realAcceptance: { binaryEnv: 'FIXTURE_BIN', setup: 'default' },
    },
  }));
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({
    schemaVersion: 4,
    id: 'io.gian.fixture',
    displayName: 'Fixture',
    pluginVersion: '1.2.3',
    entry: 'proxy.mjs',
    protocol: { name: 'gian.proxy', range: '>=2.2 <3.0' },
    process: { scope: 'session' },
    runtime: { kind: 'none' },
  }));
  const discovered = await discoverProxyDefinitions(fixture);
  assert.deepEqual(discovered.map(item => ({
    id: item.id,
    pluginId: item.pluginId,
    shipping: item.shipping,
  })), [{ id: 'fixture', pluginId: 'io.gian.fixture', shipping: true }]);
});

test('proxy bundle has one shebang and supports CommonJS dynamic require', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gian-proxy-bundle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'spawn.js');
  const dependency = join(root, 'dependency.cjs');
  const output = join(root, 'proxy.mjs');

  await writeFile(dependency, [
    "const path = require('node:path');",
    "module.exports = path.join('proxy', 'ready');",
    '',
  ].join('\n'));
  await writeFile(entry, [
    '#!/usr/bin/env node',
    "import result from './dependency.cjs';",
    "if (process.argv.includes('--self-test')) process.stdout.write(result);",
    '',
  ].join('\n'));

  await buildProxyBundle(entry, output);

  const bundle = await readFile(output, 'utf8');
  assert.equal(bundle.match(/^#!/gm)?.length, 1);
  assert.match(bundle, /^#!\/usr\/bin\/env node\n/);
  const result = await execFileAsync(process.execPath, [output, '--self-test'], {
    encoding: 'utf8',
  });
  assert.equal(result.stdout.trim(), join('proxy', 'ready'));
});

test('bundled shipping proxy self-test ignores an ancestor app package.json', async t => {
  for (const plugin of proxyDefinitions.filter(item => item.shipping && !item.goOnly)) {
    const root = await mkdtemp(join(tmpdir(), `gian-proxy-self-test-${plugin.id}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'package.json'), `${JSON.stringify({ name: 'gian', version: '9.9.9' })}\n`);
    const packageDir = join(root, 'package');
    await mkdir(packageDir);
    const output = join(packageDir, 'proxy.mjs');
    await buildProxyBundle(
      join(repoRoot, 'packages', 'proxies', plugin.directory, 'src', 'cli', 'spawn.ts'),
      output,
      { name: plugin.packageName, version: plugin.pluginVersion },
    );
    assert.deepEqual(JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8')), {
      name: plugin.packageName, version: plugin.pluginVersion, type: 'module',
    });
    const result = await execFileAsync(process.execPath, [output, '--self-test'], { encoding: 'utf8' });
    const response = JSON.parse(result.stdout.trim());
    assert.equal(response.id, plugin.pluginId);
    assert.equal(response.ok, true);
    assert.equal(response.pluginVersion, plugin.pluginVersion);
  }
});

test('every native-only proxy and legacy JS bundle self-tests as Manifest v4 with matching identity', async (t) => {
  for (const plugin of proxyDefinitions) {
    const root = await mkdtemp(join(tmpdir(), `gian-proxy-v4-${plugin.id}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    if (plugin.goOnly) {
      const manifest = expectedProxyManifest(plugin, { platform: hostPlatformId() });
      assertRuntimeManifest(manifest);
      await buildGoProxyBinary(plugin, join(root, manifest.entry), hostPlatformId());
      await assertPackagedProxySelfTest(root, manifest);
      continue;
    }
    const output = join(root, 'proxy.mjs');
    await buildProxyBundle(
      join(repoRoot, 'packages', 'proxies', plugin.directory, 'src', 'cli', 'spawn.ts'),
      output,
      { name: plugin.packageName, version: plugin.pluginVersion },
    );
    const manifest = JSON.parse(
      await readFile(join(repoRoot, 'packages', 'proxies', plugin.directory, 'manifest.json'), 'utf8'),
    );
    const pkg = JSON.parse(
      await readFile(join(repoRoot, 'packages', 'proxies', plugin.directory, 'package.json'), 'utf8'),
    );
    assert.equal(manifest.schemaVersion, 4);
    assert.equal(manifest.pluginVersion, pkg.version);
    assert.equal(manifest.protocol.range, '>=2.2 <3.0');
    assert.equal(manifest.runtime.kind, 'external');
    assert.equal(manifest.runtime.id, plugin.manifest.runtime.id);
    assert.equal(manifest.runtime.displayName, plugin.manifest.runtime.displayName);
    assertRuntimeManifest(manifest);
    const result = await execFileAsync(process.execPath, [output, '--self-test'], { encoding: 'utf8' });
    const response = JSON.parse(result.stdout.trim());
    assert.equal(response.schemaVersion, 4);
    assert.equal(response.id, manifest.id);
    assert.equal(response.pluginVersion, manifest.pluginVersion);
    assert.equal(response.ok, true);
  }
});

test('external Runtime manifests require exact verified CLI versions', () => {
  assert.doesNotThrow(() => assertRuntimeManifest({
    id: 'grok',
    runtime: { kind: 'external', id: 'grok', displayName: 'Grok', verifiedVersions: ['1.0.3'] },
  }));
  assert.throws(
    () => assertRuntimeManifest({ id: 'grok', runtime: { kind: 'external', id: 'grok', displayName: 'Grok' } }),
    /verifiedVersions/,
  );
  assert.throws(
    () => assertRuntimeManifest({
      id: 'claude',
      runtime: { kind: 'external', id: 'claude', displayName: 'Claude', verifiedVersions: ['latest'] },
    }),
    /SemVer/,
  );
  assert.throws(
    () => assertRuntimeManifest({
      id: 'codex',
      runtime: { kind: 'external', id: 'codex', displayName: 'Codex', verifiedVersions: ['0.146.0', '0.146.0'] },
    }),
    /duplicates/,
  );
  assert.throws(() => assertRuntimeManifest({
    id: 'x.ai.external',
    runtime: { kind: 'external', id: 'x.ai.external', displayName: 'External' },
  }), /verifiedVersions/);
  assert.doesNotThrow(() => assertRuntimeManifest({
    id: 'x.ai.none',
    runtime: { kind: 'none' },
  }));
  assert.throws(
    () => assertRuntimeManifest({
      id: 'ai.deepseek.harness',
      runtime: { kind: 'external', id: 'dsh', displayName: 'DeepSeek Harness' },
    }),
    /verifiedVersions/,
  );
});

test('expectedProxyManifest matches policy for all shipping proxies and handles platform and legacyTS', () => {
  for (const definition of proxyDefinitions) {
    const goManifest = expectedProxyManifest(definition);
    assert.equal(goManifest.entry, definition.goBinaryName);
    assert.notEqual(goManifest.entry, 'proxy.mjs');
    assert.equal(definition.manifest.entry, definition.goOnly ? definition.goBinaryName : 'proxy.mjs');
    assert.deepEqual(goManifest, policyExpectedProxyManifest(definition));
    if (definition.goOnly) {
      assert.throws(() => expectedProxyManifest(definition, { legacyTS: true }), /no legacy/);
    } else assert.deepEqual(
      expectedProxyManifest(definition, { legacyTS: true }),
      policyExpectedProxyManifest(definition, { legacyTS: true }),
    );
    assert.equal(expectedProxyManifest(definition, { platform: 'win32-x64' }).entry, `${definition.goBinaryName}.exe`);
    assert.equal(expectedProxyManifest(definition, { platform: 'linux-x64' }).entry, definition.goBinaryName);
  }
  assert.throws(() => expectedProxyManifest(proxyDefinitions[0], { platform: 'plan9-386' }), /Unsupported Go proxy target platform/);
  assert.throws(() => expectedProxyManifest({ id: 'broken', manifest: { id: 'broken' } }), /goBinaryName/);
});

test('assertPackagedProxySelfTest routes JS entries to Node and native entries to direct execution', async t => {
  assert.equal(isJavaScriptProxyEntry('proxy.mjs'), true);
  assert.equal(isJavaScriptProxyEntry('proxy.js'), true);
  assert.equal(isJavaScriptProxyEntry('proxy.cjs'), true);
  assert.equal(isJavaScriptProxyEntry('codex-proxy'), false);
  assert.equal(isJavaScriptProxyEntry('codex-proxy.exe'), false);

  const dir = await mkdtemp(join(tmpdir(), 'gian-proxy-selftest-route-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baseManifest = { schemaVersion: 4, id: 'io.gian.fixture', pluginVersion: '0.8.0' };

  // Native executable script (invalid JS, so it would fail if passed to node).
  const nativePath = join(dir, 'fixture-proxy');
  await writeFile(nativePath, [
    '#!/bin/sh',
    'if [ "$1" != "--self-test" ]; then exit 2; fi',
    'if [ "$GIAN_PROTOCOL_VERSIONS" != "2.2,2.3" ]; then exit 3; fi',
    'printf \'{"schemaVersion":4,"id":"io.gian.fixture","pluginVersion":"0.8.0","ok":true}\\n\'',
    '',
  ].join('\n'));
  await chmod(nativePath, 0o755);
  await assert.doesNotReject(() => assertPackagedProxySelfTest(dir, { ...baseManifest, entry: 'fixture-proxy' }));

  // JS entry (non-executable .mjs, so it must be launched via node).
  const jsPath = join(dir, 'proxy.mjs');
  await writeFile(jsPath, [
    'if (process.argv[2] !== "--self-test") process.exit(2);',
    'if (process.env.GIAN_PROTOCOL_VERSIONS !== "2.2") process.exit(3);',
    'console.log(JSON.stringify({ schemaVersion: 4, id: "io.gian.fixture", pluginVersion: "0.8.0", ok: true }));',
    '',
  ].join('\n'));
  await assert.doesNotReject(() => assertPackagedProxySelfTest(dir, { ...baseManifest, entry: 'proxy.mjs' }));

  await assert.rejects(
    () => assertPackagedProxySelfTest(dir, { ...baseManifest, pluginVersion: '9.9.9', entry: 'fixture-proxy' }),
    /Go proxy self-test returned an invalid result/,
  );
});
