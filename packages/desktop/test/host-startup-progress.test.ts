import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bundledRuntimeCount, HostStartupProgress, runtimeDisplayName } from '../src/host-startup-progress.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'gian-startup-progress-'));
}

test('reports only Runtime preparation written after the Host started', () => {
  const dir = tempDir();
  try {
    const log = join(dir, 'desktop-host.log');
    writeFileSync(log, '[gian] provisioning claude 2.1.0 into /old/runtimes\n');
    let now = 1_000;
    const progress = new HostStartupProgress(log, 3, () => now);
    progress.start();
    assert.deepEqual(progress.poll(), { detail: null, step: 0, total: 3, elapsedMs: 0 });

    appendFileSync(log, '[gian] applied migration 097_remote_environment_removal.sql\n');
    assert.equal(progress.poll().detail, 'Updating your local data');

    appendFileSync(log, '[gian] provisioning claude 2.1.330 into /data/runtimes\n[gian] provisioning codex 0.171');
    now = 4_000;
    // The second line is still being written: only complete lines count.
    assert.deepEqual(progress.poll(), { detail: 'Preparing Claude Code', step: 1, total: 3, elapsedMs: 3_000 });

    appendFileSync(log, '.0 into /data/runtimes\n');
    assert.deepEqual(progress.poll(), { detail: 'Preparing Codex', step: 2, total: 3, elapsedMs: 3_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('knows how far a launch got', () => {
  const dir = tempDir();
  try {
    const log = join(dir, 'desktop-host.log');
    writeFileSync(log, '[gian] applied migration 0001.sql\n[gian] listening on http://host.example.test:1\n');
    const progress = new HostStartupProgress(log);
    progress.start();
    progress.poll();
    assert.deepEqual([progress.hasListened(), progress.hasMigrated()], [false, false]);
    appendFileSync(log, '[gian] applied migration 0002.sql\n');
    progress.poll();
    assert.deepEqual([progress.hasListened(), progress.hasMigrated()], [false, true]);
    appendFileSync(log, `[gian] listening on http://host.example.test:1\n${'a later line\n'.repeat(200_000)}`);
    progress.poll();
    assert.deepEqual([progress.hasListened(), progress.hasMigrated()], [true, true]);
    progress.start();
    assert.deepEqual([progress.hasListened(), progress.hasMigrated()], [false, false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing log and a truncated log do not break progress', () => {
  const dir = tempDir();
  try {
    const log = join(dir, 'logs', 'desktop-host.log');
    const progress = new HostStartupProgress(log);
    progress.start();
    assert.equal(progress.poll().detail, null);
    rmSync(dir, { recursive: true, force: true });
    const again = tempDir();
    const other = join(again, 'desktop-host.log');
    writeFileSync(other, 'x'.repeat(100));
    const rotated = new HostStartupProgress(other);
    rotated.start();
    writeFileSync(other, '[gian] provisioning grok 1.0.92 into /data/runtimes\n');
    assert.equal(rotated.poll().detail, 'Preparing Grok');
    rmSync(again, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('names every official Agent’s CLI as the app does', () => {
  assert.deepEqual(['minimax-code', 'pi', 'zcode', 'some-other'].map(runtimeDisplayName), ['MiniMax Code', 'Pi', 'ZCode', 'some-other']);
});

test('counts the Runtimes a GianDev bundle carries', () => {
  const dir = tempDir();
  try {
    const inventory = join(dir, 'runtime-assets.json');
    assert.equal(bundledRuntimeCount(inventory), null);
    writeFileSync(inventory, JSON.stringify({ runtimes: [{}, {}, {}, {}, {}, {}, {}] }));
    assert.equal(bundledRuntimeCount(inventory), 7);
    writeFileSync(inventory, '{');
    assert.equal(bundledRuntimeCount(inventory), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parses [gian] legacy-import progress lines into user-facing startup status', () => {
  const dir = tempDir();
  try {
    const log = join(dir, 'desktop-host.log');
    writeFileSync(log, '[gian] legacy-import: starting retain_days=30\n');
    let now = 5_000;
    const progress = new HostStartupProgress(log, 2, () => now);
    progress.start();
    // Lines before start() are ignored.
    assert.equal(progress.poll().detail, null);

    appendFileSync(log, '[gian] legacy-import: starting retain_days=30\n');
    assert.equal(progress.poll().detail, 'Migrating your local Gian data...');
    assert.equal(progress.isMigrationActive(), true);
    assert.equal(progress.getLastMigrationActivityAt(), 5_000);

    appendFileSync(log, '[gian] legacy-import: importing settings migrating settings, workspaces, and agents\n');
    now = 6_000;
    assert.equal(progress.poll().detail, 'Migrating your local Gian settings and workspaces...');
    assert.equal(progress.getLastMigrationActivityAt(), 6_000);

    appendFileSync(log, '[gian] legacy-import: importing sessions migrating sessions, turns, events, and artifacts\n');
    assert.equal(progress.poll().detail, 'Migrating your local Gian conversations...');

    appendFileSync(log, '[gian] legacy-import: importing events migrated 5000 events\n');
    now = 7_500;
    assert.equal(progress.poll().detail, 'Migrating your local Gian conversations...');
    assert.equal(progress.isMigrationActive(), true);
    assert.equal(progress.getLastMigrationActivityAt(), 7_500);

    appendFileSync(log, '[gian] legacy-import: importing artifacts migrated 500 artifact chunks (12 MiB)\n');
    assert.equal(progress.poll().detail, 'Migrating your local Gian conversations...');

    appendFileSync(log, '[gian] legacy-import: importing bots migrating schedules, bots, channels, and inbox\n');
    assert.equal(progress.poll().detail, 'Migrating your local Gian bots and channels...');

    appendFileSync(log, '[gian] legacy-import: verifying reconciling migrated tables and checking integrity\n');
    assert.equal(progress.poll().detail, 'Verifying your migrated Gian data...');

    appendFileSync(log, '[gian] legacy-import: copying files migrating bot memory, connectors, and attachments\n');
    assert.equal(progress.poll().detail, 'Migrating your local Gian bot memory and files...');

    appendFileSync(log, '[gian] legacy-import: complete imported 12 sessions (4 pruned)\n');
    now = 9_000;
    assert.deepEqual(progress.poll(), {
      detail: 'Finalizing your local Gian upgrade...',
      step: 0,
      total: 2,
      elapsedMs: 4_000,
    });
    assert.equal(progress.isMigrationActive(), false);
    assert.equal(progress.getLastMigrationActivityAt(), 9_000);
    assert.equal(progress.getMigrationEventCount(), 9);

    // Runtime provisioning still takes precedence once it begins.
    appendFileSync(log, '[gian] provisioning claude 2.1.330 into /data/runtimes\n');
    assert.deepEqual(progress.poll(), {
      detail: 'Preparing Claude Code',
      step: 1,
      total: 2,
      elapsedMs: 4_000,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
