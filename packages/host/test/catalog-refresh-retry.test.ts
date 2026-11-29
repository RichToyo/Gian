import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { CatalogRefreshController } from '../src/catalog/refresh.js';
import type { CatalogSnapshot } from '../src/catalog/types.js';

function snapshot(state: CatalogSnapshot['state']): CatalogSnapshot {
  return {
    index: null,
    sequence: null,
    files: null,
    state,
    etag: null,
    error: state === 'ready' ? null : { code: 'CATALOG_SYNC_FAILED', message: 'offline' },
  };
}

/** Answers each sync with the next state; the last one repeats. */
function scriptedClient(states: Array<CatalogSnapshot['state'] | 'throw'>) {
  const calls: number[] = [];
  const started = Date.now();
  return {
    calls,
    client: {
      async sync() {
        const state = states[Math.min(calls.length, states.length - 1)]!;
        calls.push(Date.now() - started);
        if (state === 'throw') throw new Error('network down');
        return snapshot(state);
      },
    },
  };
}

test('Catalog refresh retries a failed first sync soon, backing off, until it succeeds', async () => {
  const { calls, client } = scriptedClient(['error', 'throw', 'stale', 'ready']);
  const refresh = new CatalogRefreshController({
    sourceClient: client,
    intervalMs: 60_000,
    retryDelaysMs: [20, 40, 80],
  });
  refresh.start();
  try {
    await delay(400);
    // error → 20 ms → throw → 40 ms → stale → 80 ms → ready, then quiet until the interval.
    assert.equal(calls.length, 4);
    assert.ok(calls[1]! - calls[0]! >= 15, `first retry waited ${calls[1]! - calls[0]!} ms`);
    assert.ok(calls[3]! - calls[2]! >= 70, `third retry waited ${calls[3]! - calls[2]!} ms`);
  } finally {
    await refresh.stop();
  }
});

test('Catalog refresh repeats the last retry delay and never retries after stop', async () => {
  const { calls, client } = scriptedClient(['error']);
  const refresh = new CatalogRefreshController({
    sourceClient: client,
    intervalMs: 60_000,
    retryDelaysMs: [10, 30],
  });
  refresh.start();
  await delay(250);
  const whileRunning = calls.length;
  // 0, 10, 40, 70, 100 … ms: the 30 ms step keeps repeating.
  assert.ok(whileRunning >= 4 && whileRunning <= 10, `syncs while failing: ${whileRunning}`);
  assert.ok(calls[3]! - calls[2]! >= 25, `repeated delay was ${calls[3]! - calls[2]!} ms`);
  await refresh.stop();
  const afterStop = calls.length;
  await delay(100);
  assert.equal(calls.length, afterStop);
});

test('Catalog refresh leaves a healthy Catalog to the regular interval', async () => {
  const { calls, client } = scriptedClient(['ready']);
  const refresh = new CatalogRefreshController({
    sourceClient: client,
    intervalMs: 60_000,
    retryDelaysMs: [10],
  });
  refresh.start();
  await delay(100);
  await refresh.stop();
  assert.equal(calls.length, 1);
});

test('Catalog refresh skips retry delays that are not sooner than the interval', async () => {
  const { calls, client } = scriptedClient(['error']);
  const refresh = new CatalogRefreshController({
    sourceClient: client,
    intervalMs: 60_000,
    retryDelaysMs: [60_000],
  });
  refresh.start();
  await delay(100);
  await refresh.stop();
  assert.equal(calls.length, 1);
});
