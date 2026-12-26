import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { HostStartupProgress } from '../src/host-startup-progress.js';
import { classifyManagedHostExit, HOST_STOPPED_PAGE_DELAY_MS, ManagedHostRestarter } from '../src/managed-host-restart.js';
import { ManagedHostQuitGate, ManagedHostReplacementGate } from '../src/managed-host-shutdown.js';

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin = { end: () => {} };
  kill(): boolean { return true; }
}

class FakeTime {
  now = 1_000_000;
  private timers = new Map<number, { at: number; run: () => void }>();
  private nextId = 1;
  setTimeout = (run: () => void, delayMs: number) => {
    this.timers.set(this.nextId, { at: this.now + delayMs, run });
    return this.nextId++;
  };
  clearTimeout = (id: unknown) => { this.timers.delete(id as number); };
  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const next = [...this.timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      this.timers.delete(next[0]);
      this.now = next[1].at;
      next[1].run();
    }
    this.now = end;
  }
}

/** The part of the app around the Host: it starts it and sees it exit. */
function desktop(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'gian-host-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'desktop-host.log');
  const time = new FakeTime();
  const starts: number[] = [];
  const messages: string[] = [];
  const quitGate = new ManagedHostQuitGate();
  const replacementGate = new ManagedHostReplacementGate();
  let host: FakeChild | null = null;
  let pages = 0;
  const reasons: string[] = [];
  let quitting = false;
  let broken = false;
  let progress = new HostStartupProgress(log);
  const restarter = new ManagedHostRestarter({
    allowed: () => !quitting && !quitGate.isDraining() && !replacementGate.isDraining() && !replacementGate.isArmed(),
    restart: () => { start(); },
    giveUp: reason => { pages += 1; reasons.push(reason); },
    log: message => { messages.push(message); },
    now: () => time.now,
    scheduler: time,
  });
  function start(...lines: string[]): FakeChild {
    if (broken) throw new Error('the program is missing');
    if (host) return host;
    const child = new FakeChild();
    host = child;
    starts.push(time.now);
    progress = new HostStartupProgress(log);
    progress.start();
    restarter.started();
    const startup = progress;
    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      host = null;
      startup.poll();
      restarter.exited({ code, signal, listened: startup.hasListened(), migrated: startup.hasMigrated() });
    });
    write(...lines);
    return child;
  }
  function write(...lines: string[]): void {
    for (const line of lines) appendFileSync(log, `${line}\n`);
  }
  return {
    time, starts, messages, quitGate, replacementGate, start, write,
    listen: () => { write('[gian] listening on http://host.example.test:1'); },
    exit: (code: number | null, signal: NodeJS.Signals | null = null) => {
      const child = host;
      assert.ok(child, 'a Host is running');
      child.exitCode = code;
      child.signalCode = signal;
      child.emit('exit', code, signal);
    },
    child: () => host as unknown as ChildProcess | null,
    running: () => host !== null,
    pages: () => pages,
    reasons,
    quit: () => { quitting = true; },
    breakProgram: () => { broken = true; },
  };
}

test('what an exit of the Host means', () => {
  const listening = { listened: true, migrated: false };
  const starting = { listened: false, migrated: false };
  const migrating = { listened: false, migrated: true };
  const kinds = [
    ['stopped', { code: 0, signal: null, ...listening }],
    ['stopped', { code: 0, signal: null, ...starting }],
    ['stopped', { code: null, signal: 'SIGTERM', ...starting }],
    ['stopped', { code: null, signal: 'SIGINT', ...starting }],
    ['refused', { code: 1, signal: null, ...starting }],
    ['refused', { code: null, signal: null, ...starting }],
    ['refused', { code: null, signal: 'SIGKILL', ...migrating }],
    ['refused', { code: 2, signal: null, ...migrating }],
    ['crashed', { code: 1, signal: null, ...listening }],
    ['crashed', { code: 2, signal: null, ...listening }],
    ['crashed', { code: 2, signal: null, ...starting }],
    ['crashed', { code: null, signal: 'SIGKILL', ...listening }],
    ['crashed', { code: null, signal: 'SIGSEGV', ...listening, migrated: true }],
  ] as const;
  for (const [kind, exit] of kinds) assert.equal(classifyManagedHostExit(exit), kind, JSON.stringify(exit));
});

test('a crashed Host starts again after 1, 5 and 30 seconds, then the page is shown', t => {
  const app = desktop(t);
  app.start();
  for (const delay of [1_000, 5_000, 30_000]) {
    app.listen();
    app.exit(null, 'SIGKILL');
    const before = app.starts.length;
    app.time.advance(delay - 1);
    assert.equal(app.starts.length, before, `not before ${delay} ms`);
    app.time.advance(1);
    assert.equal(app.starts.length, before + 1, `after ${delay} ms`);
    assert.equal(app.pages(), 0);
  }
  app.listen();
  app.exit(2);
  assert.equal(app.pages(), 1);
  app.time.advance(24 * 60 * 60_000);
  assert.equal(app.starts.length, 4, 'one start and three restarts');
});

test('never more than three restarts in ten minutes', t => {
  const app = desktop(t);
  app.start();
  // It crashes a minute after each start, for hours; the user keeps trying.
  for (let i = 0; i < 300; i += 1) {
    app.time.advance(60_000);
    if (app.running()) {
      app.listen();
      app.exit(2);
    }
    if (app.pages() > 0 && i % 7 === 0 && !app.running()) app.time.advance(1);
  }
  for (const from of app.starts) {
    const restarts = app.starts.slice(1).filter(at => at >= from && at < from + 10 * 60_000);
    assert.ok(restarts.length <= 3, `${restarts.length} restarts in ten minutes`);
  }
  assert.equal(app.starts.length, 4, 'after the page it is the user who starts the Host');

  // Much later, a crash is handled like the first one again.
  app.start();
  app.listen();
  app.exit(2);
  app.time.advance(1_000);
  assert.equal(app.starts.length, 6);
});

test('a wall clock correction cannot grant a fourth restart within ten minutes', t => {
  const time = new FakeTime();
  let correction = 0;
  t.mock.method(Date, 'now', () => time.now + correction);
  let starts = 0;
  const restarter = new ManagedHostRestarter({
    allowed: () => true,
    scheduler: time,
    restart: () => { starts++; },
    giveUp: () => {},
  });
  const crash = { code: 2, signal: null, listened: true, migrated: false };
  for (const delay of [1_000, 5_000, 30_000]) {
    restarter.exited(crash);
    time.advance(delay);
  }
  assert.equal(starts, 3);
  correction = 60 * 60_000;
  restarter.exited(crash);
  time.advance(30_000);
  assert.equal(starts, 3);
});

test('a manual start does not lift the limit', t => {
  const app = desktop(t);
  app.start();
  for (const delay of [1_000, 5_000, 30_000, 0]) {
    app.listen();
    app.exit(2);
    app.time.advance(delay);
  }
  assert.equal(app.pages(), 1);
  app.start();
  app.listen();
  app.exit(2);
  assert.equal(app.pages(), 2);
  app.time.advance(60_000);
  assert.equal(app.starts.length, 5);
});

test('a Host that refuses to start is not started again', t => {
  const app = desktop(t);
  app.start('[gian] fatal host error: listen: address already in use');
  app.exit(1);
  assert.equal(app.pages(), 1);
  app.time.advance(60 * 60_000);
  assert.equal(app.starts.length, 1);
});

test('restarts end when the restarted Host refuses to start', t => {
  const app = desktop(t);
  app.start();
  app.listen();
  app.exit(null, 'SIGKILL');
  app.time.advance(1_000);
  assert.equal(app.starts.length, 2);
  app.write('[gian] fatal host error: open storage: database is locked');
  app.exit(1);
  assert.equal(app.pages(), 1);
  app.time.advance(60 * 60_000);
  assert.equal(app.starts.length, 2);
});

test('a Host that ends in the middle of a migration is not started again', t => {
  for (const line of ['[gian] legacy-import: importing sessions 10/100', '[gian] applied migration 0010_example.sql']) {
    const app = desktop(t);
    app.start(line);
    app.exit(null, 'SIGKILL');
    app.time.advance(60 * 60_000);
    assert.equal(app.starts.length, 1);
    assert.equal(app.pages(), 1);
  }
});

test('a Host that somebody stopped stays stopped, and the page is shown', t => {
  for (const [code, signal] of [[0, null], [null, 'SIGTERM']] as const) {
    const app = desktop(t);
    app.start();
    app.listen();
    app.exit(code, signal);
    assert.equal(app.pages(), 0, 'not before it is clear that the app stays');
    app.time.advance(HOST_STOPPED_PAGE_DELAY_MS);
    assert.deepEqual(app.reasons, ['stopped']);
    app.time.advance(60 * 60_000);
    assert.equal(app.starts.length, 1);
    assert.equal(app.pages(), 1);
    assert.match(app.messages.join('\n'), /was stopped/);
    // "Try again" starts it, and a crash is still handled like any other.
    app.start();
    app.listen();
    app.exit(2);
    app.time.advance(1_000);
    assert.equal(app.starts.length, 3);
  }
});

test('no page when the app itself stops the Host, or starts another one', async t => {
  const quits = desktop(t);
  quits.start();
  quits.listen();
  quits.quitGate.intercept(quits.child(), { onReleased: () => {}, onBlocked: () => {} });
  quits.exit(0);
  quits.time.advance(60 * 60_000);
  assert.equal(quits.pages(), 0);

  // The system ends the Host first, and the app a moment later.
  const loggedOut = desktop(t);
  loggedOut.start();
  loggedOut.listen();
  loggedOut.exit(0);
  loggedOut.time.advance(HOST_STOPPED_PAGE_DELAY_MS - 1);
  loggedOut.quit();
  loggedOut.time.advance(60 * 60_000);
  assert.equal(loggedOut.pages(), 0);

  const updates = desktop(t);
  updates.start();
  updates.listen();
  const replacement = updates.replacementGate.run(updates.child(), () => true);
  updates.exit(0);
  assert.equal(await replacement, 'started');
  updates.time.advance(60 * 60_000);
  assert.equal(updates.pages(), 0);

  const restarts = desktop(t);
  restarts.start();
  restarts.listen();
  restarts.exit(0);
  restarts.time.advance(500);
  restarts.start();
  restarts.time.advance(60 * 60_000);
  assert.equal(restarts.pages(), 0);
});

test('nothing starts while the app quits', async t => {
  const app = desktop(t);
  app.start();
  app.listen();
  let released = 0;
  assert.equal(app.quitGate.intercept(app.child(), { onReleased: () => { released += 1; }, onBlocked: () => {} }), true);
  app.exit(null, 'SIGKILL');
  app.time.advance(60 * 60_000);
  assert.equal(app.starts.length, 1);
  assert.equal(app.pages(), 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(released, 1);

  // The Host crashed, and the user quits before it starts again.
  const other = desktop(t);
  other.start();
  other.listen();
  other.exit(2);
  other.quit();
  other.time.advance(60 * 60_000);
  assert.equal(other.starts.length, 1);

  // A Host that is stopped while it still starts exits with 1.
  const early = desktop(t);
  early.start();
  early.quit();
  early.exit(1);
  assert.equal(early.pages(), 0);
});

test('nothing starts while an update replaces the app, but afterwards if that failed', async t => {
  const app = desktop(t);
  app.start();
  app.listen();
  app.exit(2);
  let finish!: (started: boolean) => void;
  const replacement = app.replacementGate.run(null, () => new Promise<boolean>(resolve => { finish = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  app.time.advance(60 * 60_000);
  assert.equal(app.starts.length, 1);
  finish(false);
  assert.equal(await replacement, 'failed');
  app.time.advance(1_000);
  assert.equal(app.starts.length, 2);
});

test('the Host that an update stops is not started again', async t => {
  const app = desktop(t);
  app.start();
  app.listen();
  const replacement = app.replacementGate.run(app.child(), () => true);
  app.exit(null, 'SIGKILL');
  assert.equal(await replacement, 'started');
  app.time.advance(60 * 60_000);
  assert.equal(app.starts.length, 1);
  assert.equal(app.pages(), 0);
});

test('a manual start replaces the planned one', t => {
  const app = desktop(t);
  app.start();
  app.listen();
  app.exit(2);
  app.time.advance(500);
  app.start();
  app.listen();
  app.time.advance(60_000);
  assert.equal(app.starts.length, 2);
  assert.equal(app.running(), true);
  // The planned one doesn't count either.
  app.exit(2);
  app.time.advance(1_000);
  assert.equal(app.starts.length, 3);
});

test('a missing program leads to the page', t => {
  const app = desktop(t);
  app.start();
  app.listen();
  app.exit(2);
  app.breakProgram();
  app.time.advance(60 * 60_000);
  assert.equal(app.pages(), 1);
  assert.match(app.messages.join('\n'), /could not be started: the program is missing/);
});
