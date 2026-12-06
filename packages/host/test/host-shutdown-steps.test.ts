import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exitHost, markHostDrained, runShutdownStep } from '../src/lifecycle/shutdown.js';

const quiet = { error: () => {} };

test('a shutdown step that finishes reports done', async () => {
  assert.equal(await runShutdownStep('ok', async () => {}, 1_000, quiet), 'done');
});

test('a failing shutdown step is logged and does not stop the shutdown', async () => {
  const logged: unknown[][] = [];
  const outcome = await runShutdownStep('broken', () => { throw new Error('boom'); }, 1_000, {
    error: (...args: unknown[]) => { logged.push(args); },
  });
  assert.equal(outcome, 'failed');
  assert.match(String(logged[0]?.[0]), /broken failed/);
});

test('a stuck shutdown step is abandoned at its deadline', async () => {
  const started = Date.now();
  const outcome = await runShutdownStep('stuck', () => new Promise(() => {}), 30, quiet);
  assert.equal(outcome, 'timed-out');
  assert.ok(Date.now() - started < 1_000);
});

test('the drained marker records the pid and whether cleanup was complete', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-drained-'));
  try {
    const marker = join(dir, 'host.drained');
    assert.equal(markHostDrained(marker, 'partial', 4242), true);
    assert.equal(readFileSync(marker, 'utf8'), '4242 partial\n');
    assert.equal(markHostDrained(undefined, 'clean'), false);
    assert.equal(markHostDrained(join(dir, 'missing', 'host.drained'), 'clean'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an orphaned parent-managed Host ends itself instead of a possibly hanging exit', () => {
  const calls: string[] = [];
  const deps = (parentManaged: boolean, ppid: number) => ({
    parentManaged,
    ppid: () => ppid,
    kill: (_pid: number, signal: NodeJS.Signals) => { calls.push(`kill:${signal}`); },
    exit: (code: number) => { calls.push(`exit:${code}`); },
  });
  exitHost(0, deps(true, 1));
  exitHost(0, deps(true, 4242));
  exitHost(0, deps(false, 1));
  assert.deepEqual(calls, ['kill:SIGKILL', 'exit:0', 'exit:0']);
});
