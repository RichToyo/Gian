import assert from 'node:assert/strict';
import { mkdtemp, lstat, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ComputerUseController, ComputerUseError } from '../src/computer-use.js';
import { COMPUTER_USE_BROKER_PATH, ComputerUseBroker, resolveComputerUseBrokerSocketPath } from '../src/computer-use-broker.js';

const display = { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 };
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const image = {
  isEmpty: () => false,
  toPNG: () => png,
  getSize: () => ({ width: 2880, height: 1800 }),
  crop: () => image,
};
const electron = {
  screen: { getPrimaryDisplay: () => display, getAllDisplays: () => [display] },
  systemPreferences: { getMediaAccessStatus: () => 'granted', isTrustedAccessibilityClient: () => true },
  desktopCapturer: { getSources: async () => [{ display_id: '1', thumbnail: image }] },
} as unknown as ConstructorParameters<typeof ComputerUseController>[0]['electron'];

function controller(overrides: Partial<ConstructorParameters<typeof ComputerUseController>[0]> = {}) {
  return new ComputerUseController({ artifactDirectory: join(tmpdir(), 'unused'), electron, platform: 'darwin', ...overrides });
}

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

test('Computer Use is disabled by default and reports macOS permissions and displays', async () => {
  const service = controller();
  await assert.rejects(service.call('computer.mouse', { action: 'click', x: 1, y: 1 }), (error: unknown) => error instanceof ComputerUseError && error.code === 'PERMISSION_DENIED');
  assert.deepEqual(await service.call('computer.status', {}), {
    enabled: false, emergency_stopped: false, platform: 'darwin',
    permissions: { screen_recording: 'granted', accessibility: true },
    permission_instructions: 'Open System Settings > Privacy & Security > Screen Recording and Accessibility, then allow Gian and restart it.',
    displays: [{ id: 1, width: 1440, height: 900, scale_factor: 2, primary: true }],
  });
});

test('emergency stop aborts active waits and requires explicit re-enable', async () => {
  const service = controller();
  service.setEnabled(true);
  const waiting = service.call('computer.wait', { ms: 10000 });
  service.emergencyStop();
  await assert.rejects(waiting, /aborted by emergency stop/);
  const status = await service.call('computer.status', {}) as { enabled: boolean; emergency_stopped: boolean };
  assert.equal(status.enabled, false);
  assert.equal(status.emergency_stopped, true);
  service.setEnabled(true);
  assert.deepEqual(await service.call('computer.wait', { ms: 0 }), { waited_ms: 0 });
});

test('mouse validates coordinates and native mouse keyboard and window calls are dispatched', async () => {
  const calls: unknown[] = [];
  const service = controller({ runNative: async (operation, params) => { calls.push({ operation, params }); return { ok: true }; } });
  service.setEnabled(true);
  await assert.rejects(service.call('computer.mouse', { action: 'click', x: 1440, y: 10 }), /outside all display bounds/);
  await service.call('computer.mouse', { action: 'drag', x: 10, y: 10, to_x: 20, to_y: 20 });
  await service.call('computer.keyboard', { action: 'type', text: 'Hello, Gian' });
  await service.call('computer.windows', { action: 'focus', app_name: 'Settings' });
  assert.equal(calls.length, 3);
  assert.equal((calls[1] as { params: { text: string } }).params.text, 'Hello, Gian');
});

test('permission failures are actionable and non-macOS is unsupported', async () => {
  const denied = { ...electron, systemPreferences: { getMediaAccessStatus: () => 'denied', isTrustedAccessibilityClient: () => false } } as typeof electron;
  const service = controller({ electron: denied });
  service.setEnabled(true);
  await assert.rejects(service.call('computer.screenshot', {}), /Screen Recording permission is required/);
  await assert.rejects(service.call('computer.keyboard', { action: 'type', text: 'x' }), /Accessibility permission is required/);
  const unsupported = controller({ platform: 'linux' });
  await assert.rejects(unsupported.call('computer.wait', { ms: 0 }), (error: unknown) => error instanceof ComputerUseError && error.code === 'CAPABILITY_NOT_SUPPORTED');
});

test('screenshot writes a private managed PNG artifact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gian-computer-artifacts-'));
  try {
    const service = controller({ artifactDirectory: root });
    service.setEnabled(true);
    const result = await service.call('computer.screenshot', { region: { x: 0, y: 0, width: 100, height: 100 } }) as { path: string; mime: string; width: number };
    assert.ok(result.path.startsWith(root));
    assert.equal(result.mime, 'image/png');
    assert.equal(result.width, 2880);
    assert.deepEqual(await readFile(result.path), png);
    assert.equal((await lstat(result.path)).mode & 0o777, 0o600);
    await assert.rejects(service.call('computer.screenshot', { region: { x: 1400, y: 0, width: 100, height: 100 } }), /outside the selected display bounds/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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
