// The number on the Dock and in the app. The Go Host counts the same table:
// packages/host-go/internal/storage/messages_badge_test.go.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { conversationBadge, isNotificationLevel, messagesBadgeCount } from '../dist/index.js';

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
