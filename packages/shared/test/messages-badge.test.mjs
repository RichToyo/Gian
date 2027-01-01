// The number on the Dock and in the app. The Go Host counts the same table:
// packages/host-go/internal/storage/messages_badge_test.go.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { conversationBadge, isHidden, isInLater, isNotificationLevel, messagesBadgeCount } from '../dist/index.js';

const table = JSON.parse(readFileSync(new URL('./fixtures/messages-badge.json', import.meta.url), 'utf8'));

for (const row of table) {
  test(`the badge: ${row.name}`, () => {
    assert.equal(messagesBadgeCount(row.sessions, row.bots, row.conversations), row.badge);
  });
}

test('what the rows show adds up to what the conversations add to the Dock', () => {
  for (const { conversations } of table) {
    const rows = conversations.map(conversationBadge);
    assert.ok(rows.every(count => count >= 0));
    assert.equal(messagesBadgeCount([], [], conversations), rows.reduce((sum, count) => sum + count, 0));
  }
});

test('there are three levels', () => {
  assert.deepEqual(['all', 'mentions', 'none', 'loud', '', null, 1].map(isNotificationLevel), [true, true, true, false, false, false, false]);
});

test('a session that the Host keeps for itself counts only while it waits for the owner', () => {
  const session = (id, status, unread = 0) => ({ id, archived: 0, type: 'coding', status, unread, hidden: true });
  assert.equal(messagesBadgeCount([session('a', 'done', 1), session('b', 'running', 1), session('c', 'error', 1)], []), 0);
  assert.equal(messagesBadgeCount([session('a', 'done', 1), session('b', 'pending')], []), 1);
  assert.deepEqual(['new', 'running', 'pending', 'error', 'done'].filter(status => isHidden(session('a', status))), ['new', 'running', 'error', 'done']);
  // As the column of the TypeScript Host says it, and where Later is asked.
  assert.deepEqual([0, 1].map(hidden => isHidden({ hidden, status: 'done' })), [false, true]);
  assert.deepEqual([false, true].map(hidden => isInLater({ status: 'done', later_at: '2027-01-01T00:00:00Z', hidden })), [true, false]);
  // Its bot still counts through what it asks, as before.
  assert.equal(messagesBadgeCount([{ ...session('own', 'done'), type: 'manager' }], [{ sessionId: 'own', pausedAt: null, openAsks: 1 }]), 1);
});
