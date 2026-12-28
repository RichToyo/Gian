import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ComputerUseController, findCuaDriver, runDriver } from '../src/computer-use.js';
import { CuaDriverInstaller } from '../src/computer-use-installer.js';

const version = '0.87.0';
const tag = 'cua-driver-rs-v' + version;
const base = 'https://github.com/trycua/cua/releases/download/' + tag + '/';
const binary = 'CuaDriver.app/Contents/MacOS/cua-driver';
const driver = '#!/bin/sh\n' + [
  'echo "$*" >> "$0.probes"',
  'case "$*" in',
  '  --version) echo "cua-driver 0.87.0" ;;',
  '  "permissions status --json") echo \'{"screen_recording":false,"accessibility":true,"source":{"bundle_id":"com.trycua.driver"}}\' ;;',
  '  *) exit 1 ;;',
  'esac',
].join('\n');

function digest(bytes: Buffer) {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

async function fixture(t: TestContext, variant = 'valid', arch = 'arm64') {
  const home = await mkdtemp(join(tmpdir(), 'gian-cua-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const stem = 'cua-driver-rs-' + version + '-darwin-' + (arch === 'x64' ? 'x86_64' : arch);
  const name = stem + '.tar.gz';
  const path = join(home, stem, binary);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, driver, { mode: variant === 'non-executable' ? 0o600 : 0o700 });
  const external = join(home, '.local/bin/cua-driver');
  await mkdir(dirname(external), { recursive: true });
  await writeFile(external, driver, { mode: 0o700 });
  if (variant === 'symlink') await symlink(external, join(home, stem, 'CuaDriver.app/escape'));

  let archive = execFileSync('/usr/bin/tar', ['--format', 'ustar', '-czf', '-', '-C', home, stem],
    { env: { COPYFILE_DISABLE: '1' } });
  if (variant === 'traversal' || variant === 'absolute') {
    // Rewrite a real tar header and recompute its checksum, not a corrupt gzip.
    const data = gunzipSync(archive);
    data.fill(0, 0, 100);
    data.write(variant === 'absolute' ? '/tmp/escape/' : stem + '/../../escape/');
    data.fill(32, 148, 156);
    const sum = data.subarray(0, 512).reduce((a, b) => a + b);
    data.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    archive = gzipSync(data);
  }
  const asset = {
    name, size: archive.length, digest: digest(archive), browser_download_url: base + name,
  };
  const sums = Buffer.from((variant === 'bad-sums' ? '0'.repeat(64) : asset.digest.slice(7)) + '  ' + name + '\n');
  const checksum = { name: 'SHA256SUMS', size: sums.length, digest: digest(sums), browser_download_url: base + 'SHA256SUMS' };
  let releaseCount = 0;
  let downloads = 0;
  let signatures = 0;
  let releaseChunk!: () => void;
  const paused = new Promise<void>(resolve => { releaseChunk = resolve; });
  const server = createServer(async (request, response) => {
    if (request.url?.startsWith('/repos/trycua/cua/releases?')) {
      releaseCount++;
      response.end(JSON.stringify([
        { tag_name: 'lume-v0.10.0', assets: [] },
        { tag_name: tag, prerelease: true, draft: false, assets: variant === 'no-integrity'
          ? [{ ...asset, digest: null }] : [asset, checksum] },
      ]));
    } else if (request.url?.endsWith('/SHA256SUMS')) {
      response.end(sums);
    } else if (request.url?.endsWith('/' + name)) {
      downloads++;
      if (variant.startsWith('http')) {
        response.writeHead(302, { location: variant });
        response.end();
        return;
      }
      response.write(archive.subarray(0, 100));
      if (variant === 'pause') await paused;
      response.end(archive.subarray(100));
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    releaseChunk();
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const tools = join(home, '.gian/tools');
  const installer = new CuaDriverInstaller(tools, {
    platform: 'darwin', arch,
    fetch: (input, init) => {
      const url = new URL(String(input));
      assert.ok(url.href.startsWith(base) || url.href.startsWith('https://api.github.com/repos/trycua/cua/releases?'));
      assert.equal(init?.redirect, 'manual');
      return fetch('http://127.0.0.1:' + address.port + url.pathname + url.search, init);
    },
    verifySignature: async bundle => {
      signatures++;
      assert.equal((await lstat(dirname(dirname(bundle)))).mode & 0o777, 0o700);
      if (variant === 'bad-signature') throw new Error('Invalid signature.');
    },
  });
  const discover = () => findCuaDriver({}, 'darwin', home);
  const controller = new ComputerUseController(discover, runDriver, installer);
  async function until(ready: (p: ReturnType<typeof installer.status>['install']) => boolean) {
    for (let i = 0; i < 500; i++) {
      const { install } = installer.status();
      if (ready(install)) return install;
      if (install.state === 'error') assert.fail(install.error!);
      await delay(10);
    }
    assert.fail('Timed out waiting for installation');
  }
  return { controller, discover, external, home, tools, installer, asset, until, releaseChunk,
    counts: () => ({ releaseCount, downloads, signatures }) };
}

test('one flight streams progress, probes before activation, and removes only the managed driver', async t => {
  const f = await fixture(t, 'pause');
  assert.equal(f.discover(), f.external);
  await Promise.all([f.controller.call('computer.install', {}), f.controller.call('computer.install', {})]);
  const progress = await f.until(p => p.bytes_downloaded > 0);
  assert.equal(progress.state, 'downloading');
  assert.equal(progress.bytes_downloaded, 100);
  assert.equal(progress.total_bytes, f.asset.size);
  assert.equal(progress.progress_percent, Math.floor(10000 / f.asset.size));
  assert.equal(f.discover(), f.external);
  const snapshot = await f.controller.call('computer.install.status', {});
  assert.ok('install' in snapshot);
  assert.deepEqual(snapshot.install, progress);
  await assert.rejects(f.controller.call('computer.uninstall', {}), /No removable/);
  f.releaseChunk();
  assert.deepEqual(await f.until(p => p.state === 'installed'), {
    state: 'installed', target_version: version, bytes_downloaded: f.asset.size, total_bytes: f.asset.size,
    progress_percent: 100, error: null,
  });
  assert.deepEqual(f.counts(), { releaseCount: 1, downloads: 1, signatures: 1 });
  const path = f.discover()!;
  assert.ok(path.startsWith(join(f.tools, 'cua-driver') + '/'));
  assert.equal(await readFile(path + '.probes', 'utf8'), '--version\npermissions status --json\n');
  assert.equal(findCuaDriver({ GIAN_CUA_DRIVER_PATH: f.external }, 'darwin', f.home), f.external);
  const status = await f.controller.call('computer.status', {});
  assert.ok('permissions' in status);
  assert.equal(status.installed, true);
  assert.equal(status.managed_install, true);
  assert.equal(status.version, version);
  assert.equal(status.permission_bundle, 'com.trycua.driver');
  assert.deepEqual(status.permissions, { screen_recording: 'denied', accessibility: true });
  assert.equal(new CuaDriverInstaller(f.tools, { platform: 'darwin', arch: 'arm64' }).status(path).install.state, 'installed');

  f.controller.setEnabled(true);
  const lease = await f.controller.call('computer.lease', {});
  assert.ok('epoch' in lease);
  const watching = f.controller.call('computer.watch', { epoch: lease.epoch });
  const removed = await f.controller.call('computer.uninstall', {});
  assert.equal((await watching).enabled, false);
  assert.ok('managed_install' in removed);
  assert.equal(removed.managed_install, false);
  assert.equal(f.discover(), f.external);
  assert.deepEqual(await readdir(f.tools), []);
  await assert.rejects(f.controller.call('computer.uninstall', {}), /No removable/);
  assert.equal(await readFile(f.external, 'utf8'), driver);
});

for (const [variant, message] of [
  ['bad-hash', /SHA-256 mismatch/],
  ['bad-sums', /SHA256SUMS mismatch/],
  ['no-integrity', /No Cua Driver SHA-256/],
  ['traversal', /Unsafe/],
  ['absolute', /Unsafe/],
  ['symlink', /Unsafe/],
  ['bad-signature', /Invalid Cua Driver code signature/],
  ['non-executable', /not executable/],
  ['https://example.org/file', /Untrusted/],
  ['https://github.com/other/project', /Untrusted/],
  ['http://release-assets.githubusercontent.com/file', /Untrusted/],
  ['too-large', /size limit|oversized/],
] as const) {
  test('rejects ' + variant + ' without leaving a managed install', async t => {
    const f = await fixture(t, variant);
    if (variant === 'bad-hash') f.asset.digest = 'sha256:' + '0'.repeat(64);
    if (variant === 'too-large') f.asset.size--;
    f.installer.start(runDriver);
    const progress = await f.until(p => p.state === 'error');
    assert.match(progress.error!, message);
    assert.equal(f.discover(), f.external);
    assert.deepEqual(await readdir(f.tools), []);
    assert.equal(await readFile(f.external, 'utf8'), driver);
  });
}

test('x64 uses the x86_64 app; failed verification on update preserves the previous link', async t => {
  const f = await fixture(t, 'valid', 'x64');
  f.installer.start(runDriver);
  await f.until(p => p.state === 'installed');
  const path = f.discover();
  f.installer.start(async () => '0.1.0');
  assert.match((await f.until(p => p.state === 'error')).error!, /version/);
  assert.equal(f.discover(), path);
  assert.equal(f.installer.status(path).managed_install, true);
  assert.equal((await readdir(join(f.tools, 'cua-driver'))).length, 2);
  f.installer.start(runDriver);
  await f.until(p => p.state === 'installed');
  assert.notEqual(f.discover(), path);
  assert.equal(f.installer.status(f.discover()).managed_install, true);
  await assert.rejects(lstat(path!), { code: 'ENOENT' });
});

test('refuses a symlink in place of the managed root', async t => {
  const f = await fixture(t);
  await mkdir(f.tools, { recursive: true });
  await symlink(dirname(f.external), join(f.tools, 'cua-driver'));
  f.installer.start(runDriver);
  assert.match((await f.until(p => p.state === 'error')).error!, /Unsafe/);
  await assert.rejects(f.controller.call('computer.uninstall', {}), /No removable/);
  assert.equal(await readFile(f.external, 'utf8'), driver);
});
