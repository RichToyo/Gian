import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type {
  ProgressInfo,
  UpdateCheckResult as ElectronUpdateCheckResult,
  UpdateDownloadedEvent,
  UpdateInfo,
} from 'electron-updater';
import {
  AppUpdateController,
  isTransientUpdateNetworkError,
  sanitizeUpdateError,
  shouldEnableAppUpdates,
  type AppUpdaterScheduler,
  type ElectronUpdaterAdapter,
} from '../src/app-updater.js';

function update(version = '0.4.3'): UpdateInfo {
  return {
    version,
    files: [{ url: `Gian-${version}-arm64.zip`, sha512: 'test' }],
    path: `Gian-${version}-arm64.zip`,
    sha512: 'test',
    releaseName: `Gian ${version}`,
    releaseDate: '2026-08-12T00:00:00.000Z',
  };
}

function checkResult(
  isUpdateAvailable: boolean,
  info = update(),
): ElectronUpdateCheckResult {
  return {
    isUpdateAvailable,
    updateInfo: info,
    versionInfo: info,
  };
}

class FakeUpdater implements ElectronUpdaterAdapter {
  autoDownload = false;
  allowPrerelease = true;
  allowDowngrade = true;
  autoInstallOnAppQuit = false;
  checks = 0;
  installs = 0;
  installArguments: Array<[boolean | undefined, boolean | undefined]> = [];
  check: () => Promise<ElectronUpdateCheckResult | null> = async () => (
    checkResult(false, update('0.4.2'))
  );
  private readonly emitter = new EventEmitter();

  checkForUpdates(): Promise<ElectronUpdateCheckResult | null> {
    this.checks += 1;
    return this.check();
  }

  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void {
    this.installs += 1;
    this.installArguments.push([isSilent, isForceRunAfter]);
  }

  on<Event extends Parameters<ElectronUpdaterAdapter['on']>[0]>(
    event: Event,
    listener: Parameters<ElectronUpdaterAdapter['on']>[1],
  ): this {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  emitChecking(): void {
    this.emitter.emit('checking-for-update');
  }

  emitAvailable(info = update()): void {
    this.emitter.emit('update-available', info);
  }

  emitNotAvailable(info = update('0.4.2')): void {
    this.emitter.emit('update-not-available', info);
  }

  emitProgress(progress: ProgressInfo): void {
    this.emitter.emit('download-progress', progress);
  }

  emitDownloaded(info = update()): void {
    const event: UpdateDownloadedEvent = {
      ...info,
      downloadedFile: '/private/var/folders/test/Gian.zip',
    };
    this.emitter.emit('update-downloaded', event);
  }

  emitError(error: Error): void {
    this.emitter.emit('error', error);
  }
}

class FakeScheduler implements AppUpdaterScheduler {
  private nextHandle = 1;
  readonly timeouts = new Map<number, { callback: () => void; delayMs: number }>();
  readonly intervals = new Map<number, { callback: () => void; intervalMs: number }>();
  readonly clearedTimeouts: number[] = [];
  readonly clearedIntervals: number[] = [];

  setTimeout(callback: () => void, delayMs: number): number {
    const handle = this.nextHandle++;
    this.timeouts.set(handle, { callback, delayMs });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    const value = Number(handle);
    this.clearedTimeouts.push(value);
    this.timeouts.delete(value);
  }

  setInterval(callback: () => void, intervalMs: number): number {
    const handle = this.nextHandle++;
    this.intervals.set(handle, { callback, intervalMs });
    return handle;
  }

  clearInterval(handle: unknown): void {
    const value = Number(handle);
    this.clearedIntervals.push(value);
    this.intervals.delete(value);
  }

  runTimeout(): void {
    const item = this.timeouts.entries().next().value as
      | [number, { callback: () => void; delayMs: number }]
      | undefined;
    assert.ok(item, 'expected a scheduled timeout');
    this.timeouts.delete(item[0]);
    item[1].callback();
  }

  runIntervals(): void {
    for (const { callback } of [...this.intervals.values()]) callback();
  }
}

function controller(
  updater: FakeUpdater,
  overrides: Partial<ConstructorParameters<typeof AppUpdateController>[0]> = {},
): AppUpdateController {
  return new AppUpdateController({
    updater,
    isPackaged: true,
    signedRelease: true,
    platform: 'darwin',
    variant: 'production',
    ...overrides,
  });
}

async function flushTasks(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}

test('the updater is enabled only for signed packaged macOS production', () => {
  assert.equal(shouldEnableAppUpdates({
    isPackaged: true,
    signedRelease: true,
    platform: 'darwin',
    variant: 'production',
  }), true);
  assert.equal(shouldEnableAppUpdates({
    isPackaged: false,
    signedRelease: true,
    platform: 'darwin',
    variant: 'production',
  }), false);
  assert.equal(shouldEnableAppUpdates({
    isPackaged: true,
    signedRelease: true,
    platform: 'linux',
    variant: 'production',
  }), false);
  assert.equal(shouldEnableAppUpdates({
    isPackaged: true,
    signedRelease: true,
    platform: 'darwin',
    variant: 'development',
  }), false);
  assert.equal(shouldEnableAppUpdates({
    isPackaged: true,
    signedRelease: true,
    platform: 'darwin',
    variant: 'production',
    disabled: true,
  }), false);
  assert.equal(shouldEnableAppUpdates({
    isPackaged: true,
    signedRelease: false,
    platform: 'darwin',
    variant: 'production',
  }), false);
});

test('disabled controllers stay inert and report a structured manual result', async () => {
  const updater = new FakeUpdater();
  const scheduler = new FakeScheduler();
  const subject = controller(updater, { disabled: true, scheduler });

  assert.equal(subject.isEnabled(), false);
  assert.equal(subject.getState().status, 'disabled');
  assert.equal(subject.start(), false);
  assert.equal(scheduler.timeouts.size, 0);
  assert.equal((await subject.checkForUpdates('manual')).state.status, 'disabled');
  assert.equal(updater.checks, 0);
  assert.equal(updater.autoDownload, false);
  assert.equal(await subject.install(), false);
});

test('enabled controllers configure electron-updater safe release defaults', () => {
  const updater = new FakeUpdater();
  controller(updater);

  assert.equal(updater.autoDownload, true);
  assert.equal(updater.allowPrerelease, false);
  assert.equal(updater.allowDowngrade, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
});

test('startup and recurring automatic checks use injectable stoppable timers', async () => {
  const updater = new FakeUpdater();
  const scheduler = new FakeScheduler();
  const subject = controller(updater, {
    scheduler,
    startupDelayMs: 123,
    checkIntervalMs: 456,
  });

  assert.equal(subject.start(), true);
  assert.equal(subject.start(), false);
  assert.deepEqual([...scheduler.timeouts.values()].map(item => item.delayMs), [123]);

  scheduler.runTimeout();
  await flushTasks();
  assert.equal(updater.checks, 1);
  assert.deepEqual([...scheduler.intervals.values()].map(item => item.intervalMs), [456]);

  scheduler.runIntervals();
  await flushTasks();
  assert.equal(updater.checks, 2);

  subject.stop();
  assert.equal(scheduler.intervals.size, 0);
  assert.equal(scheduler.clearedIntervals.length, 1);
  scheduler.runIntervals();
  await flushTasks();
  assert.equal(updater.checks, 2);
});

test('stop clears a pending startup timer before it can check', async () => {
  const updater = new FakeUpdater();
  const scheduler = new FakeScheduler();
  const subject = controller(updater, { scheduler });

  subject.start();
  subject.stop();
  assert.equal(scheduler.timeouts.size, 0);
  assert.equal(scheduler.clearedTimeouts.length, 1);
  await flushTasks();
  assert.equal(updater.checks, 0);
});

test('manual update flow publishes immutable states and never installs on download', async () => {
  const updater = new FakeUpdater();
  updater.check = async () => {
    const info = update();
    updater.emitChecking();
    updater.emitAvailable(info);
    updater.emitProgress({
      percent: 37.5,
      transferred: 375,
      total: 1_000,
      delta: 25,
      bytesPerSecond: 125,
    });
    updater.emitDownloaded(info);
    return checkResult(true, info);
  };
  const subject = controller(updater);
  const statuses: string[] = [];
  const unsubscribe = subject.subscribe(state => statuses.push(state.status));

  assert.equal(await subject.install(), false);
  const result = await subject.checkForUpdates('manual');

  assert.equal(result.trigger, 'manual');
  assert.equal(result.state.status, 'downloaded');
  assert.equal(result.state.trigger, 'manual');
  assert.equal(result.state.update?.version, '0.4.3');
  assert.equal(result.state.progress?.percent, 37.5);
  assert.equal(Object.isFrozen(result.state), true);
  assert.equal(Object.isFrozen(result.state.update), true);
  assert.deepEqual(statuses, [
    'idle',
    'checking',
    'available',
    'downloading',
    'downloading',
    'downloaded',
  ]);
  assert.equal(updater.installs, 0, 'download completion must not force-quit');
  const installation = subject.install();
  assert.strictEqual(subject.install(), installation, 'repeated clicks join native staging');
  let settled = false;
  void installation.then(() => { settled = true; });
  await flushTasks();
  assert.equal(settled, false, 'accepting quitAndInstall does not prove the app is quitting');
  assert.equal(updater.installs, 1);
  assert.deepEqual(updater.installArguments, [[false, true]]);
  subject.confirmInstallQuit();
  assert.equal(await installation, true);

  unsubscribe();
});

test('an asynchronous native install error releases the pending attempt and permits retry', async () => {
  const updater = new FakeUpdater();
  let preparations = 0;
  const subject = controller(updater, { beforeInstall: () => { preparations += 1; } });
  updater.emitDownloaded();

  const first = subject.install();
  await flushTasks();
  updater.emitError(new Error('Cannot stage https://updates.example/app.zip?token=secret'));
  assert.equal(await first, false);
  assert.equal(subject.getState().status, 'error');
  assert.equal(subject.getState().trigger, 'manual');
  assert.doesNotMatch(subject.getState().error ?? '', /secret/u);

  updater.check = async () => {
    updater.emitDownloaded();
    return checkResult(true);
  };
  await subject.checkForUpdates('manual');
  const second = subject.install();
  subject.confirmInstallQuit();
  assert.equal(await second, true);
  assert.equal(updater.installs, 2);
  assert.equal(preparations, 2);
});

test('preparation exceptions and synchronous native errors fail installation', async () => {
  const updater = new FakeUpdater();
  const preparationFailure = controller(updater, {
    beforeInstall: () => { throw new Error('Cannot release overlay'); },
  });
  updater.emitDownloaded();
  assert.equal(await preparationFailure.install(), false);
  assert.equal(updater.installs, 0, 'never install after failed preparation');
  assert.equal(preparationFailure.getState().status, 'error');

  const nativeUpdater = new FakeUpdater();
  const subject = controller(nativeUpdater);
  nativeUpdater.emitDownloaded();
  nativeUpdater.quitAndInstall = () => { nativeUpdater.emitError(new Error('Native install failed')); };
  assert.equal(await subject.install(), false);
  nativeUpdater.emitDownloaded();
  nativeUpdater.quitAndInstall = () => { throw new Error('Native install threw'); };
  assert.equal(await subject.install(), false);
});

test('not-available checks resolve as up-to-date for the requesting caller', async () => {
  const updater = new FakeUpdater();
  updater.check = async () => {
    const current = update('0.4.2');
    updater.emitNotAvailable(current);
    return checkResult(false, current);
  };
  const subject = controller(updater);

  const result = await subject.checkForUpdates('manual');
  assert.equal(result.trigger, 'manual');
  assert.equal(result.state.status, 'up-to-date');
  assert.equal(result.state.update?.version, '0.4.2');
});

test('concurrent callers share one feed check while retaining caller triggers', async () => {
  const updater = new FakeUpdater();
  let resolveCheck: ((result: ElectronUpdateCheckResult) => void) | undefined;
  updater.check = () => new Promise(resolve => {
    resolveCheck = resolve;
  });
  const subject = controller(updater);

  const automatic = subject.checkForUpdates('automatic');
  const manual = subject.checkForUpdates('manual');
  assert.equal(updater.checks, 1);

  resolveCheck?.(checkResult(false, update('0.4.2')));
  const [automaticResult, manualResult] = await Promise.all([automatic, manual]);
  assert.equal(automaticResult.trigger, 'automatic');
  assert.equal(manualResult.trigger, 'manual');
  assert.equal(automaticResult.state.status, 'up-to-date');
  assert.strictEqual(automaticResult.state, manualResult.state);
});

test('a re-entrant check requested by a checking subscriber joins the flight', async () => {
  const updater = new FakeUpdater();
  let resolveCheck: ((result: ElectronUpdateCheckResult) => void) | undefined;
  updater.check = () => new Promise(resolve => {
    resolveCheck = resolve;
  });
  const subject = controller(updater);
  let reentrant: Promise<unknown> | null = null;
  subject.subscribe(state => {
    if (state.status === 'checking' && reentrant === null) {
      reentrant = subject.checkForUpdates('manual');
    }
  });

  const first = subject.checkForUpdates('automatic');
  assert.equal(updater.checks, 1);
  assert.ok(reentrant);
  resolveCheck?.(checkResult(false, update('0.4.2')));
  await Promise.all([first, reentrant]);
  assert.equal(updater.checks, 1);
});

test('automatic failures remain tagged automatic while manual failures are consumable', async () => {
  const updater = new FakeUpdater();
  const warnings: string[] = [];
  updater.check = async () => {
    throw new Error(
      'GET https://user:secret@updates.example/latest.yml?token=top-secret '
      + 'Authorization: Bearer private-token /Users/rich/Downloads/latest.yml',
    );
  };
  const subject = controller(updater, {
    logger: { warn: message => warnings.push(message) },
  });

  const automatic = await subject.checkForUpdates('automatic');
  assert.equal(automatic.state.status, 'error');
  assert.equal(automatic.state.trigger, 'automatic');
  assert.doesNotMatch(automatic.state.error ?? '', /secret|private-token|\/Users\/rich/u);

  const manual = await subject.checkForUpdates('manual');
  assert.equal(manual.trigger, 'manual');
  assert.equal(manual.state.status, 'error');
  assert.equal(manual.state.trigger, 'manual');
  assert.equal(warnings.length, 2);
  assert.doesNotMatch(warnings.join(' '), /top-secret|private-token|\/Users\/rich/u);
});

test('emitted updater errors are redacted and surfaced as state, not thrown', async () => {
  const updater = new FakeUpdater();
  updater.check = async () => {
    updater.emitError(new Error('token=ghp_1234567890abcdefghijkl /home/alice/update.zip'));
    throw new Error('token=ghp_1234567890abcdefghijkl /home/alice/update.zip');
  };
  const subject = controller(updater);

  const result = await subject.checkForUpdates('manual');
  assert.equal(result.state.status, 'error');
  assert.match(result.state.error ?? '', /\[redacted\]/u);
  assert.match(result.state.error ?? '', /\[redacted-path\]/u);
  assert.doesNotMatch(result.state.error ?? '', /ghp_|alice/u);
});

test('sanitization handles unknown failures and bounds output', () => {
  assert.equal(sanitizeUpdateError({ secret: 'not-stringified' }), 'The update could not be completed.');
  assert.equal(sanitizeUpdateError('  '), 'The update could not be completed.');
  assert.equal(sanitizeUpdateError('x'.repeat(800)).length, 500);
});

test('transient TLS and network error classifier retries resets but never retries signature or checksum failures', () => {
  assert.equal(isTransientUpdateNetworkError(new Error('curl: (35) LibreSSL SSL_connect: SSL_ERROR_SYSCALL')), true);
  assert.equal(isTransientUpdateNetworkError(new Error('read ECONNRESET')), true);
  assert.equal(isTransientUpdateNetworkError(new Error('socket hang up')), true);
  assert.equal(
    isTransientUpdateNetworkError(
      new Error('Client network socket disconnected before secure TLS connection was established'),
    ),
    true,
  );
  assert.equal(isTransientUpdateNetworkError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), true);
  assert.equal(
    isTransientUpdateNetworkError(new Error('net::ERR_CONNECTION_RESET')),
    true,
  );

  // Never retry signature, checksum, integrity, or certificate verification failures.
  assert.equal(isTransientUpdateNetworkError(new Error('sha512 checksum mismatch')), false);
  assert.equal(isTransientUpdateNetworkError(new Error('Code signature at URL failed validation')), false);
  assert.equal(isTransientUpdateNetworkError(new Error('Invalid signature on update package')), false);
  assert.equal(isTransientUpdateNetworkError(new Error('TLS certificate verification failed')), false);
  assert.equal(
    isTransientUpdateNetworkError(
      Object.assign(new Error('socket hang up: sha512 checksum mismatch'), { code: 'ECONNRESET' }),
    ),
    false,
  );
  assert.equal(isTransientUpdateNetworkError(new Error('HTTP 404 Not Found')), false);
});

test('transient network errors retry with bounded exponential backoff and recover without surfacing error state', async () => {
  const updater = new FakeUpdater();
  const scheduler = new FakeScheduler();
  const warnings: string[] = [];
  const statuses: string[] = [];
  let attempts = 0;

  updater.check = async () => {
    attempts += 1;
    if (attempts === 1) {
      const err = new Error('curl: (35) LibreSSL SSL_connect: SSL_ERROR_SYSCALL');
      updater.emitError(err);
      throw err;
    }
    if (attempts === 2) {
      const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      updater.emitError(err);
      throw err;
    }
    const current = update('0.8.4');
    updater.emitNotAvailable(current);
    return checkResult(false, current);
  };

  const subject = controller(updater, {
    scheduler,
    maxCheckAttempts: 3,
    retryBaseDelayMs: 1_000,
    logger: { warn: message => warnings.push(message) },
  });
  subject.subscribe(state => statuses.push(state.status));

  const pending = subject.checkForUpdates('manual');
  await flushTasks();
  assert.equal(updater.checks, 1);
  assert.deepEqual([...scheduler.timeouts.values()].map(item => item.delayMs), [1_000]);
  assert.equal(statuses.includes('error'), false, 'retryable attempt must not surface error state');

  scheduler.runTimeout();
  await flushTasks();
  assert.equal(updater.checks, 2);
  assert.deepEqual([...scheduler.timeouts.values()].map(item => item.delayMs), [2_000]);
  assert.equal(statuses.includes('error'), false, 'second retryable attempt must not surface error state');

  scheduler.runTimeout();
  const outcome = await pending;
  assert.equal(updater.checks, 3);
  assert.equal(outcome.state.status, 'up-to-date');
  assert.equal(outcome.state.update?.version, '0.8.4');
  assert.equal(statuses.includes('error'), false);
  assert.equal(warnings.length, 2);
});

test('transient network errors stop after bounded max attempts and surface sanitized error', async () => {
  const updater = new FakeUpdater();
  const scheduler = new FakeScheduler();
  const delays: number[] = [];

  updater.check = async () => {
    const err = new Error('read ECONNRESET https://updates.example.test/latest.yml?token=secret');
    updater.emitError(err);
    throw err;
  };

  const subject = controller(updater, {
    scheduler,
    maxCheckAttempts: 3,
    retryBaseDelayMs: 500,
  });

  const pending = subject.checkForUpdates('manual');
  await flushTasks();
  assert.equal(updater.checks, 1);
  delays.push(...[...scheduler.timeouts.values()].map(item => item.delayMs));
  scheduler.runTimeout();

  await flushTasks();
  assert.equal(updater.checks, 2);
  delays.push(...[...scheduler.timeouts.values()].map(item => item.delayMs));
  scheduler.runTimeout();

  const outcome = await pending;
  assert.equal(updater.checks, 3);
  assert.deepEqual(delays, [500, 1_000]);
  assert.equal(scheduler.timeouts.size, 0, 'no retry scheduled after max attempts exhausted');
  assert.equal(outcome.state.status, 'error');
  assert.match(outcome.state.error ?? '', /ECONNRESET/u);
  assert.doesNotMatch(outcome.state.error ?? '', /secret/u);
});

test('signature and checksum errors fail immediately with zero retries', async () => {
  for (const message of [
    'sha512 checksum mismatch for Gian-0.8.4-arm64.zip',
    'Code signature at URL https://updates.example.test/Gian.zip did not pass validation',
  ]) {
    const updater = new FakeUpdater();
    const scheduler = new FakeScheduler();
    updater.check = async () => {
      const err = new Error(message);
      updater.emitError(err);
      throw err;
    };

    const subject = controller(updater, {
      scheduler,
      maxCheckAttempts: 3,
      retryBaseDelayMs: 500,
    });

    const outcome = await subject.checkForUpdates('manual');
    assert.equal(updater.checks, 1, `expected 0 retries for ${message}`);
    assert.equal(scheduler.timeouts.size, 0, `expected no backoff timer for ${message}`);
    assert.equal(outcome.state.status, 'error');
  }
});

test('the automatic download rejection is observed without handling the error event twice', async () => {
  const updater = new FakeUpdater();
  const download = Promise.withResolvers<string[]>();
  updater.check = async () => ({ ...checkResult(true), downloadPromise: download.promise });
  const warnings: string[] = [];
  const subject = controller(updater, { logger: { warn: message => warnings.push(message) } });
  assert.equal((await subject.checkForUpdates()).state.status, 'downloading');
  // electron-updater emits the error and rethrows it on the separate download promise.
  const error = new Error('checksum mismatch');
  updater.emitError(error);
  download.reject(error);
  await flushTasks();
  assert.equal(subject.getState().status, 'error');
  assert.equal(warnings.length, 1);
});

test('feed and background download failures share a single attempt budget', async () => {
  const updater = new FakeUpdater();
  const scheduler = new FakeScheduler();
  updater.check = async () => {
    if (updater.checks === 1) throw new Error('ECONNRESET');
    return checkResult(true);
  };
  const subject = controller(updater, { scheduler, maxCheckAttempts: 2 });
  const pending = subject.checkForUpdates();
  await flushTasks();
  scheduler.runTimeout();
  assert.equal((await pending).state.status, 'downloading');
  updater.emitError(new Error('ECONNRESET'));
  assert.equal(scheduler.timeouts.size, 0);
  assert.equal(subject.getState().status, 'error');
  assert.equal(updater.checks, 2);
});

test('an integrity failure cancels a queued background download retry', async () => {
  const updater = new FakeUpdater();
  const scheduler = new FakeScheduler();
  updater.check = async () => checkResult(true);
  const subject = controller(updater, { scheduler });
  await subject.checkForUpdates();
  updater.emitError(new Error('ECONNRESET'));
  assert.equal(scheduler.timeouts.size, 1);
  updater.emitError(new Error('checksum mismatch'));
  assert.equal(subject.getState().status, 'error');
  assert.equal(scheduler.timeouts.size, 0);
});

test('a terminal error during feed backoff prevents a stale retry', async () => {
  const updater = new FakeUpdater();
  const scheduler = new FakeScheduler();
  updater.check = async () => { throw new Error('ECONNRESET'); };
  const subject = controller(updater, { scheduler });
  const pending = subject.checkForUpdates();
  await flushTasks();
  assert.equal(scheduler.timeouts.size, 1);
  updater.emitError(new Error('checksum mismatch'));
  assert.equal(scheduler.timeouts.size, 0);
  assert.match((await pending).state.error ?? '', /checksum mismatch/);
  assert.equal(updater.checks, 1);
});

test('stop releases joined check callers in backoff without another feed request', async () => {
  const updater = new FakeUpdater();
  const scheduler = new FakeScheduler();
  updater.check = async () => { throw new Error('ECONNRESET'); };
  const subject = controller(updater, { scheduler });
  subject.start();
  const pending = [subject.checkForUpdates('automatic'), subject.checkForUpdates('manual')];
  await flushTasks();
  subject.stop();
  assert.equal(scheduler.timeouts.size, 0);
  const outcomes = await Promise.all(pending);
  assert.ok(outcomes.every(result => result.state.status === 'error'));
  assert.equal(updater.checks, 1);
});

test('a check failing after stop settles instead of scheduling another feed attempt', async () => {
  const updater = new FakeUpdater();
  const scheduler = new FakeScheduler();
  const feed = Promise.withResolvers<ElectronUpdateCheckResult>();
  updater.check = () => feed.promise;
  const subject = controller(updater, { scheduler });
  subject.start();
  const pending = subject.checkForUpdates();
  subject.stop();
  feed.reject(new Error('ECONNRESET'));
  await flushTasks();
  assert.equal(scheduler.timeouts.size, 0);
  assert.equal((await pending).state.status, 'error');
});

test('stop during download backoff allows a fresh check after a cancelled quit', async () => {
  const updater = new FakeUpdater();
  const scheduler = new FakeScheduler();
  updater.check = async () => checkResult(true);
  const subject = controller(updater, { scheduler });
  subject.start();
  await subject.checkForUpdates();
  updater.emitError(new Error('ECONNRESET'));
  subject.stop();
  assert.equal(scheduler.timeouts.size, 0);
  subject.start();
  scheduler.runTimeout();
  await flushTasks();
  assert.equal(updater.checks, 2);
  subject.stop();
});

test('a late download failure after stop cannot restart the updater', async () => {
  const updater = new FakeUpdater();
  const scheduler = new FakeScheduler();
  updater.check = async () => checkResult(true);
  const subject = controller(updater, { scheduler });
  subject.start();
  await subject.checkForUpdates();
  subject.stop();
  updater.emitError(new Error('ECONNRESET'));
  assert.equal(scheduler.timeouts.size, 0);
  assert.equal(subject.getState().status, 'error');
});

test('background download transient TLS disconnect retries with bounded backoff and recovers', async () => {
  const updater = new FakeUpdater();
  const scheduler = new FakeScheduler();
  let attempt = 0;

  updater.check = async () => {
    attempt += 1;
    const info = update('0.8.4');
    updater.emitAvailable(info);
    if (attempt === 2) {
      updater.emitDownloaded(info);
    }
    return checkResult(true, info);
  };

  const subject = controller(updater, {
    scheduler,
    maxCheckAttempts: 3,
    retryBaseDelayMs: 750,
  });

  const first = await subject.checkForUpdates('manual');
  assert.equal(first.state.status, 'downloading');
  assert.equal(updater.checks, 1);

  // Asynchronous download fails with a transient TLS reset.
  updater.emitError(new Error('curl: (35) SSL_connect: connection reset by peer'));
  assert.equal(subject.getState().status, 'downloading');
  assert.deepEqual([...scheduler.timeouts.values()].map(item => item.delayMs), [750]);

  scheduler.runTimeout();
  await flushTasks();
  assert.equal(updater.checks, 2);
  assert.equal(subject.getState().status, 'downloaded');
});
