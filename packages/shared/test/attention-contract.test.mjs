import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  ATTENTION_EVENT_LABELS,
  AttentionBurstCoalescer,
  RuntimeContractError,
  attentionBurstKey,
  attentionSessionName,
  formatAttentionBurstBody,
  isAttentionMessage,
  messageRefCovers,
  messageRefId,
  parseAttentionLookup,
  parseAttentionServerFrame,
  safeAttentionSessionName,
} from '../dist/index.js';

const legacy = {
  type: 'attention',
  id: 'gian:s1:2:turn-completed:done',
  session_id: 's1',
  turn: 2,
  kind: 'turn-completed',
  timestamp: 100,
  title: 'Gian · Session completed',
  body: 'Turn 2 completed.',
  provider: 'codex',
};

const semantic = {
  type: 'attention',
  id: 'gian:s1:2:turn_complete',
  session_id: 's1',
  turn: 2,
  kind: 'turn-completed',
  timestamp: 100,
  title: 'Design notes',
  body: 'Turn complete',
  provider: 'codex',
  event: 'turn_complete',
  session_name: 'Design notes',
  target: { type: 'session', session_id: 's1', turn: 2, interaction_id: null },
  inbox_ref: { id: 'item-01', generation: 3 },
};

test('legacy attention rejects non-string kinds without coercion', () => {
  for (const kind of [[legacy.kind], { toString: null }]) {
    assert.throws(() => parseAttentionServerFrame({ ...legacy, kind }), RuntimeContractError);
  }
});

test('legacy attention stays valid and semantic frames require name, event, and target', () => {
  assert.deepEqual(parseAttentionServerFrame(legacy), legacy);
  assert.equal(safeAttentionSessionName('Design notes'), 'Design notes');
  assert.equal(safeAttentionSessionName(''), '');
  assert.equal(safeAttentionSessionName('/tmp/secret'), null);
  assert.equal(safeAttentionSessionName('~/repo'), null);
  assert.equal(attentionSessionName('  Design notes  '), 'Design notes');
  assert.equal(attentionSessionName('/tmp/secret'), '');
  assert.equal(safeAttentionSessionName(attentionSessionName('  Design notes  ')), 'Design notes');
  assert.equal(ATTENTION_EVENT_LABELS.plan_review_needed, 'Plan review needed');
  assert.deepEqual(parseAttentionServerFrame(semantic), semantic);
  assert.throws(() => parseAttentionServerFrame({ ...semantic, body: 'The agent finished turn 2.' }));
  assert.throws(() => parseAttentionServerFrame({ ...semantic, session_name: '/Users/a/repo', title: '/Users/a/repo' }));
  assert.throws(() => parseAttentionServerFrame({ ...semantic, kind: 'question' }));
  assert.throws(() => parseAttentionServerFrame({ ...semantic, inbox_ref: { id: 'item-01' } }));
  assert.throws(() => parseAttentionServerFrame({ ...legacy, inbox_ref: { id: 'item-01', generation: 1 } }));
  assert.throws(() => parseAttentionServerFrame({ ...semantic, transcript: 'secret' }));
  const opaqueId = `${(String.fromCodePoint(0x95ee)).repeat(600)}\u0000id /with space`;
  const sideChat = {
    ...semantic,
    target: {
      type: 'side_chat',
      parent_session_id: 'parent-1',
      sidechat_id: 'side-1',
      turn: 2,
      interaction_id: opaqueId,
    },
  };
  delete sideChat.inbox_ref;
  assert.equal(parseAttentionServerFrame(sideChat).target.interaction_id, opaqueId);
  assert.throws(() => parseAttentionServerFrame({
    ...sideChat,
    target: { ...sideChat.target, interaction_id: '' },
  }));
});

test('channel_entry attention target carries conversation and optional thread root/entry (R-UI4)', () => {
  const threadReply = {
    ...semantic,
    target: {
      type: 'channel_entry',
      channel_id: 'ch-dm-1',
      epoch: 'ep-1',
      root_id: 'msg-root-1',
      entry_id: 'msg-reply-2',
    },
  };
  delete threadReply.inbox_ref;
  assert.deepEqual(parseAttentionServerFrame(threadReply), threadReply);

  const topLevelPost = {
    ...threadReply,
    target: {
      type: 'channel_entry',
      channel_id: 'ch-group-1',
      epoch: 'ep-2',
      root_id: null,
      entry_id: 'msg-post-1',
    },
  };
  assert.deepEqual(parseAttentionServerFrame(topLevelPost), topLevelPost);

  // Reject missing entry_id, empty root_id, or unknown keys.
  assert.throws(() => parseAttentionServerFrame({
    ...threadReply,
    target: { ...threadReply.target, entry_id: '' },
  }));
  assert.throws(() => parseAttentionServerFrame({
    ...threadReply,
    target: { ...threadReply.target, root_id: '' },
  }));
  assert.throws(() => parseAttentionServerFrame({
    ...threadReply,
    target: { ...threadReply.target, bot_id: 'bot-1' },
  }));
});

test('schedule confirmation attention omits turn and keeps the confirmation target', () => {
  const confirmation = {
    type: 'attention',
    id: 'gian:attention:confirmation',
    session_id: 's1',
    kind: 'approval',
    timestamp: 100,
    title: 'Design notes',
    body: 'Approval needed',
    provider: 'codex',
    event: 'approval_needed',
    session_name: 'Design notes',
    target: { type: 'schedule_confirmation', confirmation_id: 'conf-1' },
    inbox_ref: { id: 'item-01', generation: 1 },
  };
  assert.equal('turn' in confirmation, false);
  assert.deepEqual(parseAttentionServerFrame(confirmation), confirmation);
  assert.throws(() => parseAttentionServerFrame({ ...confirmation, turn: 1 }));
  const missingRef = { ...confirmation };
  delete missingRef.inbox_ref;
  assert.throws(() => parseAttentionServerFrame(missingRef));
  assert.throws(() => parseAttentionServerFrame({
    ...confirmation,
    event: 'answer_needed',
    kind: 'question',
    body: 'Answer needed',
  }));
  assert.throws(() => parseAttentionServerFrame({
    ...confirmation,
    schedule: { schedule_id: 'sched', run_id: 'run' },
  }));
  const sessionWithoutTurn = { ...semantic };
  delete sessionWithoutTurn.turn;
  assert.throws(() => parseAttentionServerFrame(sessionWithoutTurn));
});

test('control and lookup frames carry ids and read state only', () => {
  const control = {
    type: 'attention:control',
    items: [{ id: 'item-01', generation: 3, revision: 4, read: true, terminal: false }],
  };
  assert.deepEqual(parseAttentionServerFrame(control), control);
  assert.throws(() => parseAttentionServerFrame({
    ...control,
    items: [{ ...control.items[0], title: 'Design notes' }],
  }));
  const lookup = { type: 'attention:lookup', refs: [{ id: 'item-01', generation: 3 }] };
  assert.deepEqual(parseAttentionLookup(lookup), lookup);
  assert.throws(() => parseAttentionLookup({
    type: 'attention:lookup',
    refs: Array.from({ length: 33 }, (_, index) => ({ id: `item-${index}`, generation: 1 })),
  }));
  assert.throws(() => parseAttentionServerFrame({
    type: 'attention:control',
    items: [{ id: 'item-01', generation: 3, revision: 1, read: true, terminal: false, summary: 'body' }],
  }));
});

test('burst coalescer keys non-urgent targets and respects window, clock skew, and capacity', () => {
  assert.equal(attentionBurstKey(legacy), null);
  assert.equal(attentionBurstKey({ ...semantic, inbox_ref: undefined }), 'session\0s1');
  assert.equal(attentionBurstKey(semantic), null, 'inbox-tracked notifications are not coalesced');
  assert.equal(attentionBurstKey({ ...semantic, kind: 'approval', inbox_ref: undefined }), null);
  assert.equal(attentionBurstKey({ ...semantic, kind: 'question', inbox_ref: undefined }), null);
  assert.equal(attentionBurstKey({ ...semantic, kind: 'error', inbox_ref: undefined }), null);
  assert.equal(
    attentionBurstKey({
      ...semantic,
      inbox_ref: undefined,
      target: { type: 'channel_entry', channel_id: 'c1', epoch: 'e1', root_id: null, entry_id: 'p1' },
    }),
    'channel_entry\0c1\0\0s1',
  );
  assert.equal(
    attentionBurstKey({
      ...semantic,
      inbox_ref: undefined,
      target: { type: 'channel_entry', channel_id: 'c1', epoch: 'e1', root_id: 'r1', entry_id: 'p2' },
    }),
    'channel_entry\0c1\0r1\0s1',
  );
  assert.equal(formatAttentionBurstBody(3), '3 new messages');

  const coalescer = new AttentionBurstCoalescer({ windowMs: 5_000, maxEntries: 2 });
  const d1 = coalescer.evaluate('k1', 'id-1', 1_000);
  assert.deepEqual(d1, { coalesced: false, notificationId: 'id-1', count: 1 });
  coalescer.record('k1', d1, 1_000);

  // Clock jumping backward starts a fresh burst instead of coalescing indefinitely.
  assert.deepEqual(coalescer.evaluate('k1', 'id-back', 500), { coalesced: false, notificationId: 'id-back', count: 1 });

  // Bounded LRU evicts oldest key when maxEntries is exceeded.
  coalescer.record('k2', coalescer.evaluate('k2', 'id-2', 2_000), 2_000);
  coalescer.record('k3', coalescer.evaluate('k3', 'id-3', 3_000), 3_000);
  assert.deepEqual(coalescer.evaluate('k1', 'id-4', 4_000), { coalesced: false, notificationId: 'id-4', count: 1 });
  assert.deepEqual(coalescer.evaluate('k2', 'id-5', 4_000), { coalesced: true, notificationId: 'id-2', count: 2 });
});

test('a message in the IM: its words, its place, and nothing else (v0.8.7)', () => {
  const message = {
    type: 'attention', id: 'im:m7', kind: 'message', event: 'mention', timestamp: 1, title: 'Robin mentioned you in #build', body: 'Ready', conversation: '#build',
    target: { type: 'channel_entry', channel_id: 'c1', epoch: '1', root_id: 'm3', entry_id: 'm7' }, inbox_ref: { id: messageRefId('c1', 'm3'), generation: 7 },
  };
  assert.equal(isAttentionMessage(message), true);
  const { conversation: _none, ...unnamed } = message;
  const wrong = {
    'no text': { ...message, body: '' }, 'too long a text': { ...message, body: 'x'.repeat(513) }, 'no conversation': unnamed,
    'another event': { ...message, event: 'turn_complete' }, 'a session behind it': { ...message, session_id: 's1' },
    'about a session': { ...message, target: { type: 'session', session_id: 's1', turn: 1 } }, 'an item of the inbox': { ...message, inbox_ref: { id: 'approval:1', generation: 7 } },
  };
  for (const [name, value] of Object.entries(wrong)) assert.equal(isAttentionMessage(value), false, name);
  assert.deepEqual([messageRefId('c1', null), messageRefId('c1', 'm3')], ['im:c1', 'im:c1/m3']);
  assert.deepEqual(['im:c1', 'im:c1/m3', 'im:c12', 'im:c12/m3'].map(id => messageRefCovers('im:c1', id)), [true, true, false, false]);
  // Joined by the place, whoever writes; a thread and its channel apart.
  const key = (root, id, generation = 7) => attentionBurstKey({ ...message, id, inbox_ref: { id: messageRefId('c1', root), generation } });
  assert.equal(key('m3', 'a'), key('m3', 'b', 8));
  assert.notEqual(key('m3', 'a'), key(null, 'a'));
});
