import assert from 'node:assert/strict';
import test from 'node:test';
import { AttentionClient, type AttentionSocket } from '../src/attention-client.js';
import { DockBadge } from '../src/dock-badge.js';

class FakeSocket implements AttentionSocket {
  listeners = new Map<string, Array<(event?: { data: unknown }) => void>>();
  sent: string[] = [];
  closed = false;
  addEventListener(type: string, listener: (event?: { data: unknown }) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }
  send(data: string): void { this.sent.push(data); }
  close(): void { this.closed = true; }
  emit(type: string, data?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data });
  }
}

class FakeApp {
  calls: number[] = [];
  setBadgeCount(count?: number): boolean {
    this.calls.push(count ?? 0);
    return true;
  }
}

const frame = (count: unknown) => JSON.stringify({ type: 'attention:badge', count });

test('the Dock badge follows Host badge frames, shows nothing at 0 and skips repeats', () => {
  const app = new FakeApp();
  const badge = new DockBadge(app, 'darwin');
  const sockets: FakeSocket[] = [];
  const timers: Array<() => void> = [];
  const client = new AttentionClient({
    hostUrl: 'http://127.0.0.1:8990',
    token: 'desktop-secret',
    tokenHeader: 'X-Gian-Desktop-Token',
    socketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    onAttention: () => { throw new Error('no alert expected'); },
    onBadge: count => badge.set(count),
    setTimer: callback => { timers.push(callback); return 0 as unknown as ReturnType<typeof setTimeout>; },
    clearTimer: () => {},
  });
  client.start();
  const first = sockets[0]!;
  first.emit('open');
  first.emit('message', JSON.stringify({ type: 'auth_ok', user: 'dev' }));
  first.emit('message', frame(3));
  first.emit('message', frame(3));
  first.emit('message', frame(1));
  first.emit('message', frame(0));
  assert.deepEqual(app.calls, [3, 1, 0]);
  assert.equal(badge.current, 0);

  // Malformed or foreign frames never reach the Dock.
  for (const bad of [frame(-1), frame(1.5), frame('2'), JSON.stringify({ type: 'attention:badge', count: 2, session_id: 'x' })]) {
    first.emit('message', bad);
  }
  assert.deepEqual(app.calls, [3, 1, 0]);

  // Host restart: the socket drops, reconnects and the auth frame re-syncs.
  first.emit('close');
  assert.equal(timers.length, 1);
  timers.shift()!();
  const second = sockets[1]!;
  second.emit('open');
  second.emit('message', JSON.stringify({ type: 'auth_ok', user: 'dev' }));
  second.emit('message', frame(2));
  assert.deepEqual(app.calls, [3, 1, 0, 2]);
  client.stop();
});

test('platforms without a count badge are a no-op and a throwing setter never crashes', () => {
  const windows = new FakeApp();
  new DockBadge(windows, 'win32').set(4);
  assert.deepEqual(windows.calls, []);

  const linux = new FakeApp();
  new DockBadge(linux, 'linux').set(4);
  assert.deepEqual(linux.calls, [4]);

  const missing = new DockBadge({}, 'darwin');
  assert.equal(missing.supported, false);
  missing.set(2);
  assert.equal(missing.current, null);

  const throwing = new DockBadge({ setBadgeCount: () => { throw new Error('unity launcher missing'); } }, 'linux');
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.doesNotThrow(() => throwing.set(5));
  } finally {
    console.warn = warn;
  }
  assert.equal(throwing.current, null);
});

test('negative or fractional counts clear the badge instead of showing junk', () => {
  const app = new FakeApp();
  const badge = new DockBadge(app, 'darwin');
  badge.set(2);
  badge.set(-3);
  badge.set(2);
  badge.set(Number.NaN);
  badge.clear();
  assert.deepEqual(app.calls, [2, 0, 2, 0]);
});
