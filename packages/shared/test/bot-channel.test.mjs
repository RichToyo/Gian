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

test('channel-keyed projections keep ordinary thread replies and private work in their own surfaces', async () => {
  const c = await import('../dist/conversations.js');
  const scene = fixtures.conversationScene();
  c.conversationDirectorySchema.parse(scene.directory);
  c.conversationThreadSchema.parse(scene.thread);
  c.conversationHistorySchema.parse(scene.history);
  c.conversationHintSchema.parse(scene.hint);
  c.conversationEventSchema.parse(scene.revoked);
  c.taskProjectionSchema.parse(scene.task);
  for (const row of [scene.thread.items[0], scene.task, scene.task.workers[0]]) {
    assert.throws(() => c.conversationHistorySchema.parse({ ...scene.history, items: [row] }));
  }
  assert.throws(() => c.conversationThreadSchema.parse({ ...scene.thread, items: [{ ...scene.thread.items[0], rootId: 'other' }] }));
  assert.deepEqual(c.botReplyInputSchema.parse({ text: 'Ready' }), { text: 'Ready', also_send: false });
  assert.deepEqual(c.botReplyInputSchema.parse({ text: 'Ready', root_id: 'root-1' }), { text: 'Ready', root_id: 'root-1', also_send: false });
  assert.throws(() => c.botReplyInputSchema.parse({ text: 'Ready', root_id: '' }));
  assert.throws(() => c.botReplyInputSchema.parse({ text: 'Ready', channel_id: 'elsewhere' }));
  assert.throws(() => c.botNewPostInputSchema.parse({ text: 'Ready' }));
  assert.deepEqual(c.threadReplyAttention({ authorKind: 'bot', ownerParticipated: true, alsoSend: false }),
    { rootUnread: true, conversationAttention: true });
  const paired = { viewer: 'paired', deviceId: 'phone', readGrant: true, visibleDmIds: new Set(['inbox-dm']), visibleGroupIds: new Set() };
  const group = scene.directory.items[0];
  assert.equal(c.pairedChannelReadable(paired, group), false);
  paired.visibleGroupIds.add(group.channelId);
  assert.equal(c.pairedChannelReadable(paired, group), true);
  assert.equal(c.pairedChannelReadable({ ...paired, readGrant: false }, group), false);
  paired.visibleGroupIds.clear();
  assert.equal(c.pairedChannelReadable(paired, group), false);
  assert.equal(c.canShowConversationHint(scene.hint, 600999), false);
  assert.equal(c.canShowConversationHint(scene.hint, 601000), true);
  assert.equal(c.canShowConversationHint({ ...scene.hint, dismissed: true }, 601001), false);
  assert.equal(c.matchesHintName('ask Inbox', 'Inbox'), true);
  for (const text of ['check my inbox', 'ask Inboxer', 'ÜberInbox']) assert.equal(c.matchesHintName(text, 'Inbox'), false);
});

test('group operations are inert until ready and reject actor injection', async () => {
  const { groupMethodsForHost } = await import('../dist/conversations.js');
  assert.deepEqual(groupMethodsForHost(), {});
  const { membership, create } = groupMethodsForHost(true);
  create.parse({ title: 'Build', clientKey: 'create-1' });
  assert.throws(() => create.parse({ title: 'Build', clientKey: 'create-1', owner: 'other' }));
  assert.throws(() => membership.parse({ botId: 'new', action: 'invite' }));
});

test('context budget uses fresh occupancy or fallback and rotates between dispatches', async () => {
  const { decideBotRotation } = await import('../dist/bot-cost.js');
  const input = { nativeId: 'native', freshContextTokens: null, estimatedTokens: 101000,
    windowSafetyLimit: null, dispatchActive: true };
  assert.deepEqual(decideBotRotation(input), { basis: 'estimated', threshold: 100000, action: 'rotate_when_idle' });
  assert.deepEqual(decideBotRotation({ ...input, freshContextTokens: 2000 }), { basis: 'measured', threshold: 100000, action: 'continue' });
  assert.deepEqual(decideBotRotation({ ...input, windowSafetyLimit: 40000, dispatchActive: false }),
    { basis: 'estimated', threshold: 40000, action: 'rotate_now' });
});

test('local channel-keyed socket frames discriminate subscription and invalidation', async () => {
  const { conversationSocketSchemas } = await import('../dist/conversations.js');
  const event = { ...fixtures.conversationScene().revoked, version: 1, type: 'channels.changed' };
  conversationSocketSchemas[event.type].parse(event);
  const subscription = { type: 'channels.subscribe', version: 1, channelId: event.channelId,
    epoch: event.epoch, rootId: null, lastRevision: event.revision };
  conversationSocketSchemas[subscription.type].parse(subscription);
  assert.throws(() => conversationSocketSchemas[subscription.type].parse(event));
});

test('persisted hint reads bind the owner page, visible IDs, root and current membership', async () => {
  const { groupMethodsForHost, projectVisibleGroupHints } = await import('../dist/conversations.js');
  const hint = fixtures.conversationScene().hint;
  const request = { channelId: hint.channelId, epoch: hint.epoch, rootId: null, messageIds: [hint.messageId] };
  const page = { ...request, revision: 7, groupsReady: true, authorizedViewer: 'owner', kind: 'group',
    visibleMessageIds: new Set(request.messageIds), currentBotIds: new Set(hint.candidateBotIds) };
  assert.equal(groupMethodsForHost().readHints, undefined);
  groupMethodsForHost(true).readHints.parse(request);
  const records = [hint, { ...hint, rootId: 'other' }, { ...hint, channelId: 'elsewhere' }];
  const read = (context = page) => projectVisibleGroupHints(request, context, records);
  assert.deepEqual(read().hints, [hint]);
  assert.deepEqual(read().hints, [hint]); // reload does not advance lastShownAt
  for (const extra of [{ epoch: 'retired' }, { rootId: 'wrong' }, { kind: 'dm' }, { groupsReady: false },
    { authorizedViewer: 'member' }, { authorizedViewer: 'paired' }, { visibleMessageIds: new Set() }]) {
    assert.throws(() => read({ ...page, ...extra }));
  }
  const device = { viewer: 'paired', deviceId: 'phone', readGrant: true, visibleDmIds: new Set(), visibleGroupIds: new Set([hint.channelId]) };
  assert.deepEqual(read({ ...page, authorizedViewer: device }).hints, [hint]);
  device.visibleGroupIds.clear();
  assert.throws(() => read({ ...page, authorizedViewer: device }));
  const dismissed = { ...hint, rootId: 'thread', dismissed: true };
  const result = projectVisibleGroupHints({ ...request, rootId: 'thread' }, { ...page, rootId: 'thread',
    currentBotIds: new Set() }, [dismissed]);
  assert.deepEqual(result.hints, [{ ...dismissed, candidateBotIds: [] }]);
});

test('local read/write registry validates DM and group projections at operation boundaries', async () => {
  const { conversationLocalMethods: methods } = await import('../dist/conversations.js');
  const scene = fixtures.conversationScene();
  methods.list.result.parse(scene.directory);
  methods.thread.result.parse(scene.thread);
  methods.history.result.parse(scene.history);
  methods.task.result.parse(scene.task);
  assert.throws(() => methods.history.params.parse({ channelId: 'c', rootId: 'thread' }));
  assert.throws(() => methods.thread.params.parse({ channelId: 'c' }));
});

test('followed threads use global activity order and count unread threads across pages', async () => {
  const { conversationLocalMethods, conversationRoutes, conversationSocketSchemas, followedThreadsPageSchema } =
    await import('../dist/conversations.js');
  const scene = fixtures.conversationScene();
  const dm = followedThreadsPageSchema.parse(scene.followedThreads);
  const all = conversationLocalMethods.followedThreads.result.parse(scene.followedThreadsWithGroups);
  assert.deepEqual(dm.items.map(i => i.channelKind), ['dm', 'dm']);
  assert.deepEqual(all.items.map(i => i.channelKind), ['dm', 'group', 'dm']);
  assert.equal(all.unreadThreadCount, 2);
  assert.equal(all.items[0].root.summary.unreadReplyCount, 2);
  assert.ok(all.items[0].root.summary.latestReply.excerpt);
  followedThreadsPageSchema.parse({ ...all, items: [all.items[0]], nextCursor: 'page-two' });
  for (const patch of [{ items: [...all.items].reverse() }, { items: [all.items[0], all.items[0]] },
    { unreadThreadCount: 0 }, { items: [{ ...all.items[0], lastActivityAt: 10 }] }]) {
    assert.throws(() => followedThreadsPageSchema.parse({ ...all, ...patch }));
  }
  assert.throws(() => conversationLocalMethods.followedThreads.params.parse({ unreadOnly: true }));
  assert.equal(conversationRoutes.setFollowing, 'PUT /api/pa/followed-threads');
  for (const following of [true, false]) {
    const params = { channelId: 'dm', epoch: 'epoch', rootId: 'root', following };
    const mutation = conversationLocalMethods.setFollowing;
    mutation.params.parse({ params, idempotency_key: 'stable' });
    mutation.result.parse({ ...params, revision: 2 });
    for (const invalid of [{ params }, { params, idempotency_key: ' ' },
      { params: { ...params, actorId: 'other' }, idempotency_key: 'stable' }]) {
      assert.throws(() => mutation.params.parse(invalid));
    }
  }
  const changed = { type: 'threads.followed.changed', version: 1, revision: 4 };
  conversationSocketSchemas[changed.type].parse(changed);
  assert.throws(() => conversationSocketSchemas[changed.type].parse({ ...changed, rootId: 'hidden' }));
});

test('the thread and Tasks link and answer the same occurrence without supplying private routing IDs', async () => {
  const { conversationLocalMethods: methods, conversationRoutes, routeConversationDecisionAnswer: route } =
    await import('../dist/conversations.js');
  const scene = fixtures.conversationScene();
  const card = methods.task.result.parse(scene.task).ownerDecision;
  const { root, items } = methods.thread.result.parse(scene.thread);
  assert.deepEqual(items.find(row => row.id === card.target.entryId).decision, card);
  assert.equal(card.target.rootId, root.id);
  assert.equal(conversationRoutes.answerDecision, 'POST /api/pa/decisions/:occurrenceId/answer');
  const request = methods.answerDecision.params.parse(scene.decisionAnswer);
  const backing = { type: 'approval', sessionId: 'worker', interactionId: 'private' };
  const pending = { ...card, backing };
  assert.deepEqual(route(request, pending), { ...backing, decision: 'allow_once', answers: {}, nativeOptionId: 'once' });
  methods.answerDecision.result.parse({ target: card.target, occurrenceId: card.occurrenceId, revision: 2, answered: true });
  for (const field of ['channelId', 'epoch', 'rootId', 'entryId']) {
    assert.throws(() => route(request, { ...pending, target: { ...card.target, [field]: 'moved' } }));
  }
  assert.throws(() => route(request, { ...pending, occurrenceId: 'superseded' }));
  assert.throws(() => methods.answerDecision.params.parse({ params: request.params }));
  assert.throws(() => methods.answerDecision.params.parse({ ...request, params: { ...request.params, interactionId: 'forged' } }));
  assert.throws(() => methods.answerDecision.params.parse({ ...request, params: { ...request.params, optionId: '' } }));
});

test('occurrence routing preserves exact ask and native options and original structured inputs', async () => {
  const { routeConversationDecisionAnswer: route } = await import('../dist/conversations.js');
  const { decisionAnswer: request, task: { ownerDecision: card } } = fixtures.conversationScene();
  const answer = (optionId, inputs = {}) => ({ ...request, params: { ...request.params, optionId, inputs } });
  const ask = { ...card, backing: { type: 'ask', askId: 'ask1' }, response: schema.askQuestionResponse('ask1', ['Same', 'Same']) };
  assert.deepEqual(route(answer('ask1/1'), ask), { type: 'ask', askId: 'ask1', optionId: 'ask1/1' });
  assert.throws(() => route(answer('Same'), ask));
  const answers = { confirmed: false, select: ['a', 'b'], note: 'exact text' };
  const inputs = ['boolean', 'multi_select', 'text'].map((type, n) => ({ id: Object.keys(answers)[n], type, label: '', required: true }));
  const backing = { type: 'approval', sessionId: 's', interactionId: 'i' };
  const pending = { ...card, backing, response: { ...card.response, inputs } };
  assert.deepEqual(route(answer('once', answers), pending), { ...backing, decision: 'allow_once', nativeOptionId: 'once', answers });
  const choice = { kind: 'decision', decision: 'decline', label: 'Deny' };
  assert.deepEqual(route(answer('decline'), { ...pending, response: { choices: [choice], inputs: [] } }),
    { ...backing, decision: 'decline', answers: {} });
  for (const invalid of [{ surprise: 'value' }, { select: { value: 'a' } }, { select: 'a' }, { confirmed: 1 }, { confirmed: 'false' }]) {
    assert.throws(() => route(answer('once', invalid), pending));
  }
  assert.throws(() => route(answer('once'), { ...pending, response: { inputs, choices: [...card.response.choices, ...card.response.choices] } }));
  assert.throws(() => route(answer('ask1/1'), { ...ask, backing }));
});

test('the Inbox DM fixture opens directly from the directory and the followed thread', async () => {
  const { conversationLocalMethods: methods } = await import('../dist/conversations.js');
  const scene = fixtures.conversationScene();
  const entry = methods.list.result.parse(scene.directory).items.find(row => row.kind === 'dm');
  const dm = scene.dm;
  assert.deepEqual(methods.list.result.parse(dm.directory).items, [entry]);
  const history = methods.history.result.parse(dm.history);
  const thread = methods.thread.result.parse(dm.thread);
  for (const page of [history, thread]) {
    assert.deepEqual([page.channelId, page.epoch], [entry.channelId, entry.epoch]);
  }
  const followed = scene.followedThreads.items.find(item => item.channelId === entry.channelId);
  assert.deepEqual(history.items, [thread.root]);
  assert.equal(thread.root.id, followed.root.id);
  assert.equal(thread.root.summary.replyCount, thread.items.length);
  assert.equal(thread.items.at(-1).id, followed.root.summary.latestReply.id);
  assert.deepEqual(entry.members.map(actor => actor.kind), ['owner', 'bot']);
  assert.ok(thread.items.every(row => entry.members.some(member => member.id === row.author.id)));
});

test('private Tasks activity preserves both speakers, ordering and scoped pagination', async () => {
  const { conversationLocalMethods: methods, conversationRoutes } = await import('../dist/conversations.js');
  const scene = fixtures.conversationScene();
  const task = methods.task.result.parse(scene.task);
  const activity = methods.taskActivity;
  assert.equal(conversationRoutes.taskActivity, 'GET /api/pa/bots/:botId/tasks/:taskId/activity');
  const page = activity.result.parse(task.activity);
  const query = { botId: page.botId, taskId: task.taskId, cursor: 'older-snapshot', limit: 2 };
  activity.params.parse(query);
  assert.throws(() => activity.params.parse({ ...query, limit: 101 }));
  assert.throws(() => activity.params.parse({ ...query, workerSessionId: 'other' }));
  assert.deepEqual(page.items.map(row => row.from.kind), ['bot', 'worker', 'worker']);
  const [bot, worker] = page.items;
  assert.deepEqual(activity.result.parse({ ...page, items: [bot], nextCursor: 'next' }).items, [bot]);
  for (const items of [[worker, bot], [bot, bot], [{ ...bot, from: worker.from, workerSessionId: 'other' }]]) {
    assert.throws(() => activity.result.parse({ ...page, items }));
  }
  assert.throws(() => methods.task.result.parse({ ...task, activity: { ...page, taskId: 'unrelated' } }));
  const { activity: _unused, ...oldTask } = task;
  methods.task.result.parse(oldTask);
  for (const row of page.items) {
    assert.throws(() => methods.history.result.parse({ ...scene.history, items: [row] }));
    assert.throws(() => methods.thread.result.parse({ ...scene.thread, items: [row] }));
  }
});

test('owner posts and thread replies accept the Worker composer document and bounded context items', async () => {
  const {conversationOwnerSendSchema} = await import('../dist/conversations.js');
  const input = {
    clientKey: 'send', text: '', context_items: [{type:'pastedText', id:'paste', text:'abc', lineCount:1, byteSize:3}],
    composer_document: {version:1, segments:[{type:'reference',referenceType:'context',id:'paste',label:'Pasted text'}]},
  };
  for (const route of [{action:'post'}, {action:'reply',rootId:'root',alsoSend:true}]) {
    const request = {channelId:'dm',epoch:'epoch',mentionedBotIds:[],...route,...input};
    assert.deepEqual(conversationOwnerSendSchema.parse(request), request);
    assert.throws(() => conversationOwnerSendSchema.parse({...request,context_items:Array(17).fill(input.context_items[0])}));
    assert.throws(() => conversationOwnerSendSchema.parse({...request,composer_document:{version:2,segments:[]}}));
  }
});
