import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ALLOW_EXTERNAL_CHANNELS,
  allowedSearchSessionIds,
  botExternalChannelSettingSchema,
  channelDecisionAnswerSchema,
  channelDecisionReceiptSchema,
  channelDispatchAckSchema,
  channelDispatchEventSchema,
  channelMemberInfoSchema,
  channelNativeFilePolicySchema,
  channelRevocationSchema,
  conversationDirectorySchema,
  conversationHistorySchema,
  conversationReplySchema,
  conversationRootSchema,
  conversationThreadSchema,
  threadReplyAttention,
  groupOperationResults,
  groupOperationSchemas,
  groupRoutes,
  memberDecisionInputSchema,
  memberMessageInputSchema,
  memberPublishAuthSchema,
  privateMemoryBotId,
  MAX_REMOTE_BOTS_LIST,
  remoteBotLinkRequestSchema,
  remoteBotLinkResultSchema,
  remoteBotRoutes,
  remoteBotsListResultSchema,
} from '../dist/index.js';

test('IM member directory schema enforces remote metadata invariant and per-bot opt-in default', () => {
  assert.equal(DEFAULT_ALLOW_EXTERNAL_CHANNELS, false);
  assert.deepEqual(botExternalChannelSettingSchema.parse({}), { allowExternalChannels: false });
  assert.deepEqual(botExternalChannelSettingSchema.parse({ allowExternalChannels: true }), { allowExternalChannels: true });
  assert.throws(() => botExternalChannelSettingSchema.parse({ allowExternalChannels: 'yes' }));

  const human = { id: 'owner-local', kind: 'human', displayName: 'Owner', status: 'online' };
  assert.deepEqual(channelMemberInfoSchema.parse(human), human);

  const localBot = {
    id: 'bot-1',
    kind: 'local_bot',
    displayName: 'Planner',
    icon: 'bot',
    color: 'plum',
    status: 'idle',
    allowExternalChannels: false,
  };
  assert.deepEqual(channelMemberInfoSchema.parse(localBot), localBot);

  const remoteBot = {
    id: 'member-remote-1',
    kind: 'remote_bot',
    displayName: 'Builder',
    icon: 'wrench',
    color: 'blue',
    status: 'idle',
    allowExternalChannels: true,
    remote: {
      environmentId: 'env-1',
      environmentName: 'Mac Studio',
      remoteBotId: 'remote-bot-9',
      connected: true,
    },
  };
  assert.deepEqual(channelMemberInfoSchema.parse(remoteBot), remoteBot);

  // Invariant: remote metadata required iff kind === 'remote_bot'.
  assert.throws(() => channelMemberInfoSchema.parse({ ...remoteBot, remote: undefined }));
  assert.throws(() => channelMemberInfoSchema.parse({ ...localBot, remote: remoteBot.remote }));
  assert.throws(() => channelMemberInfoSchema.parse({ ...human, extra: true }));
});

test('IM dispatch, revocation, ingress, and decision contracts are closed and bounded', () => {
  const dispatch = channelDispatchEventSchema.parse({
    dispatchId: 'disp-1',
    channelId: 'ch-1',
    channelTitle: 'release',
    epoch: 'ep-1',
    membershipGeneration: 2,
    rootId: 'msg-1',
    triggerEntryId: 'msg-1',
    author: { kind: 'owner', id: 'owner-local', name: 'Owner' },
    text: 'Check the build',
    createdAt: 1700000000000,
    attachments: [{ ref: 'att-1', name: 'shot.png', mediaType: 'image/png', sizeBytes: 4096, kind: 'image' }],
    localPathNotices: [{ displayPath: '~/Coding/Gian-Dev/README.md', kind: 'file' }],
    recentContext: [{ id: 'msg-0', authorKind: 'owner', authorId: 'owner-local', authorName: 'Owner', text: 'Earlier', createdAt: 1699999999000 }],
    members: [
      { id: 'owner-local', name: 'Owner', kind: 'human' },
      { id: 'member-remote-1', name: 'Builder', kind: 'remote_bot' },
    ],
    exchangeRemaining: 3,
  });
  assert.equal(dispatch.members.length, 2);
  assert.throws(() => channelDispatchEventSchema.parse({ ...dispatch, recentContext: Array(21).fill(dispatch.recentContext[0]) }));

  const ack = channelDispatchAckSchema.parse({ dispatchId: 'disp-1', state: 'queued', queuePosition: 2 });
  assert.equal(ack.queuePosition, 2);
  assert.throws(() => channelDispatchAckSchema.parse({ dispatchId: 'disp-1', state: 'queued', queuePosition: 0 }));

  const revocation = channelRevocationSchema.parse({
    channelId: 'ch-1',
    epoch: 'ep-1',
    membershipGeneration: 2,
    reason: 'member_removed',
  });
  assert.equal(revocation.reason, 'member_removed');

  memberPublishAuthSchema.parse({
    channelId: 'ch-1',
    epoch: 'ep-1',
    membershipGeneration: 2,
    dispatchId: 'disp-1',
    memberId: 'member-remote-1',
    rootId: 'msg-1',
  });
  const msg = memberMessageInputSchema.parse({ clientKey: 'k-1', action: 'reply', text: 'Done' });
  assert.equal(msg.alsoSend, false);
  assert.deepEqual(msg.mentionedMemberIds, []);

  const decision = memberDecisionInputSchema.parse({
    occurrenceId: 'occ-1',
    question: 'Approve git push?',
    options: [{ id: 'allow', label: 'Allow', intent: 'approve' }, { id: 'deny', label: 'Deny', intent: 'reject' }],
    workerTitle: 'Release Worker',
  });
  assert.equal(decision.options.length, 2);
  channelDecisionAnswerSchema.parse({ occurrenceId: 'occ-1', optionId: 'allow', inputs: { note: 'ok' } });
  channelDecisionReceiptSchema.parse({ occurrenceId: 'occ-1', status: 'answered' });
});

test('conversation-scoped BotSearchScope and privateMemoryBotId enforce confidentiality boundaries', () => {
  assert.equal(privateMemoryBotId({ kind: 'dm', botId: 'bot-1' }, 'bot-1'), 'bot-1');
  assert.throws(() => privateMemoryBotId({ kind: 'group', botId: 'bot-1' }, 'bot-1'));
  assert.throws(() => privateMemoryBotId({ kind: 'external_group', botId: 'bot-1' }, 'bot-1'));
  assert.throws(() => privateMemoryBotId(null, 'bot-1'));

  const dmAllowed = allowedSearchSessionIds({
    kind: 'dm',
    botId: 'bot-1',
    sessionId: 'sess-dm',
    workerSessionIds: ['sess-dm-w1'],
    historySessionIds: ['sess-hist-1'],
  });
  assert.deepEqual([...dmAllowed].sort(), ['sess-dm', 'sess-dm-w1', 'sess-hist-1']);

  // Channel & external-channel scopes must never include the bot DM session or other rooms' workers.
  const channelAllowed = allowedSearchSessionIds({
    kind: 'external_group',
    botId: 'bot-1',
    channelId: 'ch-1',
    epoch: 'ep-1',
    membershipGeneration: 1,
    channelSessionId: 'sess-ch-1',
    workerSessionIds: ['sess-ch-w1'],
  });
  assert.deepEqual([...channelAllowed].sort(), ['sess-ch-1', 'sess-ch-w1']);
  assert.equal(channelAllowed.has('sess-dm'), false);
  assert.equal(channelAllowed.has('sess-dm-w1'), false);

  channelNativeFilePolicySchema.parse({
    scopeKind: 'external_group',
    denyPaths: ['/tmp/gian-data/bots/bot-1/memory', '/tmp/gian-data'],
  });
  assert.throws(() => channelNativeFilePolicySchema.parse({ scopeKind: 'dm', denyPaths: ['/tmp/gian-data'] }));
  assert.throws(() => channelNativeFilePolicySchema.parse({ scopeKind: 'group', denyPaths: [] }));
});

test('conversations.ts additive remote member, delivery, truncation, retryDispatch, and remoteBotRoutes validate', () => {
  conversationDirectorySchema.parse({
    nextCursor: null,
    items: [{
      channelId: 'ch-1',
      epoch: 'ep-1',
      revision: 3,
      title: 'release',
      kind: 'group',
      members: [
        { kind: 'owner', id: 'owner-local', name: 'Owner' },
        {
          kind: 'bot',
          id: 'member-remote-1',
          name: 'Builder',
          remote: { environmentId: 'env-1', environmentName: 'Mac Studio', remoteBotId: 'rbot-1', connected: true },
        },
      ],
      busy: false,
      unread: 0,
      needsYou: 0,
    }],
  });

  conversationHistorySchema.parse({
    channelId: 'ch-1',
    epoch: 'ep-1',
    revision: 4,
    readThrough: 1,
    deliveredThrough: 1,
    visibleFence: null,
    nextCursor: null,
    newerCursor: null,
    historyTruncated: true,
    items: [{
      kind: 'post',
      id: 'msg-1',
      seq: 1,
      createdAt: 1700000000000,
      author: { kind: 'owner', id: 'owner-local', name: 'Owner' },
      text: '@Builder deploy?',
      mentionedBotIds: ['member-remote-1'],
      attachments: [],
      deliveries: [
        { botId: 'member-remote-1', dispatchId: 'disp-1', state: 'offline', error: 'Mac Studio is offline' },
        { botId: 'member-remote-2', state: 'queued', queuePosition: 2 },
      ],
      summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
    }],
  });
  assert.throws(() =>
    conversationHistorySchema.parse({
      channelId: 'ch-1',
      epoch: 'ep-1',
      revision: 4,
      readThrough: 1,
      deliveredThrough: 1,
      visibleFence: null,
      nextCursor: null,
      newerCursor: null,
      items: [{
        kind: 'post',
        id: 'msg-1',
        seq: 1,
        createdAt: 1700000000000,
        author: { kind: 'owner', id: 'owner-local', name: 'Owner' },
        text: '@Builder deploy?',
        mentionedBotIds: ['member-remote-1'],
        attachments: [],
        deliveries: [{ botId: 'member-remote-1', dispatchId: '', state: 'offline' }],
        summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
      }],
    }),
  );

  assert.equal(groupRoutes.retryDispatch, 'POST /api/pa/channels/:channelId/dispatches/:dispatchId/retry');
  groupOperationSchemas.retryDispatch.parse({ channelId: 'ch-1', epoch: 'ep-1', dispatchId: 'disp-1', clientKey: 'k-2' });
  groupOperationResults.retryDispatch.parse({ channelId: 'ch-1', epoch: 'ep-1', revision: 5, dispatchId: 'disp-1', state: 'queued', queuePosition: 1 });

  assert.deepEqual(remoteBotRoutes, { list: 'GET /api/pa/remote-bots', link: 'POST /api/pa/remote-bots/link' });
  const summary = {
    memberId: 'member-remote-1',
    environmentId: 'env-1',
    environmentName: 'Mac Studio',
    remoteBotId: 'rbot-1',
    name: 'Builder',
    icon: 'wrench',
    color: 'blue',
    connected: true,
    allowExternalChannels: true,
    status: 'idle',
  };
  remoteBotsListResultSchema.parse({ items: [summary] });
  remoteBotsListResultSchema.parse({
    items: [{ ...summary, memberId: 'mem_remote_1', handle: 'scout_b', hostDeviceId: 'dev_mac_studio_b' }],
  });
  assert.equal(MAX_REMOTE_BOTS_LIST, 1000);
  remoteBotsListResultSchema.parse({
    items: Array.from({ length: MAX_REMOTE_BOTS_LIST }, (_, i) => ({ ...summary, remoteBotId: `rbot-${i}` })),
  });
  assert.throws(() => remoteBotsListResultSchema.parse({
    items: Array.from({ length: MAX_REMOTE_BOTS_LIST + 1 }, (_, i) => ({ ...summary, remoteBotId: `rbot-${i}` })),
  }));
  groupOperationSchemas.create.parse({ title: 'plain', clientKey: 'ck-1' });
  groupOperationSchemas.create.parse({ title: 'with-members', clientKey: 'ck-2', memberIds: ['inbox', 'mem_remote_1'] });
  remoteBotLinkRequestSchema.parse({ environmentId: 'env-1', remoteBotId: 'rbot-1' });
  remoteBotLinkResultSchema.parse({ memberId: 'member-remote-1', bot: summary });
});

test('P2-BUG-10: conversations.ts accepts remote human peer actors and computes incoming thread attention', () => {
  const peer = { kind: 'human', id: 'mem_alice_r2', name: 'Alice R2' };
  const owner = { kind: 'owner', id: 'owner', name: 'Owner' };
  const remoteBot = {
    kind: 'bot',
    id: 'mem_bot_r2',
    name: 'CloudPubBot0204',
    remote: { environmentId: 'Alice-Mac-R2', environmentName: 'Alice-Mac-R2', remoteBotId: 'mem_bot_r2', connected: true },
  };
  conversationDirectorySchema.parse({
    nextCursor: null,
    items: [{
      channelId: 'conv_peer_1',
      epoch: '1',
      revision: 1,
      title: 'team-sync',
      kind: 'group',
      members: [owner, peer, remoteBot],
      busy: false,
      unread: 0,
      needsYou: 0,
    }],
  });
  const root = {
    kind: 'post',
    id: 'msg-root',
    seq: 1,
    createdAt: 1700000000000,
    author: owner,
    text: 'Hello team',
    mentionedBotIds: [],
    attachments: [],
    summary: { replyCount: 1, latestReply: { id: 'msg-rep', author: peer, at: 1700000001000 }, hasUnreadReplies: true },
  };
  conversationHistorySchema.parse({
    channelId: 'conv_peer_1',
    epoch: '1',
    revision: 2,
    readThrough: 1,
    deliveredThrough: 1,
    visibleFence: null,
    nextCursor: null,
    newerCursor: null,
    items: [root],
  });
  conversationThreadSchema.parse({
    channelId: 'conv_peer_1',
    epoch: '1',
    revision: 2,
    readThrough: 1,
    deliveredThrough: 2,
    visibleFence: null,
    nextCursor: null,
    newerCursor: null,
    root,
    items: [{
      kind: 'reply',
      id: 'msg-rep',
      seq: 2,
      createdAt: 1700000001000,
      author: peer,
      text: 'Reply from Alice',
      mentionedBotIds: [],
      attachments: [],
      rootId: 'msg-root',
      alsoSend: false,
    }],
  });
  assert.deepEqual(threadReplyAttention({ authorKind: 'human', ownerParticipated: true, alsoSend: false }), {
    rootUnread: true,
    conversationAttention: true,
  });
  assert.deepEqual(threadReplyAttention({ authorKind: 'owner', ownerParticipated: true, alsoSend: true }), {
    rootUnread: false,
    conversationAttention: false,
  });
});

test('IM V2 additive conversation schema fields preserve V1 compatibility and strictObject safety', () => {
  const owner = { kind: 'owner', id: 'owner-local', name: 'Owner' };
  const v1Root = {
    kind: 'post',
    id: 'msg-v1',
    seq: 1,
    createdAt: 1700000000000,
    author: owner,
    text: 'V1 post',
    mentionedBotIds: [],
    attachments: [],
    summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
  };
  const v1Reply = {
    kind: 'reply',
    id: 'rep-v1',
    seq: 2,
    createdAt: 1700000001000,
    author: owner,
    text: 'V1 reply',
    mentionedBotIds: [],
    attachments: [],
    rootId: 'msg-v1',
    alsoSend: false,
  };

  // V1 payloads without any V2 optional fields validate cleanly.
  assert.deepEqual(conversationRootSchema.parse(v1Root), v1Root);
  assert.deepEqual(conversationReplySchema.parse(v1Reply), v1Reply);

  // V2 payloads with editedAt, deletedAt, deliveryState, deliveryError, clientMsgId validate cleanly.
  const v2Root = {
    ...v1Root,
    id: 'msg-v2',
    editedAt: 1700000005000,
    deletedAt: null,
    deliveryState: 'pending',
    deliveryError: null,
    clientMsgId: 'cmsg-001',
  };
  const v2DeletedRoot = {
    ...v1Root,
    id: 'msg-v2-del',
    deletedAt: 1700000009000,
    deliveryState: 'sent',
  };
  const v2FailedReply = {
    ...v1Reply,
    id: 'rep-v2-fail',
    rootId: 'msg-v2',
    deliveryState: 'failed',
    deliveryError: 'Offline timeout',
    clientMsgId: 'cmsg-002',
    editedAt: 1700000006000,
  };
  assert.deepEqual(conversationRootSchema.parse(v2Root), v2Root);
  assert.deepEqual(conversationRootSchema.parse(v2DeletedRoot), v2DeletedRoot);
  assert.deepEqual(conversationReplySchema.parse(v2FailedReply), v2FailedReply);

  // Directory and history/thread pages accept optional canSendOffline (both omitted and boolean).
  const v2Directory = {
    nextCursor: null,
    items: [
      {
        channelId: 'ch-local',
        epoch: 'ep-1',
        revision: 1,
        title: 'Local DM',
        kind: 'dm',
        members: [owner],
        busy: false,
        unread: 0,
        needsYou: 0,
        canSendOffline: true,
      },
      {
        channelId: 'ch-remote',
        epoch: 'ep-1',
        revision: 2,
        title: 'Remote Channel',
        kind: 'group',
        members: [owner],
        busy: false,
        unread: 0,
        needsYou: 0,
        canSendOffline: false,
      },
    ],
  };
  assert.deepEqual(conversationDirectorySchema.parse(v2Directory), v2Directory);

  const v2History = {
    channelId: 'ch-local',
    epoch: 'ep-1',
    revision: 3,
    readThrough: 1,
    deliveredThrough: 1,
    visibleFence: null,
    nextCursor: null,
    newerCursor: null,
    canSendOffline: true,
    items: [v2Root, v2DeletedRoot],
  };
  assert.deepEqual(conversationHistorySchema.parse(v2History), v2History);

  const v2Thread = {
    channelId: 'ch-local',
    epoch: 'ep-1',
    revision: 3,
    readThrough: 1,
    deliveredThrough: 2,
    visibleFence: null,
    nextCursor: null,
    newerCursor: null,
    canSendOffline: false,
    root: v2Root,
    items: [v2FailedReply],
  };
  assert.deepEqual(conversationThreadSchema.parse(v2Thread), v2Thread);

  // Strictness is preserved: unknown fields and invalid deliveryState values are rejected.
  assert.throws(() => conversationRootSchema.parse({ ...v1Root, deliveryState: 'queued' }));
  assert.throws(() => conversationRootSchema.parse({ ...v1Root, unknownV2Field: true }));
  assert.throws(() => conversationReplySchema.parse({ ...v1Reply, editedAt: -1 }));
  assert.throws(() => conversationDirectorySchema.parse({
    nextCursor: null,
    items: [{ ...v2Directory.items[0], canSendOffline: 'yes' }],
  }));
});
