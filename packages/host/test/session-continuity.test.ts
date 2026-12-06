import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ProxyProtocolError,
  replayEventSchemaUnion,
  type ReplayEvent,
} from '@gian/proxy-protocol';
import { ProtocolV2Host } from '../src/proxy/protocol-v2-session-client.js';
import { SessionEventCoordinator } from '../src/session/event-coordinator.js';
import { SessionHistoryStore } from '../src/session/history-store.js';
import { SessionRepository } from '../src/session/repository.js';
import { isNativeSessionMissing } from '../src/session/proxy-session-coordinator.js';
import {
  compileContinuationContext,
  decompileContextFromText,
  prependContinuationContext,
} from '../src/session/context-items.js';
import { openDatabase } from '../src/storage/db.js';

const here = dirname(fileURLToPath(import.meta.url));
const kimiFixture = join(here, 'fixtures', 'fake-kimi-proxy.mjs');

test('a late session.close does not detach a session that re-attached meanwhile', async () => {
  const host = new ProtocolV2Host({
    executor: 'kimi',
    entry: kimiFixture,
    pluginId: 'kimi',
    pluginVersion: '0.2.0',
    processScope: 'shared',
    dataDir: '/tmp/gian-continuity-close-race',
    hostVersion: '9.9.9',
    runtimeBin: '/unused/fake/kimi',
  });
  try {
    const facade = host.createSessionClient('host-close-race');
    await facade.createSession({ cwd: '/tmp' });
    assert.equal(facade.hasAttachedSession(), true);

    let releaseClose!: () => void;
    const closeGate = new Promise<void>(resolve => { releaseClose = resolve; });
    const request = host.request.bind(host);
    host.request = (async (method: string, params: unknown, options?: { timeoutMs?: number }) => {
      if (method === 'session.close') {
        await closeGate;
        return {};
      }
      return request(method as never, params, options);
    }) as typeof host.request;

    const closing = facade.closeSession();
    facade.attachFromSnapshot('stream-reattached', '/tmp');
    releaseClose();
    await closing;

    assert.equal(facade.streamId(), 'stream-reattached');
    assert.equal(facade.hasAttachedSession(), true);
  } finally {
    await host.shutdown();
  }
});

function replayTurn(
  sessionId: string,
  emittedAt: string,
  answer = 'Answer',
): ReplayEvent[] {
  const values = [
    { method: 'turn.started', data: {} },
    { method: 'input.recorded', data: { input: [{ type: 'text', text: 'Question' }] } },
    { method: 'content.completed', data: { contentId: 'content-1', kind: 'text', content: answer } },
    { method: 'turn.completed', data: { stopReason: 'completed' } },
  ];
  return values.map((value, index) => replayEventSchemaUnion.parse({
    method: value.method,
    eventId: `event-${index + 1}`,
    sessionId,
    replayStreamId: 'replay-1',
    sequence: index + 1,
    sourceTurnId: 'provider-turn-1',
    emittedAt,
    data: value.data,
  }));
}

test('replay identity ignores delivery facts, and real drift keeps the record and warns once', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gian-continuity-replay-'));
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });
  try {
    const db = openDatabase(dataDir);
    db.prepare(
      `INSERT INTO sessions
        (id, name, type, executor, approval_mode, status, archived,
         native_session_id, created_at, updated_at)
       VALUES ('session-1', 'Replay', 'coding', 'claude', 'ask', 'new', 0,
               'native-1', datetime('now'), datetime('now'))`,
    ).run();
    const coordinator = new SessionEventCoordinator(
      db,
      new SessionRepository(db),
      new SessionHistoryStore(db),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      null,
      {} as never,
      {} as never,
      { sendMessage: async () => undefined },
    );
    const persist = (events: ReplayEvent[]) => coordinator.persistKimiReplay(
      'session-1',
      events,
      '2026-08-10T01:00:00.000Z',
      'replay-1',
    );

    assert.deepEqual(persist(replayTurn('session-1', '2026-08-10T01:00:00.000Z')), { turns: 1, events: 4 });
    // The same events re-derived later carry a different emission time.
    assert.deepEqual(persist(replayTurn('session-1', '2026-08-10T09:30:00.000Z')), { turns: 0, events: 0 });
    assert.equal(warnings.filter(line => line.includes('differs from the persisted record')).length, 0);

    const drifted = replayTurn('session-1', '2026-08-10T01:00:00.000Z', 'Rewritten answer');
    assert.deepEqual(persist(drifted), { turns: 0, events: 0 });
    assert.deepEqual(persist(drifted), { turns: 0, events: 0 });
    assert.equal(
      warnings.filter(line => line.includes('event-3 differs from the persisted record')).length,
      1,
      'drift is logged once per event',
    );
    const contents = db.prepare(`SELECT data FROM events WHERE session_id = 'session-1'`).all() as Array<{ data: string }>;
    assert.ok(contents.some(row => row.data.includes('"Answer"')));
    assert.ok(!contents.some(row => row.data.includes('Rewritten answer')));
    db.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a continuation carries the conversation and decompiles back to the user text', () => {
  const context = compileContinuationContext('session-1', () => ({
    title: 'Planning',
    entries: [
      { role: 'user', text: 'What is the plan?' },
      { role: 'assistant', text: 'Ship on Friday.' },
    ],
  }));
  assert.ok(context);
  assert.match(context, /^Gian continues this conversation in a new Agent session/);
  assert.ok(context.includes('User:\nWhat is the plan?'));
  assert.ok(context.includes('Assistant:\nShip on Friday.'));
  assert.equal(compileContinuationContext('session-1', () => null), null);

  const items = prependContinuationContext(
    [{ type: 'localImage', path: '/tmp/a.png' }, { type: 'text', text: 'And the date?' }],
    context,
  );
  assert.deepEqual(items[0], { type: 'localImage', path: '/tmp/a.png' });
  const text = (items[1] as { type: 'text'; text: string }).text;
  assert.ok(text.endsWith('\n\nAnd the date?'));
  assert.deepEqual(decompileContextFromText(text), { text: 'And the date?', contextItems: [] });
  assert.deepEqual(
    prependContinuationContext([{ type: 'localImage', path: '/tmp/a.png' }], context)[0],
    { type: 'text', text: context },
  );
});

test('missing native sessions are recognized by domain code and by Proxy prose', () => {
  assert.equal(isNativeSessionMissing(new ProxyProtocolError(
    'NATIVE_SESSION_NOT_FOUND',
    'gone',
    false,
  )), true);
  assert.equal(isNativeSessionMissing(new Error('THREAD_NOT_FOUND: no rollout')), true);
  assert.equal(isNativeSessionMissing(new Error('Could not resume session abc')), true);
  assert.equal(isNativeSessionMissing(new ProxyProtocolError('RUNTIME_ERROR', 'auth', false)), false);
  assert.equal(isNativeSessionMissing(new Error('network down')), false);
});
