import assert from 'node:assert/strict';
import test from 'node:test';
import {
  whenHostHealthy,
  DEFAULT_MIGRATION_INACTIVITY_MS,
  ensureHostAvailable,
  isHostHealthy,
  MAX_HOST_STARTUP_MS,
  type HealthRequest,
} from '../src/host-service.js';

function healthRequest(values: boolean[]): HealthRequest {
  let index = 0;
  return async () => {
    const healthy = values[Math.min(index, values.length - 1)] ?? false;
    index += 1;
    return {
      ok: true,
      json: async () => ({ ok: healthy }),
    };
  };
}

test('health probe requires the Gian JSON health shape', async () => {
  assert.equal(await isHostHealthy('http://gian.test/health', healthRequest([true])), true);
  assert.equal(await isHostHealthy('http://gian.test/health', healthRequest([false])), false);
  assert.equal(
    await isHostHealthy('http://gian.test/health', async () => ({
      ok: true,
      json: async () => ({ status: 'ok' }),
    })),
    false,
  );
});

test('healthy host returns without starting another process', async () => {
  let starts = 0;
  const result = await ensureHostAvailable({
    healthUrl: 'http://gian.test/health',
    manageHost: true,
    request: healthRequest([true]),
    startHost: async () => {
      starts += 1;
    },
    sleep: async () => undefined,
    maxChecks: 3,
  });

  assert.deepEqual(result, {
    ready: true,
    checks: 1,
    startAttempted: false,
  });
  assert.equal(starts, 0);
});

test('packaged host is started once and then polled until healthy', async () => {
  let starts = 0;
  let sleeps = 0;
  const result = await ensureHostAvailable({
    healthUrl: 'http://gian.test/health',
    manageHost: true,
    request: healthRequest([false, false, true]),
    startHost: async () => {
      starts += 1;
    },
    sleep: async () => {
      sleeps += 1;
    },
    maxChecks: 4,
  });

  assert.deepEqual(result, {
    ready: true,
    checks: 3,
    startAttempted: true,
  });
  assert.equal(starts, 1);
  assert.equal(sleeps, 2);
});

test('development polling never starts the production host', async () => {
  let starts = 0;
  const result = await ensureHostAvailable({
    healthUrl: 'http://gian.test/health',
    manageHost: false,
    request: healthRequest([false]),
    startHost: async () => {
      starts += 1;
    },
    sleep: async () => undefined,
    maxChecks: 3,
  });

  assert.deepEqual(result, {
    ready: false,
    checks: 3,
    startAttempted: false,
  });
  assert.equal(starts, 0);
});

test('a noisy spawn failure does not stop health polling', async () => {
  const result = await ensureHostAvailable({
    healthUrl: 'http://gian.test/health',
    manageHost: true,
    request: healthRequest([false, true]),
    startHost: async () => {
      throw new Error('already running');
    },
    sleep: async () => undefined,
    maxChecks: 2,
  });

  assert.equal(result.ready, true);
  assert.equal(result.startAttempted, true);
});

test('managed health checks require the expected instance and send its token', async () => {
  let token = '';
  const request: HealthRequest = async (_url, init) => {
    token = init.headers['X-Gian-Desktop-Token'] ?? '';
    return {
      ok: true,
      json: async () => ({ ok: true, instanceId: 'desktop-2' }),
    };
  };

  assert.equal(
    await isHostHealthy(
      'http://gian.test/health',
      request,
      100,
      { 'X-Gian-Desktop-Token': 'secret' },
      'desktop-1',
    ),
    false,
  );
  assert.equal(token, 'secret');
  assert.equal(
    await isHostHealthy(
      'http://gian.test/health',
      request,
      100,
      { 'X-Gian-Desktop-Token': 'secret' },
      'desktop-2',
    ),
    true,
  );
});

test('desktop health negotiation rejects a missing or mismatched Host version', async () => {
  const requestWithVersion = (version?: string): HealthRequest => async () => ({
    ok: true,
    json: async () => ({ ok: true, ...(version ? { version } : {}) }),
  });

  assert.equal(
    await isHostHealthy(
      'http://gian.test/health',
      requestWithVersion(),
      100,
      {},
      undefined,
      '0.3.0',
    ),
    false,
  );
  assert.equal(
    await isHostHealthy(
      'http://gian.test/health',
      requestWithVersion('0.2.0'),
      100,
      {},
      undefined,
      '0.3.0',
    ),
    false,
  );
  assert.equal(
    await isHostHealthy(
      'http://gian.test/health',
      requestWithVersion('0.3.0'),
      100,
      {},
      undefined,
      '0.3.0',
    ),
    true,
  );
});


test('custom packaged Host checks its version without claiming Desktop ownership', async () => {
  let starts = 0;
  const request: HealthRequest = async () => ({
    ok: true,
    json: async () => ({ ok: true, version: '0.6.5', instanceId: 'external-host' }),
  });
  const options = {
    healthUrl: 'http://127.0.0.1:19000/health',
    manageHost: false,
    managedInstanceId: 'desktop-generated-id',
    expectedVersion: '0.6.5',
    request,
    maxChecks: 1,
    startHost: () => { starts += 1; },
  };
  assert.equal((await ensureHostAvailable(options)).ready, true);
  assert.equal((await ensureHostAvailable({ ...options, expectedVersion: '0.6.6' })).ready, false);
  assert.equal(starts, 0);
});

test('Desktop-managed Host retains the generated ownership check', async () => {
  const request: HealthRequest = async () => ({
    ok: true,
    json: async () => ({ ok: true, version: '0.6.5', instanceId: 'owned-host' }),
  });
  const options = {
    healthUrl: 'http://127.0.0.1:19000/health',
    manageHost: true,
    managedInstanceId: 'wrong-owner',
    expectedVersion: '0.6.5',
    request,
    maxChecks: 1,
  };
  assert.equal((await ensureHostAvailable(options)).ready, false);
  assert.equal((await ensureHostAvailable({ ...options, managedInstanceId: 'owned-host' })).ready, true);
});

test('an explicitly pinned custom Host identity is still verified', async () => {
  const request: HealthRequest = async () => ({
    ok: true,
    json: async () => ({ ok: true, instanceId: 'external-host' }),
  });
  assert.equal((await ensureHostAvailable({
    healthUrl: 'http://127.0.0.1:19000/health',
    manageHost: false,
    managedInstanceId: 'irrelevant-local-id',
    expectedInstanceId: 'different-external-host',
    request,
    maxChecks: 1,
  })).ready, false);
});

test('a live Host that is still preparing keeps the Desktop waiting past the quick checks', async () => {
  let now = 0;
  const result = await ensureHostAvailable({
    healthUrl: 'http://gian.test/health',
    manageHost: true,
    request: healthRequest([false, false, false, false, false, false, true]),
    startHost: () => undefined,
    sleep: async delay => { now += delay; },
    now: () => now,
    maxChecks: 2,
    intervalMs: 30_000,
    hostStarting: () => true,
    hostExited: () => false,
  });
  assert.deepEqual(result, { ready: true, checks: 7, startAttempted: true });
});

test('waiting for a live Host still ends at the startup deadline', async () => {
  let now = 0;
  const result = await ensureHostAvailable({
    healthUrl: 'http://gian.test/health',
    manageHost: true,
    request: healthRequest([false]),
    startHost: () => undefined,
    sleep: async delay => { now += delay; },
    now: () => now,
    maxChecks: 2,
    intervalMs: 60_000,
    maxStartupMs: 300_000,
    hostStarting: () => true,
  });
  assert.equal(result.ready, false);
  assert.equal(result.exited, undefined);
  assert.equal(result.checks, 6);
});

test('a Host that exits while starting is reported at once', async () => {
  let checks = 0;
  const result = await ensureHostAvailable({
    healthUrl: 'http://gian.test/health',
    manageHost: true,
    request: async () => { checks += 1; return { ok: false, json: async () => ({}) }; },
    startHost: () => undefined,
    sleep: async () => undefined,
    maxChecks: 16,
    hostStarting: () => false,
    hostExited: () => checks >= 2,
  });
  assert.deepEqual(result, { ready: false, checks: 2, startAttempted: true, exited: true });
});

test('a development Desktop that never started the Host keeps its quick budget', async () => {
  const result = await ensureHostAvailable({
    healthUrl: 'http://gian.test/health',
    manageHost: false,
    request: healthRequest([false]),
    sleep: async () => undefined,
    maxChecks: 3,
    hostStarting: () => true,
  });
  assert.deepEqual(result, { ready: false, checks: 3, startAttempted: false });
});

test('active legacy migration with heartbeats extends readiness past maxStartupMs', async () => {
  let now = 0;
  let lastMigrationAt: number | null = null;
  let migrating = false;
  let checks = 0;
  const result = await ensureHostAvailable({
    healthUrl: 'http://gian.test/health',
    manageHost: true,
    // Become healthy at check 16 (t = 900_000ms), well past maxStartupMs = 300_000ms.
    request: async () => {
      checks += 1;
      return { ok: true, json: async () => ({ ok: checks >= 16 }) };
    },
    startHost: () => undefined,
    sleep: async delay => { now += delay; },
    now: () => now,
    maxChecks: 2,
    intervalMs: 60_000,
    maxStartupMs: 300_000,
    migrationInactivityMs: 180_000,
    hostStarting: () => true,
    hostExited: () => false,
    onPoll: () => {
      if (now < 840_000) {
        migrating = true;
        lastMigrationAt = now;
      } else {
        // Migration completed at 840_000; Host finishes booting and answers at 900_000.
        migrating = false;
        lastMigrationAt = 840_000;
      }
    },
    migrationActive: () => migrating,
    lastMigrationActivityAt: () => lastMigrationAt,
  });
  assert.deepEqual(result, { ready: true, checks: 16, startAttempted: true });
});

test('stalled legacy migration with no heartbeats times out after migrationInactivityMs', async () => {
  let now = 0;
  let lastMigrationAt: number | null = null;
  const result = await ensureHostAvailable({
    healthUrl: 'http://gian.test/health',
    manageHost: true,
    request: healthRequest([false]),
    startHost: () => undefined,
    sleep: async delay => { now += delay; },
    now: () => now,
    maxChecks: 2,
    intervalMs: 60_000,
    maxStartupMs: 600_000,
    migrationInactivityMs: 180_000,
    hostStarting: () => true,
    hostExited: () => false,
    onPoll: () => {
      // One heartbeat at t=0, then completely stalled.
      if (lastMigrationAt === null) lastMigrationAt = now;
    },
    migrationActive: () => true,
    lastMigrationActivityAt: () => lastMigrationAt,
  });
  assert.equal(result.ready, false);
  assert.equal(result.exited, undefined);
  assert.equal(now, 180_000);
});

test('DEFAULT_MIGRATION_INACTIVITY_MS never shortens below MAX_HOST_STARTUP_MS (600s)', () => {
  assert.ok(DEFAULT_MIGRATION_INACTIVITY_MS >= MAX_HOST_STARTUP_MS);
  assert.ok(DEFAULT_MIGRATION_INACTIVITY_MS >= 600_000);
});

test('Host exiting mid-migration stops immediately with exited=true', async () => {
  let now = 0;
  let checks = 0;
  const result = await ensureHostAvailable({
    healthUrl: 'http://gian.test/health',
    manageHost: true,
    request: async () => { checks += 1; return { ok: false, json: async () => ({}) }; },
    startHost: () => undefined,
    sleep: async delay => { now += delay; },
    now: () => now,
    maxChecks: 2,
    intervalMs: 60_000,
    migrationInactivityMs: 300_000,
    hostStarting: () => checks < 4,
    hostExited: () => checks >= 4,
    migrationActive: () => true,
    lastMigrationActivityAt: () => now,
  });
  assert.deepEqual(result, { ready: false, checks: 4, startAttempted: true, exited: true });
});

test('the first answer of a started Host is noticed, and a Host that is gone is not waited for', async () => {
  const run = async (answers: boolean[], aliveFor: number, maxStartupMs = 60_000) => {
    let checks = 0;
    let now = 0;
    const healthy = await whenHostHealthy({
      healthy: async () => answers[checks++] ?? false,
      alive: () => now < aliveFor,
      sleep: async delay => { now += delay; },
      now: () => now,
      maxStartupMs,
    });
    return { healthy, checks, now };
  };
  assert.deepEqual(await run([false, false, true], Infinity), { healthy: true, checks: 3, now: 1_000 });
  assert.deepEqual(await run([], 2_000), { healthy: false, checks: 4, now: 2_000 });
  assert.deepEqual(await run([], Infinity, 5_000), { healthy: false, checks: 10, now: 5_000 });
});
