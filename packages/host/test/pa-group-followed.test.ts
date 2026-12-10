import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import { followedThreadSchema } from '@gian/shared';
import { GroupManagement } from '../src/pa/groups/adapter.js';
import type { GroupCore, Scope } from '../src/pa/groups/adapter.js';
import { GroupFollowedThreads } from '../src/pa/groups/followed.js';

test('followed group slice filters before count, order and cursor; explicit unfollow survives new replies', (t) => {
  const fixture = conversationScene().followedThreadsWithGroups.items.find((i) => i.channelKind === 'group');
  const sample = followedThreadSchema.parse(fixture);
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(
    'CREATE TABLE pa_follow_receipts(request_key TEXT PRIMARY KEY,params TEXT,receipt TEXT); CREATE TABLE pa_conversations(id TEXT PRIMARY KEY); CREATE TABLE remote_devices(id TEXT PRIMARY KEY,revoked_at TEXT);',
  );
  db.exec(readFileSync(new URL('../migrations/117_pa_groups.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO remote_devices VALUES ('phone',NULL)");
  const rooms = ['build', 'secret'];
  for (const id of rooms) {
    db.prepare('INSERT INTO pa_conversations VALUES (?)').run(id);
    db.prepare('INSERT INTO pa_group_rooms(channel_id,epoch,title) VALUES (?,?,?)').run(id, 'epoch-' + id, id);
  }
  let revision = 0;
  const management = new GroupManagement(db, { position: (q: Scope) => ({ ...q, revision }) } as GroupCore);
  const source = new GroupFollowedThreads(management, {
    root: (q) => ({ root: { ...sample.root, id: q.rootId }, lastActivityAt: sample.lastActivityAt }),
    changed: () => ++revision,
  });
  const thread = (id: string) => ({ channelId: id, epoch: 'epoch-' + id, rootId: sample.root.id });
  const reply = { id: 'reply', author: 'bot', rootAuthor: 'owner', mentionsOwner: false } as const;
  db.transaction(() => rooms.forEach((id) => source.message(thread(id), reply)))();
  const owner = { kind: 'owner', id: 'owner-local' } as const;
  const paired = { kind: 'paired', deviceId: 'phone', readGrant: true } as const;
  assert.deepEqual(source.slice(paired, null, 1), { items: [], unreadThreadCount: 0 });
  const first = source.slice(owner, null, 1);
  assert.equal(first.items[0]!.channelId, 'build');
  assert.equal(first.items[0]!.followedReason, 'bot_replied_to_owner_post');
  assert.equal(first.unreadThreadCount, 2);
  const after = { lastActivityAt: sample.lastActivityAt, channelId: 'build', rootId: sample.root.id };
  assert.equal(source.slice(owner, after, 1).items[0]!.channelId, 'secret');
  db.prepare('INSERT INTO pa_group_device_visibility VALUES (?,?,?)').run('build', 'epoch-build', 'phone');
  assert.equal(source.slice(paired, null, 10).unreadThreadCount, 1);
  assert.deepEqual(source.slice(paired, after, 10).items, []);
  const request = { idempotency_key: 'off', params: { ...thread('build'), following: false } };
  const receipt = source.setFollowing(owner, request);
  db.transaction(() => source.message(thread('build'), reply))();
  assert.deepEqual(source.setFollowing(owner, request), receipt);
  assert.equal(source.slice(paired, null, 10).items.length, 0);
  assert.throws(
    () => source.setFollowing(owner, { ...request, params: { ...request.params, following: true } }),
    /Conflicting/,
  );
  source.setFollowing(owner, { idempotency_key: 'on', params: { ...thread('build'), following: true } });
  assert.equal(source.slice(paired, null, 10).items[0]!.followedReason, 'manual');
  db.prepare("DELETE FROM pa_group_device_visibility WHERE device_id='phone'").run();
  assert.deepEqual(source.slice(paired, null, 10), { items: [], unreadThreadCount: 0 });
});
