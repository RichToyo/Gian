import assert from 'node:assert/strict';
import { mkdtemp, lstat, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ComputerUseController, findCuaDriver } from '../src/computer-use.js';
import { COMPUTER_USE_BROKER_PATH, ComputerUseBroker, resolveComputerUseBrokerSocketPath } from '../src/computer-use-broker.js';

function request(socketPath: string, value: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = Buffer.from(JSON.stringify(value));
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, path: COMPUTER_USE_BROKER_PATH, method: 'POST', headers: { 'content-length': String(body.length) } }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.once('end', () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown> }));
    });
    req.once('error', reject);
    req.end(body);
  });
}

test('absolute overrides take precedence and never fall back to a different install', () => {
  assert.equal(findCuaDriver({ GIAN_CUA_DRIVER_PATH: process.execPath }), process.execPath);
  assert.equal(findCuaDriver({ GIAN_CUA_DRIVER_PATH: 'relative' }), undefined);
  const service = new ComputerUseController(() => undefined);
  assert.throws(() => service.setEnabled(true), /not installed/);
});

test('status probes only the driver and reports its permission state', async () => {
  const calls: string[][] = [];
  const service = new ComputerUseController(() => process.execPath, async (_, args) => {
    calls.push(args);
    return args.length === 1 ? 'cua-driver 0.73.7' : JSON.stringify({
      accessibility: true, screen_recording: false, daemon_running: true,
    });
  });
  const status = await service.call('computer.status', {});
  assert.ok('permissions' in status);
  assert.equal(status.version, '0.73.7');
  assert.equal(status.daemon_running, true);
  assert.deepEqual(status.permissions, { accessibility: true, screen_recording: 'denied' });
  assert.deepEqual(calls, [['--version'], ['permissions', 'status', '--json']]);
});

test('emergency stop immediately revokes the lease and requires explicit re-enable', async () => {
  const service = new ComputerUseController(() => process.execPath);
  service.setEnabled(true);
  const lease = await service.call('computer.lease', {});
  assert.ok('epoch' in lease);
  const waiting = service.call('computer.watch', { epoch: lease.epoch });
  service.emergencyStop();
  const stopped = await waiting;
  assert.equal(stopped.enabled, false);
  assert.equal(stopped.emergency_stopped, true);
  assert.throws(() => service.setEnabled(true, true), /Emergency stop/);
  service.setEnabled(true);
  const fresh = await service.call('computer.watch', { epoch: lease.epoch });
  assert.equal(fresh.emergency_stopped, false);
  assert.ok('epoch' in fresh && fresh.epoch !== lease.epoch);
});

test('Computer Use broker enforces 0600 socket and strict internal-session caller', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gian-computer-broker-'));
  const socketPath = join(root, 'computer.sock');
  const broker = new ComputerUseBroker({ socketPath, handler: () => ({ call: async () => ({ enabled: false }) }) });
  try {
    await broker.start();
    assert.equal((await lstat(socketPath)).mode & 0o777, 0o600);
    const actor = { caller_id: 'internal-session:session-1', session_id: 'session-1' };
    const valid = await request(socketPath, { method: 'computer.status', params: {}, actor });
    assert.equal(valid.status, 200);
    const invalid = await request(socketPath, { method: 'computer.status', params: {}, actor: { caller_id: 'other', session_id: 'session-1' } });
    assert.equal(invalid.status, 400);
    assert.equal((invalid.body.error as { code: string }).code, 'INVALID_ARGUMENT');
    const settings = { caller_id: 'internal-session:settings-computer-use', session_id: 'settings-computer-use' };
    for (const method of ['computer.install', 'computer.install.status', 'computer.uninstall']) {
      assert.equal((await request(socketPath, { method, params: {}, actor: settings })).status, 200);
      assert.equal((await request(socketPath, { method, params: {}, actor })).status, 400);
      assert.equal((await request(socketPath, { method, params: { url: 'https://example.org' }, actor: settings })).status, 400);
    }
  } finally {
    await broker.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Computer Use broker socket path is deterministic and short', () => {
  const path = resolveComputerUseBrokerSocketPath('/a/very/long/application/identity');
  assert.match(path, /gian-computer-[a-f0-9]{24}\.sock$/);
  assert.ok(Buffer.byteLength(path) < 104);
});
