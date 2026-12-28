import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { HeldQuit } from '../src/held-quit.js';
import { ManagedHostReplacementGate, type ManagedHostShutdownResult } from '../src/managed-host-shutdown.js';

/** A restart as main.ts runs it, with a Host that ends when the test says so. */
function restart(startReplacement: () => boolean = () => true) {
  const host = Promise.withResolvers<ManagedHostShutdownResult>();
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) as unknown as ChildProcess;
  const gate = new ManagedHostReplacementGate(() => host.promise);
  const did: string[] = [];
  const quit = new HeldQuit(() => did.push('quit'));
  const result = gate.run(child, () => quit.quitOr(() => { did.push('start again'); return startReplacement(); }));
  return { gate, quit, did, result, hostEnds: host.resolve };
}

test('a restart nobody interrupts starts the app again', async () => {
  const { did, result, hostEnds } = restart();
  hostEnds('exited');
  assert.equal(await result, 'started');
  assert.deepEqual(did, ['start again']);
});

test('a quit while the Host is still ending: the app quits and doesn’t start again', async () => {
  const { gate, quit, did, result, hostEnds } = restart();
  assert.equal(gate.isDraining(), true);
  quit.hold();
  quit.hold();
  assert.deepEqual(did, [], 'not before the Host has ended');
  hostEnds('exited');
  await result;
  assert.deepEqual(did, ['quit']);
  assert.equal(gate.isDraining(), false, 'the quit itself must not be held back again');
});

test('a quit is kept when the restart would have failed', async () => {
  const { quit, did, result, hostEnds } = restart(() => { throw new Error('no relaunch'); });
  quit.hold();
  hostEnds('exited');
  await result;
  assert.deepEqual(did, ['quit']);
});

test('a Host that doesn’t end cancels the quit once, and the next restart is an ordinary one', async () => {
  const { quit, did, result, hostEnds } = restart();
  quit.hold();
  hostEnds('timed-out');
  assert.equal(await result, 'blocked');
  assert.deepEqual(did, []);
  assert.equal(quit.cancel(), true);
  assert.equal(quit.cancel(), false);
  assert.equal(await quit.quitOr(() => false), false);
  assert.deepEqual(did, []);
});

// Only the running app shows the whole of it; these are the places it hangs on.
test('while a restart waits, the app isn’t marked as quitting', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  const beforeQuit = main.slice(main.indexOf("app.on('before-quit'"));
  assert.ok(beforeQuit.indexOf('heldQuit.hold()') > 0);
  assert.ok(beforeQuit.indexOf('heldQuit.hold()') < beforeQuit.indexOf('desktopQuitting = true'));
  assert.match(main, /if \(!managedHostReplacementGate\.isDraining\(\)\) desktopQuitting = true;\n    app\.quit\(\);/);
  assert.match(main, /managedHostReplacementGate\.run\(child, \(\) => heldQuit\.quitOr\(startReplacement\)\)/);
  assert.match(main, /if \(heldQuit\.cancel\(\)\) showUnsafeQuitBlocked\(\);/);
});
