import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import {
  isAttentionMessage,
  type AttentionMessage,
  type ChannelDecisionAnswer,
  type ChannelDispatchEvent,
  type ChannelMemberAdapter,
  type ChannelMemberInfo,
  type ChannelRevocation,
} from '@gian/shared';
import Database from 'better-sqlite3';
import { openDatabase } from '../src/storage/db.js';
import { dbPath } from '../src/storage/paths.js';
import { PaStore } from '../src/pa/store.js';
import { PaEngine } from '../src/pa/engine.js';
import { ChannelService } from '../src/pa/channel-service.js';
import { AttentionDispatcher } from '../src/session/attention.js';
import { SessionHistoryStore } from '../src/session/history-store.js';
import { TurnRuntime } from '../src/session/turn-runtime.js';
import { WsBroadcaster } from '../src/web/ws-broadcast.js';
import { ImHub, LocalBotMemberAdapter } from '../src/im/index.js';
import { registerPaRoutes } from '../src/web/routes/pa.js';

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('Step 2 IM layer lifecycle, FIFO queue, adapters, attachments, and boundary hygiene', () => {
  it('enforces zero pa_bots, PaEngine, or RemoteControllerHub references in src/im/ and src/pa/groups/', () => {
    const imFiles = collectTsFiles(new URL('../src/im', import.meta.url).pathname);
    const groupFiles = collectTsFiles(new URL('../src/pa/groups', import.meta.url).pathname);
    assert.ok(imFiles.length > 0 && groupFiles.length > 0);
    for (const file of [...imFiles, ...groupFiles]) {
      const content = readFileSync(file, 'utf8');
      assert.equal(/\bpa_bots\b/.test(content), false, `pa_bots leaked into ${file}`);
      assert.equal(/\bPaEngine\b/.test(content), false, `PaEngine leaked into ${file}`);
      assert.equal(/\bRemoteControllerHub\b/.test(content), false, `RemoteControllerHub leaked into ${file}`);
    }
  });

  it('runs mixed local + remote member channel lifecycle via adapters, ImIngress, decisions, revocation, and R-UI4 group notifications', async (t) => {
    const rootDir = mkdtempSync(join(tmpdir(), 'gian-im-lifecycle-'));
    const dataDir = join(rootDir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const db = openDatabase(dataDir);
    t.after(() => {
      db.close();
      rmSync(rootDir, { recursive: true, force: true });
    });

    const store = new PaStore(db);
    const localBot = store.createBot({ name: 'Planner', agentId: 'claude' });
    const botSessionId = 'sess-planner-normal';
    db.prepare(
      `INSERT INTO sessions(id, name, executor, agent_id, native_session_id, status, created_at, updated_at)
       VALUES(?, 'Planner', 'claude', 'claude', 'native-planner', 'idle', datetime('now'), datetime('now'))`,
    ).run(botSessionId);
    store.setBotConversation(localBot.id, botSessionId);

    // Confirm no pa_channel_sessions table exists in migration 117 (plain IM passthrough).
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pa_channel_sessions'").get(),
      undefined,
    );

    const sessionsStub = {
      getActiveTurn: () => null,
      listPendingApprovals: () => [],
      setTurnPreface: () => {},
      setExtraWorkspaceRoots: () => {},
      stopTurn: async () => {},
    };
    const engine = new PaEngine({
      db,
      store,
      sessions: sessionsStub as never,
      tools: { setPaEngine() {} } as never,
    });
    t.after(() => engine.stop());

    const channel = new ChannelService(db, store, engine, () => true, undefined, undefined, dataDir);
    engine.attachChannel(channel);
    const imHub = new ImHub({ db, enabled: () => true });

    // Local bot directory + LocalBotMemberAdapter.
    imHub.registerMemberAdapter(new LocalBotMemberAdapter(engine, imHub.ingress), {
      kind: 'local_bot',
      exists: (id) => Boolean(store.getBot(id)),
      resolve: (ids) =>
        ids.flatMap((id) => {
          const b = store.getBot(id);
          return b ? [{ id: b.id, kind: 'local_bot' as const, displayName: b.name, status: 'idle' as const }] : [];
        }),
      listAssignableBots: () =>
        store.listBots().map((b) => ({ id: b.id, kind: 'local_bot' as const, displayName: b.name, status: 'idle' as const })),
    });

    // Mock remote bot registered exclusively via registerMemberAdapter (no pa_bots row!).
    const remoteMember: ChannelMemberInfo = {
      id: 'remote-member-1',
      kind: 'remote_bot',
      displayName: 'RemoteBuilder',
      status: 'online',
      remote: {
        environmentId: 'env-mac-studio',
        environmentName: 'Mac Studio',
        remoteBotId: 'host-b-bot-99',
        connected: true,
      },
    };
    const remoteDispatches: ChannelDispatchEvent[] = [];
    const remoteCancels: ChannelRevocation[] = [];
    const remoteAnswers: ChannelDecisionAnswer[] = [];
    const remoteAdapter: ChannelMemberAdapter = {
      kind: 'remote_bot',
      async dispatch(_member, event) {
        remoteDispatches.push(event);
        return { dispatchId: event.dispatchId, state: 'accepted' };
      },
      async cancel(_member, rev) {
        remoteCancels.push(rev);
      },
      isBusy: () => false,
      async answerDecision(_member, req) {
        remoteAnswers.push(req);
        return { occurrenceId: req.occurrenceId, status: 'answered' };
      },
    };
    imHub.registerMemberAdapter(remoteAdapter, {
      kind: 'remote_bot',
      exists: (id) => id === remoteMember.id,
      resolve: (ids) => (ids.includes(remoteMember.id) ? [remoteMember] : []),
      listAssignableBots: () => [remoteMember],
    });
    channel.attachIm(imHub, dataDir);

    // Deterministic local bot runner: asserts plain passthrough runs in normal bot.sessionId,
    // denies private memory during channel turns, and replies via pa.channel.reply -> ChannelOutputSink -> ImIngress.
    const observedSessionIds: string[] = [];
    let privateMemoryBlocked = false;
    engine.setChannelTurnRunner(async ({ sessionId, event }) => {
      observedSessionIds.push(sessionId);
      const actor = {
        callerId: `session:${sessionId}`,
        sessionId,
        role: 'standard' as const,
        grants: ['pa.channel.reply', 'pa.memory.read'],
      };
      try {
        await engine.tool('pa.memory.read', actor as never, { path: 'notes.md' }, `mem-${event.dispatchId}`);
      } catch (err) {
        if (/Private bot memory unavailable/.test(String(err))) privateMemoryBlocked = true;
      }
      await engine.tool(
        'pa.channel.reply',
        actor as never,
        { text: `Local reply to: ${event.text}`, mentioned_bot_ids: [remoteMember.id] },
        `local-reply:${event.dispatchId}`,
      );
    });

    const app = new Hono();
    registerPaRoutes(app, {
      channel,
      groupOperations: imHub.groups.ownerOperations,
      store,
      engine,
      sessions: sessionsStub as never,
      broadcaster: { broadcast() {} } as never,
      listAgents: () => [{ id: 'claude', name: 'Claude' }],
      connectors: null,
    });

    const postJson = (path: string, body: unknown, method = 'POST') =>
      app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    // 1. Create group channel and add both local bot & remote bot (NOT in pa_bots!).
    const createRes = await postJson('/api/pa/channels', { title: '#release', clientKey: 'c-1' });
    assert.equal(createRes.status, 200);
    const { channelId, epoch } = (await createRes.json()) as { channelId: string; epoch: string };

    assert.equal((await postJson(`/api/pa/channels/${channelId}/members/${localBot.id}`, { epoch, action: 'add', clientKey: 'add-l' }, 'PUT')).status, 200);
    assert.equal((await postJson(`/api/pa/channels/${channelId}/members/${remoteMember.id}`, { epoch, action: 'add', clientKey: 'add-r' }, 'PUT')).status, 200);

    // Directory lists group channel with remote metadata on remote member.
    const dirRes = await app.request('/api/pa/channels');
    assert.equal(dirRes.status, 200);
    const dirBody = (await dirRes.json()) as { items: Array<{ channelId: string; kind: string; members: Array<{ id: string; remote?: { environmentName: string } }> }> };
    const listed = dirBody.items.find((i) => i.channelId === channelId);
    assert.ok(listed);
    assert.equal(listed.kind, 'group');
    assert.equal(listed.members.find((m) => m.id === remoteMember.id)?.remote?.environmentName, 'Mac Studio');

    // 2. Owner posts mentioning local bot + forwarding a local image path (NEVER copied!).
    const localFile = join(rootDir, 'diagram.png');
    writeFileSync(localFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const sendRes = await postJson(`/api/pa/channels/${channelId}/messages`, {
      epoch,
      action: 'post',
      text: 'Check this build @Planner',
      clientKey: 'owner-post-1',
      mentionedBotIds: [localBot.id],
      items: [{ type: 'localImage', path: localFile, name: 'diagram.png' }],
    });
    assert.equal(sendRes.status, 200);
    const ownerReceipt = (await sendRes.json()) as { entryId: string; rootId: string };

    await engine.waitForChannelIdle(localBot.id);
    await new Promise((r) => setTimeout(r, 20));

    // Plain IM passthrough: local bot ran in its normal bot.sessionId (never a separate session).
    assert.deepEqual(observedSessionIds, [botSessionId]);
    assert.equal(privateMemoryBlocked, true, 'pa.memory.read must remain denied during channel turns');

    // Local bot replied and mentioned @RemoteBuilder -> RemoteBotMemberAdapter received dispatch!
    assert.equal(remoteDispatches.length, 1);
    const remoteDispatch = remoteDispatches[0]!;
    assert.equal(remoteDispatch.channelId, channelId);
    assert.equal(remoteDispatch.rootId, ownerReceipt.rootId);

    // 3. Remote bot publishes a reply AND a decision card via ImIngress.
    imHub.ingress.publishMemberMessage(
      {
        channelId,
        epoch,
        membershipGeneration: remoteDispatch.membershipGeneration,
        dispatchId: remoteDispatch.dispatchId,
        memberId: remoteMember.id,
        rootId: ownerReceipt.rootId,
      },
      { clientKey: 'rem-reply-1', action: 'reply', text: 'Remote build green!', alsoSend: false, mentionedMemberIds: [] },
    );
    imHub.ingress.publishMemberDecision(
      {
        channelId,
        epoch,
        membershipGeneration: remoteDispatch.membershipGeneration,
        dispatchId: remoteDispatch.dispatchId,
        memberId: remoteMember.id,
        rootId: ownerReceipt.rootId,
      },
      {
        occurrenceId: 'occ-rem-1',
        question: 'Allow Worker to run deploy script?',
        options: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }],
        inputs: [],
        workerTitle: 'Deploy Worker',
      },
    );

    // Thread page includes local reply, remote reply (with remote origin metadata), and decision card!
    const threadRes = await app.request(`/api/pa/channels/${channelId}/threads/${ownerReceipt.rootId}`);
    assert.equal(threadRes.status, 200);
    const threadBody = (await threadRes.json()) as {
      items: Array<{ id: string; text: string; author: { id: string; remote?: { environmentName: string } }; decision?: { occurrenceId: string; target: unknown } }>;
    };
    const decisionEntry = threadBody.items.find((i) => i.decision?.occurrenceId === 'occ-rem-1');
    assert.ok(decisionEntry?.decision, 'remote bot decision card must render without pa_bots row');

    // Owner answers the remote bot's decision via HTTP -> routes to remoteAdapter.answerDecision!
    const ansRes = await postJson('/api/pa/decisions/occ-rem-1/answer', {
      idempotency_key: 'ans-rem-1',
      params: {
        occurrenceId: 'occ-rem-1',
        target: decisionEntry.decision.target,
        optionId: 'allow',
        inputs: {},
      },
    });
    assert.equal(ansRes.status, 200);
    assert.equal(remoteAnswers.length, 1);
    assert.equal(remoteAnswers[0]!.optionId, 'allow');

    // 4. R-UI4 group notifications drained by AttentionDispatcher emit channel_entry targets!
    const notices: AttentionMessage[] = [];
    const attention = new AttentionDispatcher({ broadcast: (m: unknown) => notices.push(m as AttentionMessage) } as never);
    attention.publishConversationMessages(db);
    assert.ok(notices.length >= 2);
    for (const notice of notices) {
      assert.equal(isAttentionMessage(notice), true);
      assert.equal(notice.target?.type, 'channel_entry');
      if (notice.target?.type === 'channel_entry') {
        assert.equal(notice.target.channel_id, channelId);
        assert.equal(notice.target.epoch, epoch);
        assert.equal(notice.target.root_id, ownerReceipt.rootId);
      }
    }

    // 5. Removing remote member triggers adapter.cancel AND immediately rejects late replies at ImIngress!
    const remRes = await postJson(`/api/pa/channels/${channelId}/members/${remoteMember.id}`, { epoch, action: 'remove', clientKey: 'rem-r' }, 'PUT');
    assert.equal(remRes.status, 200);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(remoteCancels.length, 1);
    assert.equal(remoteCancels[0]!.reason, 'member_removed');

    assert.throws(
      () =>
        imHub.ingress.publishMemberMessage(
          {
            channelId,
            epoch,
            membershipGeneration: remoteDispatch.membershipGeneration,
            dispatchId: remoteDispatch.dispatchId,
            memberId: remoteMember.id,
            rootId: ownerReceipt.rootId,
          },
          { clientKey: 'late-reply', action: 'reply', text: 'Late message after removal', alsoSend: false, mentionedMemberIds: [] },
        ),
      /Membership expired|generation/,
    );

    // 6. Channel attachment upload & read works via POST /api/pa/channels/:channelId/attachments.
    const form = new FormData();
    form.append('file', new File([Buffer.from('hello-channel-attachment')], 'notes.txt', { type: 'text/plain' }));
    const uploadRes = await app.request(`/api/pa/channels/${channelId}/attachments`, {
      method: 'POST',
      body: form,
    });
    assert.equal(uploadRes.status, 201);
    const uploaded = (await uploadRes.json()) as { id: string; ref: string; size: number };
    assert.ok(uploaded.id);
    assert.equal(uploaded.size, 24);
  });

  it('enforces shared FIFO busy queue order across turns and emits live queuePosition updates', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'gian-fifo-queue-'));
    const db = openDatabase(dir);
    t.after(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const store = new PaStore(db);
    const bot = store.createBot({ name: 'WorkerBot', agentId: 'claude' });
    const botSessionId = 'sess-workerbot-normal';
    db.prepare(
      `INSERT INTO sessions(id, name, executor, agent_id, native_session_id, status, created_at, updated_at)
       VALUES(?, 'WorkerBot', 'claude', 'claude', 'native-workerbot', 'idle', datetime('now'), datetime('now'))`,
    ).run(botSessionId);
    store.setBotConversation(bot.id, botSessionId);
    const sessionsStub = {
      getActiveTurn: () => null,
      listPendingApprovals: () => [],
      setTurnPreface: () => {},
      setExtraWorkspaceRoots: () => {},
    };
    const engine = new PaEngine({
      db,
      store,
      sessions: sessionsStub as never,
      tools: { setPaEngine() {} } as never,
    });
    t.after(() => engine.stop());

    const executionOrder: string[] = [];
    const executedSessions: string[] = [];
    const resolvers = new Map<string, () => void>();
    engine.setChannelTurnRunner(async ({ sessionId, event }) => {
      executionOrder.push(event.dispatchId);
      executedSessions.push(sessionId);
      await new Promise<void>((resolve) => {
        resolvers.set(event.dispatchId, resolve);
      });
    });

    const stateLog: Array<{ id: string; state: string; queuePosition?: number | null }> = [];
    const mkSink = (kind: 'group' | 'external_group') => ({
      kind,
      publish: () => ({ channelId: 'c', epoch: 'e', revision: 1, entryId: 'm', rootId: 'r' }),
    });
    const mkEv = (id: string, chan: string): ChannelDispatchEvent => ({
      dispatchId: id,
      channelId: chan,
      channelTitle: `#${chan}`,
      epoch: `ep-${chan}`,
      membershipGeneration: 1,
      rootId: `root-${id}`,
      triggerEntryId: `trig-${id}`,
      author: { kind: 'owner', id: 'owner-local', name: 'Owner' },
      text: id,
      createdAt: Date.now(),
      attachments: [],
      localPathNotices: [],
      recentContext: [],
      members: [{ id: bot.id, name: bot.name, kind: 'local_bot' }],
    });

    const ack1 = await engine.dispatchChannelTurn(bot.id, mkEv('d1', 'c1'), mkSink('group'), {
      onStateChange: (u) => stateLog.push({ id: 'd1', ...u }),
    });
    const ack2 = await engine.dispatchChannelTurn(bot.id, mkEv('d2', 'c2'), mkSink('external_group'), {
      scopeKind: 'external_group',
      onStateChange: (u) => stateLog.push({ id: 'd2', ...u }),
    });
    const ack3 = await engine.dispatchChannelTurn(bot.id, mkEv('d3', 'c1'), mkSink('group'), {
      onStateChange: (u) => stateLog.push({ id: 'd3', ...u }),
    });

    assert.equal(ack1.state, 'accepted');
    assert.equal(ack1.queuePosition, undefined);
    assert.equal(ack2.state, 'queued');
    assert.equal(ack2.queuePosition, 1);
    assert.equal(ack3.state, 'queued');
    assert.equal(ack3.queuePosition, 2);
    assert.equal(engine.queuePosition(bot.id, 'd2'), 1);
    assert.equal(engine.queuePosition(bot.id, 'd3'), 2);
    assert.equal(engine.busy(bot.id), true);

    // Release turns one by one and confirm FIFO ordering + queuePosition shift!
    await new Promise((r) => setTimeout(r, 15));
    resolvers.get('d1')!();
    await new Promise((r) => setTimeout(r, 15));
    // d2 is now running, d3 shifted from #2 to #1!
    assert.equal(engine.queuePosition(bot.id, 'd3'), 1);
    assert.ok(stateLog.some((e) => e.id === 'd3' && e.state === 'queued' && e.queuePosition === 1));

    resolvers.get('d2')!();
    await new Promise((r) => setTimeout(r, 15));
    resolvers.get('d3')!();
    await engine.waitForChannelIdle(bot.id);

    assert.deepEqual(executionOrder, ['d1', 'd2', 'd3']);
    assert.deepEqual(executedSessions, [botSessionId, botSessionId, botSessionId]);
    assert.equal(engine.busy(bot.id), false);
  });

  it('runs external_group passthrough in normal bot.sessionId and never auto-approves remote-channel Workers', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'gian-remote-passthrough-'));
    const db = openDatabase(dir);
    t.after(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const store = new PaStore(db);
    const bot = store.createBot({ name: 'HostBBot', agentId: 'claude' });
    const botSessionId = 'sess-hostb-normal';
    const workerSessionId = 'sess-hostb-worker';
    db.prepare(
      `INSERT INTO sessions(id, name, executor, agent_id, native_session_id, status, created_at, updated_at)
       VALUES(?, 'HostBBot', 'claude', 'claude', 'native-hostb', 'idle', datetime('now'), datetime('now'))`,
    ).run(botSessionId);
    db.prepare(
      `INSERT INTO sessions(id, name, executor, agent_id, native_session_id, status, created_by_actor_kind, created_by_actor_id, created_at, updated_at)
       VALUES(?, 'Remote Worker', 'claude', 'claude', 'native-w', 'idle', 'internal_session', ?, datetime('now'), datetime('now'))`,
    ).run(workerSessionId, botSessionId);
    store.setBotConversation(bot.id, botSessionId);

    const publishedReplies: Array<{ text: string; action: string }> = [];
    const publishedDecisions: Array<{ occurrenceId: string; question: string }> = [];
    const sessionsStub = {
      getActiveTurn: () => null,
      listPendingApprovals: () => [
        {
          id: 'apr-remote-worker-1',
          sessionId: workerSessionId,
          turnId: 'turn-w-1',
          description: 'Run git push',
          category: 'command',
          projected: 'approval',
        },
      ],
      setTurnPreface: () => {},
      setExtraWorkspaceRoots: () => {},
    };
    const engine = new PaEngine({
      db,
      store,
      sessions: sessionsStub as never,
      tools: { setPaEngine() {} } as never,
    });
    t.after(() => engine.stop());

    let seenSessionId: string | null = null;
    engine.setChannelTurnRunner(async ({ sessionId, event }) => {
      seenSessionId = sessionId;
      // Simulate spawning a Worker during the external_group turn.
      const assignment = store.addAssignment({
        botId: bot.id,
        jobId: null,
        sessionId: workerSessionId,
        deliveryId: 'del-ext-1',
        title: 'Build Worker',
        agentId: 'claude',
        modelId: null,
        effort: null,
        reason: 'Remote channel build',
      });
      db.prepare('INSERT INTO pa_assignment_origins(assignment_id, origin) VALUES(?, ?)').run(
        assignment.id,
        JSON.stringify({
          channelId: event.channelId,
          epoch: event.epoch,
          rootId: event.rootId,
          triggerId: event.triggerEntryId,
          botId: bot.id,
          membershipGeneration: event.membershipGeneration,
          dispatchId: event.dispatchId,
        }),
      );
      const actor = { callerId: `session:${sessionId}`, sessionId, role: 'standard' as const, grants: ['pa.channel.reply'] };
      await engine.tool('pa.channel.reply', actor as never, { text: 'Working on it from Host B' }, 'ext-reply-1');
    });

    await engine.dispatchChannelTurn(
      bot.id,
      {
        dispatchId: 'ext-disp-1',
        channelId: 'host-a-chan-9',
        channelTitle: '#cross-host',
        epoch: 'ep-host-a',
        membershipGeneration: 1,
        rootId: 'root-ext-1',
        triggerEntryId: 'msg-ext-1',
        author: { kind: 'owner', id: 'owner-local', name: 'Owner' },
        text: '@HostBBot run tests',
        createdAt: Date.now(),
        attachments: [],
        localPathNotices: [],
        recentContext: [],
        members: [{ id: bot.id, name: bot.name, kind: 'remote_bot' }],
      },
      {
        kind: 'external_group',
        publish: (input) => {
          publishedReplies.push({ text: input.text, action: input.action });
          return { channelId: 'host-a-chan-9', epoch: 'ep-host-a', revision: 1, entryId: 'e-1', rootId: 'root-ext-1' };
        },
        publishDecision: (dec) => {
          publishedDecisions.push({ occurrenceId: dec.occurrenceId, question: dec.question });
        },
      },
      { scopeKind: 'external_group' },
    );
    await engine.waitForChannelIdle(bot.id);

    assert.equal(seenSessionId, botSessionId);
    assert.deepEqual(publishedReplies, [{ text: 'Working on it from Host B', action: 'reply' }]);
    assert.equal(engine.isRemoteChannelWorker(workerSessionId), true);
    const pending = engine.interactions(bot.id);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.handledBy, 'owner', 'Remote-channel Worker approvals must require owner handling (never auto-approved)');

    // Trigger routeInteraction after the initial turn finished -> retained dispatchSink still publishes the decision card!
    const assignment = store.assignmentsForSession(workerSessionId).at(-1)!;
    (engine as unknown as { routeInteraction: (a: unknown, i: unknown) => void }).routeInteraction(assignment, {
      id: 'apr-remote-worker-1',
      turn_id: 'turn-w-1',
      kind: 'approval',
      category: 'command',
      risk: 'high',
      description: 'Run git push',
      allowed_decisions: ['allow_once', 'decline'],
    });
    assert.equal(publishedDecisions.length, 1);
    assert.equal(publishedDecisions[0]!.occurrenceId, 'apr-remote-worker-1');
    // Confirm no automatic bot self-approval event was enqueued!
    const autoEvents = store.events(bot.id, { limit: 50 }).filter((e) => e.kind === 'worker.approval');
    assert.equal(autoEvents.length, 0);
  });

  it('exposes allowExternalChannels on GET /api/pa/bots and updates it via owner-local PUT /api/pa/bots/:botId/external-channels', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'gian-bot-ext-optin-'));
    const db = openDatabase(dir);
    t.after(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const store = new PaStore(db);
    const bot = store.createBot({ name: 'Builder', agentId: 'claude' });
    const broadcasts: Array<Record<string, unknown>> = [];
    const sessionsStub = {
      getActiveTurn: () => null,
      listPendingApprovals: () => [],
      setTurnPreface: () => {},
      setExtraWorkspaceRoots: () => {},
    };
    const engine = new PaEngine({
      db,
      store,
      sessions: sessionsStub as never,
      tools: { setPaEngine() {} } as never,
    });
    t.after(() => engine.stop());

    const app = new Hono();
    registerPaRoutes(app, {
      store,
      engine,
      sessions: sessionsStub as never,
      broadcaster: { broadcast: (msg: Record<string, unknown>) => broadcasts.push(msg) } as never,
      listAgents: () => [{ id: 'claude', name: 'Claude' }],
      connectors: null,
    });

    // Default opt-in is false (0 in DB).
    const initialRes = await app.request('/api/pa/bots');
    assert.equal(initialRes.status, 200);
    const initialBody = (await initialRes.json()) as { bots: Array<{ id: string; allowExternalChannels: boolean }> };
    assert.equal(initialBody.bots.length, 1);
    assert.equal(initialBody.bots[0]!.allowExternalChannels, false);
    assert.equal(
      db.prepare<[string], number>('SELECT allow_external_channels FROM pa_bots WHERE id=?').pluck().get(bot.id),
      0,
    );

    // Owner-local opt-in toggle ON.
    const enableRes = await app.request(`/api/pa/bots/${bot.id}/external-channels`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowExternalChannels: true }),
    });
    assert.equal(enableRes.status, 200);
    assert.deepEqual(await enableRes.json(), { allowExternalChannels: true });
    assert.equal(
      db.prepare<[string], number>('SELECT allow_external_channels FROM pa_bots WHERE id=?').pluck().get(bot.id),
      1,
    );
    assert.ok(broadcasts.some((m) => m.type === 'pa:changed' && m.bot_id === bot.id));

    const enabledListRes = await app.request('/api/pa/bots');
    const enabledList = (await enabledListRes.json()) as { bots: Array<{ id: string; allowExternalChannels: boolean }> };
    assert.equal(enabledList.bots[0]!.allowExternalChannels, true);

    // Toggle back OFF.
    const disableRes = await app.request(`/api/pa/bots/${bot.id}/external-channels`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowExternalChannels: false }),
    });
    assert.equal(disableRes.status, 200);
    assert.deepEqual(await disableRes.json(), { allowExternalChannels: false });
    assert.equal(store.getBot(bot.id)!.allowExternalChannels, false);

    // Rejects unknown bot (404), invalid payload / unknown keys (400), and cross-site requests (403).
    const missingRes = await app.request('/api/pa/bots/no-such-bot/external-channels', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowExternalChannels: true }),
    });
    assert.equal(missingRes.status, 404);

    const invalidTypeRes = await app.request(`/api/pa/bots/${bot.id}/external-channels`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowExternalChannels: 'yes' }),
    });
    assert.equal(invalidTypeRes.status, 400);

    const extraKeyRes = await app.request(`/api/pa/bots/${bot.id}/external-channels`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowExternalChannels: true, extra: 1 }),
    });
    assert.equal(extraKeyRes.status, 400);

    const crossSiteRes = await app.request(`/api/pa/bots/${bot.id}/external-channels`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ allowExternalChannels: true }),
    });
    assert.equal(crossSiteRes.status, 403);
  });

  it('includes dispatchId on group message deliveries so offline dispatches can be retried via HTTP', async (t) => {
    const rootDir = mkdtempSync(join(tmpdir(), 'gian-delivery-retry-'));
    const dataDir = join(rootDir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const db = openDatabase(dataDir);
    t.after(() => {
      db.close();
      rmSync(rootDir, { recursive: true, force: true });
    });

    const store = new PaStore(db);
    const sessionsStub = {
      getActiveTurn: () => null,
      listPendingApprovals: () => [],
      setTurnPreface: () => {},
      setExtraWorkspaceRoots: () => {},
    };
    const engine = new PaEngine({
      db,
      store,
      sessions: sessionsStub as never,
      tools: { setPaEngine() {} } as never,
    });
    t.after(() => engine.stop());

    const channel = new ChannelService(db, store, engine, () => true, undefined, undefined, dataDir);
    engine.attachChannel(channel);
    const imHub = new ImHub({ db, enabled: () => true });

    const remoteMember: ChannelMemberInfo = {
      id: 'remote-offline-1',
      kind: 'remote_bot',
      displayName: 'StudioBuilder',
      status: 'offline',
      remote: {
        environmentId: 'env-studio',
        environmentName: 'Mac Studio',
        remoteBotId: 'rbot-1',
        connected: false,
      },
    };
    let attempts = 0;
    const remoteAdapter: ChannelMemberAdapter = {
      kind: 'remote_bot',
      async dispatch(_member, event) {
        attempts += 1;
        if (attempts === 1) {
          return { dispatchId: event.dispatchId, state: 'offline', error: 'Mac Studio is offline' };
        }
        return { dispatchId: event.dispatchId, state: 'accepted' };
      },
      async cancel() {},
      isBusy: () => false,
    };
    imHub.registerMemberAdapter(remoteAdapter, {
      kind: 'remote_bot',
      exists: (id) => id === remoteMember.id,
      resolve: (ids) => (ids.includes(remoteMember.id) ? [remoteMember] : []),
      listAssignableBots: () => [remoteMember],
    });
    channel.attachIm(imHub, dataDir);

    const app = new Hono();
    registerPaRoutes(app, {
      channel,
      groupOperations: imHub.groups.ownerOperations,
      store,
      engine,
      sessions: sessionsStub as never,
      broadcaster: { broadcast() {} } as never,
      listAgents: () => [{ id: 'claude', name: 'Claude' }],
      connectors: null,
    });
    const postJson = (path: string, body: unknown, method = 'POST') =>
      app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    const createRes = await postJson('/api/pa/channels', { title: '#ops', clientKey: 'ops-create' });
    assert.equal(createRes.status, 200);
    const { channelId, epoch } = (await createRes.json()) as { channelId: string; epoch: string };
    assert.equal(
      (await postJson(`/api/pa/channels/${channelId}/members/${remoteMember.id}`, { epoch, action: 'add', clientKey: 'ops-add' }, 'PUT')).status,
      200,
    );

    const sendRes = await postJson(`/api/pa/channels/${channelId}/messages`, {
      epoch,
      action: 'post',
      text: '@StudioBuilder run check',
      clientKey: 'ops-msg-1',
      mentionedBotIds: [remoteMember.id],
    });
    assert.equal(sendRes.status, 200);
    await new Promise((r) => setTimeout(r, 25));

    // History returns delivery with dispatchId + state='offline' for the UI's Retry button.
    const histRes = await app.request(`/api/pa/channels/${channelId}/history`);
    assert.equal(histRes.status, 200);
    const histBody = (await histRes.json()) as {
      items: Array<{
        deliveries?: Array<{ botId: string; dispatchId?: string; state: string; error?: string }>;
      }>;
    };
    const delivery = histBody.items[0]?.deliveries?.[0];
    assert.ok(delivery?.dispatchId, 'delivery record must expose dispatchId');
    assert.equal(delivery.botId, remoteMember.id);
    assert.equal(delivery.state, 'offline');
    assert.equal(delivery.error, 'Mac Studio is offline');

    // UI Retry button calls POST /api/pa/channels/:channelId/dispatches/:dispatchId/retry.
    const retryRes = await postJson(
      `/api/pa/channels/${channelId}/dispatches/${delivery.dispatchId}/retry`,
      { epoch, clientKey: 'ops-retry-1' },
    );
    assert.equal(retryRes.status, 200);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(attempts, 2);

    const afterRetryRes = await app.request(`/api/pa/channels/${channelId}/history`);
    const afterRetryBody = (await afterRetryRes.json()) as {
      items: Array<{ deliveries?: Array<{ botId: string; dispatchId?: string; state: string }> }>;
    };
    assert.equal(afterRetryBody.items[0]?.deliveries?.[0]?.dispatchId, delivery.dispatchId);
    assert.equal(afterRetryBody.items[0]?.deliveries?.[0]?.state, 'accepted');
  });

  it('supports owner-local group-channel reactions via PUT/DELETE without waking bots, bumps revision, and invalidates WS', async (t) => {
    const rootDir = mkdtempSync(join(tmpdir(), 'gian-group-reactions-'));
    const dataDir = join(rootDir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const db = openDatabase(dataDir);
    t.after(() => {
      db.close();
      rmSync(rootDir, { recursive: true, force: true });
    });

    const store = new PaStore(db);
    const localBot = store.createBot({ name: 'Planner', agentId: 'claude' });
    const botSessionId = 'sess-planner-react';
    db.prepare(
      `INSERT INTO sessions(id, name, executor, agent_id, native_session_id, status, created_at, updated_at)
       VALUES(?, 'Planner', 'claude', 'claude', 'native-planner-react', 'idle', datetime('now'), datetime('now'))`,
    ).run(botSessionId);
    store.setBotConversation(localBot.id, botSessionId);

    const sessionsStub = {
      getActiveTurn: () => null,
      listPendingApprovals: () => [],
      setTurnPreface: () => {},
      setExtraWorkspaceRoots: () => {},
    };
    const engine = new PaEngine({
      db,
      store,
      sessions: sessionsStub as never,
      tools: { setPaEngine() {} } as never,
    });
    t.after(() => engine.stop());

    let botTurns = 0;
    engine.setChannelTurnRunner(async ({ sessionId, event }) => {
      botTurns += 1;
      const actor = { callerId: `session:${sessionId}`, sessionId, role: 'standard' as const, grants: ['pa.channel.reply'] };
      await engine.tool('pa.channel.reply', actor as never, { text: 'Bot reply in channel' }, `reply:${event.dispatchId}`);
    });

    const channel = new ChannelService(db, store, engine, () => true, undefined, undefined, dataDir);
    engine.attachChannel(channel);
    const imHub = new ImHub({ db, enabled: () => true });
    imHub.registerMemberAdapter(new LocalBotMemberAdapter(engine, imHub.ingress), {
      kind: 'local_bot',
      exists: (id) => Boolean(store.getBot(id)),
      resolve: (ids) =>
        ids.flatMap((id) => {
          const b = store.getBot(id);
          return b ? [{ id: b.id, kind: 'local_bot' as const, displayName: b.name, status: 'idle' as const }] : [];
        }),
      listAssignableBots: () =>
        store.listBots().map((b) => ({ id: b.id, kind: 'local_bot' as const, displayName: b.name, status: 'idle' as const })),
    });
    channel.attachIm(imHub, dataDir);

    const app = new Hono();
    registerPaRoutes(app, {
      channel,
      groupOperations: imHub.groups.ownerOperations,
      store,
      engine,
      sessions: sessionsStub as never,
      broadcaster: { broadcast() {} } as never,
      listAgents: () => [{ id: 'claude', name: 'Claude' }],
      connectors: null,
    });
    const reqJson = (path: string, method: string, body?: unknown, headers?: Record<string, string>) =>
      app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    const createRes = await reqJson('/api/pa/channels', 'POST', { title: '#react', clientKey: 'r-create' });
    assert.equal(createRes.status, 200);
    const { channelId, epoch } = (await createRes.json()) as { channelId: string; epoch: string };
    assert.equal(
      (await reqJson(`/api/pa/channels/${channelId}/members/${localBot.id}`, 'PUT', { epoch, action: 'add', clientKey: 'r-add' })).status,
      200,
    );
    const sendRes = await reqJson(`/api/pa/channels/${channelId}/messages`, 'POST', {
      epoch,
      action: 'post',
      text: '@Planner hello',
      clientKey: 'r-msg-1',
      mentionedBotIds: [localBot.id],
    });
    assert.equal(sendRes.status, 200);
    const { rootId } = (await sendRes.json()) as { entryId: string; rootId: string };
    await engine.waitForChannelIdle(localBot.id);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(botTurns, 1);

    const threadRes = await app.request(`/api/pa/channels/${channelId}/threads/${rootId}`);
    assert.equal(threadRes.status, 200);
    const threadBefore = (await threadRes.json()) as {
      revision: number;
      root: { id: string; reactions?: Array<{ emoji: string; actorId: string }> };
      items: Array<{ id: string; reactions?: Array<{ emoji: string; actorId: string }> }>;
    };
    const botReplyId = threadBefore.items[0]!.id;
    assert.deepEqual(threadBefore.root.reactions, []);
    assert.deepEqual(threadBefore.items[0]!.reactions, []);

    const wakesBefore = db.prepare<[], number>('SELECT count(*) FROM pa_group_wakes').pluck().get()!;
    const wsHints: Array<{ revision: number; reason: string }> = [];
    const unsubscribe = channel.subscribeConversation(
      { type: 'channels.subscribe', version: 1, channelId, epoch, lastRevision: threadBefore.revision },
      (hint) => wsHints.push({ revision: hint.revision, reason: hint.reason }),
    );
    t.after(() => unsubscribe?.());

    // PUT valid emoji on bot's thread reply -> bumps revision, invalidates WS, never wakes bot!
    const putRes = await reqJson(
      `/api/pa/channels/${channelId}/entries/${botReplyId}/reactions/${encodeURIComponent('👍')}`,
      'PUT',
      {},
    );
    assert.equal(putRes.status, 200);
    const putBody = (await putRes.json()) as {
      version: number;
      entryId: string;
      revision: number;
      reactions: Array<{ emoji: string; actorId: string }>;
    };
    assert.equal(putBody.version, 1);
    assert.equal(putBody.entryId, botReplyId);
    assert.ok(putBody.revision > threadBefore.revision);
    assert.deepEqual(putBody.reactions, [{ actorId: 'owner-local', emoji: '👍' }]);

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(botTurns, 1, 'group reaction must never wake a bot');
    assert.equal(db.prepare<[], number>('SELECT count(*) FROM pa_group_wakes').pluck().get()!, wakesBefore);
    assert.ok(wsHints.some((h) => h.reason === 'messages' && h.revision === putBody.revision));

    // Repeated PUT is idempotent (no revision bump).
    const dupPutRes = await reqJson(
      `/api/pa/channels/${channelId}/entries/${botReplyId}/reactions/${encodeURIComponent('👍')}`,
      'PUT',
      {},
    );
    assert.equal(dupPutRes.status, 200);
    const dupPutBody = (await dupPutRes.json()) as { revision: number; reactions: Array<{ emoji: string; actorId: string }> };
    assert.equal(dupPutBody.revision, putBody.revision);
    assert.deepEqual(dupPutBody.reactions, [{ actorId: 'owner-local', emoji: '👍' }]);

    // Thread page projects reactions identically to DM pages.
    const threadAfterPut = (await (await app.request(`/api/pa/channels/${channelId}/threads/${rootId}`)).json()) as {
      items: Array<{ id: string; reactions?: Array<{ emoji: string; actorId: string }> }>;
    };
    assert.deepEqual(threadAfterPut.items[0]!.reactions, [{ actorId: 'owner-local', emoji: '👍' }]);

    // PUT on top-level post projects in history page.
    const rootPutRes = await reqJson(
      `/api/pa/channels/${channelId}/entries/${rootId}/reactions/${encodeURIComponent('🚀')}`,
      'PUT',
      {},
    );
    assert.equal(rootPutRes.status, 200);
    const histAfterPut = (await (await app.request(`/api/pa/channels/${channelId}/history`)).json()) as {
      items: Array<{ id: string; reactions?: Array<{ emoji: string; actorId: string }> }>;
    };
    assert.deepEqual(histAfterPut.items[0]!.reactions, [{ actorId: 'owner-local', emoji: '🚀' }]);

    // DELETE removes the reaction, bumps revision, and invalidates WS without waking bots.
    const delRes = await reqJson(
      `/api/pa/channels/${channelId}/entries/${botReplyId}/reactions/${encodeURIComponent('👍')}`,
      'DELETE',
      {},
    );
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as { revision: number; reactions: Array<{ emoji: string; actorId: string }> };
    assert.ok(delBody.revision > putBody.revision);
    assert.deepEqual(delBody.reactions, []);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(wsHints.some((h) => h.reason === 'messages' && h.revision === delBody.revision));
    assert.equal(botTurns, 1);

    // Accepts 👎 emoji (200), and rejects disallowed 🤡 emoji (400), unknown message/channel (404), and cross-site requests (403).
    const thumbsDownRes = await reqJson(
      `/api/pa/channels/${channelId}/entries/${botReplyId}/reactions/${encodeURIComponent('👎')}`,
      'PUT',
      {},
    );
    assert.equal(thumbsDownRes.status, 200);
    const removeThumbsDownRes = await reqJson(
      `/api/pa/channels/${channelId}/entries/${botReplyId}/reactions/${encodeURIComponent('👎')}`,
      'DELETE',
      {},
    );
    assert.equal(removeThumbsDownRes.status, 200);

    const disallowedEmojiRes = await reqJson(
      `/api/pa/channels/${channelId}/entries/${botReplyId}/reactions/${encodeURIComponent('🤡')}`,
      'PUT',
      {},
    );
    assert.equal(disallowedEmojiRes.status, 400);

    const missingEntryRes = await reqJson(
      `/api/pa/channels/${channelId}/entries/no-such-entry/reactions/${encodeURIComponent('👍')}`,
      'PUT',
      {},
    );
    assert.equal(missingEntryRes.status, 404);

    const missingChannelRes = await reqJson(
      `/api/pa/channels/no-such-channel/entries/${botReplyId}/reactions/${encodeURIComponent('👍')}`,
      'PUT',
      {},
    );
    assert.equal(missingChannelRes.status, 404);

    const crossSiteRes = await reqJson(
      `/api/pa/channels/${channelId}/entries/${botReplyId}/reactions/${encodeURIComponent('👍')}`,
      'PUT',
      {},
      { 'Sec-Fetch-Site': 'cross-site' },
    );
    assert.equal(crossSiteRes.status, 403);
  });

  it('applies migration 119 cleanly on a populated 118 DB and preserves existing group messages', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'gian-mig-118-to-119-'));
    t.after(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const migrationsDir = new URL('../migrations', import.meta.url).pathname;
    const pre119 = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql') && f < '119_')
      .sort();
    assert.ok(pre119.some((f) => f.startsWith('117_')), 'expected 117 migration');
    assert.ok(pre119.some((f) => f.startsWith('118_')), 'expected 118 migration');

    // Build a populated schema-118 database before applying 119.
    const raw = new Database(dbPath(dir));
    raw.pragma('journal_mode = WAL');
    raw.pragma('foreign_keys = ON');
    raw.exec(`CREATE TABLE IF NOT EXISTS migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')));`);
    const recordMigration = raw.prepare('INSERT INTO migrations (filename) VALUES (?)');
    for (const file of pre119) {
      const sql = readFileSync(join(migrationsDir, file), 'utf8');
      const noTx = sql.slice(0, 200).includes('-- migration:no-transaction');
      if (noTx) {
        raw.exec(sql);
        recordMigration.run(file);
      } else {
        raw.transaction(() => {
          raw.exec(sql);
          recordMigration.run(file);
        })();
      }
    }

    // Confirm schema 118 has no reactions column on pa_group_messages yet.
    const cols118 = raw.prepare<[], { name: string }>('PRAGMA table_info(pa_group_messages)').all();
    assert.equal(cols118.some((c) => c.name === 'reactions'), false);

    // Populate 118 group tables with existing conversation, room, root post, and bot reply.
    const now = Date.now();
    raw.prepare("INSERT INTO pa_conversations(id, kind, creator_kind, creator_id, created_at) VALUES('ch-118', 'group', 'owner', 'owner-local', ?)").run(now);
    raw.prepare("INSERT INTO pa_group_rooms(channel_id, epoch, title) VALUES('ch-118', 'ep-118', '#populated')").run();
    raw.prepare("INSERT INTO pa_conversation_members(channel_id, actor_kind, actor_id, generation, active) VALUES('ch-118', 'owner', 'owner-local', 1, 1)").run();
    raw.prepare(
      `INSERT INTO pa_group_messages(id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send)
       VALUES('m-root-118', 'ch-118', 'ep-118', NULL, ?, 'owner', 'owner-local', 'Owner', 'Pre-119 root', '[]', '[]', 0)`,
    ).run(now);
    raw.prepare(
      `INSERT INTO pa_group_messages(id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send)
       VALUES('m-reply-118', 'ch-118', 'ep-118', 'm-root-118', ?, 'bot', 'bot-118', 'Planner', 'Pre-119 reply', '[]', '[]', 0)`,
    ).run(now + 10);
    raw.close();

    // Open through Host's openDatabase -> applies 119_pa_group_reactions.sql cleanly on populated 118 DB!
    const upgraded = openDatabase(dir);
    t.after(() => upgraded.close());

    const applied119 = upgraded
      .prepare("SELECT filename FROM migrations WHERE filename='119_pa_group_reactions.sql'")
      .get();
    assert.ok(applied119, 'migration 119_pa_group_reactions.sql must be applied');

    const rows = upgraded
      .prepare<[], { id: string; text: string; reactions: string }>(
        'SELECT id, text, reactions FROM pa_group_messages ORDER BY seq',
      )
      .all();
    assert.deepEqual(rows, [
      { id: 'm-root-118', text: 'Pre-119 root', reactions: '[]' },
      { id: 'm-reply-118', text: 'Pre-119 reply', reactions: '[]' },
    ]);

    // GroupTimeline reads existing rows with reactions: [] and updates them cleanly.
    const hub = new ImHub({ db: upgraded, enabled: () => true });
    const page = hub.groups.reader.page({ kind: 'owner' }, { channelId: 'ch-118' });
    assert.equal(page.items.length, 1);
    assert.deepEqual(page.items[0]!.reactions, []);

    const reacted = hub.groups.timeline.reaction('ch-118', 'm-reply-118', { actorId: 'owner-local', emoji: '✅' }, true);
    assert.deepEqual(reacted.reactions, [{ actorId: 'owner-local', emoji: '✅' }]);
    const thread = hub.groups.reader.page({ kind: 'owner' }, { channelId: 'ch-118', rootId: 'm-root-118' });
    assert.deepEqual(thread.items[0]!.reactions, [{ actorId: 'owner-local', emoji: '✅' }]);
  });

  it('dispatches shared-channel turns through sendMessage + TurnRuntime with PRAGMA foreign_keys = ON without FK violation and keeps sink active until turn completion', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'gian-channel-fk-'));
    const db = openDatabase(dir);
    db.pragma('foreign_keys = ON');
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    t.after(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const store = new PaStore(db);
    const bot = store.createBot({ name: 'ChannelBot', agentId: 'claude' });
    const botSessionId = 'sess-channelbot-fk';
    db.prepare(
      `INSERT INTO sessions(id, name, executor, agent_id, native_session_id, status, created_at, updated_at)
       VALUES(?, 'ChannelBot', 'claude', 'claude', 'native-channelbot', 'idle', datetime('now'), datetime('now'))`,
    ).run(botSessionId);
    store.setBotConversation(bot.id, botSessionId);

    const history = new SessionHistoryStore(db);
    const turns = new TurnRuntime(db, history);
    const broadcaster = new WsBroadcaster();
    const receivedToolRequestIds: Array<string | undefined> = [];
    const startedTurnIds: string[] = [];
    let turnSeq = 0;

    const sessionsStub = {
      getActiveTurn: (sid: string) => turns.get(sid),
      listPendingApprovals: () => [],
      setTurnPreface: () => {},
      setExtraWorkspaceRoots: () => {},
      stopTurn: async (sid: string) => {
        turns.finish(sid, 'stopped', new Date().toISOString());
        broadcaster.broadcast({ type: 'session:updated', session: { id: sid, status: 'done' } });
      },
      sendMessage: async (
        sessionId: string,
        _text: string,
        _items?: unknown,
        _oneShotBypass?: boolean,
        toolRequestId?: string,
      ) => {
        receivedToolRequestIds.push(toolRequestId);
        turnSeq += 1;
        const turnId = `turn-fk-${turnSeq}`;
        const active = turns.start(sessionId, turnId, new Date().toISOString(), { toolRequestId });
        startedTurnIds.push(active.id);
        return { turnId: active.id, turnNumber: active.number, configSnapshot: {} };
      },
    };

    const engine = new PaEngine({
      db,
      store,
      sessions: sessionsStub as never,
      tools: { setPaEngine() {} } as never,
      broadcaster,
    });
    t.after(() => engine.stop());

    const publishedReplies: Array<{ text: string; action: string }> = [];
    const stateLog: Array<{ id: string; state: string; error?: string | null; queuePosition?: number | null }> = [];
    const mkSink = () => ({
      kind: 'group' as const,
      publish: (input: { text: string; action: string }) => {
        publishedReplies.push({ text: input.text, action: input.action });
        return { channelId: 'chan-fk', epoch: 'ep-fk', revision: publishedReplies.length, entryId: `m-${publishedReplies.length}`, rootId: 'root-fk' };
      },
    });
    const mkEv = (id: string): ChannelDispatchEvent => ({
      dispatchId: id,
      channelId: 'chan-fk',
      channelTitle: '#fk-test',
      epoch: 'ep-fk',
      membershipGeneration: 1,
      rootId: `root-${id}`,
      triggerEntryId: `trig-${id}`,
      author: { kind: 'owner', id: 'owner-local', name: 'Owner' },
      text: `@ChannelBot ${id}`,
      createdAt: Date.now(),
      attachments: [],
      localPathNotices: [],
      recentContext: [],
      members: [{ id: bot.id, name: bot.name, kind: 'local_bot' }],
    });

    const ack1 = await engine.dispatchChannelTurn(bot.id, mkEv('disp-1'), mkSink(), {
      onStateChange: (u) => stateLog.push({ id: 'disp-1', ...u }),
    });
    const ack2 = await engine.dispatchChannelTurn(bot.id, mkEv('disp-2'), mkSink(), {
      onStateChange: (u) => stateLog.push({ id: 'disp-2', ...u }),
    });

    assert.equal(ack1.state, 'accepted');
    assert.equal(ack2.state, 'queued');
    assert.equal(ack2.queuePosition, 1);

    // Let microtask start disp-1's sendMessage -> TurnRuntime.start.
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(receivedToolRequestIds, [undefined]);
    assert.deepEqual(startedTurnIds, ['turn-fk-1']);
    assert.equal(
      stateLog.some((e) => e.id === 'disp-1' && e.state === 'failed'),
      false,
      `unexpected failure in stateLog: ${JSON.stringify(stateLog)}`,
    );
    assert.equal(
      stateLog.some((e) => e.id === 'disp-1' && e.state === 'done'),
      false,
      'dispatch must remain working while the turn is still running',
    );

    // Persisted turn row must have NULL tool_request_id under PRAGMA foreign_keys = ON.
    const row1 = db
      .prepare<[string], { status: string; tool_request_id: string | null }>(
        'SELECT status, tool_request_id FROM turns WHERE id = ?',
      )
      .get('turn-fk-1');
    assert.deepEqual(row1, { status: 'running', tool_request_id: null });

    // While turn-fk-1 is running, pa.channel.reply must still see the active channel sink.
    const actor = {
      callerId: `session:${botSessionId}`,
      sessionId: botSessionId,
      role: 'standard' as const,
      grants: ['pa.channel.reply'],
    };
    await engine.tool('pa.channel.reply', actor as never, { text: 'Reply during live turn' }, 'reply-fk-1');
    assert.deepEqual(publishedReplies, [{ text: 'Reply during live turn', action: 'reply' }]);

    // Complete turn-fk-1 -> disp-1 transitions to done and queued disp-2 starts turn-fk-2.
    turns.finish(botSessionId, 'completed', new Date().toISOString());
    broadcaster.broadcast({ type: 'session:updated', session: { id: botSessionId, status: 'done' } });
    await new Promise((r) => setTimeout(r, 25));

    assert.ok(stateLog.some((e) => e.id === 'disp-1' && e.state === 'done'));
    assert.deepEqual(startedTurnIds, ['turn-fk-1', 'turn-fk-2']);
    assert.deepEqual(receivedToolRequestIds, [undefined, undefined]);

    // Finish turn-fk-2 with error -> disp-2 transitions to failed.
    turns.finish(botSessionId, 'error', new Date().toISOString());
    broadcaster.broadcast({ type: 'session:updated', session: { id: botSessionId, status: 'error' } });
    await engine.waitForChannelIdle(bot.id);

    assert.ok(stateLog.some((e) => e.id === 'disp-2' && e.state === 'failed'));
  });
});
