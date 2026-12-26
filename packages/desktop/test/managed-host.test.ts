import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { join } from 'node:path';
import {
  buildManagedHostEnv,
  resolveManagedHostPaths,
  resolveUnpackedAppPath,
  shouldProvisionPackagedDevRuntimes,
} from '../src/managed-host.js';

test('managed host paths keep mutable data outside the application bundle', () => {
  assert.deepEqual(
    resolveManagedHostPaths({
      hostEntry: '/fixture/Gian.app/Contents/Resources/app.asar/node_modules/@gian/host/dist/index.js',
      resourcesPath: '/fixture/Gian.app/Contents/Resources',
      dataDir: '/fixture/.config/gian',
    }),
    {
      hostEntry: '/fixture/Gian.app/Contents/Resources/app.asar/node_modules/@gian/host/dist/index.js',
      webDist: '/fixture/Gian.app/Contents/Resources/web',
      dshBridgePackageDir: '/fixture/Gian.app/Contents/Resources/dsh-bridge',
      dataDir: '/fixture/.config/gian',
      logFile: join('/fixture/.config/gian', 'logs', 'desktop-host.log'),
    },
  );
});

test('managed host environment configures the bundled Node runtime boundary', () => {
  const paths = {
    hostEntry: '/app/host.js',
    webDist: '/app/web',
    dshBridgePackageDir: '/app/dsh-bridge',
    dataDir: '/data/gian',
    logFile: '/data/gian/logs/desktop-host.log',
  };
  const env = buildManagedHostEnv({
    paths,
    host: '127.0.0.1',
    port: 8990,
    desktopToken: 'secret',
    instanceId: 'instance-1',
    githubBrokerSocket: '/tmp/gian-github.sock',
    remoteBrokerSocket: '/tmp/gian-remote.sock',
    browserBrokerSocket: '/tmp/gian-browser.sock',
    env: { PATH: '/usr/bin' },
  });

  assert.deepEqual(env, {
    PATH: '/usr/bin',
    GIAN_DATA_DIR: '/data/gian',
    GIAN_HOST: '127.0.0.1',
    GIAN_PORT: '8990',
    GIAN_WEB_DIST: '/app/web',
    GIAN_DSH_BRIDGE_PACKAGE_DIR: '/app/dsh-bridge',
    GIAN_DESKTOP_TOKEN: 'secret',
    GIAN_DESKTOP_INSTANCE_ID: 'instance-1',
    GIAN_DESKTOP_GITHUB_BROKER_SOCKET: '/tmp/gian-github.sock',
    GIAN_DESKTOP_REMOTE_BROKER_SOCKET: '/tmp/gian-remote.sock',
    GIAN_DESKTOP_BROWSER_BROKER_SOCKET: '/tmp/gian-browser.sock',
    GIAN_PARENT_MANAGED: '1',
    GIAN_MANAGED_PLUGINS: '1',
  });
});

test('packaged Dev selects its bundled source Proxies while production strips inherited Dev controls', () => {
  const paths = resolveManagedHostPaths({ hostEntry: '/app/host.js', resourcesPath: '/app/resources',
    dataDir: '/home/user/.gian-dev', sourceFirstDev: true });
  const input = { paths, host: '127.0.0.1', port: 8991, desktopToken: 'test-only', instanceId: 'dev',
    githubBrokerSocket: '/tmp/github.sock', remoteBrokerSocket: '/tmp/remote.sock',
    browserBrokerSocket: '/tmp/browser.sock',
    env: { PATH: '/usr/bin', GIAN_PROVISION_DEV_RUNTIMES: '1', GIAN_DEV_PROXY_PACKAGES_DIR: '/wrong' } };
  const dev = buildManagedHostEnv({ ...input, sourceFirstDev: true });
  assert.equal(dev.GIAN_MANAGED_PLUGINS, '0');
  assert.equal(dev.GIAN_DEV_PROXY_PACKAGES_DIR, '/app/resources/giandev/proxies');
  assert.equal(dev.GIAN_DEV_RUNTIME_ASSETS_DIR, '/app/resources/giandev/runtime-assets');
  assert.equal(dev.GIAN_PROVISION_DEV_RUNTIMES, '1');
  const prod = buildManagedHostEnv(input);
  assert.equal(prod.GIAN_MANAGED_PLUGINS, '1');
  assert.equal(prod.GIAN_DEV_PROXY_PACKAGES_DIR, undefined);
  assert.equal(prod.GIAN_PROVISION_DEV_RUNTIMES, undefined);
});

test('packaged GianDev provisions runtimes only for the Dev data directory', () => {
  const devDataDir = '/fixture/.gian-dev';
  assert.equal(shouldProvisionPackagedDevRuntimes({
    devArtifact: true,
    productionDataSelected: false,
    smoke: false,
    dataDir: devDataDir,
    devDataDir,
  }), true);
  assert.equal(shouldProvisionPackagedDevRuntimes({
    devArtifact: true,
    productionDataSelected: true,
    smoke: false,
    dataDir: '/fixture/.gian',
    devDataDir,
  }), false);
  assert.equal(shouldProvisionPackagedDevRuntimes({
    devArtifact: true,
    productionDataSelected: false,
    smoke: true,
    dataDir: devDataDir,
    devDataDir,
  }), false);
  assert.equal(shouldProvisionPackagedDevRuntimes({ devArtifact: true, productionDataSelected: false,
    smoke: true, dataDir: '/tmp/dev-smoke/data', devDataDir }), true);
});

test('bundled host entry resolves to the unpacked dependency tree for Node', () => {
  assert.equal(
    resolveUnpackedAppPath('/Applications/Gian.app/Contents/Resources/app.asar/node_modules/@gian/host/dist/index.js'),
    '/Applications/Gian.app/Contents/Resources/app.asar.unpacked/node_modules/@gian/host/dist/index.js',
  );
  assert.equal(resolveUnpackedAppPath('/workspace/packages/host/dist/index.js'), '/workspace/packages/host/dist/index.js');
});

test('managed host paths and env support direct Go Host binary and bundled Go proxies', t => {
  const resourcesPath = mkdtempSync(join(tmpdir(), 'gian-resources-'));
  t.after(() => rmSync(resourcesPath, { recursive: true, force: true }));
  const proxies = join(resourcesPath, 'proxies');
  mkdirSync(proxies);
  const paths = resolveManagedHostPaths({
    hostEntry: '',
    hostBinary: join(resourcesPath, 'runtime', 'gian-host'),
    resourcesPath,
    dataDir: '/fixture/gian-0.8-test/data',
  });
  assert.equal(paths.hostBinary, join(resourcesPath, 'runtime', 'gian-host'));
  assert.equal(paths.bundledProxiesDir, proxies);
  const env = buildManagedHostEnv({
    paths,
    host: '127.0.0.1',
    port: 48080,
    desktopToken: 'tok',
    instanceId: 'inst-go',
    githubBrokerSocket: '/tmp/gh.sock',
    remoteBrokerSocket: '/tmp/rm.sock',
    browserBrokerSocket: '/tmp/br.sock',
    env: { PATH: '/usr/bin', GIAN_BUNDLED_PROXIES_DIR: '/foreign/proxies' },
  });
  assert.equal(env.GIAN_BUNDLED_PROXIES_DIR, proxies);
  assert.equal(env.GIAN_PARENT_MANAGED, '1');
  assert.equal(env.GIAN_PORT, '48080');
});

for (const name of ['Gian', 'GianDev']) {
  test(`packaged ${name} without proxies never borrows its parent's proxy paths`, t => {
    const parent = mkdtempSync(join(tmpdir(), 'gian-parent-'));
    const original = process.env;
    t.after(() => {
      process.env = original;
      rmSync(parent, { recursive: true, force: true });
    });
    process.env = {
      ...original,
      GIAN_BUNDLED_PROXIES_DIR: parent,
      GIAN_DEV_PROXY_PACKAGES_DIR: parent,
      GIAN_DEV_PROXY_ENTRIES: '{}',
      GIAN_DEV_PROXY_FUTURE: parent,
      GIAN_DEV_RUNTIME_BINS: '{}',
    };
    const resourcesPath = join(parent, name + '.app', 'Contents', 'Resources');
    const paths = resolveManagedHostPaths({ resourcesPath, hostEntry: '', hostBinary: join(resourcesPath, 'runtime', 'gian-host'),
      dataDir: join(parent, 'data') });
    const env = buildManagedHostEnv({ paths, host: '127.0.0.1', port: 8991, desktopToken: 'test', instanceId: name,
      githubBrokerSocket: 'github', remoteBrokerSocket: 'remote', browserBrokerSocket: 'browser' });
    assert.equal(paths.bundledProxiesDir, undefined);
    assert.ok(!('GIAN_BUNDLED_PROXIES_DIR' in env));
    assert.ok(!('GIAN_DEV_RUNTIME_BINS' in env));
    assert.deepEqual(Object.keys(env).filter(key => key.startsWith('GIAN_DEV_PROXY_')), []);
    assert.equal(process.env.GIAN_BUNDLED_PROXIES_DIR, parent);
  });
}

test('managed host paths and env support lightweight Go Host without bundled proxies', () => {
  const paths = resolveManagedHostPaths({
    hostEntry: '',
    hostBinary: '/fixture/Gian.app/Contents/Resources/runtime/gian-host',
    resourcesPath: '/fixture/Gian.app/Contents/Resources',
    dataDir: '/fixture/gian-0.8-test/data',
  });
  assert.equal(paths.hostBinary, '/fixture/Gian.app/Contents/Resources/runtime/gian-host');
  assert.equal(paths.bundledProxiesDir, undefined);
  const env = buildManagedHostEnv({
    paths,
    host: '127.0.0.1',
    port: 48080,
    desktopToken: 'tok',
    instanceId: 'inst-go-lightweight',
    githubBrokerSocket: '/tmp/gh.sock',
    remoteBrokerSocket: '/tmp/rm.sock',
    browserBrokerSocket: '/tmp/br.sock',
    computerBrokerSocket: '/tmp/cu.sock',
    env: { PATH: '/usr/bin' },
  });
  assert.equal(env.GIAN_BUNDLED_PROXIES_DIR, undefined);
  assert.equal(env.GIAN_CATALOG_AUTO_SYNC, '1');
  assert.equal(env.GIAN_MANAGED_PLUGINS, '1');
  assert.equal(env.GIAN_PARENT_MANAGED, '1');
});
