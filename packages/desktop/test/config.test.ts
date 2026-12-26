import assert from 'node:assert/strict';
import test from 'node:test';
import { environmentSettings, productionHostIsOccupied, resolveDevStartupEnvironment } from '../src/dev-environment.js';
import {
  createOpenExternalLinkHandler,
  desktopRequestBoundaryUrls,
  DEV_HOST_URL,
  DEV_WEB_URL,
  isIsolatedMultiInstanceMode,
  isSafeExternalUrl,
  isTrustedDesktopUrl,
  MAX_EXTERNAL_URL_LENGTH,
  parseExternalWebUrl,
  parseUserDataDirArg,
  PROD_HOST_URL,
  resolveDesktopApplicationIdentity,
  resolveDesktopDisplayName,
  resolveDesktopTargets,
  resolveDesktopWindowChrome,
} from '../src/config.js';

test('desktop request boundary covers HTTP and WebSocket traffic', () => {
  assert.deepEqual(desktopRequestBoundaryUrls('http://127.0.0.1:8990'), [
    'http://127.0.0.1:8990/*',
    'ws://127.0.0.1:8990/*',
  ]);
  assert.deepEqual(desktopRequestBoundaryUrls('https://gian.example'), [
    'https://gian.example/*',
    'wss://gian.example/*',
  ]);
});

test('development shell uses a distinct application identity and profile', () => {
  assert.deepEqual(resolveDesktopApplicationIdentity(false, '/tmp/app-data'), {
    name: 'GianDev',
    userDataPath: '/tmp/app-data/GianDev',
    variant: 'development',
  });
  assert.deepEqual(resolveDesktopApplicationIdentity(true, '/tmp/app-data'), {
    name: 'Gian',
    userDataPath: null,
    variant: 'production',
  });
});

test('packaged GianDev owns 8991 and never uses production identity', () => {
  const targets = resolveDesktopTargets({ isPackaged: true, channel: 'dev', platform: 'darwin', env: {} });
  assert.equal(targets.hostUrl, 'http://127.0.0.1:8991');
  assert.equal(targets.webUrl, targets.hostUrl);
  assert.equal(targets.manageHost, true);
  assert.deepEqual(resolveDesktopApplicationIdentity(true, '/tmp/app-data', {}, 'dev'), {
    name: 'GianDev', userDataPath: '/tmp/app-data/GianDev', variant: 'development',
  });
  assert.deepEqual(environmentSettings('dev', '/tmp/home'), { dataDir: '/tmp/home/.gian-dev', title: 'GianDev · Dev' });
  assert.deepEqual(environmentSettings('prod', '/tmp/home'), { dataDir: '/tmp/home/.gian', title: 'GianDev · Prod' });
});

test('Prod selection checks both loopback families and does not stop the owner', async () => {
  const probes: Array<[number, string | undefined]> = [];
  assert.equal(await productionHostIsOccupied(async (port, host) => {
    probes.push([port, host]);
    return host === '::1';
  }), true);
  assert.deepEqual(probes, [[8990, undefined], [8990, '::1']]);
  assert.equal(await productionHostIsOccupied(async () => false), false);
  assert.equal(await productionHostIsOccupied(async () => true), true);
});

test('GianDev ignores inherited production targets outside isolated smoke', () => {
  const targets = resolveDesktopTargets({ isPackaged: true, channel: 'dev', platform: 'darwin', env: {
    GIAN_DESKTOP_HOST_URL: PROD_HOST_URL, GIAN_DESKTOP_WEB_URL: PROD_HOST_URL,
    GIAN_DESKTOP_DISABLE_HOST_MANAGEMENT: '1',
  } });
  assert.equal(targets.hostUrl, 'http://127.0.0.1:8991');
  assert.equal(targets.manageHost, true);
});

test('desktop smoke can override the profile for either application variant', () => {
  const env = { GIAN_DESKTOP_USER_DATA_DIR: '/tmp/gian-smoke-profile' };
  assert.equal(
    resolveDesktopApplicationIdentity(false, '/tmp/app-data', env).userDataPath,
    '/tmp/gian-smoke-profile',
  );
  assert.equal(
    resolveDesktopApplicationIdentity(true, '/tmp/app-data', env).userDataPath,
    '/tmp/gian-smoke-profile',
  );
});

test('development launcher can label the window with its current worktree', () => {
  const identity = resolveDesktopApplicationIdentity(false, '/tmp/app-data');
  assert.equal(resolveDesktopDisplayName(identity), 'GianDev');
  assert.equal(
    resolveDesktopDisplayName(identity, { GIAN_DESKTOP_LABEL: ' GianDev · gian-0.3.0 ' }),
    'GianDev · gian-0.3.0',
  );
});

test('development targets use the isolated GianDev ports', () => {
  assert.deepEqual(
    resolveDesktopTargets({ isPackaged: false, platform: 'darwin', env: {} }),
    {
      hostUrl: DEV_HOST_URL,
      healthUrl: `${DEV_HOST_URL}/health`,
      webUrl: DEV_WEB_URL,
      manageHost: false,
    },
  );
});

test('packaged macOS target uses the production core and may manage its host', () => {
  assert.deepEqual(
    resolveDesktopTargets({ isPackaged: true, platform: 'darwin', env: {} }),
    {
      hostUrl: PROD_HOST_URL,
      healthUrl: `${PROD_HOST_URL}/health`,
      webUrl: PROD_HOST_URL,
      manageHost: true,
    },
  );
});

test('custom targets disable production launchd management', () => {
  const targets = resolveDesktopTargets({
    isPackaged: true,
    platform: 'darwin',
    env: {
      GIAN_DESKTOP_HOST_URL: 'http://localhost:9100',
      GIAN_DESKTOP_WEB_URL: 'http://localhost:5100',
    },
  });
  assert.equal(targets.hostUrl, 'http://localhost:9100');
  assert.equal(targets.webUrl, 'http://localhost:5100');
  assert.equal(targets.manageHost, false);
});

test('packaged smoke may manage a custom loopback Host without using 8990', () => {
  const targets = resolveDesktopTargets({
    isPackaged: true,
    platform: 'darwin',
    env: {
      GIAN_DESKTOP_HOST_URL: 'http://127.0.0.1:49123',
      GIAN_DESKTOP_SMOKE_MANAGE_HOST: '1',
    },
  });
  assert.equal(targets.hostUrl, 'http://127.0.0.1:49123');
  assert.equal(targets.webUrl, 'http://127.0.0.1:49123');
  assert.equal(targets.manageHost, true);

  assert.equal(resolveDesktopTargets({
    isPackaged: true,
    platform: 'darwin',
    env: {
      GIAN_DESKTOP_HOST_URL: 'https://example.com',
      GIAN_DESKTOP_SMOKE_MANAGE_HOST: '1',
    },
  }).manageHost, false);
});

test('desktop targets must be plain HTTP origins', () => {
  assert.throws(
    () =>
      resolveDesktopTargets({
        isPackaged: false,
        platform: 'darwin',
        env: { GIAN_DESKTOP_WEB_URL: 'file:///tmp/gian.html' },
      }),
    /must use http or https/,
  );
  assert.throws(
    () =>
      resolveDesktopTargets({
        isPackaged: false,
        platform: 'darwin',
        env: { GIAN_DESKTOP_WEB_URL: 'http://127.0.0.1:5191/path' },
      }),
    /must be an origin/,
  );
});

test('navigation allowlist is limited to the configured Gian origins', () => {
  const targets = { hostUrl: DEV_HOST_URL, webUrl: DEV_WEB_URL };
  assert.equal(isTrustedDesktopUrl(`${DEV_WEB_URL}/tasks`, targets), true);
  assert.equal(isTrustedDesktopUrl(`${DEV_HOST_URL}/api/sessions`, targets), true);
  assert.equal(isTrustedDesktopUrl('https://example.com', targets), false);
  assert.equal(isTrustedDesktopUrl('file:///tmp/unsafe.html', targets), false);
});

test('only browser-safe external protocols can leave the desktop shell', () => {
  assert.equal(isSafeExternalUrl('https://example.com'), true);
  assert.equal(isSafeExternalUrl('mailto:hello@example.com'), true);
  assert.equal(isSafeExternalUrl('file:///etc/passwd'), false);
  assert.equal(isSafeExternalUrl('javascript:alert(1)'), false);
});

test('macOS uses full-height content with inset native traffic lights', () => {
  assert.deepEqual(resolveDesktopWindowChrome('darwin'), {
    titleBarStyle: 'hiddenInset',
    titleBarOverlay: true,
    trafficLightPosition: { x: 16, y: 13 },
  });
  assert.deepEqual(resolveDesktopWindowChrome('win32'), {});
});

test('multi-instance dev mode honors GIAN_HOST_PORT and --user-data-dir for isolated instances', () => {
  assert.equal(isIsolatedMultiInstanceMode({}), false);
  assert.equal(isIsolatedMultiInstanceMode({ GIAN_DEV_MULTI_INSTANCE: '1' }), true);
  assert.equal(isIsolatedMultiInstanceMode({ GIAN_DESKTOP_SMOKE_MANAGE_HOST: '1' }), true);

  const targets = resolveDesktopTargets({
    isPackaged: true,
    channel: 'dev',
    platform: 'darwin',
    env: {
      GIAN_DEV_MULTI_INSTANCE: '1',
      GIAN_HOST_PORT: '48181',
    },
  });
  assert.equal(targets.hostUrl, 'http://127.0.0.1:48181');
  assert.equal(targets.healthUrl, 'http://127.0.0.1:48181/health');
  assert.equal(targets.webUrl, 'http://127.0.0.1:48181');
  assert.equal(targets.manageHost, true);

  assert.throws(
    () =>
      resolveDesktopTargets({
        isPackaged: true,
        channel: 'dev',
        platform: 'darwin',
        env: {
          GIAN_DEV_MULTI_INSTANCE: '1',
          GIAN_HOST_PORT: '99999',
        },
      }),
    /valid TCP port/,
  );

  assert.equal(parseUserDataDirArg(['GianDev', '--user-data-dir=/tmp/inst1']), '/tmp/inst1');
  assert.equal(parseUserDataDirArg(['GianDev', '--user-data-dir', '/tmp/inst2']), '/tmp/inst2');
  assert.equal(parseUserDataDirArg(['GianDev', '--other=1']), null);

  assert.equal(
    resolveDesktopApplicationIdentity(
      true,
      '/tmp/app-data',
      {},
      'dev',
      ['GianDev', '--user-data-dir=/tmp/inst1-profile'],
    ).userDataPath,
    '/tmp/inst1-profile',
  );
  assert.equal(
    resolveDesktopApplicationIdentity(
      true,
      '/tmp/app-data',
      { GIAN_DESKTOP_USER_DATA_DIR: '/tmp/env-wins' },
      'dev',
      ['GianDev', '--user-data-dir=/tmp/cli-loses'],
    ).userDataPath,
    '/tmp/env-wins',
  );
  // Isolated multi-instance defaults userDataPath to <GIAN_DATA_DIR>/electron-user-data
  // when neither GIAN_DESKTOP_USER_DATA_DIR nor --user-data-dir is supplied.
  assert.equal(
    resolveDesktopApplicationIdentity(
      true,
      '/tmp/app-data',
      { GIAN_DEV_MULTI_INSTANCE: '1', GIAN_DATA_DIR: '/tmp/inst-a' },
      'dev',
    ).userDataPath,
    '/tmp/inst-a/electron-user-data',
  );
  assert.equal(
    resolveDesktopApplicationIdentity(
      true,
      '/tmp/app-data',
      { GIAN_DESKTOP_SMOKE_MANAGE_HOST: '1', GIAN_DATA_DIR: '/tmp/inst-b' },
    ).userDataPath,
    '/tmp/inst-b/electron-user-data',
  );
  // Explicit --user-data-dir still overrides the GIAN_DATA_DIR fallback.
  assert.equal(
    resolveDesktopApplicationIdentity(
      true,
      '/tmp/app-data',
      { GIAN_DEV_MULTI_INSTANCE: '1', GIAN_DATA_DIR: '/tmp/inst-a' },
      'dev',
      ['GianDev', '--user-data-dir=/tmp/explicit-profile'],
    ).userDataPath,
    '/tmp/explicit-profile',
  );
  // Outside isolated multi-instance mode, GIAN_DATA_DIR does not alter userDataPath.
  assert.equal(
    resolveDesktopApplicationIdentity(
      true,
      '/tmp/app-data',
      { GIAN_DATA_DIR: '/tmp/regular-dev' },
      'dev',
    ).userDataPath,
    '/tmp/app-data/GianDev',
  );
});

test('GianDev auto-boots directly into dev mode without an environment picker and never selects production ~/.gian', () => {
  // Default launch (no overrides): boots straight into ~/.gian-dev.
  assert.deepEqual(resolveDevStartupEnvironment({}, '/tmp/home'), {
    dataDir: '/tmp/home/.gian-dev',
    title: 'GianDev · Dev',
    productionDataSelected: false,
  });

  // Inherited production GIAN_DATA_DIR is ignored and forced to ~/.gian-dev.
  assert.deepEqual(
    resolveDevStartupEnvironment({ GIAN_DATA_DIR: '/tmp/home/.gian' }, '/tmp/home'),
    {
      dataDir: '/tmp/home/.gian-dev',
      title: 'GianDev · Dev',
      productionDataSelected: false,
    },
  );

  // Explicit custom non-production GIAN_DATA_DIR and label are honored cleanly.
  assert.deepEqual(
    resolveDevStartupEnvironment(
      { GIAN_DATA_DIR: '/tmp/custom-dev-data', GIAN_DESKTOP_LABEL: 'GianDev · Custom' },
      '/tmp/home',
    ),
    {
      dataDir: '/tmp/custom-dev-data',
      title: 'GianDev · Custom',
      productionDataSelected: false,
    },
  );

  // Multi-instance / smoke mode preserves strict isolation outside ~/.gian and ~/.gian-dev.
  assert.deepEqual(
    resolveDevStartupEnvironment(
      { GIAN_DEV_MULTI_INSTANCE: '1', GIAN_DATA_DIR: '/tmp/inst1-data', GIAN_DESKTOP_LABEL: 'GianDev · Inst1' },
      '/tmp/home',
    ),
    {
      dataDir: '/tmp/inst1-data',
      title: 'GianDev · Inst1',
      productionDataSelected: false,
    },
  );
  assert.throws(
    () => resolveDevStartupEnvironment({ GIAN_DEV_MULTI_INSTANCE: '1' }, '/tmp/home'),
    /dedicated GIAN_DATA_DIR/,
  );
  assert.throws(
    () => resolveDevStartupEnvironment({ GIAN_DEV_MULTI_INSTANCE: '1', GIAN_DATA_DIR: '/tmp/home/.gian' }, '/tmp/home'),
    /dedicated GIAN_DATA_DIR/,
  );
  assert.throws(
    () => resolveDevStartupEnvironment({ GIAN_DEV_MULTI_INSTANCE: '1', GIAN_DATA_DIR: '/tmp/home/.gian-dev' }, '/tmp/home'),
    /dedicated GIAN_DATA_DIR/,
  );
});

// 0.8.3 WS-1: the Option-click allowlist (http and https only).
for (const [reason, url] of [
  ['a control character in the scheme', 'ht\ntps://example.com/'],
  ['a missing authority delimiter', 'https:example.com'],
  ['an oversized canonical URL', 'https://example.com/' + ' '.repeat(MAX_EXTERNAL_URL_LENGTH / 2) + 'x'],
] as const) {
  test('the external link IPC refuses ' + reason, async () => {
    let opened = 0;
    const handler = createOpenExternalLinkHandler({
      isTrustedSender: () => true,
      openExternal: async () => { opened++; },
    });
    assert.equal(await handler({ sender: 'main' }, url), false);
    assert.equal(opened, 0);
  });
}

test('only http and https URLs are allowed, in canonical form', () => {
  assert.equal(parseExternalWebUrl('https://example.com/docs?q=1#top'), 'https://example.com/docs?q=1#top');
  assert.equal(parseExternalWebUrl('http://example.com'), 'http://example.com/');
  assert.equal(parseExternalWebUrl('HTTPS://Example.COM/A'), 'https://example.com/A');
  assert.equal(parseExternalWebUrl('  https://example.com/a b  '), 'https://example.com/a%20b');
});

test('every other scheme, relative input and malformed input is refused', () => {
  for (const candidate of [
    'mailto:dev@example.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vscode://file/tmp/a.ts',
    'gian://session/1',
    'x-apple.systempreferences:com.apple.preference.security',
    'ftp://example.com/file',
    'blob:https://example.com/0000',
    'ws://example.com/socket',
    '/relative/path',
    '//example.com/protocol-relative',
    'example.com',
    'https://',
    '',
    '   ',
  ]) {
    assert.equal(parseExternalWebUrl(candidate), null, candidate);
  }
});

test('non-string and oversized input is refused', () => {
  for (const candidate of [undefined, null, 42, {}, ['https://example.com'], new URL('https://example.com')]) {
    assert.equal(parseExternalWebUrl(candidate), null);
  }
  const long = `https://example.com/${'a'.repeat(MAX_EXTERNAL_URL_LENGTH)}`;
  assert.equal(parseExternalWebUrl(long), null);
});

test('the IPC handler opens an allowed URL for the main window only', async () => {
  const opened: string[] = [];
  const main = { id: 'main' };
  const handler = createOpenExternalLinkHandler<object>({
    isTrustedSender: sender => sender === main,
    openExternal: async url => { opened.push(url); },
  });
  assert.equal(await handler({ sender: main }, 'https://example.com/a'), true);
  assert.equal(await handler({ sender: { id: 'other' } }, 'https://example.com/b'), false);
  assert.deepEqual(opened, ['https://example.com/a']);
});

test('the IPC handler never hands a refused scheme to the OS', async () => {
  const opened: string[] = [];
  const handler = createOpenExternalLinkHandler<string>({
    isTrustedSender: () => true,
    openExternal: async url => { opened.push(url); },
  });
  for (const candidate of ['mailto:dev@example.com', 'file:///etc/passwd', 'javascript:alert(1)', 'data:,x', 'gian://x', '/a', 7]) {
    assert.equal(await handler({ sender: 'main' }, candidate), false);
  }
  assert.deepEqual(opened, []);
});

test('an OS failure reports false instead of throwing', async () => {
  const errors: unknown[] = [];
  const handler = createOpenExternalLinkHandler<string>({
    isTrustedSender: () => true,
    openExternal: async () => { throw new Error('no default browser'); },
    onError: error => { errors.push(error); },
  });
  assert.equal(await handler({ sender: 'main' }, 'https://example.com'), false);
  assert.equal(errors.length, 1);
});
