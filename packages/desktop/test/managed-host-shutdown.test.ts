import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { ChildProcess } from 'node:child_process';
import {
  ManagedHostDrainCoordinator,
  ManagedHostQuitGate,
  ManagedHostReplacementGate,
  readDrainedMarker,
  stopManagedHostGracefully,
  type ManagedHostShutdownScheduler,
} from '../src/managed-host-shutdown.js';

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  ended = 0;
  signals: Array<NodeJS.Signals | number | undefined> = [];
  stdin = { end: () => { this.ended += 1; } };

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    return true;
  }
}

function schedulerFixture() {
  let callback: (() => void) | null = null;
  let cleared = 0;
  const scheduler: ManagedHostShutdownScheduler = {
    setTimeout: next => {
      callback = next;
      return next;
    },
    clearTimeout: () => { cleared += 1; },
  };
  return {
    scheduler,
    fire: () => { callback?.(); },
    cleared: () => cleared,
  };
}

test('waits for the managed Host exit after requesting graceful shutdown', async () => {
  const child = new FakeChild();
  const timers = schedulerFixture();
  const pending = stopManagedHostGracefully(child as unknown as ChildProcess, {
    scheduler: timers.scheduler,
  });
  assert.equal(child.ended, 1);
  assert.deepEqual(child.signals, ['SIGTERM']);
  child.exitCode = 0;
  child.emit('exit', 0, null);
  assert.equal(await pending, 'exited');
  assert.equal(timers.cleared(), 1);
});

test('releases the caller after a bounded timeout and accepts an exited child', async () => {
  const child = new FakeChild();
  const timers = schedulerFixture();
  const pending = stopManagedHostGracefully(child as unknown as ChildProcess, {
    scheduler: timers.scheduler,
  });
  timers.fire();
  assert.equal(await pending, 'timed-out');

  child.exitCode = 0;
  assert.equal(
    await stopManagedHostGracefully(child as unknown as ChildProcess),
    'exited',
  );
  assert.equal(child.ended, 1, 'an exited child is not signalled again');
});

test('quit gate prevents re-entry and releases only after observed Host exit', async () => {
  const child = new FakeChild() as unknown as ChildProcess;
  let resolve!: (result: 'exited' | 'timed-out') => void;
  const shutdown = new Promise<'exited' | 'timed-out'>(next => { resolve = next; });
  const gate = new ManagedHostQuitGate(() => shutdown);
  let released = 0;
  let blocked = 0;
  const callbacks = {
    onReleased: () => { released += 1; },
    onBlocked: () => { blocked += 1; },
  };

  assert.equal(gate.intercept(child, callbacks), true);
  assert.equal(gate.intercept(child, callbacks), true, 're-entrant before-quit stays prevented');
  resolve('exited');
  await shutdown;
  await Promise.resolve();
  assert.equal(released, 1);
  assert.equal(blocked, 0);
  assert.equal(gate.intercept(child, callbacks), false, 'second app.quit is released');
});

test('quit gate fails closed on timeout and permits a later retry', async () => {
  const child = new FakeChild() as unknown as ChildProcess;
  const outcomes: Array<'exited' | 'timed-out'> = ['timed-out', 'exited'];
  const gate = new ManagedHostQuitGate(async () => outcomes.shift()!);
  let released = 0;
  let blocked = 0;
  const callbacks = {
    onReleased: () => { released += 1; },
    onBlocked: () => { blocked += 1; },
  };

  assert.equal(gate.intercept(child, callbacks), true);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(released, 0);
  assert.equal(blocked, 1);

  assert.equal(gate.intercept(child, callbacks), true, 'blocked quit can be retried');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(released, 1);
  assert.equal(gate.intercept(child, callbacks), false);
});

test('replacement gate arms only after the managed Host exit is observed', async () => {
  const child = new FakeChild() as unknown as ChildProcess;
  let resolve!: (result: 'exited' | 'timed-out') => void;
  const shutdown = new Promise<'exited' | 'timed-out'>(next => { resolve = next; });
  const gate = new ManagedHostReplacementGate(() => shutdown);
  let replacements = 0;

  const pending = gate.run(child, () => {
    replacements += 1;
    return true;
  });
  assert.equal(gate.isDraining(), true);
  assert.equal(gate.isArmed(), false);
  assert.equal(replacements, 0, 'replacement must not be armed during shutdown');

  resolve('exited');
  assert.equal(await pending, 'started');
  assert.equal(replacements, 1);
  assert.equal(gate.isArmed(), true);
});

test('replacement gate never invokes the replacement on timeout and can retry', async () => {
  const child = new FakeChild() as unknown as ChildProcess;
  const outcomes: Array<'exited' | 'timed-out'> = ['timed-out', 'exited'];
  const gate = new ManagedHostReplacementGate(async () => outcomes.shift()!);
  let replacements = 0;
  const start = () => {
    replacements += 1;
    return true;
  };

  assert.equal(await gate.run(child, start), 'blocked');
  assert.equal(replacements, 0);
  assert.equal(gate.isDraining(), false);
  assert.equal(gate.isArmed(), false);

  assert.equal(await gate.run(child, start), 'started');
  assert.equal(replacements, 1);
});

test('replacement gate treats a failed replacement action as retryable', async () => {
  const gate = new ManagedHostReplacementGate();
  assert.equal(await gate.run(null, () => false), 'failed');
  assert.equal(gate.isArmed(), false);
  assert.equal(await gate.run(null, () => true), 'started');
});

test('replacement gate shares asynchronous staging and disarms on native install failure', async () => {
  const gate = new ManagedHostReplacementGate();
  let finish!: (success: boolean) => void;
  const installation = new Promise<boolean>(resolve => { finish = resolve; });
  let attempts = 0;
  const start = () => {
    attempts += 1;
    return installation;
  };
  const first = gate.run(null, start);
  await Promise.resolve();
  assert.equal(gate.isArmed(), true, 'native staging may emit before-quit');
  assert.equal(gate.isDraining(), false);
  assert.strictEqual(gate.run(null, start), first, 'armed does not mean completed');
  assert.equal(attempts, 1);

  finish(false);
  assert.equal(await first, 'failed');
  assert.equal(gate.isArmed(), false);
  assert.equal(await gate.run(null, async () => true), 'started');
});

test('replacement gate releases a rejected asynchronous replacement for retry', async () => {
  const gate = new ManagedHostReplacementGate();
  assert.equal(await gate.run(null, async () => { throw new Error('install failed'); }), 'failed');
  assert.equal(gate.isArmed(), false);
  assert.equal(await gate.run(null, () => true), 'started');
});

test('drain coordinator reuses one signal request after timeout', async () => {
  const child = new FakeChild();
  const timers = schedulerFixture();
  const coordinator = new ManagedHostDrainCoordinator({
    scheduler: timers.scheduler,
  });

  const first = coordinator.stop(child as unknown as ChildProcess);
  timers.fire();
  assert.equal(await first, 'timed-out');
  assert.equal(child.ended, 1);
  assert.deepEqual(child.signals, ['SIGTERM']);

  const second = coordinator.stop(child as unknown as ChildProcess);
  assert.equal(child.ended, 1, 'retry must reuse the existing drain request');
  assert.deepEqual(child.signals, ['SIGTERM']);
  child.exitCode = 0;
  child.emit('exit', 0, null);
  assert.equal(await second, 'exited');
});

// 0.6.18 (owner 2026-12-03): a Host that finished its shutdown but hangs in
// Node's own exit — or never finishes — is stopped instead of blocking quit.
function hookedCoordinator(child: FakeChild, options: {
  drainedAfterPolls?: number | null;
  exitOnForce?: boolean;
  timeoutMs?: number;
}) {
  let polls = 0;
  const calls = { forced: 0, stopRequested: 0, afterExit: [] as Array<{ forced: boolean; drained: string | null }> };
  const coordinator = new ManagedHostDrainCoordinator({
    timeoutMs: options.timeoutMs ?? 200,
    pollMs: 5,
    drainedGraceMs: 10,
    forceExitWaitMs: 100,
    hooks: {
      onStopRequested: () => { calls.stopRequested += 1; },
      drainedStatus: () => {
        polls += 1;
        return options.drainedAfterPolls != null && polls >= options.drainedAfterPolls ? 'clean' : null;
      },
      forceStop: () => {
        calls.forced += 1;
        if (options.exitOnForce !== false) setImmediate(() => child.emit('exit', null, 'SIGKILL'));
      },
      afterExit: (_child, outcome) => { calls.afterExit.push(outcome); },
    },
  });
  return { coordinator, calls };
}

test('a Host that drained but cannot exit is stopped and the quit proceeds', async () => {
  const child = new FakeChild();
  const { coordinator, calls } = hookedCoordinator(child, { drainedAfterPolls: 2, timeoutMs: 5_000 });
  const started = Date.now();
  assert.equal(await coordinator.stop(child as unknown as ChildProcess), 'exited');
  assert.ok(Date.now() - started < 2_000, 'it must not wait out the full shutdown timeout');
  assert.deepEqual(child.signals, ['SIGTERM']);
  assert.equal(calls.stopRequested, 1);
  assert.equal(calls.forced, 1);
  assert.deepEqual(calls.afterExit, [{ forced: true, drained: 'clean' }]);
});

test('a Host that never finishes shutting down is stopped at the timeout', async () => {
  const child = new FakeChild();
  const { coordinator, calls } = hookedCoordinator(child, { drainedAfterPolls: null, timeoutMs: 40 });
  assert.equal(await coordinator.stop(child as unknown as ChildProcess), 'exited');
  assert.equal(calls.forced, 1);
  assert.deepEqual(calls.afterExit, [{ forced: true, drained: null }]);
});

test('a Host that exits on its own is never force-stopped', async () => {
  const child = new FakeChild();
  const { coordinator, calls } = hookedCoordinator(child, { drainedAfterPolls: null, timeoutMs: 5_000 });
  const stopping = coordinator.stop(child as unknown as ChildProcess);
  setTimeout(() => child.emit('exit', 0, null), 15);
  assert.equal(await stopping, 'exited');
  assert.equal(calls.forced, 0);
  assert.deepEqual(calls.afterExit, [{ forced: false, drained: null }]);
  // A later quit attempt reports the same exit without a second cleanup.
  child.exitCode = 0;
  assert.equal(await coordinator.stop(child as unknown as ChildProcess), 'exited');
  assert.equal(calls.afterExit.length, 1);
});

test('quit stays blocked only when even the force-stop leaves the Host running', async () => {
  const child = new FakeChild();
  const { coordinator, calls } = hookedCoordinator(child, { drainedAfterPolls: null, timeoutMs: 20, exitOnForce: false });
  assert.equal(await coordinator.stop(child as unknown as ChildProcess), 'timed-out');
  assert.equal(calls.forced, 1);
  assert.deepEqual(calls.afterExit, []);
});

test('a late exit after the force timeout still reaps the Host tree exactly once', async () => {
  const child = new FakeChild();
  const timers = schedulerFixture();
  const cleaned: boolean[] = [];
  const coordinator = new ManagedHostDrainCoordinator({
    scheduler: timers.scheduler,
    hooks: {
      forceStop: () => { child.kill('SIGKILL'); },
      afterExit: (_, outcome) => cleaned.push(outcome.forced),
    },
  });
  const pending = coordinator.stop(child as unknown as ChildProcess);
  timers.fire();
  await Promise.resolve();
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  timers.fire();
  assert.equal(await pending, 'timed-out');
  assert.deepEqual(cleaned, []);

  child.signalCode = 'SIGKILL';
  child.emit('exit', null, child.signalCode);
  await Promise.resolve();
  assert.deepEqual(cleaned, [true]);
  assert.equal(await coordinator.stop(child as unknown as ChildProcess), 'exited');
  assert.deepEqual(cleaned, [true]);
});

test('only a drained marker written by this Host process counts', () => {
  const read = (text: string) => () => text;
  assert.equal(readDrainedMarker('/m', 42, read('42 clean\n')), 'clean');
  assert.equal(readDrainedMarker('/m', 42, read('42 partial\n')), 'partial');
  assert.equal(readDrainedMarker('/m', 42, read('41 clean\n')), null);
  assert.equal(readDrainedMarker('/m', 42, read('garbage')), null);
  assert.equal(readDrainedMarker(null, 42, read('42 clean\n')), null);
  assert.equal(readDrainedMarker('/m', 42, () => { throw new Error('ENOENT'); }), null);
});
