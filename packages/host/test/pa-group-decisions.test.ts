import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChannelMemberDirectory, ConversationEntryTarget, ConversationOrigin } from '@gian/shared';
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import { openDatabase } from '../src/storage/db.js';
import { PaStore } from '../src/pa/store.js';
import { createGroupHost } from '../src/pa/groups/index.js';
import type { GroupDecisionOccurrence } from '../src/pa/groups/decisions.js';
import type { GroupViewer } from '../src/pa/groups/timeline.js';

const owner = { kind: 'owner', id: 'owner-local' } as const;
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pa-group-decisions-'));
  const db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = new PaStore(db);
  const bot = store.createBot({ name: 'Inbox', agentId: 'agent' });
  const records = new Map<string, GroupDecisionOccurrence>();
  const wakes: ConversationOrigin[] = [];
  const directory: ChannelMemberDirectory = {
    exists: (id) => Boolean(store.getBot(id)),
    resolve: (ids) =>
      ids.flatMap((id) => {
        const b = store.getBot(id);
        return b ? [{ id: b.id, kind: 'local_bot' as const, displayName: b.name, status: 'idle' as const }] : [];
      }),
    listAssignableBots: () =>
      store.listBots().map((b) => ({ id: b.id, kind: 'local_bot' as const, displayName: b.name, status: 'idle' as const })),
  };
  const effects = {
    directory,
    ask() {
      throw Error('unexpected ask');
    },
    resolve() {
      throw Error('unexpected resolution');
    },
    assertActiveDispatch(o: ConversationOrigin) {
      assert.ok(wakes.includes(o));
    },
    enqueue(o: ConversationOrigin) {
      wakes.push(o);
    },
    invalidate() {},
    revoked() {},
    closeExchangePrompt() {},
    followedChanged() {
      return 1;
    },
  };
  const material: Parameters<typeof createGroupHost>[2] = {
    ownerName: 'Owner',
    mayReadAttachment: () => false,
    resolve: (q) => ({ text: q.text, plainText: q.text, attachments: [], mentionsOwner: false }),
    ownerOccurrence: (target) => records.get(target.entryId),
  };
  assert.equal(createGroupHost(db, effects, material), undefined);
  const h = createGroupHost(db, effects, material, true)!;
  const room = h.management.execute(owner, 'create', { title: 'Build', clientKey: 'create' });
  assert.ok('channelId' in room && 'epoch' in room);
  const q = { channelId: room.channelId, epoch: room.epoch };
  const member = (action: 'add' | 'remove', clientKey: string) =>
    h.management.execute(owner, 'membership', { ...q, botId: bot.id, action, clientKey });
  member('add', 'initial');
  h.publication.ownerSend(owner, {
    ...q,
    action: 'post',
    text: 'Review this',
    clientKey: 'root',
    mentionedBotIds: [bot.id],
  });
  const origin = wakes[0]!;
  const actor = { kind: 'bot', id: bot.id, origin } as const;
  const receipt = h.publication.botWrite(actor, 'pa.channel.reply', 'card', { text: 'A decision is ready' });
  const target: ConversationEntryTarget = {
    kind: 'channel_entry',
    ...q,
    rootId: receipt.rootId,
    entryId: receipt.entryId,
  };
  const { task, decisionAnswer } = conversationScene();
  const occurrence: GroupDecisionOccurrence = {
    ...task.ownerDecision,
    target,
    state: 'pending',
    dispatchId: origin.dispatchId,
    assignmentId: 'worker-assignment',
    backing: { type: 'approval', sessionId: 'private-session', interactionId: 'private-interaction' },
  };
  db.transaction(() => h.management.bindAssignment('worker-assignment', 'task', origin.dispatchId))();
  records.set(target.entryId, occurrence);
  const request = { ...decisionAnswer, params: { ...decisionAnswer.params, target } };
  const answer = (viewer: GroupViewer = owner, input: unknown = request) =>
    db.transaction(() => h.decisions.forAnswer(viewer, input)).immediate();
  const navigate = (viewer: GroupViewer = owner, to: ConversationEntryTarget = target) =>
    h.navigateDecision(viewer, occurrence.occurrenceId, to);
  return { h, db, bot, actor, target, member, records, occurrence, request, answer, navigate };
}

test('current owner decision selects the public card, exact thread and native action, including a top-level target', (t) => {
  const { h, target, actor, records, occurrence, navigate, answer, request } = fixture(t);
  const page = navigate();
  assert.deepEqual(page.items[0]?.decision, h.decisions.card(owner, target));
  assert.equal(page.items[0]?.decision?.occurrenceId, occurrence.occurrenceId);
  assert.doesNotMatch(JSON.stringify(page), /private-session|private-interaction|worker-assignment/);
  const selected = answer();
  assert.equal(selected.state, 'pending');
  if (selected.state === 'pending')
    assert.deepEqual(selected.action, {
      ...occurrence.backing,
      decision: 'allow_once',
      nativeOptionId: 'once',
      answers: {},
    });
  assert.throws(() => h.decisions.forAnswer(owner, request), /settlement transaction/);
  const top = h.publication.botWrite(actor, 'pa.channel.post', 'top', {
    channel_id: target.channelId,
    text: 'Decision on a new post',
  });
  const topTarget = { ...target, rootId: top.entryId, entryId: top.entryId };
  records.set(top.entryId, {
    ...occurrence,
    occurrenceId: 'ask-occurrence',
    target: topTarget,
    assignmentId: null,
    backing: { type: 'ask', askId: 'stored-ask' },
    response: { inputs: [], choices: [{ kind: 'ask', optionId: 'opt', label: 'OK' }] },
  });
  const topPage = h.navigateDecision(owner, 'ask-occurrence', topTarget);
  assert.ok('root' in topPage);
  assert.equal(topPage.root.decision?.occurrenceId, 'ask-occurrence');
  assert.deepEqual(topPage.items, []);
  const ask = answer(owner, {
    ...request,
    params: { ...request.params, occurrenceId: 'ask-occurrence', target: topTarget, optionId: 'opt' },
  });
  assert.equal(ask.state, 'pending');
  if (ask.state === 'pending') assert.deepEqual(ask.action, { type: 'ask', askId: 'stored-ask', optionId: 'opt' });
});

test('wrong viewer, moved or superseded occurrence, changed permission and forged targets deny navigation and settlement', (t) => {
  const { h, db, target, records, occurrence, request, answer, navigate, bot } = fixture(t);
  const deny = () => {
    assert.throws(() => navigate(), /unavailable/);
    assert.throws(() => answer(), /unavailable/);
  };
  for (const viewer of [
    { kind: 'paired', deviceId: 'device', readGrant: true },
    { kind: 'member', botId: bot.id, generation: 1 },
  ] as const) {
    assert.equal(h.decisions.card(viewer, target), undefined);
    assert.throws(() => navigate(viewer), /unavailable/);
    assert.throws(() => answer(viewer), /unavailable/);
  }
  for (const field of ['entryId', 'rootId', 'epoch', 'channelId'] as const) {
    const forged = { ...target, [field]: 'stale' };
    assert.throws(() => navigate(owner, forged), /unavailable/);
    assert.throws(
      () => answer(owner, { ...request, params: { ...request.params, target: forged } }),
      /unavailable/,
    );
  }
  for (const change of [
    { target: { ...target, entryId: 'moved' } },
    { occurrenceId: 'replacement' },
    { assignmentId: 'other-assignment' },
    { dispatchId: 'other-dispatch' },
  ]) {
    records.set(target.entryId, { ...occurrence, ...change });
    deny();
  }
  records.delete(target.entryId);
  deny();
  records.set(target.entryId, occurrence);
  db.prepare("UPDATE pa_conversation_members SET active=0 WHERE channel_id=? AND actor_kind='owner'").run(
    target.channelId,
  );
  deny();
});

test('removal invalidates pending and settled receipt selection; rejoining does not revive the original dispatch', (t) => {
  const { h, target, records, occurrence, member, navigate, answer } = fixture(t);
  records.set(target.entryId, { ...occurrence, state: 'answered' });
  assert.throws(() => navigate(), /unavailable/);
  assert.deepEqual(answer(), { state: 'answered', occurrenceId: occurrence.occurrenceId, target });
  member('remove', 'removed');
  const checkRevoked = (assignmentId: string | null) => {
    for (const state of ['pending', 'answered'] as const) {
      records.set(target.entryId, { ...occurrence, state, assignmentId });
      assert.equal(h.decisions.card(owner, target), undefined);
      assert.throws(() => navigate(), /unavailable/);
      assert.throws(() => answer(), /unavailable/);
      const page = h.reader.page(owner, {
        channelId: target.channelId,
        rootId: target.rootId,
        around: target.entryId,
      });
      assert.equal(page.items[0]?.text, 'A decision is ready');
      assert.equal(page.items[0]?.decision, undefined);
    }
  };
  checkRevoked(occurrence.assignmentId);
  member('add', 'rejoined');
  checkRevoked(occurrence.assignmentId);
  checkRevoked(null);
});
