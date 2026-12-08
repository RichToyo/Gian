import test from 'node:test';
import assert from 'node:assert/strict';
import * as schema from '../dist/bot-channel.js';
import * as fixtures from '../dist/bot-channel-fixtures.js';

test('all scenes validate, with stable root, summary and excerpt references', () => {
  schema.channelPageSchema.parse(fixtures.channelScene);
  schema.backgroundPageSchema.parse(fixtures.backgroundScene);
  schema.backgroundDetailSchema.parse(fixtures.memoryDetailScene);
  fixtures.needsYouScene.forEach(item => schema.focusSchema.parse(item.focus));
  for (const thread of Object.values(fixtures.threadScenes)) {
    schema.threadPageSchema.parse(thread);
    assert.deepEqual(fixtures.channelScene.items.find(x => x.id === thread.root.id), thread.root);
    assert.equal(thread.items.length, thread.root.summary.replyCount);
    assert.equal(thread.items.filter(x => x.seq > thread.readThrough && x.attention === 'thread').length, thread.root.summary.newCount);
    assert.ok(thread.items.every(x => x.destination.rootId === thread.root.id));
  }
  for (const excerpt of fixtures.channelScene.items.filter(x => x.kind === 'excerpt')) {
    const results = fixtures.threadScenes[excerpt.originRootId].items.filter(x => x.kind === 'result');
    assert.equal(results.length, 1);
    assert.equal(results[0].id, excerpt.originEntryId);
    assert.equal(results[0].outcome, excerpt.outcome);
    assert.throws(() => schema.excerptSchema.parse({ ...excerpt, countsAsUnread: true }));
  }
});

test('page traversal is bounded, ordered and disjoint', () => {
  const pages = fixtures.longHistoryScene();
  const rows = pages.reverse().flatMap(p => schema.channelPageSchema.parse(p).items);
  assert.equal(new Set(rows.map(r => r.id)).size, 150);
  assert.deepEqual(rows.map(r => r.seq), Array.from({ length: 150 }, (_, i) => i + 1));
  assert.throws(() => schema.channelPageSchema.parse({ ...pages[0], items: rows }));
  assert.throws(() => schema.pageQuerySchema.parse({ cursor: 'next', around: 'here' }));
  assert.throws(() => schema.reactionSchema.parse({ emoji: '✅', actorId: 'owner', approved: true }));
  assert.throws(() => schema.destinationSchema.parse({ scope: 'thread', botId: 'release' }));
});

test('public TypeScript shapes preserve root and terminal invariants', async () => {
  const { execFileSync } = await import('node:child_process');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const source = new URL('./types/bot-channel.ts', import.meta.url);
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit', '--strict',
    '--skipLibCheck', '--module', 'NodeNext', '--target', 'ES2022', source.pathname]);
});

test('completion adds one silent result and excerpt and preserves prior thread-new', () => {
  const before = fixtures.threadScenes.checkout;
  const after = schema.threadPageSchema.parse(fixtures.completedThreadScene);
  const channel = schema.channelPageSchema.parse(fixtures.completedChannelScene);
  const excerpt = channel.items.at(-1);
  assert.equal(excerpt.originEntryId, after.items.at(-1).id);
  assert.equal(after.root.id, before.root.id);
  assert.equal(after.root.summary.newCount, before.root.summary.newCount);
  assert.equal(after.items.length, before.items.length + 1);
  assert.equal(after.root.summary.questionCount, 0);
});

test('requests, fence and change hints have versioned bounds', () => {
  const reply = { clientKey: 'reply-12', text: '', items: [{ type: 'localImage', path: 'upload.png' }] };
  assert.deepEqual(schema.threadReplyRequestSchema.parse(reply), reply);
  assert.throws(() => schema.threadReplyRequestSchema.parse({ ...reply, items: [] }));
  assert.throws(() => schema.threadReplyRequestSchema.parse({ ...reply, botId: 'foreign' }));
  assert.throws(() => schema.readRequestSchema.parse({ epoch: 'epoch', throughSeq: 5, deliveredThrough: 4 }));
  const changed = { type: 'bot.channel.changed', version: 1, botId: 'bot', epoch: 'epoch', baseRevision: 1,
    revision: 2, changedEntryIds: ['result', 'excerpt'], rootIds: ['job'], scopes: ['channel', 'thread'], reset: false };
  assert.deepEqual(schema.changedSchema.parse(changed), changed);
  assert.throws(() => schema.changedSchema.parse({ ...changed, changedEntryIds: Array(101).fill('id') }));
});

test('owner attention, origin receipts and timeline decoration work from page data alone', () => {
  const { channelScene, advancedChannelScene, completedChannelScene, alsoSentResult, threadScenes, changeNotices } = fixtures;
  const byId = (page, id) => page.items.find(row => row.id === id);
  assert.ok(channelScene.readThrough > 0);
  assert.equal(channelScene.items.find(row => row.attention === 'channel' && row.seq > channelScene.readThrough).id, 'window-question');
  assert.ok(new Set(channelScene.items.map(row => new Date(row.createdAt).toISOString().slice(0, 10))).size > 1);
  assert.ok(byId(channelScene, 'request').reactions.some(r => r.actorId === channelScene.viewerActorId));
  assert.equal(byId(channelScene, 'request').receipt, 'picked_up');
  assert.equal(byId(completedChannelScene, 'request').receipt, 'done');
  const failed = byId(channelScene, 'failed-owner');
  assert.ok(failed.receiptDetail);
  assert.throws(() => schema.messageSchema.parse({ ...failed, receipt: 'done' }));
  schema.retryRequestSchema.parse({ clientKey: 'second-attempt', expectedRevision: failed.revision });
  schema.retryResultSchema.parse({ version: 1, deliveryId: 'second', entry: { ...failed, receipt: 'pending', receiptDetail: null } });
  schema.replyResultSchema.parse(alsoSentResult);
  assert.deepEqual(byId(channelScene, alsoSentResult.mirror.id), alsoSentResult.mirror);
  const origin = byId(threadScenes.checkout, alsoSentResult.mirror.originEntryId);
  for (const key of ['author', 'text', 'reactions', 'attachments', 'receipt', 'receiptDetail']) {
    assert.deepEqual(alsoSentResult.mirror[key], origin[key]);
  }
  const timeline = threadScenes.checkout.items.filter(row => row.kind === 'timeline');
  assert.equal(new Set(timeline.map(row => row.event)).size, 5);
  assert.equal(new Set(timeline.map(row => row.tone)).size, 7);
  const pages = [channelScene, advancedChannelScene, completedChannelScene];
  for (const [i, hint] of changeNotices.entries()) {
    schema.changedSchema.parse(hint);
    const next = schema.channelPageSchema.parse(pages[i + 1]);
    assert.equal(hint.baseRevision, pages[i].revision);
    assert.equal(hint.revision, next.revision);
    const changed = next.items.filter(row => row.revision !== byId(pages[i], row.id)?.revision);
    assert.ok(changed.every(row => hint.changedEntryIds.includes(row.id)));
    schema.entriesResultSchema.parse({ version: 1, revision: next.revision, epoch: next.epoch, items: changed });
  }
  assert.ok(byId(advancedChannelScene, 'packaging').step.index > byId(channelScene, 'packaging').step.index);
  assert.throws(() => schema.entriesQuerySchema.parse({ ids: Array(101).fill('root') }));
  for (const row of fixtures.needsYouScene) {
    const f = row.focus;
    const target = f.kind === 'channel_question' ? byId(channelScene, f.entryId) : byId(threadScenes[f.rootId], f.questionEntryId);
    assert.equal(row.id, target.target.askId ?? target.target.interactionId);
  }
});

test('every actionable fixture carries the original responder and its exact choice IDs', () => {
  for (const item of fixtures.needsYouScene) {
    const focus = item.focus;
    const question = focus.kind === 'channel_question'
      ? fixtures.channelScene.items.find(row => row.id === focus.entryId)
      : fixtures.threadScenes[focus.rootId].items.find(row => row.id === focus.questionEntryId);
    assert.deepEqual(item.response, question.response);
    assert.deepEqual(question.response.choices.map(choice => choice.label), question.options);
    assert.ok(question.response.choices.every(choice => choice.optionId !== choice.label));
    const wrong = item.kind === 'ask' ? { kind: 'decision', decision: 'decline', label: 'Skip' }
      : { kind: 'ask', optionId: 'ask/0', label: 'Skip' };
    assert.equal(schema.questionSchema.safeParse({ ...question, response: { inputs: [], choices: [wrong] } }).success, false);
  }
});
