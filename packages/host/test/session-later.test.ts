// Later (0.7 Messages, migration 109): a Done conversation the owner set
// aside, with an optional reminder. Covers set/clear, the refusal for any
// state but Done (WS, REST), leaving Later when the conversation runs
// again, the reminder (unread + out of Later + the finished-turn
// notification) and reminders that fell due while the Host was down.

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WSContext } from 'hono/ws';
import { isAttentionMessage, type ServerToClientMessage } from '@gian/shared';
import { openDatabase, type Db } from '../src/storage/db.js';
import {
  LaterReminders,
  SessionLaterError,
  setSessionLater,
  withLaterCleared,
} from '../src/session/later.js';
import type { SessionManager } from '../src/session/manager.js';
import { makeTestApp } from './fixtures/test-app.js';

delete process.env.GIAN_AUTH_REQUIRED;
delete process.env.GIAN_DESKTOP_TOKEN;
const { makeWsHandlers } = await import('../src/web/ws-handler.js');
const { WsBroadcaster } = await import('../src/web/ws-broadcast.js');

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function openTestDb(): { db: Db; dir: string; close: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'gian-later-'));
  const db = openDatabase(dir);
  return { db, dir, close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function insertSession(db: Db, id: string, status: string, extra: { name?: string; unread?: number } = {}): void {
  const wsId = `ws-${id}`;
  db.prepare('INSERT OR IGNORE INTO workspaces (id, name, path) VALUES (?, ?, ?)').run(wsId, wsId, `/tmp/${wsId}`);
  db.prepare(
    `INSERT INTO sessions (id, name, type, workspace_id, executor, native_session_id, status, unread, updated_at)
     VALUES (?, ?, 'coding', ?, 'codex', ?, ?, ?, '2026-12-01T08:00:00.000Z')`,
  ).run(id, extra.name ?? id, wsId, `native-${id}`, status, extra.unread ?? 0);
}

function laterRow(db: Db, id: string) {
  return db.prepare('SELECT later_at, later_remind_at, unread, updated_at, status FROM sessions WHERE id = ?')
    .get(id) as { later_at: string | null; later_remind_at: string | null; unread: number; updated_at: string; status: string };
}

class Capture {
  messages: ServerToClientMessage[] = [];
  private listeners = new Set<(message: ServerToClientMessage) => void>();
  broadcast(message: ServerToClientMessage): void {
    this.messages.push(message);
    for (const listener of this.listeners) listener(message);
  }
  onBroadcast(listener: (message: ServerToClientMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

class FakeClock {
  private listeners = new Set<() => void>();
  onPulse(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  pulse(): void {
    for (const listener of this.listeners) listener();
  }
}

test('Later: putting a Done conversation in Later marks it read, never reorders it, and clearing takes it out', () => {
  const { db, close } = openTestDb();
  try {
    insertSession(db, 's1', 'done', { unread: 1 });
    const capture = new Capture();
    const now = new Date('2026-12-05T10:00:00.000Z');
    const patch = setSessionLater(db, capture, 's1', { later: true }, () => now);
    assert.deepEqual(patch, { id: 's1', later_at: now.toISOString(), later_remind_at: null, unread: 0 });
    let row = laterRow(db, 's1');
    assert.equal(row.later_at, now.toISOString());
    assert.equal(row.later_remind_at, null);
    assert.equal(row.unread, 0, 'Later marks it read');
    assert.equal(row.updated_at, '2026-12-01T08:00:00.000Z', 'Later never bumps updated_at');
    assert.deepEqual(capture.messages, [{ type: 'session:updated', session: patch }]);

    // A reminder set later keeps the original time it went into Later.
    const later = new Date('2026-12-05T11:00:00.000Z');
    setSessionLater(db, capture, 's1', { later: true, remindAt: '2026-12-05T18:00:00+00:00' }, () => later);
    row = laterRow(db, 's1');
    assert.equal(row.later_at, now.toISOString());
    assert.equal(row.later_remind_at, '2026-12-05T18:00:00.000Z', 'stored in one ISO form');

    setSessionLater(db, capture, 's1', { later: false });
    row = laterRow(db, 's1');
    assert.equal(row.later_at, null);
    assert.equal(row.later_remind_at, null);
    assert.deepEqual(capture.messages.at(-1), {
      type: 'session:updated',
      session: { id: 's1', later_at: null, later_remind_at: null },
    });
  } finally {
    close();
  }
});

test('Later: only a Done conversation can go in; Running, Needs you and Failed are refused with SESSION_NOT_DONE', () => {
  const { db, close } = openTestDb();
  try {
    for (const status of ['running', 'pending', 'error', 'new']) {
      insertSession(db, `s-${status}`, status);
      const capture = new Capture();
      assert.throws(
        () => setSessionLater(db, capture, `s-${status}`, { later: true }),
        (error: unknown) => error instanceof SessionLaterError
          && error.code === 'SESSION_NOT_DONE'
          && error.status === 409,
      );
      assert.equal(laterRow(db, `s-${status}`).later_at, null);
      assert.equal(capture.messages.length, 0, 'a refusal broadcasts nothing');
      // Taking something out of Later is always allowed.
      setSessionLater(db, capture, `s-${status}`, { later: false });
    }
    assert.throws(
      () => setSessionLater(db, new Capture(), 'missing', { later: true }),
      (error: unknown) => error instanceof SessionLaterError && error.code === 'SESSION_NOT_FOUND',
    );
    insertSession(db, 'bad-time', 'done');
    assert.throws(
      () => setSessionLater(db, new Capture(), 'bad-time', { later: true, remindAt: 'tonight' }),
      (error: unknown) => error instanceof SessionLaterError && error.code === 'LATER_REMIND_INVALID',
    );
  } finally {
    close();
  }
});

test('Later: a conversation that leaves Done (any status writer) leaves Later, and its broadcast says so', () => {
  const { db, close } = openTestDb();
  try {
    insertSession(db, 's1', 'done');
    setSessionLater(db, new Capture(), 's1', { later: true, remindAt: '2026-12-06T09:00:00.000Z' });
    db.prepare("UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ?").run('2026-12-05T12:00:00.000Z', 's1');
    const row = laterRow(db, 's1');
    assert.equal(row.later_at, null);
    assert.equal(row.later_remind_at, null);
    // Finishing again does not put it back.
    db.prepare("UPDATE sessions SET status = 'done' WHERE id = ?").run('s1');
    assert.equal(laterRow(db, 's1').later_at, null);

    // A Done write keeps Later; other fields pass through untouched.
    insertSession(db, 's2', 'done');
    setSessionLater(db, new Capture(), 's2', { later: true });
    db.prepare("UPDATE sessions SET status = 'done', name = 'renamed' WHERE id = ?").run('s2');
    assert.notEqual(laterRow(db, 's2').later_at, null);

    assert.deepEqual(withLaterCleared({ id: 'x', status: 'running' }), {
      id: 'x', status: 'running', later_at: null, later_remind_at: null,
    });
    assert.deepEqual(withLaterCleared({ id: 'x', status: 'done' }), { id: 'x', status: 'done' });
    assert.deepEqual(withLaterCleared({ id: 'x', name: 'n' }), { id: 'x', name: 'n' });
  } finally {
    close();
  }
});

test('Later reminder: when due the conversation leaves Later, turns unread, and raises the finished-turn notification', () => {
  const { db, close } = openTestDb();
  try {
    insertSession(db, 's1', 'done', { name: 'Ship the fix' });
    db.prepare(
      "INSERT INTO turns (id, session_id, turn_number, status) VALUES ('t1', 's1', 1, 'done'), ('t2', 's1', 2, 'done')",
    ).run();
    insertSession(db, 's2', 'done', { name: 'Not yet' });
    setSessionLater(db, new Capture(), 's1', { later: true, remindAt: '2026-12-05T18:00:00.000Z' });
    setSessionLater(db, new Capture(), 's2', { later: true, remindAt: '2026-12-06T09:00:00.000Z' });

    let nowMs = Date.parse('2026-12-05T17:59:59.000Z');
    const capture = new Capture();
    const clock = new FakeClock();
    const reminders = new LaterReminders({ db, broadcaster: capture, clock, now: () => nowMs });
    reminders.start();
    clock.pulse();
    assert.equal(capture.messages.length, 0, 'nothing is due yet');
    assert.notEqual(laterRow(db, 's1').later_at, null);

    nowMs = Date.parse('2026-12-05T18:00:00.000Z');
    clock.pulse();
    const row = laterRow(db, 's1');
    assert.equal(row.later_at, null);
    assert.equal(row.later_remind_at, null);
    assert.equal(row.unread, 1);
    assert.equal(row.updated_at, '2026-12-01T08:00:00.000Z', 'a reminder does not reorder the list');
    assert.deepEqual(capture.messages[0], {
      type: 'session:updated',
      session: { id: 's1', later_at: null, later_remind_at: null, unread: 1 },
    });
    const attention = capture.messages[1];
    assert.ok(isAttentionMessage(attention), `a valid attention message: ${JSON.stringify(attention)}`);
    assert.equal(attention.type, 'attention');
    assert.equal(attention.kind, 'turn-completed');
    assert.equal((attention as { event?: string }).event, 'turn_complete');
    assert.equal(attention.session_id, 's1');
    assert.equal(attention.title, 'Ship the fix');
    assert.equal((attention as { turn: number }).turn, 2, 'opens the last turn');
    assert.equal(capture.messages.length, 2);
    // The other reminder is still waiting.
    assert.equal(laterRow(db, 's2').later_remind_at, '2026-12-06T09:00:00.000Z');

    // Once fired, it never fires again.
    clock.pulse();
    assert.equal(capture.messages.length, 2);

    // A reminder set while running is picked up on the next pulse.
    insertSession(db, 's3', 'done', { name: 'Soon' });
    setSessionLater(db, capture, 's3', { later: true, remindAt: '2026-12-05T18:30:00.000Z' });
    nowMs = Date.parse('2026-12-05T18:30:00.000Z');
    clock.pulse();
    assert.equal(laterRow(db, 's3').unread, 1);
    assert.equal(laterRow(db, 's3').later_at, null);
    reminders.stop();
  } finally {
    close();
  }
});

test('Later reminder: notifications follow the owner\'s setting; an archived conversation leaves Later quietly', () => {
  const { db, close } = openTestDb();
  try {
    insertSession(db, 'quiet', 'done');
    insertSession(db, 'archived', 'done');
    setSessionLater(db, new Capture(), 'quiet', { later: true, remindAt: '2026-12-05T09:00:00.000Z' });
    setSessionLater(db, new Capture(), 'archived', { later: true, remindAt: '2026-12-05T09:00:00.000Z' });
    db.prepare("UPDATE sessions SET archived = 1 WHERE id = 'archived'").run();
    const capture = new Capture();
    const kinds: string[] = [];
    const reminders = new LaterReminders({
      db,
      broadcaster: capture,
      clock: new FakeClock(),
      gate: kind => { kinds.push(kind); return false; },
      now: () => Date.parse('2026-12-05T10:00:00.000Z'),
    });
    reminders.start();
    assert.equal(laterRow(db, 'quiet').unread, 1, 'still unread with notifications off');
    assert.deepEqual(kinds, ['turn-completed']);
    assert.equal(capture.messages.filter(message => message.type === 'attention').length, 0);
    const archived = laterRow(db, 'archived');
    assert.equal(archived.later_at, null);
    assert.equal(archived.unread, 0);
    reminders.stop();
  } finally {
    close();
  }
});

test('Later over WS: session:set_later answers with the canonical update; refusals carry SESSION_NOT_DONE', async () => {
  const { db, close } = openTestDb();
  try {
    insertSession(db, 'done-1', 'done', { unread: 1 });
    insertSession(db, 'run-1', 'running');
    const broadcaster = new WsBroadcaster();
    const sessions = {
      setLater: (sessionId: string, input: { later: boolean; remindAt?: string | null }) =>
        setSessionLater(db, broadcaster, sessionId, input),
      async activateSession() {},
    } as unknown as SessionManager;
    const sent: Array<Record<string, unknown> & { type: string }> = [];
    const ws = {
      send: (value: string) => { sent.push(JSON.parse(value)); },
      close: () => {},
    } as unknown as WSContext;
    const handlers = makeWsHandlers({ sessions, broadcaster });
    handlers.onOpen(new Event('open'), ws);
    await handlers.onMessage({ data: JSON.stringify({ type: 'auth', token: 't' }) }, ws);
    sent.length = 0;

    await handlers.onMessage({ data: JSON.stringify({
      type: 'session:set_later', session_id: 'done-1', later: true,
      remind_at: '2026-12-06T09:00:00.000Z', request_id: 'r1',
    }) }, ws);
    assert.deepEqual(sent.map(frame => frame.type), ['session:updated', 'operation:result']);
    assert.equal((sent[0]!.session as { later_remind_at: string }).later_remind_at, '2026-12-06T09:00:00.000Z');
    assert.equal((sent[1] as { ok: boolean }).ok, true);
    assert.equal(laterRow(db, 'done-1').unread, 0);

    sent.length = 0;
    await handlers.onMessage({ data: JSON.stringify({
      type: 'session:set_later', session_id: 'run-1', later: true, request_id: 'r2',
    }) }, ws);
    assert.deepEqual(sent.map(frame => frame.type), ['error', 'operation:result']);
    assert.equal(sent[0]!.code, 'SESSION_NOT_DONE');
    assert.deepEqual((sent[1] as { error: { code: string } }).error.code, 'SESSION_NOT_DONE');
    assert.equal(laterRow(db, 'run-1').later_at, null);
  } finally {
    close();
  }
});

test('Later over REST: POST /api/sessions/:id/later sets and clears; 409 SESSION_NOT_DONE otherwise', async () => {
  const ctx = await makeTestApp();
  try {
    insertSession(ctx.db, 'done-1', 'done');
    insertSession(ctx.db, 'pending-1', 'pending');
    let res = await ctx.fetch('/api/sessions/done-1/later', {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ later: true, remind_at: '2026-12-06T09:00:00.000Z' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { session: { later_at: string; later_remind_at: string } };
    assert.ok(body.session.later_at);
    assert.equal(body.session.later_remind_at, '2026-12-06T09:00:00.000Z');
    // The session list carries the new fields.
    const list = await (await ctx.fetch('/api/sessions')).json() as Array<{ id: string; later_at?: string | null }>;
    assert.equal(list.find(session => session.id === 'done-1')?.later_at, body.session.later_at);

    res = await ctx.fetch('/api/sessions/pending-1/later', {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ later: true }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json() as { code: string }).code, 'SESSION_NOT_DONE');

    res = await ctx.fetch('/api/sessions/done-1/later', {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ later: false }),
    });
    assert.equal(res.status, 200);
    assert.equal(laterRow(ctx.db, 'done-1').later_at, null);

    res = await ctx.fetch('/api/sessions/nope/later', {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ later: true }),
    });
    assert.equal(res.status, 404);
    res = await ctx.fetch('/api/sessions/done-1/later', {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ later: 'yes' }),
    });
    assert.equal(res.status, 400);
  } finally {
    await ctx.cleanup();
  }
});

test('Later reminder: one that fell due while the Host was down fires when it starts', async () => {
  const ctx = await makeTestApp({
    beforeCreateApp: db => {
      insertSession(db, 'overdue', 'done');
      insertSession(db, 'future', 'done');
      db.prepare("UPDATE sessions SET later_at = ?, later_remind_at = ? WHERE id = 'overdue'")
        .run('2026-12-01T08:00:00.000Z', '2026-12-01T09:00:00.000Z');
      db.prepare("UPDATE sessions SET later_at = ?, later_remind_at = ? WHERE id = 'future'")
        .run('2026-12-01T08:00:00.000Z', '2999-01-01T09:00:00.000Z');
    },
  });
  try {
    const overdue = laterRow(ctx.db, 'overdue');
    assert.equal(overdue.later_at, null);
    assert.equal(overdue.later_remind_at, null);
    assert.equal(overdue.unread, 1);
    const future = laterRow(ctx.db, 'future');
    assert.equal(future.later_remind_at, '2999-01-01T09:00:00.000Z');
    assert.equal(future.unread, 0);
  } finally {
    await ctx.cleanup();
  }
});
