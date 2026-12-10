import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAttentionMessage, type AttentionMessage } from '@gian/shared';
import { openDatabase, type Db } from '../src/storage/db.js';
import {
  AttentionDispatcher,
  attentionMessageForChannelEntry,
  publishFreshSessionAttention,
} from '../src/session/attention.js';
import type { WsBroadcaster } from '../src/web/ws-broadcast.js';

function withTempDb(run: (db: Db) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'gian-r-ui4-'));
  const db = openDatabase(dir);
  try {
    run(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeBroadcaster() {
  const sent: AttentionMessage[] = [];
  const broadcaster = {
    broadcast(msg: unknown) {
      sent.push(msg as AttentionMessage);
    },
  } as unknown as WsBroadcaster;
  return { broadcaster, sent };
}

function seedDmSession(db: Db, botId: string, sessionId: string) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions(id, name, executor, agent_id, native_session_id, status, created_at, updated_at)
     VALUES(?, 'Planner', 'claude', 'claude', ?, 'idle', datetime('now'), datetime('now'))`,
  ).run(sessionId, `native-${sessionId}`);
  db.prepare(
    `INSERT INTO pa_bots(id, name, instructions, agent_id, session_id, created_at)
     VALUES(?, 'Planner', '', 'claude', ?, ?)`,
  ).run(botId, sessionId, now);
  const channelId = db.prepare<[string, string], string>(
    'SELECT channel_id FROM pa_dm_lifetimes WHERE bot_id=? AND session_id=?',
  ).pluck().get(botId, sessionId)!;
  const epoch = `epoch-${botId}`;
  db.prepare(
    `INSERT INTO pa_channel_epochs(epoch, bot_id, session_id, revision, ready)
     VALUES(?, ?, ?, 1, 1)`,
  ).run(epoch, botId, sessionId);
  db.prepare(
    `INSERT INTO turns(id, session_id, turn_number, status, created_at)
     VALUES(?, ?, 1, 'completed', datetime('now'))`,
  ).run(`turn-${botId}`, sessionId);
  return { channelId, epoch, turnId: `turn-${botId}` };
}

describe('R-UI4 channel_entry attention targets', () => {
  it('emits channel_entry with root_id=null for DM top-level posts and root_id for thread replies', () => {
    withTempDb(db => {
      const { channelId, epoch, turnId } = seedDmSession(db, 'bot-1', 'sess-bot-1');
      const now = Date.now();

      // Owner top-level post so the owner participates in this thread.
      db.prepare(
        `INSERT INTO pa_channel_entries(id, epoch, seq, revision, scope, root_id, kind, source_key, attention, body, created_at)
         VALUES('owner-root', ?, 1, 1, 'channel', NULL, 'message', 'owner:ev-1', 'none', '{"author":"owner","text":"hi"}', ?)`,
      ).run(epoch, now - 2000);

      // Bot top-level post.
      db.prepare(
        `INSERT INTO pa_channel_entries(id, epoch, seq, revision, scope, root_id, kind, source_key, attention, body, created_at)
         VALUES('bot-post', ?, 2, 2, 'channel', NULL, 'message', 'pub:1', 'channel', '{"author":"bot","text":"top level"}', ?)`,
      ).run(epoch, now - 1000);
      db.prepare('INSERT INTO pa_dm_notifications(entry_id, turn_id) VALUES(?, ?)').run('bot-post', turnId);

      // Bot thread reply under owner-root.
      db.prepare(
        `INSERT INTO pa_channel_entries(id, epoch, seq, revision, scope, root_id, kind, source_key, attention, body, created_at)
         VALUES('bot-reply', ?, 3, 3, 'thread', 'owner-root', 'reply', 'pub:2', 'thread', '{"author":"bot","text":"thread reply"}', ?)`,
      ).run(epoch, now);
      db.prepare('INSERT INTO pa_dm_notifications(entry_id, turn_id) VALUES(?, ?)').run('bot-reply', turnId);

      const { broadcaster, sent } = makeBroadcaster();
      const dispatcher = new AttentionDispatcher(broadcaster);
      dispatcher.publishConversationMessages(db);

      assert.equal(sent.length, 2);
      for (const frame of sent) {
        assert.equal(isAttentionMessage(frame), true, 'frame must satisfy closed shared attention schema');
      }

      assert.deepEqual(sent[0]!.target, {
        type: 'channel_entry',
        channel_id: channelId,
        epoch,
        root_id: null,
        entry_id: 'bot-post',
      });
      assert.deepEqual(sent[1]!.target, {
        type: 'channel_entry',
        channel_id: channelId,
        epoch,
        root_id: 'owner-root',
        entry_id: 'bot-reply',
      });
    });
  });

  it('dedupes channel_entry notifications emitted via publishChannelEntry', () => {
    const { broadcaster, sent } = makeBroadcaster();
    const dispatcher = new AttentionDispatcher(broadcaster);
    const now = Date.now();

    const topLevel = dispatcher.publishChannelEntry({
      sessionId: 'sess-bot-1',
      turn: 1,
      provider: 'claude',
      timestamp: now,
      title: 'Planner',
      channelId: 'dm-1',
      epoch: 'dm-epoch-1',
      rootId: null,
      entryId: 'msg-1',
    });
    const threadReply = dispatcher.publishChannelEntry({
      sessionId: 'sess-bot-1',
      turn: 1,
      provider: 'claude',
      timestamp: now + 100,
      title: 'Planner',
      channelId: 'dm-1',
      epoch: 'dm-epoch-1',
      rootId: 'msg-1',
      entryId: 'msg-2',
    });

    assert.ok(topLevel);
    assert.ok(threadReply);
    assert.equal(isAttentionMessage(topLevel), true);
    assert.equal(isAttentionMessage(threadReply), true);
    assert.deepEqual(sent.map(m => m.target), [
      {
        type: 'channel_entry',
        channel_id: 'dm-1',
        epoch: 'dm-epoch-1',
        root_id: null,
        entry_id: 'msg-1',
      },
      {
        type: 'channel_entry',
        channel_id: 'dm-1',
        epoch: 'dm-epoch-1',
        root_id: 'msg-1',
        entry_id: 'msg-2',
      },
    ]);

    // Duplicate delivery of same entry is deduped.
    const dup = dispatcher.publishChannelEntry({
      sessionId: 'sess-bot-1',
      turn: 1,
      provider: 'claude',
      timestamp: now + 100,
      title: 'Planner',
      channelId: 'dm-1',
      epoch: 'dm-epoch-1',
      rootId: 'msg-1',
      entryId: 'msg-2',
    });
    assert.equal(dup, null);
    assert.equal(sent.length, 2);
  });

  it('keeps Worker approval notifications on target.type === session', () => {
    withTempDb(db => {
      db.prepare(
        `INSERT INTO sessions(id, name, executor, agent_id, native_session_id, status, created_at, updated_at)
         VALUES('worker-sess-1', 'Worker Build', 'codex', 'codex', 'native-worker-1', 'running', datetime('now'), datetime('now'))`,
      ).run();
      const sent: AttentionMessage[] = [];
      publishFreshSessionAttention({
        db,
        claim: () => ({ emit: true }),
        broadcast: msg => sent.push(msg),
        fresh: {
          itemId: 'inbox-1',
          generation: 1,
          sessionId: 'worker-sess-1',
          interactionId: 'perm-42',
          turn: 3,
          sourceKind: 'session.approval',
          category: 'permission',
        },
      });
      assert.equal(sent.length, 1);
      assert.equal(isAttentionMessage(sent[0]!), true);
      assert.deepEqual(sent[0]!.target, {
        type: 'session',
        session_id: 'worker-sess-1',
        turn: 3,
        interaction_id: 'perm-42',
      });
    });
  });

  it('rejects invalid provider or empty ids in attentionMessageForChannelEntry', () => {
    assert.equal(attentionMessageForChannelEntry({
      sessionId: 's1',
      turn: 1,
      provider: 'INVALID PROVIDER' as never,
      timestamp: Date.now(),
      title: 'Test',
      channelId: 'c1',
      epoch: 'e1',
      rootId: null,
      entryId: 'm1',
    }), null);
    assert.equal(attentionMessageForChannelEntry({
      sessionId: 's1',
      turn: 0,
      provider: 'claude' as never,
      timestamp: Date.now(),
      title: 'Test',
      channelId: 'c1',
      epoch: 'e1',
      rootId: null,
      entryId: 'm1',
    }), null);
  });

  it('emits channel_entry from AttentionDispatcher.forHost().broadcast() for DM thread bot replies outside pa_dm_notifications', () => {
    withTempDb(db => {
      const { channelId, epoch, turnId } = seedDmSession(db, 'bot-2', 'sess-bot-2');
      const now = Date.now();

      // Owner-participated thread root + bot reply projected into pa_channel_entries for turn 1
      // (e.g. ask-answered / reaction wake with no pa_live_dm_turns row).
      db.prepare(
        `INSERT INTO pa_channel_entries(id, epoch, seq, revision, scope, root_id, kind, source_key, attention, body, created_at)
         VALUES('dm-root-2', ?, 1, 1, 'channel', NULL, 'message', 'owner:ev-2', 'none', '{"author":"owner","text":"check"}', ?)`,
      ).run(epoch, now - 1000);
      db.prepare(
        `INSERT INTO pa_channel_entries(id, epoch, seq, revision, scope, root_id, kind, source_key, attention, body, created_at)
         VALUES('dm-reply-2', ?, 2, 2, 'thread', 'dm-root-2', 'reply', ?, 'thread', '{"author":"bot","text":"done"}', ?)`,
      ).run(epoch, `assistant:${turnId}:msg-1`, now);
      db.prepare(
        `INSERT INTO pa_channel_turn_routes(epoch, turn_id, scope, root_id) VALUES(?, ?, 'thread', 'dm-root-2')`,
      ).run(epoch, turnId);

      // Ordinary non-bot coding session keeps target.type === 'session'.
      db.prepare(
        `INSERT INTO sessions(id, name, executor, agent_id, native_session_id, status, created_at, updated_at)
         VALUES('ordinary-sess', 'Coding', 'codex', 'codex', 'native-ord', 'idle', datetime('now'), datetime('now'))`,
      ).run();

      const { broadcaster, sent } = makeBroadcaster();
      const dispatcher = AttentionDispatcher.forHost(db, broadcaster);

      const botReplyNotice = dispatcher.broadcast({
        session_id: 'sess-bot-2',
        turn: 1,
        call_id: 'done-1',
        ts: now,
        provider: 'claude',
        event: 'message',
        data: {},
        display: { type: 'state.turn-completed', data: { turnId } },
      });
      assert.ok(botReplyNotice);
      assert.equal(isAttentionMessage(botReplyNotice), true);
      assert.deepEqual(botReplyNotice.target, {
        type: 'channel_entry',
        channel_id: channelId,
        epoch,
        root_id: 'dm-root-2',
        entry_id: 'dm-reply-2',
      });

      const ordinaryNotice = dispatcher.broadcast({
        session_id: 'ordinary-sess',
        turn: 1,
        call_id: 'done-2',
        ts: now + 1,
        provider: 'codex',
        event: 'message',
        data: {},
        display: { type: 'state.turn-completed', data: { turnId: 'ord-turn-1' } },
      });
      assert.ok(ordinaryNotice);
      assert.equal(ordinaryNotice.target?.type, 'session');
      assert.equal(sent.length, 2);
    });
  });
});
