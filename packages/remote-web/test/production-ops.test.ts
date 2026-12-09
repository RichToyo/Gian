import { describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_PROTOCOL,
  AUTH_PROTOCOL,
  MAX_FILE_PREVIEW_BYTES,
  RemoteProtocolError,
  bytesToBase64Url,
  exportPublicJwk,
  generateCanonicalId,
  generateP256KeyPair,
  sha256Hex,
  splitSnapshotParts,
  type RemoteMethod,
  type RemoteStateSnapshot,
  type RemoteTranscriptItem,
} from '@gian/remote-protocol';
import type { TranscriptItem } from '@gian/chat-ui';
import { MemoryEncryptedHostCache, type EncryptedHostCache } from '../src/cache/encrypted-cache.js';
import { serverIdentityFetch } from './server-identity-fetch.js';
import { createProductionController } from '../src/controller/create.js';
import {
  READ_COMMAND_TIMEOUT_MS,
  READ_STALL_RECONNECT_MS,
  SNAPSHOT_ASSEMBLY_TIMEOUT_MS,
} from '../src/controller/production.js';
import { applyCanonicalEvent, applyRemoteTranscriptItem, applySnapshotToState, applyStatePatch } from '../src/controller/apply-control.js';
import { advanceCanonicalSequence, occupiesCanonicalSequence } from '../src/controller/event-sequence.js';
import { viewerFromPreviewError } from '../src/controller/file-preview.js';
import {
  nextUnknownCommandId,
  takePendingOnDisconnect,
} from '../src/controller/pending-commands.js';
import type { DeviceRelayClientOptions, DeviceRelayLike } from '../src/transport/relay-client.js';
import { sessionSendParams } from '../src/controller/session-send.js';
import { emptyDirectoryState, emptyDraft, type RemoteFileHandle, type RemoteUiState } from '../src/controller/types.js';
import { MemoryBrowserIdentityStore } from '../src/transport/identity.js';
import { MemoryCookieJar, type RemoteHttpClient } from '../src/transport/http.js';
import { sampleInteraction } from '../src/scenarios.js';

const hostId = '11111111-1111-4111-8111-111111111111';
const hostB = '22222222-2222-4222-8222-222222222222';
const deviceA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const deviceB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function emptyState(): RemoteUiState {
  return {
    auth: { kind: 'pairing', pairing: { kind: 'enter-code', attemptsLeft: 5 } },
    connection: { kind: 'online' },
    hosts: [],
    currentHostId: hostId,
    locale: 'en',
    workspaces: [],
    tasks: [],
    sessions: [],
    interactions: [],
    interactionPhases: {},
    interactionErrors: {},
    capabilities: {},
    catalogRevision: 'rev-0',
    catalog: null,
    catalogInvalidated: false,
    logos: {},
    snapshotReceivedAt: null,
    view: { kind: 'empty' },
    mobilePage: 'chat',
    transcripts: {},
    drafts: {},
    translations: {},
    queueNotice: null,
    fileViewer: null,
    fileDownload: { status: 'idle' },
    mutations: {},
    unknownCommandId: null,
    settings: { theme: 'light', accent: 'azure' },
  };
}

describe('production controller operations', () => {
  it('restores remembered Hosts without GitHub even when the cookie exposes only one Host', async () => {
    const requests: string[] = [];
    const { controller } = await pairedController({ extraHosts: [hostB], directoryHostIds: [hostId],
      autoRestore: true, onRequest: path => requests.push(path) });
    try {
      await viWait(async () => controller.state.hosts.length === 2);
      expect(controller.state.hosts.map(host => host.id)).toEqual([hostId, hostB]);
      expect(controller.state.account?.status).toBe('signed_out');
      expect(requests.some(path => path.startsWith('/api/v1/account/'))).toBe(false);
    } finally { controller.close(); }
  });
  it('replaces only the GitHub bearer on account completion and keeps Remote until explicit sign-out', async () => {
    let restoreReads = 0;
    const { identity, cache, controller } = await pairedController({
      createRelay: input => new FakeRelay(input),
      beforeGet: async () => { restoreReads += 1; },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      const readsBeforeLogin = restoreReads;
      controller.actions.startGitHubLogin!();
      await viWait(async () => controller.state.account?.userCode === 'CODE');
      controller.actions.pollGitHubLogin!();
      await viWait(async () => controller.state.account?.status === 'signed_in');
      expect(restoreReads).toBe(readsBeforeLogin);
      expect(controller.state.connection).toEqual({ kind: 'online' });
      expect(controller.state.currentHostId).toBe(hostId);
      expect(await identity.listHostIds()).toEqual([hostId]);
      expect(await cache.get(hostId)).not.toBeNull();
      expect((await cache.get('__account__') as { account_token?: string }).account_token).toBe('new-account-token');

      controller.actions.logoutBrowser();
      await viWait(async () => (await identity.listHostIds()).length === 0 && (await cache.get(hostId)) === null);
      expect(controller.state.connection).toEqual({ kind: 'browser_offline' });
    } finally { controller.close(); }
  });
  it('does not authenticate a stale Host after delayed server identity discovery', async () => {
    let release!: () => void;
    let markEntered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    let first = true;
    const challenges: string[] = [];
    const { controller } = await pairedController({
      extraHosts: [hostB],
      identityFetch: async (input, init) => {
        if (first) { first = false; markEntered(); await gate; }
        return serverIdentityFetch(input, init);
      },
      createRelay: input => new FakeRelay(input),
      beforeRequest(path, body) {
        if (path === '/api/v1/sessions/device-challenge') challenges.push(String((body as { host_id?: string }).host_id));
      },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await entered;
      controller.actions.challengeLogin(hostB);
      release();
      await viWait(async () => controller.state.connection.kind === 'online' && controller.state.currentHostId === hostB);
      expect(challenges).toEqual([hostB]);
    } finally { release(); controller.close(); }
  });
  it('resolves relative paths before preview and reports an error even when the resolved label changed', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({ createRelay(input) {
      const relay = new FakeRelay(input); relays.push(relay); return relay;
    } });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      const handle = { id: './README.md:2', sessionId: generateCanonicalId(), label: 'README.md:2' };
      controller.actions.openFile(handle);
      await viWait(async () => relays[0]!.sent.some(message => message.method === 'file.resolve'));
      const resolving = relays[0]!.sent.find(message => message.method === 'file.resolve')!;
      expect(resolving.params).toEqual({ session_id: handle.sessionId, reference: handle.id });
      const resolved = { ...handle, id: generateCanonicalId(), label: 'README.md' };
      await relays[0]!.emit({ type: 'command.result', command_id: resolving.command_id, ok: true,
        data: previewResult(resolved, generateCanonicalId(), 4).file });
      await viWait(async () => relays[0]!.sent.some(message => message.method === 'file.preview'));
      const preview = relays[0]!.sent.find(message => message.method === 'file.preview')!;
      expect(preview.params).toEqual({ handle_id: resolved.id });
      await relays[0]!.emit({ type: 'command.result', command_id: preview.command_id, ok: false,
        error: { code: 'FILE_REFERENCE_EXPIRED', message: 'changed' } });
      await viWait(async () => controller.state.fileViewer?.status === 'expired');
      expect(controller.state.fileViewer?.handle.label).toBe('README.md');
    } finally { controller.close(); }
  });
  it('ignores an outstanding automatic restore after the user chooses Add computer', async () => {
    let release!: () => void;
    let reached = false;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const connect = vi.fn((input: DeviceRelayClientOptions) => new FakeRelay(input));
    const { controller } = await pairedController({
      autoRestore: true, createRelay: connect,
      async beforeGet() { reached = true; await waiting; },
    });
    try {
      await viWait(async () => reached);
      controller.actions.startPairing();
      release();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(connect).not.toHaveBeenCalled();
      expect(controller.state).toMatchObject({ addingHost: true, currentHostId: null,
        auth: { kind: 'pairing', pairing: { kind: 'enter-code' } } });
    } finally { release(); controller.close(); }
  });
  it('requests a full snapshot after switching back and keeps drafts partitioned by Host', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      extraHosts: [hostB],
      createRelay(input) { const relay = new FakeRelay(input); relays.push(relay); return relay; },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      await relays[0]!.emit({ ...sampleSnapshot(hostId, 'Office'), event_sequence: 1 });
      const draftId = generateCanonicalId();
      controller.actions.setDraftText(draftId, 'unsent office draft');
      controller.actions.selectHost(hostB);
      expect(controller.state.sessions).toEqual([]);
      expect(controller.state.drafts[draftId]).toBeUndefined();
      await viWait(async () => relays.length === 2 && controller.state.connection.kind === 'online');
      controller.actions.selectHost(hostId);
      expect(controller.state.drafts[draftId]?.text).toBe('unsent office draft');
      await viWait(async () => relays.length === 3 && relays[2]!.sent.some(message => message.method === 'state.refresh'));
      expect(relays[2]!.sent.some(message => message.type === 'resume.request')).toBe(false);
    } finally { controller.close(); }
  });
  it('keeps other Hosts selectable while the remembered computer fails authentication', async () => {
    const { controller } = await pairedController({
      extraHosts: [hostB], autoRestore: true, reconnectBaseMs: 10_000,
      hostSelection: { get: () => hostId, set() {} },
      beforeRequest(path, body) {
        if (path === '/api/v1/sessions/device-challenge' && (body as { host_id: string }).host_id === hostId) {
          throw new Error('network failed');
        }
      },
      createRelay: input => new FakeRelay(input),
    });
    try {
      await viWait(async () => controller.state.connectionFailed === true);
      expect(controller.state.connectionPhase).toBe('auth');
      expect(controller.state.hosts.map(host => host.id)).toEqual([hostId, hostB]);
      controller.actions.selectHost(hostB);
      await viWait(async () => controller.state.connection.kind === 'online');
      expect(controller.state.currentHostId).toBe(hostB);
    } finally { controller.close(); }
  });
  it('restores the selected paired Host and keeps the full list available', async () => {
    let selected: string | null = hostB;
    const connected: string[] = [];
    const { controller } = await pairedController({
      extraHosts: [hostB], autoRestore: true,
      hostSelection: { get: () => selected, set: id => { selected = id; } },
      createRelay(input) { connected.push(input.hostId); return new FakeRelay(input); },
    });
    try {
      await viWait(async () => controller.state.connection.kind === 'online');
      expect(connected).toEqual([hostB]);
      expect(controller.state.hosts.map(host => host.id)).toEqual([hostId, hostB]);
      controller.actions.selectHost(hostId);
      await viWait(async () => connected.length === 2);
      expect(selected).toBe(hostId);
    } finally { controller.close(); }
  });

  it('does not connect an unknown remembered selection when several paired Hosts exist', async () => {
    let selected: string | null = 'removed-host';
    const connect = vi.fn((input: DeviceRelayClientOptions) => new FakeRelay(input));
    const { controller } = await pairedController({
      extraHosts: [hostB], autoRestore: true, createRelay: connect,
      hostSelection: { get: () => selected, set: id => { selected = id; } },
    });
    try {
      await viWait(async () => controller.state.hosts.length === 2);
      expect(controller.state.currentHostId).toBeNull();
      expect(connect).not.toHaveBeenCalled();
      expect(selected).toBeNull();
    } finally { controller.close(); }
  });

  it('adding a computer suppresses old-Host restore and cancel keeps existing keys', async () => {
    const paths: string[] = [];
    const { controller, identity } = await pairedController({
      autoRestore: true, onRequest: path => paths.push(path),
      createRelay: input => new FakeRelay(input),
    });
    try {
      await viWait(async () => controller.state.connection.kind === 'online');
      const key = await identity.hostIdentity(hostId);
      controller.actions.startPairing();
      const previousCalls = paths.length;
      controller.actions.restoreBrowserSession();
      await Promise.resolve();
      expect(paths).toHaveLength(previousCalls);
      expect(controller.state).toMatchObject({ addingHost: true, currentHostId: null,
        auth: { kind: 'pairing', pairing: { kind: 'enter-code' } } });
      controller.actions.cancelPairing();
      await viWait(async () => controller.state.connection.kind === 'online');
      expect(controller.state.currentHostId).toBe(hostId);
      expect(await identity.hostIdentity(hostId)).toBe(key);
    } finally { controller.close(); }
  });

  it('refreshes all pairings after adding a second Host without a page reload', async () => {
    const { controller, identity } = await pairedController({
      autoRestore: true, pairingHost: hostB, createRelay: input => new FakeRelay(input),
    });
    try {
      await viWait(async () => controller.state.connection.kind === 'online');
      const originalKey = await identity.hostIdentity(hostId);
      controller.actions.startPairing();
      controller.actions.submitPairingCode('K7DM-F2Q9');
      await viWait(async () => controller.state.currentHostId === hostB
        && controller.state.connection.kind === 'online' && controller.state.addingHost === false);
      expect(controller.state.hosts.map(host => host.id)).toEqual([hostId, hostB]);
      expect(await identity.hostIdentity(hostId)).toBe(originalKey);
      controller.actions.selectHost(hostId);
      await viWait(async () => controller.state.currentHostId === hostId && controller.state.connection.kind === 'online');
    } finally { controller.close(); }
  });

  it.each(['send-failure', 'command-rejected'] as const)('observes command rejection while transport send is pending: %s', async (failure) => {
    let relay: FakeRelay | undefined;
    let releaseSend!: () => void;
    let rejectSend!: (error: Error) => void;
    const sending = new Promise<void>((resolve, reject) => {
      releaseSend = resolve;
      rejectSend = reject;
    });
    const { controller } = await pairedController({
      createRelay(input) {
        relay = new FakeRelay(input);
        const send = relay.sendControl.bind(relay);
        relay.sendControl = async (message) => {
          await send(message);
          if ((message as { method?: string }).method === 'session.subscribe') await sending;
        };
        return relay;
      },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      controller.actions.retryTranscript(generateCanonicalId());
      await viWait(async () => relay!.sent.some(message => message.method === 'session.subscribe'));
      const request = relay!.sent.find(message => message.method === 'session.subscribe')!;
      if (failure === 'command-rejected') {
        await relay!.emit({
          type: 'command.result',
          command_id: String(request.command_id),
          ok: false,
          error: { code: 'UNKNOWN_OUTCOME', message: 'disconnected before session.subscribe returned' },
        });
      } else rejectSend(new RemoteProtocolError('HOST_OFFLINE', 'send failed before receipt'));
      // Let the runtime's unhandled-rejection check run before transport settles.
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(controller.state.mutations[String(request.command_id)]?.phase)
        .toBe(failure === 'command-rejected' ? 'unknown' : 'failed');
    } finally {
      releaseSend();
      controller.close();
    }
  });

  it('allows slow Host projections to finish before rebuilding the Relay', () => {
    expect(READ_STALL_RECONNECT_MS).toBeGreaterThanOrEqual(30_000);
    expect(READ_COMMAND_TIMEOUT_MS).toBeGreaterThanOrEqual(READ_STALL_RECONNECT_MS * 3);
  });

  it('keeps a message draft until the Host canonically accepts session.send', async () => {
    let relay: FakeRelay | undefined;
    const { controller } = await pairedController({
      createRelay(input) {
        relay = new FakeRelay(input);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');

    const sessionId = generateCanonicalId();
    controller.actions.setDraftText(sessionId, 'message from mobile');
    controller.actions.sendDraft(sessionId);
    await viWait(async () => relay!.sent.some(message => (
      message.type === 'command.request' && message.method === 'session.send'
    )));
    expect(controller.state.drafts[sessionId]?.text).toBe('message from mobile');

    const request = relay!.sent.find(message => message.method === 'session.send')!;
    await relay!.emit({
      type: 'command.result',
      command_id: String(request.command_id),
      ok: true,
      data: { session: remoteSession(sessionId) },
    });
    await viWait(async () => controller.state.drafts[sessionId]?.text === '');
    controller.close();
  });

  it('does not erase a newer edit when an earlier session.send succeeds', async () => {
    let relay: FakeRelay | undefined;
    const { controller } = await pairedController({
      createRelay(input) {
        relay = new FakeRelay(input);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');

    const sessionId = generateCanonicalId();
    controller.actions.setDraftText(sessionId, 'first message');
    controller.actions.sendDraft(sessionId);
    await viWait(async () => relay!.sent.some(message => message.method === 'session.send'));
    const request = relay!.sent.find(message => message.method === 'session.send')!;
    controller.actions.setDraftText(sessionId, 'next message');
    await relay!.emit({
      type: 'command.result',
      command_id: String(request.command_id),
      ok: true,
      data: { session: remoteSession(sessionId) },
    });

    await viWait(async () => controller.state.mutations[String(request.command_id)]?.phase === 'succeeded');
    expect(controller.state.drafts[sessionId]?.text).toBe('next message');
    controller.close();
  });

  it('keeps a message draft when no live Relay can accept it', async () => {
    const { controller } = await pairedController();
    const sessionId = generateCanonicalId();
    controller.actions.setDraftText(sessionId, 'do not lose this');

    controller.actions.sendDraft(sessionId);
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(controller.state.drafts[sessionId]?.text).toBe('do not lose this');
    controller.close();
  });

  it('clears the retained draft after reconnect confirms the original command id', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');

    const sessionId = generateCanonicalId();
    controller.actions.setDraftText(sessionId, 'survive reconnect');
    controller.actions.sendDraft(sessionId);
    await viWait(async () => relays[0]!.sent.some(message => message.method === 'session.send'));
    const original = relays[0]!.sent.find(message => message.method === 'session.send')!;
    relays[0]!.close('socket_closed');

    await viWait(async () => relays.length === 2 && relays[1]!.sent.some(message => (
      message.method === 'command.status'
    )));
    expect(controller.state.drafts[sessionId]?.text).toBe('survive reconnect');
    const statusRequest = relays[1]!.sent.find(message => message.method === 'command.status')!;
    await relays[1]!.emit({
      type: 'command.result',
      command_id: String(statusRequest.command_id),
      ok: true,
      data: {
        command_id: String(original.command_id),
        state: 'succeeded',
        result: { session: remoteSession(sessionId) },
      },
    });

    await viWait(async () => controller.state.drafts[sessionId]?.text === '');
    expect(controller.state.mutations[String(original.command_id)]?.phase).toBe('succeeded');
    controller.close();
  });

  it('rebuilds a stalled Relay and replays transcript reads instead of status lookups', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      readStallMs: 20,
      readTimeoutMs: 1_000,
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    const initialSync = relays[0]!.sent.find(message => message.method === 'state.refresh');
    await relays[0]!.emit({
      type: 'command.result',
      command_id: String(initialSync!.command_id),
      ok: true,
      data: { ...sampleSnapshot(hostId, 'Office Mac'), event_sequence: 5 },
    });

    const sessionId = generateCanonicalId();
    controller.actions.retryTranscript(sessionId);
    await viWait(async () => relays[0]!.sent.some(message => message.method === 'session.page'));
    const originalPage = relays[0]!.sent.find(message => message.method === 'session.page')!;

    await viWait(async () => relays.length === 2 && relays[1]!.sent.some(message => (
      message.method === 'session.subscribe'
    )));
    expect(relays[1]!.sent.some(message => message.method === 'command.status')).toBe(false);
    const replayedSubscribe = relays[1]!.sent.find(message => message.method === 'session.subscribe')!;
    await relays[1]!.emit({
      type: 'command.result',
      command_id: String(replayedSubscribe.command_id),
      ok: true,
      data: { session: remoteSession(sessionId), cursor: 'session-rev-1' },
    });

    await viWait(async () => relays[1]!.sent.some(message => message.method === 'session.page'));
    const replayedPage = relays[1]!.sent.find(message => message.method === 'session.page')!;
    expect(replayedPage.command_id).not.toBe(originalPage.command_id);
    await relays[1]!.emit({
      type: 'command.result',
      command_id: String(replayedPage.command_id),
      ok: true,
      data: { session_id: sessionId, has_more: false, items: [] },
    });

    await viWait(async () => controller.state.transcripts[sessionId]?.hydrated === true);
    expect(controller.state.transcripts[sessionId]?.historyError).toBeNull();
    controller.close();
  });

  it('does not deadlock reconnect when the first replayed read also stalls', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      readStallMs: 20,
      readTimeoutMs: 1_000,
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    const initialSync = relays[0]!.sent.find(message => message.method === 'state.refresh');
    await relays[0]!.emit({
      type: 'command.result',
      command_id: String(initialSync!.command_id),
      ok: true,
      data: { ...sampleSnapshot(hostId, 'Office Mac'), event_sequence: 5 },
    });

    controller.actions.retryTranscript(generateCanonicalId());
    await viWait(async () => relays.length >= 2 && relays[1]!.sent.some(message => (
      message.method === 'session.subscribe' || message.method === 'session.page'
    )));
    expect(controller.state.unknownCommandId).toBeNull();

    // Leave the replay on relay 2 unanswered. Its own stall watchdog must
    // release connectInFlight so the scheduled reconnect can create relay 3.
    await viWait(async () => relays.length >= 3, 1_500);
    controller.close();
  });

  it('keeps retrying after repeated handshake failures until the Host is reachable', async () => {
    const relays: FakeRelay[] = [];
    let failuresRemaining = 4;
    const { controller } = await pairedController({
      reconnectBaseMs: 5,
      reconnectMaxMs: 20,
      createRelay(input) {
        const isReconnect = relays.length > 0;
        const relay = new FakeRelay(input, async () => {
          if (isReconnect && failuresRemaining > 0) {
            failuresRemaining -= 1;
            throw new RemoteProtocolError('HOST_OFFLINE', 'temporary handshake failure');
          }
        });
        relays.push(relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');

    relays[0]!.close('socket_closed');

    await viWait(async () => relays.length >= 6 && relays.at(-1)?.isOpen === true, 1_500);
    expect(controller.state.connection.kind).toBe('online');
    expect(failuresRemaining).toBe(0);
    controller.close();
  });

  it('reconnects immediately when the browser comes back online', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      reconnectBaseMs: 1_000,
      reconnectMaxMs: 1_000,
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');

      window.dispatchEvent(new Event('offline'));
      expect(controller.state.connection.kind).toBe('browser_offline');
      window.dispatchEvent(new Event('online'));

      await viWait(async () => relays.length >= 2 && relays[1]!.isOpen, 500);
      expect(controller.state.connection.kind).toBe('online');
    } finally {
      controller.close();
    }
  });

  it('Refresh state immediately reconnects an unavailable Relay and shows progress', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');

    relays[0]!.close('socket_closed');
    expect(controller.state.connection.kind).toBe('relay_reconnecting');
    controller.actions.refreshState();
    expect(controller.state.connection.kind).toBe('resyncing');

    await viWait(async () => relays.length >= 2 && relays[1]!.sent.some(message => (
      message.method === 'state.refresh'
    )));
    const refresh = relays[1]!.sent.find(message => message.method === 'state.refresh')!;
    await relays[1]!.emit({
      type: 'command.result',
      command_id: String(refresh.command_id),
      ok: true,
      data: sampleSnapshot(hostId, 'Office Mac'),
    });
    await viWait(async () => controller.state.connection.kind === 'online');
    controller.close();
  });

  it('fresh connect requests a full state refresh instead of waiting for a host push', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      await viWait(async () => relays[0]!.sent.some(message => (
        message.type === 'command.request' && message.method === 'state.refresh'
      )));
    } finally {
      controller.close();
    }
  });

  it('reconnect with prior state resumes without a full state refresh', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      await viWait(async () => relays[0]!.isOpen);
      const refresh = relays[0]!.sent.find(message => message.method === 'state.refresh');
      await relays[0]!.emit({
        type: 'command.result',
        command_id: String(refresh!.command_id),
        ok: true,
        data: { ...sampleSnapshot(hostId, 'Office Mac'), event_sequence: 5 },
      });
      relays[0]!.close('socket_closed');
      await viWait(async () => relays.length >= 2 && relays[1]!.isOpen, 2_000);
      await viWait(async () => relays[1]!.sent.some(message => message.type === 'resume.request'));
      expect(relays[1]!.sent.some(message => message.method === 'state.refresh')).toBe(false);
      const resume = relays[1]!.sent.find(message => message.type === 'resume.request');
      expect(resume).toMatchObject({ after_event_sequence: 4, current_revision: 'rev-1' });
    } finally {
      controller.close();
    }
  });

  it('resume with an included transcript page hydrates without a session.page round trip', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    const sessionId = generateCanonicalId();
    const activeTurnId = generateCanonicalId();
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      const initialSync = relays[0]!.sent.find(message => message.method === 'state.refresh');
      await relays[0]!.emit({
        type: 'command.result',
        command_id: String(initialSync!.command_id),
        ok: true,
        data: {
          ...sampleSnapshot(hostId, 'Office Mac'),
          event_sequence: 5,
          sessions: [{ ...remoteSession(sessionId), active_turn: { id: activeTurnId, turn_number: 1 } }],
        },
      });
      controller.actions.selectSession(sessionId);
      await viWait(async () => relays[0]!.sent.some(message => message.method === 'session.page'));
      const pageCommand = relays[0]!.sent.find(message => message.method === 'session.page')!;
      await relays[0]!.emit({
        type: 'command.result',
        command_id: String(pageCommand.command_id),
        ok: true,
        data: { session_id: sessionId, has_more: false, items: [] },
      });
      await viWait(async () => controller.state.transcripts[sessionId]?.hydrated === true);
      expect(controller.state.transcripts[sessionId]?.streaming).toBe(true);

      relays[0]!.close('socket_closed');
      expect(controller.state.transcripts[sessionId]?.streaming).toBe(false);
      await viWait(async () => relays.length >= 2 && relays[1]!.isOpen, 2_000);
      await viWait(async () => relays[1]!.sent.some(message => message.type === 'resume.request'));
      expect(controller.state.transcripts[sessionId]?.streaming).toBe(false);
      await relays[1]!.emit({
        type: 'resume.ok',
        host_generation: generateCanonicalId(),
        replay_from: 5,
        replay_through: 5,
        revision: 'rev-1',
        transcript_included: true,
      });
      expect(controller.state.transcripts[sessionId]?.streaming).toBe(false);
      await relays[1]!.emit({
        type: 'transcript.page',
        session_id: sessionId,
        has_more: false,
        items: [{
          id: generateCanonicalId(),
          turn_id: generateCanonicalId(),
          turn: 0,
          ts: Date.now(),
          kind: 'user',
          text: 'pushed history',
        }],
      });
      await viWait(async () => (controller.state.transcripts[sessionId]?.items.length ?? 0) === 1);
      expect(controller.state.transcripts[sessionId]?.hydrated).toBe(true);
      expect(controller.state.transcripts[sessionId]?.streaming).toBe(true);
      expect(relays[1]!.sent.some(message => message.method === 'session.page')).toBe(false);
    } finally {
      controller.close();
    }
  });

  it('a host.offline notice shows the host offline and retries with a short cap', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      reconnectBaseMs: 20,
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      const initialSync = relays[0]!.sent.find(message => message.method === 'state.refresh');
      await relays[0]!.emit({
        type: 'command.result',
        command_id: String(initialSync!.command_id),
        ok: true,
        data: { ...sampleSnapshot(hostId, 'Office Mac'), event_sequence: 5 },
      });
      relays[0]!.emitNotice({ type: 'host.offline', host_id: hostId });
      expect(controller.state.connection.kind).toBe('host_offline');
      await viWait(async () => relays.length >= 2 && relays[1]!.isOpen, 1_000);
      await viWait(async () => controller.state.connection.kind === 'online');
    } finally {
      controller.close();
    }
  });

  it('a host.online notice reconnects immediately without waiting out the backoff', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      reconnectBaseMs: 30_000,
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      relays[0]!.close('socket_closed');
      expect(controller.state.connection.kind).toBe('relay_reconnecting');
      relays[0]!.emitNotice({ type: 'host.online', host_id: hostId });
      await viWait(async () => relays.length >= 2 && relays[1]!.isOpen, 1_000);
      await viWait(async () => controller.state.connection.kind === 'online');
    } finally {
      controller.close();
    }
  });

  it('keeps draft and selected session until a split snapshot is fully verified', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    const sessionId = generateCanonicalId();
    const full = {
      ...sampleSnapshot(hostId, 'Office Mac'),
      event_sequence: 9,
      catalog_revision: 'full-snapshot',
      sessions: [remoteSession(sessionId)],
    };
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      const initialSync = relays[0]!.sent.find(message => message.method === 'state.refresh');
      await relays[0]!.emit({
        type: 'command.result',
        command_id: String(initialSync!.command_id),
        ok: true,
        data: { ...full, event_sequence: 5, catalog_revision: 'old-snapshot' },
      });
      controller.actions.setDraftText(sessionId, 'Unsent work');
      controller.actions.refreshState();
      await viWait(async () => relays[0]!.sent.filter(message => message.method === 'state.refresh').length === 2);
      const refresh = relays[0]!.sent.filter(message => message.method === 'state.refresh').at(-1)!;
      await relays[0]!.emit({
        type: 'command.result', command_id: refresh.command_id, ok: true,
        data: { type: 'state.snapshot.pending', snapshot_id: full.snapshot_id },
      });
      const parts = await splitSnapshotParts(full, 256);
      await relays[0]!.emit(parts[0]!);
      expect(controller.state.catalogRevision).toBe('old-snapshot');
      expect(controller.state.view).toEqual({ kind: 'chat', sessionId });
      expect(controller.state.drafts[sessionId]?.text).toBe('Unsent work');
      expect(controller.state.mutations[String(refresh.command_id)]?.phase).toBe('pending');
      expect(controller.state.connection.kind).toBe('resyncing');
      for (const part of parts.slice(1)) await relays[0]!.emit(part);
      expect(controller.state.catalogRevision).toBe('full-snapshot');
      expect(controller.state.drafts[sessionId]?.text).toBe('Unsent work');
      expect(controller.state.mutations[String(refresh.command_id)]?.phase).toBe('succeeded');
      expect(controller.state.connection.kind).toBe('online');
    } finally {
      controller.close();
    }
  });

  it('applies a split snapshot that finishes after a newer patch, then replays the patch instead of reconnecting', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      createRelay(input) { const relay = new FakeRelay(input); relays.push(relay); return relay; },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => relays[0]?.sent.some(message => message.method === 'state.refresh') === true);
      const first = relays[0]!.sent.find(message => message.method === 'state.refresh')!;
      const previous = { ...sampleSnapshot(hostId, 'Office'), event_sequence: 5 };
      await relays[0]!.emit({ type: 'command.result', command_id: first.command_id, ok: true, data: previous });
      controller.actions.refreshState();
      await viWait(async () => relays[0]!.sent.filter(message => message.method === 'state.refresh').length === 2);
      const refresh = relays[0]!.sent.filter(message => message.method === 'state.refresh').at(-1)!;
      const full = { ...previous, snapshot_id: generateCanonicalId(), catalog_revision: 'new-snapshot' };
      const parts = await splitSnapshotParts(full, 256);
      await relays[0]!.emit({ type: 'command.result', command_id: refresh.command_id, ok: true, data: { type: 'state.snapshot.pending', snapshot_id: full.snapshot_id } });
      const sessionId = generateCanonicalId();
      // Built after the snapshot, delivered between its parts.
      await relays[0]!.emit({ type: 'state.patch', host_generation: full.host_generation, event_sequence: 5,
        base_revision: 'rev-1', revision: 'rev-2', patch: { sessions: { upsert: [remoteSession(sessionId)], remove_ids: [] } } });
      for (const part of parts) await relays[0]!.emit(part);
      expect(relays[0]!.isOpen).toBe(true);
      expect(controller.state.catalogRevision).toBe('new-snapshot');
      expect(controller.state.mutations[String(refresh.command_id)]?.phase).toBe('succeeded');
      expect(controller.state.sessions.some(session => session.id === sessionId)).toBe(true);
      expect(relays[0]!.sent.filter(message => message.method === 'state.refresh')).toHaveLength(2);
    } finally { controller.close(); }
  });

  it('asks for one snapshot after a sequence gap, not one per later event', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      createRelay(input) { const relay = new FakeRelay(input); relays.push(relay); return relay; },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => relays[0]?.sent.some(message => message.method === 'state.refresh') === true);
      const first = relays[0]!.sent.find(message => message.method === 'state.refresh')!;
      const snapshot = { ...sampleSnapshot(hostId, 'Office'), event_sequence: 5 };
      await relays[0]!.emit({ type: 'command.result', command_id: first.command_id, ok: true, data: snapshot });
      // Sequence 5 was lost; 6..15 arrive.
      for (let sequence = 6; sequence < 16; sequence += 1) {
        await relays[0]!.emit({ type: 'state.patch', host_generation: snapshot.host_generation, event_sequence: sequence,
          base_revision: `rev-${sequence - 4}`, revision: `rev-${sequence - 3}`, patch: {} });
      }
      expect(relays[0]!.sent.filter(message => message.method === 'state.refresh')).toHaveLength(2);
    } finally { controller.close(); }
  });

  it.each(['missing', 'hash'] as const)('retains old state and reconnects for a %s split snapshot', async (failure) => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      createRelay(input) { const relay = new FakeRelay(input); relays.push(relay); return relay; },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => relays[0]?.sent.some(message => message.method === 'state.refresh') === true);
      const first = relays[0]!.sent.find(message => message.method === 'state.refresh')!;
      const sessionId = generateCanonicalId();
      const previous = { ...sampleSnapshot(hostId, 'Office'), event_sequence: 5, sessions: [remoteSession(sessionId)] };
      await relays[0]!.emit({ type: 'command.result', command_id: first.command_id, ok: true, data: previous });
      controller.actions.setDraftText(sessionId, 'Keep this draft');
      controller.actions.refreshState();
      await viWait(async () => relays[0]!.sent.filter(message => message.method === 'state.refresh').length === 2);
      const refresh = relays[0]!.sent.filter(message => message.method === 'state.refresh').at(-1)!;
      const full = { ...previous, snapshot_id: generateCanonicalId(), catalog_revision: 'new-snapshot' };
      const parts = await splitSnapshotParts(full, 256);
      if (failure === 'missing') vi.useFakeTimers();
      await relays[0]!.emit({ type: 'command.result', command_id: refresh.command_id, ok: true, data: { type: 'state.snapshot.pending', snapshot_id: full.snapshot_id } });
      if (failure === 'missing') {
        await relays[0]!.emit(parts[0]!);
        await vi.advanceTimersByTimeAsync(SNAPSHOT_ASSEMBLY_TIMEOUT_MS);
      } else {
        for (const part of parts) await relays[0]!.emit({ ...part, payload_sha256: '0'.repeat(64) });
      }
      expect(relays[0]!.isOpen).toBe(false);
      expect(controller.state.catalogRevision).toBe('cat-1');
      expect(controller.state.drafts[sessionId]?.text).toBe('Keep this draft');
      expect(controller.state.mutations[String(refresh.command_id)]?.phase).not.toBe('succeeded');
      // A late part from the retired transport cannot apply the abandoned snapshot.
      for (const part of parts) await relays[0]!.emit(part);
      expect(controller.state.catalogRevision).toBe('cat-1');
    } finally { controller.close(); vi.useRealTimers(); }
  });

  it('advances the local revision through replayed patches without requesting a full snapshot', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      reconnectBaseMs: 10,
      createRelay(input) { const relay = new FakeRelay(input); relays.push(relay); return relay; },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => relays[0]?.sent.some(message => message.method === 'state.refresh') === true);
      const first = relays[0]!.sent.find(message => message.method === 'state.refresh')!;
      const full = { ...sampleSnapshot(hostId, 'Office'), event_sequence: 5 };
      await relays[0]!.emit({ type: 'command.result', command_id: first.command_id, ok: true, data: full });
      relays[0]!.close('socket_closed');
      await viWait(async () => relays[1]?.sent.some(message => message.type === 'resume.request') === true);
      await relays[1]!.emit({ type: 'resume.ok', host_generation: full.host_generation, replay_from: 5, replay_through: 7, revision: 'rev-3' });
      await relays[1]!.emit({ type: 'state.patch', host_generation: full.host_generation, event_sequence: 5, base_revision: 'rev-1', revision: 'rev-2', patch: {} });
      await relays[1]!.emit({ type: 'state.patch', host_generation: full.host_generation, event_sequence: 6, base_revision: 'rev-2', revision: 'rev-3', patch: {} });
      expect(relays[1]!.sent.filter(message => message.method === 'state.refresh')).toHaveLength(0);
      relays[1]!.close('socket_closed');
      await viWait(async () => relays[2]?.sent.some(message => message.type === 'resume.request') === true);
      expect(relays[2]!.sent.find(message => message.type === 'resume.request')).toMatchObject({ current_revision: 'rev-3', after_event_sequence: 6 });
    } finally { controller.close(); }
  });

  it('Refresh state rechecks an accepted send without sending the message twice', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');

    const sessionId = generateCanonicalId();
    controller.actions.setDraftText(sessionId, 'check this send');
    controller.actions.sendDraft(sessionId);
    await viWait(async () => relays[0]!.sent.some(message => message.method === 'session.send'));
    const original = relays[0]!.sent.find(message => message.method === 'session.send')!;
    relays[0]!.close('socket_closed');

    await viWait(async () => relays.length >= 2 && relays[1]!.sent.some(message => (
      message.method === 'command.status'
    )));
    const firstStatus = relays[1]!.sent.find(message => message.method === 'command.status')!;
    await relays[1]!.emit({
      type: 'command.result',
      command_id: String(firstStatus.command_id),
      ok: true,
      data: { command_id: String(original.command_id), state: 'accepted' },
    });
    await viWait(async () => controller.state.mutations[String(original.command_id)]?.phase === 'unknown');
    expect(controller.state.drafts[sessionId]?.text).toBe('check this send');

    controller.actions.refreshState();
    await viWait(async () => relays[1]!.sent.filter(message => message.method === 'command.status').length >= 2);
    const secondStatus = relays[1]!.sent.filter(message => message.method === 'command.status').at(-1)!;
    await relays[1]!.emit({
      type: 'command.result',
      command_id: String(secondStatus.command_id),
      ok: true,
      data: {
        command_id: String(original.command_id),
        state: 'succeeded',
        result: { session: remoteSession(sessionId) },
      },
    });

    await viWait(async () => controller.state.drafts[sessionId]?.text === '');
    expect(controller.state.unknownCommandId).toBeNull();
    expect(relays.flatMap(relay => relay.sent).filter(message => message.method === 'session.send')).toHaveLength(1);
    controller.close();
  });

  it('replaces an existing Host key when a fresh pairing generation is bound', async () => {
    const identity = new MemoryBrowserIdentityStore();
    await identity.createPending();
    const first = await identity.bindPending(hostId);

    await identity.createPending();
    const replacement = await identity.bindPending(hostId);

    expect(replacement.publicJwk).not.toEqual(first.publicJwk);
    expect((await identity.hostIdentity(hostId)).publicJwk).toEqual(replacement.publicJwk);
  });

  it('treats a missing remembered pairing as revoked and clears stale browser material', async () => {
    const { controller, identity, cache } = await pairedController({
      async beforeRequest(path) {
        if (path === '/api/v1/sessions/device-challenge') {
          throw new RemoteProtocolError('DEVICE_NOT_PAIRED', 'pairing was revoked');
        }
      },
    });

    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'device_revoked');

    expect(await identity.listHostIds()).not.toContain(hostId);
    expect(await cache.get(hostId)).toBeNull();
    controller.close();
  });

  it('clears browser material when an active relay is revoked', async () => {
    let relay: FakeRelay | undefined;
    const { controller, identity, cache } = await pairedController({
      createRelay(input) {
        relay = new FakeRelay(input);
        return relay;
      },
    });

    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    relay!.close('device_revoked');
    await viWait(async () => (await identity.listHostIds()).includes(hostId) === false);

    expect(controller.state.connection.kind).toBe('device_revoked');
    expect(await cache.get(hostId)).toBeNull();
    controller.actions.restartPairing();
    await viWait(async () => controller.state.auth.kind === 'pairing'
      && controller.state.auth.pairing.kind === 'enter-code'
      && controller.state.currentHostId === null);
    expect(controller.state.currentHostId).toBeNull();
    controller.close();
  });

  it('sends attachments, context, and composer document instead of dropping them', () => {
    const draft = {
      ...emptyDraft(),
      text: 'hello',
      attachments: [{ id: generateCanonicalId(), name: 'note.txt', mime: 'text/plain', size: 4 }],
      contextItems: [
        { id: generateCanonicalId(), kind: 'pasted_text' as const, label: 'office spec', text: 'Office spec\nRoom 4, chairs 12' },
        // No text of its own: nothing to send (never its label).
        { id: generateCanonicalId(), kind: 'pasted_text' as const, label: 'context' },
      ],
      document: { id: generateCanonicalId(), label: 'brief' },
    };
    const params = sessionSendParams(generateCanonicalId(), draft);
    expect(params.items).toEqual(expect.arrayContaining([
      { type: 'text', text: 'hello' },
      { type: 'attachment', attachment_id: draft.attachments[0]!.id },
    ]));
    expect(params.context_items).toEqual([
      { type: 'pasted_text', text: 'Office spec\nRoom 4, chairs 12' },
    ]);
    expect(params.composer_document?.nodes).toEqual(expect.arrayContaining([
      { type: 'reference', handle_id: draft.document!.id },
    ]));
  });

  it('applies live events and state patches onto the current snapshot', () => {
    const sessionId = generateCanonicalId();
    const session = {
      id: sessionId,
      revision: '2',
      name: 'Live',
      task_id: null,
      workspace_id: generateCanonicalId(),
      agent: { id: generateCanonicalId(), name: 'Claude', proxy: 'claude' },
      status: 'running' as const,
      queue: { revision: '1', entries: [] },
      updated_at: new Date().toISOString(),
    };
    const afterEvent = applyCanonicalEvent(emptyState(), {
      type: 'event',
      host_generation: generateCanonicalId(),
      event_sequence: 0,
      event: { kind: 'session.updated', session },
    });
    expect(afterEvent.sessions[0]?.id).toBe(sessionId);
    const afterPatch = applyStatePatch({
      ...afterEvent,
      view: { kind: 'chat', sessionId },
      transcripts: {
        [sessionId]: {
          items: [], hydrated: true, streaming: false, hasOlder: false,
          loadingOlder: false, historyError: null,
        },
      },
      drafts: {
        [sessionId]: { text: 'private draft', attachments: [], contextItems: [], document: null },
      },
      interactions: [sampleInteraction({ session_id: sessionId })],
      fileViewer: {
        status: 'loading',
        handle: { id: generateCanonicalId(), sessionId, label: 'private.txt' },
      },
    }, {
      type: 'state.patch',
      host_generation: generateCanonicalId(),
      event_sequence: 1,
      base_revision: 'rev-0',
      revision: 'rev-1',
      patch: { sessions: { upsert: [], remove_ids: [sessionId] } },
    });
    expect(afterPatch.sessions).toEqual([]);
    expect(afterPatch.view).toEqual({ kind: 'empty' });
    expect(afterPatch.transcripts).toEqual({});
    expect(afterPatch.drafts).toEqual({});
    expect(afterPatch.interactions).toEqual([]);
    expect(afterPatch.fileViewer).toBeNull();
  });

  it('sends thinking and mode through the closed session.update command', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');

    const sessionId = generateCanonicalId();
    controller.actions.refreshState();
    await viWait(async () => relays.get(hostId)!.sent.some((message) => (
      message.type === 'command.request' && message.method === 'state.refresh'
    )));
    const refresh = relays.get(hostId)!.sent.find((message) => (
      message.type === 'command.request' && message.method === 'state.refresh'
    ))!;
    await relays.get(hostId)!.emit({
      type: 'command.result',
      command_id: String(refresh.command_id),
      ok: true,
      data: {
        ...sampleSnapshot(hostId, 'Office Mac'),
        sessions: [{
          id: sessionId,
          revision: 'session-rev-1',
          name: 'Configurable',
          task_id: null,
          workspace_id: generateCanonicalId(),
          agent: { id: generateCanonicalId(), name: 'Codex', proxy: 'codex' },
          model: 'gpt-5.3-codex',
          thinking: 'medium',
          service_tier: null,
          status: 'done',
          queue: { revision: 'queue-rev-1', entries: [] },
          updated_at: new Date().toISOString(),
        }],
      },
    });
    await viWait(async () => controller.state.sessions.some((session) => session.id === sessionId));

    controller.actions.updateSessionConfig(sessionId, { thinking: 'high', service_tier: 'fast' });
    await viWait(async () => relays.get(hostId)!.sent.some((message) => (
      message.type === 'command.request' && message.method === 'session.update'
    )));
    const update = relays.get(hostId)!.sent.find((message) => (
      message.type === 'command.request' && message.method === 'session.update'
    ))!;
    expect(update.params).toEqual({
      session_id: sessionId,
      session_revision: 'session-rev-1',
      thinking: 'high',
      service_tier: 'fast',
    });
    controller.close();
  });

  it('treats transcript items as live-only and requires contiguous canonical sequences', () => {
    expect(occupiesCanonicalSequence('event', 'transcript.item')).toBe(false);
    expect(occupiesCanonicalSequence('event', 'session.updated')).toBe(true);
    expect(occupiesCanonicalSequence('state.patch')).toBe(true);
    expect(advanceCanonicalSequence(-1, 1)).toBe('ok');
    expect(advanceCanonicalSequence(0, 1)).toBe('ok');
    expect(advanceCanonicalSequence(0, 2)).toBe('gap');
  });

  it('marks in-flight commands unknown on disconnect and rejects status lookups', async () => {
    let rejected: unknown;
    let resolved: unknown;
    const pending = new Map<string, {
      hostId: string;
      method: RemoteMethod;
      label: string;
      resolve?: (value: unknown) => void;
      reject?: (error: unknown) => void;
    }>([
      ['11111111-1111-4111-8111-111111111111', {
        hostId,
        method: 'session.send',
        label: 'session.send',
        resolve: (value) => {
          resolved = value;
        },
      }],
      ['22222222-2222-4222-8222-222222222222', {
        hostId,
        method: 'command.status',
        label: 'command.status',
        reject: (error) => {
          rejected = error;
        },
      }],
      ['33333333-3333-4333-8333-333333333333', {
        hostId: hostB,
        method: 'session.create',
        label: 'session.create',
      }],
    ]);
    const [recoverable] = takePendingOnDisconnect(pending, hostId);
    expect(recoverable).toMatchObject({
      commandId: '11111111-1111-4111-8111-111111111111',
      hostId,
      method: 'session.send',
      label: 'session.send',
    });
    recoverable?.resolve?.('accepted');
    expect(resolved).toBe('accepted');
    expect(pending.has('33333333-3333-4333-8333-333333333333')).toBe(true);
    expect(rejected).toBeInstanceOf(Error);
    expect(nextUnknownCommandId('cmd-1', 'cmd-1', 'succeeded')).toBeNull();
    expect(nextUnknownCommandId('cmd-1', 'cmd-2', 'succeeded')).toBe('cmd-1');
    expect(nextUnknownCommandId(null, 'cmd-1', 'unknown')).toBe('cmd-1');
  });

  it('maps file.preview errors onto the viewer instead of leaving it loading', () => {
    const handle: RemoteFileHandle = { id: generateCanonicalId(), sessionId: generateCanonicalId(), label: 'notes.md' };
    expect(viewerFromPreviewError(handle, 'FILE_TOO_LARGE').status).toBe('too_large');
    expect(viewerFromPreviewError(handle, 'FILE_REFERENCE_EXPIRED').status).toBe('expired');
    expect(viewerFromPreviewError(handle, 'INVALID_FRAME').status).toBe('error');
  });

  it('keeps key and cache when self-revoke fails', async () => {
    const { identity, cache, controller } = await pairedController({
      del() {
        throw new Error('revoke failed');
      },
    });
    controller.actions.disconnectHost(hostId);
    await viWait(async () => Boolean(controller.state.mutations[hostId]));
    expect(await identity.listHostIds()).toEqual([hostId]);
    expect(await cache.get(hostId)).not.toBeNull();
    controller.close();
  });

  it('clears key and cache only after the target Host self-revoke is accepted', async () => {
    const revoked: Array<{ path: string; token?: string }> = [];
    const { identity, cache, controller } = await pairedController({
      async del(path, _body, token) {
        revoked.push({ path, token });
        return { protocol: AUTH_PROTOCOL, host_id: hostId, status: 'revoked' };
      },
    });
    controller.actions.disconnectHost(hostId);
    await viWait(async () => (await identity.listHostIds()).length === 0);
    expect(revoked[0]?.path).toContain(hostId);
    expect(revoked[0]?.token).toBe(`token-${hostId}`);
    await expect(cache.get(hostId)).resolves.toBeNull();
    await cache.put(hostId, { leftover: true });
    controller.actions.logoutBrowser();
    await viWait(async () => (await cache.get(hostId)) === null);
    controller.close();
  });

  it('signs self-revoke with the target Host token and device, not the current Host', async () => {
    const revoked: Array<{ path: string; token?: string }> = [];
    const { identity, controller } = await pairedController({
      extraHosts: [hostB],
      async del(path, _body, token) {
        revoked.push({ path, token });
        return { protocol: AUTH_PROTOCOL, host_id: hostB, status: 'revoked' };
      },
    });
    await identity.createPending();
    await identity.bindPending(hostB);
    controller.actions.disconnectHost(hostB);
    await viWait(async () => revoked.length > 0);
    expect(revoked[0]?.path).toContain(hostB);
    expect(revoked[0]?.token).toBe(`token-${hostB}`);
    expect(await identity.listHostIds()).toEqual([hostId]);
    controller.close();
  });

  it('marks pending unknown on replaced close and recovers only on the original Host', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      extraHosts: [hostB],
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    controller.actions.createSession({
      workspaceId: generateCanonicalId(),
      agentId: generateCanonicalId(),
      taskId: generateCanonicalId(),
      name: 'A job',
    });
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'command.request' && message.method === 'session.create'
    ))));
    const first = relays.get(hostId)!.sent.find((message) => (
      message.type === 'command.request' && message.method === 'session.create'
    ))!;
    const commandId = String(first.command_id);
    expect(controller.state.mutations[commandId]?.phase).toBe('pending');
    controller.actions.selectHost(hostB);
    await viWait(async () => controller.state.connection.kind === 'online' && controller.state.currentHostId === hostB);
    expect(controller.state.mutations[commandId]?.phase).toBe('unknown');
    expect(controller.state.unknownCommandId).toBeNull();
    const hostBStatus = (relays.get(hostB)?.sent ?? []).filter((message) => (
      message.type === 'command.request' && message.method === 'command.status'
    ));
    expect(hostBStatus).toEqual([]);
    controller.actions.selectHost(hostId);
    expect(controller.state.unknownCommandId).toBe(commandId);
    await viWait(async () => (
      (relays.get(hostId)?.sent ?? []).some((message) => (
        message.type === 'command.request'
        && message.method === 'command.status'
        && (message.params as { command_id?: string } | undefined)?.command_id === commandId
      ))
    ));
    const statusRequest = relays.get(hostId)!.sent.find((message) => (
      message.type === 'command.request' && message.method === 'command.status'
    ))!;
    await relays.get(hostId)!.emit({
      type: 'command.result',
      command_id: String(statusRequest.command_id),
      ok: true,
      data: { command_id: commandId, state: 'succeeded' },
    });
    await viWait(async () => controller.state.mutations[commandId]?.phase === 'succeeded');
    expect(controller.state.unknownCommandId).toBeNull();
    expect((relays.get(hostB)?.sent ?? []).some((message) => (
      message.type === 'command.request' && message.method === 'command.status'
    ))).toBe(false);
    controller.close();
  });

  it('rejects an in-flight upload as soon as the Host sends transfer.error', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    const sessionId = generateCanonicalId();
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    controller.actions.uploadDraftAttachment(sessionId, {
      name: 'shot.bin',
      mime: 'application/octet-stream',
      size: 4,
      bytes: new Uint8Array([1, 2, 3, 4]),
    });
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'attachment.begin'
    ))));
    const begin = relays.get(hostId)!.sent.find((message) => message.type === 'attachment.begin')!;
    const transferId = String(begin.transfer_id);
    await relays.get(hostId)!.emit({
      type: 'transfer.error',
      transfer_id: transferId,
      code: 'ATTACHMENT_HASH_MISMATCH',
      message: 'hash mismatch',
    });
    await viWait(async () => controller.state.mutations[sessionId]?.phase === 'failed');
    expect(controller.state.mutations[sessionId]?.errorCode).toBe('ATTACHMENT_HASH_MISMATCH');
    await relays.get(hostId)!.emit({
      type: 'attachment.result',
      transfer_id: transferId,
      upload_id: generateCanonicalId(),
      attachment_id: generateCanonicalId(),
      name: 'shot.bin',
      mime: 'application/octet-stream',
      size: 4,
    });
    expect(controller.state.drafts[sessionId]?.attachments ?? []).toEqual([]);
    controller.close();
  });

  it('drops late events and results from a replaced Host', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      extraHosts: [hostB],
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    // Canonical events wait for the initial snapshot; answer it first.
    const initialA = relays.get(hostId)!.sent.find(message => message.method === 'state.refresh')!;
    await relays.get(hostId)!.emit({
      type: 'command.result', command_id: String(initialA.command_id), ok: true,
      data: sampleSnapshot(hostId, 'Office'),
    });
    const sessionA = {
      id: generateCanonicalId(),
      revision: '1',
      name: 'From A',
      task_id: null,
      workspace_id: generateCanonicalId(),
      agent: { id: generateCanonicalId(), name: 'Claude', proxy: 'claude' },
      status: 'running' as const,
      queue: { revision: '1', entries: [] },
      updated_at: new Date().toISOString(),
    };
    await relays.get(hostId)!.emit({
      type: 'event',
      host_generation: generateCanonicalId(),
      event_sequence: 0,
      event: { kind: 'session.updated', session: sessionA },
    });
    await viWait(async () => controller.state.sessions.some((session) => session.id === sessionA.id));
    controller.actions.selectHost(hostB);
    await viWait(async () => controller.state.connection.kind === 'online' && controller.state.currentHostId === hostB);
    const sessionsAfterSwitch = controller.state.sessions.map((session) => session.id);
    const lateSession = {
      ...sessionA,
      id: generateCanonicalId(),
      name: 'Late from A',
      revision: '2',
    };
    await relays.get(hostId)!.emit({
      type: 'event',
      host_generation: generateCanonicalId(),
      event_sequence: 1,
      event: { kind: 'session.updated', session: lateSession },
    });
    controller.actions.createSession({
      workspaceId: generateCanonicalId(),
      agentId: generateCanonicalId(),
      taskId: generateCanonicalId(),
      name: 'B job',
    });
    await viWait(async () => Boolean(relays.get(hostB)?.sent.find((message) => (
      message.type === 'command.request' && message.method === 'session.create'
    ))));
    const bCommand = relays.get(hostB)!.sent.find((message) => (
      message.type === 'command.request' && message.method === 'session.create'
    ))!;
    await relays.get(hostId)!.emit({
      type: 'command.result',
      command_id: String(bCommand.command_id),
      attempt_id: generateCanonicalId(),
      ok: true,
      data: {
        session: {
          ...lateSession,
          id: generateCanonicalId(),
          name: 'Forged by A',
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(controller.state.sessions.map((session) => session.id)).toEqual(sessionsAfterSwitch);
    expect(controller.state.sessions.some((session) => session.name === 'Late from A')).toBe(false);
    expect(controller.state.sessions.some((session) => session.name === 'Forged by A')).toBe(false);
    expect(controller.state.mutations[String(bCommand.command_id)]?.phase).toBe('pending');
    const sessionB = {
      id: generateCanonicalId(),
      revision: '1',
      name: 'From B',
      task_id: null,
      workspace_id: generateCanonicalId(),
      agent: { id: generateCanonicalId(), name: 'Claude', proxy: 'claude' },
      status: 'running' as const,
      queue: { revision: '1', entries: [] },
      updated_at: new Date().toISOString(),
    };
    await relays.get(hostB)!.emit({
      type: 'command.result',
      command_id: String(bCommand.command_id),
      attempt_id: generateCanonicalId(),
      ok: true,
      data: { session: sessionB },
    });
    await viWait(async () => controller.state.mutations[String(bCommand.command_id)]?.phase === 'succeeded');
    expect(controller.state.sessions.some((session) => session.id === sessionB.id)).toBe(true);
    controller.close();
  });

  it('keeps other paired Hosts when the current snapshot arrives', () => {
    const hiddenSessionId = generateCanonicalId();
    const started = {
      ...emptyState(),
      hosts: [
        { id: hostId, name: 'Office', online: true, sessionCount: 2 },
        { id: hostB, name: 'Laptop', online: false, sessionCount: 1, lastSeenAt: 1_700_000_000_000 },
      ],
      transcripts: {
        [hiddenSessionId]: {
          items: [], hydrated: true, streaming: false, hasOlder: false,
          loadingOlder: false, historyError: null,
        },
      },
      drafts: {
        [hiddenSessionId]: { text: 'private draft', attachments: [], contextItems: [], document: null },
      },
    };
    const next = applySnapshotToState(started, sampleSnapshot(hostId, 'Office Mac'));
    expect(next.hosts.map((host) => host.id)).toEqual([hostId, hostB]);
    expect(next.hosts[0]).toMatchObject({ id: hostId, name: 'Office Mac', online: true, sessionCount: 0 });
    expect(next.hosts[1]).toEqual({
      id: hostB,
      name: 'Laptop',
      online: false,
      sessionCount: 1,
      lastSeenAt: 1_700_000_000_000,
    });
    expect(next.currentHostId).toBe(hostId);
    expect(next.catalogInvalidated).toBe(true);
    expect(next.transcripts).toEqual({});
    expect(next.drafts).toEqual({});
  });

  it('does not send commands or transfers to the previous Host while switching', async () => {
    let releaseB!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      extraHosts: [hostB],
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
      async beforeRequest(path, body) {
        const target = String((body as { host_id?: string } | undefined)?.host_id ?? '');
        if (path === '/api/v1/ws-tickets' && target === hostB) await blocked;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    const sentOnA = relays.get(hostId)!.sent.length;
    controller.actions.selectHost(hostB);
    expect(controller.state.connection.kind).toBe('resyncing');
    controller.actions.refreshCatalog();
    controller.actions.uploadDraftAttachment(generateCanonicalId(), {
      name: 'shot.bin',
      mime: 'application/octet-stream',
      size: 4,
      bytes: new Uint8Array([1, 2, 3, 4]),
    });
    controller.actions.openFile({
      id: generateCanonicalId(),
      sessionId: generateCanonicalId(),
      label: 'notes.md',
    });
    controller.actions.downloadFile();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(relays.get(hostId)!.sent).toHaveLength(sentOnA);
    expect(relays.get(hostB)).toBeUndefined();
    expect(Object.values(controller.state.mutations).some((entry) => entry.phase === 'pending')).toBe(false);
    releaseB();
    await viWait(async () => controller.state.connection.kind === 'online' && controller.state.currentHostId === hostB);
    controller.close();
  });

  it('aborts an in-flight download when the current Host is replaced', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      extraHosts: [hostB],
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    const handle = {
      id: generateCanonicalId(),
      sessionId: generateCanonicalId(),
      label: 'notes.md',
    };
    controller.actions.openFile(handle);
    controller.actions.downloadFile();
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'download.request'
    ))));
    const transferId = String(relays.get(hostId)!.sent.find((message) => (
      message.type === 'download.request'
    ))!.transfer_id);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    await relays.get(hostId)!.emit(await legalDownloadMetadata(transferId, handle.label, bytes));
    await viWait(async () => controller.state.fileDownload.status === 'downloading');
    controller.actions.selectHost(hostB);
    expect(controller.state.fileDownload.status).toBe('idle');
    await relays.get(hostId)!.emit(legalDownloadChunk(transferId, bytes));
    await relays.get(hostId)!.emit(await legalDownloadComplete(transferId, bytes));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(controller.state.fileDownload.status).toBe('idle');
    expect(controller.state.fileViewer?.status).not.toBe('ready');
    controller.close();
  });

  it('marks old pending and upload unknown when the next Host fails before a ticket', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      extraHosts: [hostB],
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
      async beforeRequest(path, body) {
        const target = String((body as { host_id?: string } | undefined)?.host_id ?? '');
        if (target === hostB && path === '/api/v1/sessions/device-challenge') {
          throw new RemoteProtocolError('HOST_OFFLINE', 'host B unreachable');
        }
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    controller.actions.refreshCatalog();
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'command.request' && message.method === 'catalog.read'
    ))));
    const commandId = String(relays.get(hostId)!.sent.find((message) => (
      message.type === 'command.request' && message.method === 'catalog.read'
    ))!.command_id);
    expect(controller.state.mutations[commandId]?.phase).toBe('pending');
    const sessionId = generateCanonicalId();
    controller.actions.uploadDraftAttachment(sessionId, {
      name: 'shot.bin',
      mime: 'application/octet-stream',
      size: 4,
      bytes: new Uint8Array([1, 2, 3, 4]),
    });
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'attachment.begin'
    ))));
    controller.actions.selectHost(hostB);
    expect(relays.get(hostId)!.isOpen).toBe(false);
    expect(controller.state.mutations[commandId]?.phase).toBe('unknown');
    await viWait(async () => Object.values(controller.state.mutations).some((entry) => (
      entry.label === 'attachment.upload' && entry.phase === 'failed'
    )));
    await viWait(async () => controller.state.connection.kind === 'relay_reconnecting');
    expect(controller.state.drafts[sessionId]?.attachments ?? []).toEqual([]);
    controller.close();
  });

  it('rejects download metadata that omits sha256 instead of starting the transfer', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    const handle = {
      id: generateCanonicalId(),
      sessionId: generateCanonicalId(),
      label: 'notes.md',
    };
    controller.actions.openFile(handle);
    controller.actions.downloadFile();
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'download.request'
    ))));
    const transferId = String(relays.get(hostId)!.sent.find((message) => (
      message.type === 'download.request'
    ))!.transfer_id);
    await relays.get(hostId)!.emit({
      type: 'download.metadata',
      transfer_id: transferId,
      name: handle.label,
      mime: 'text/plain',
      size: 4,
    });
    await viWait(async () => controller.state.fileDownload.status === 'error');
    controller.close();
  });

  it('rejects out-of-order download chunks and does not save them', async () => {
    const relays = new Map<string, FakeRelay>();
    const clicked: string[] = [];
    const createElement = document.createElement.bind(document);
    const spy = vi.spyOn(document, 'createElement').mockImplementation((tagName) => {
      const el = createElement(tagName);
      if (tagName === 'a') {
        const link = el as HTMLAnchorElement;
        link.click = () => {
          clicked.push(link.download);
        };
      }
      return el;
    });
    const { controller } = await pairedController({
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    const handle = {
      id: generateCanonicalId(),
      sessionId: generateCanonicalId(),
      label: 'notes.md',
    };
    controller.actions.openFile(handle);
    controller.actions.downloadFile();
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'download.request'
    ))));
    const transferId = String(relays.get(hostId)!.sent.find((message) => (
      message.type === 'download.request'
    ))!.transfer_id);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    await relays.get(hostId)!.emit(await legalDownloadMetadata(transferId, handle.label, bytes));
    await relays.get(hostId)!.emit({
      type: 'attachment.chunk',
      transfer_id: transferId,
      transfer_sequence: 1,
      offset: 0,
      bytes: bytesToBase64Url(bytes),
    });
    await viWait(async () => controller.state.fileDownload.status === 'error');
    expect(clicked).toEqual([]);
    spy.mockRestore();
    controller.close();
  });

  it('does not save a preview after the viewer is closed', async () => {
    const relays = new Map<string, FakeRelay>();
    const clicked: string[] = [];
    const createElement = document.createElement.bind(document);
    const spy = vi.spyOn(document, 'createElement').mockImplementation((tagName) => {
      const el = createElement(tagName);
      if (tagName === 'a') {
        const link = el as HTMLAnchorElement;
        link.click = () => {
          clicked.push(link.download);
        };
      }
      return el;
    });
    const { controller } = await pairedController({
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    const handle = {
      id: generateCanonicalId(),
      sessionId: generateCanonicalId(),
      label: 'notes.md',
    };
    controller.actions.openFile(handle);
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'command.request' && message.method === 'file.resolve'
    ))));
    await resolvePreviewHandle(relays.get(hostId)!, handle);
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'command.request' && message.method === 'file.preview'
    ))));
    const previewCommand = relays.get(hostId)!.sent.find((message) => (
      message.type === 'command.request' && message.method === 'file.preview'
    ))!;
    const transferId = generateCanonicalId();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    await relays.get(hostId)!.emit({
      type: 'command.result',
      command_id: String(previewCommand.command_id),
      attempt_id: generateCanonicalId(),
      ok: true,
      data: previewResult(handle, transferId, bytes.byteLength),
    });
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'download.request' && message.transfer_id === transferId
    ))));
    await relays.get(hostId)!.emit(await legalDownloadMetadata(transferId, handle.label, bytes, true));
    await relays.get(hostId)!.emit(legalDownloadChunk(transferId, bytes));
    controller.actions.closeFile();
    expect(controller.state.fileViewer).toBeNull();
    await relays.get(hostId)!.emit(await legalDownloadComplete(transferId, bytes));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(controller.state.fileViewer).toBeNull();
    expect(clicked).toEqual([]);
    spy.mockRestore();
    controller.close();
  });

  it('does not complete a preview for a different viewer handle', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    const handleA = {
      id: generateCanonicalId(),
      sessionId: generateCanonicalId(),
      label: 'a.md',
    };
    const handleB = {
      id: generateCanonicalId(),
      sessionId: generateCanonicalId(),
      label: 'b.md',
    };
    controller.actions.openFile(handleA);
    await resolvePreviewHandle(relays.get(hostId)!, handleA);
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'command.request' && message.method === 'file.preview'
    ))));
    const previewCommand = relays.get(hostId)!.sent.find((message) => (
      message.type === 'command.request' && message.method === 'file.preview'
    ))!;
    const transferId = generateCanonicalId();
    const bytes = new TextEncoder().encode('from-a');
    await relays.get(hostId)!.emit({
      type: 'command.result',
      command_id: String(previewCommand.command_id),
      attempt_id: generateCanonicalId(),
      ok: true,
      data: previewResult(handleA, transferId, bytes.byteLength),
    });
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'download.request' && message.transfer_id === transferId
    ))));
    await relays.get(hostId)!.emit(await legalDownloadMetadata(transferId, handleA.label, bytes, true));
    await relays.get(hostId)!.emit(legalDownloadChunk(transferId, bytes));
    controller.actions.openFile(handleB);
    expect(controller.state.fileViewer).toMatchObject({ status: 'loading', handle: handleB });
    await relays.get(hostId)!.emit(await legalDownloadComplete(transferId, bytes));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(controller.state.fileViewer).toMatchObject({ status: 'loading', handle: handleB });
    controller.close();
  });

  it('does not let an obsolete relay handshake failure overwrite the reselected Host', async () => {
    let releaseHostB!: () => void;
    const hostBHandshake = new Promise<void>((resolve) => {
      releaseHostB = resolve;
    });
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      extraHosts: [hostB],
      createRelay: (input) => {
        const relay = new FakeRelay(
          input,
          input.hostId === hostB ? () => hostBHandshake : undefined,
        );
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    const firstHostARelay = relays.get(hostId);
    const observed: string[] = [];
    const unsubscribe = controller.subscribe(() => {
      observed.push(`${controller.state.currentHostId}:${controller.state.connection.kind}`);
    });

    controller.actions.selectHost(hostB);
    await viWait(async () => relays.has(hostB));
    controller.actions.selectHost(hostId);
    releaseHostB();

    await viWait(async () => (
      controller.state.currentHostId === hostId
      && controller.state.connection.kind === 'online'
      && relays.get(hostId) !== firstHostARelay
    ));
    expect(observed).not.toContain(`${hostId}:host_offline`);
    expect(relays.get(hostB)?.isOpen).toBe(false);
    unsubscribe();
    controller.close();
  });

  it('terminates a download immediately when the Host sends transfer.error', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    controller.actions.openFile({
      id: generateCanonicalId(),
      sessionId: generateCanonicalId(),
      label: 'expired.md',
    });
    controller.actions.downloadFile();
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'download.request'
    ))));
    const transferId = String(relays.get(hostId)!.sent.find((message) => (
      message.type === 'download.request'
    ))!.transfer_id);

    await relays.get(hostId)!.emit({
      type: 'transfer.error',
      transfer_id: transferId,
      code: 'FILE_REFERENCE_EXPIRED',
      message: 'file reference expired',
    });

    await viWait(async () => controller.state.fileDownload.status === 'error');
    expect(controller.state.fileDownload).toEqual({
      status: 'error',
      message: 'file reference expired',
    });
    controller.close();
  });

  it('keeps /me Hosts after the first live snapshot', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      extraHosts: [hostB],
      autoRestore: true,
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    await viWait(async () => controller.state.hosts.length === 2);
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    controller.actions.refreshState();
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'command.request' && message.method === 'state.refresh'
    ))));
    const refresh = relays.get(hostId)!.sent.find((message) => (
      message.type === 'command.request' && message.method === 'state.refresh'
    ))!;
    await relays.get(hostId)!.emit({
      type: 'command.result',
      command_id: String(refresh.command_id),
      ok: true,
      data: sampleSnapshot(hostId, 'Office Mac'),
    });
    await viWait(async () => controller.state.hosts.some((host) => host.name === 'Office Mac'));
    expect(controller.state.hosts.map((host) => host.id)).toEqual([hostId, hostB]);
    controller.close();
  });

  it('loads the production catalog when New Chat opens without one', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');

    controller.actions.openNewChat(generateCanonicalId());
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'command.request' && message.method === 'catalog.read'
    ))));
    const request = relays.get(hostId)!.sent.find((message) => (
      message.type === 'command.request' && message.method === 'catalog.read'
    ))!;
    const workspaceId = generateCanonicalId();
    const agentId = generateCanonicalId();
    await relays.get(hostId)!.emit({
      type: 'command.result',
      command_id: String(request.command_id),
      ok: true,
      data: {
        catalog_revision: 'cat-live',
        workspaces: [{ id: workspaceId, name: 'remote-integration' }],
        agents: [{
          id: agentId,
          name: 'Claude',
          proxy: 'claude',
          readiness: 'ready',
          models: [{
            id: 'sonnet',
            label: 'Claude Sonnet',
            is_default: true,
            supported_thinking: ['high'],
          }],
        }],
        tasks: [],
      },
    });

    await viWait(async () => controller.state.catalog?.catalog_revision === 'cat-live');
    expect(controller.state.catalog?.workspaces).toEqual([
      { id: workspaceId, name: 'remote-integration' },
    ]);
    expect(controller.state.catalog?.agents[0]).toMatchObject({ id: agentId, readiness: 'ready' });
    expect(controller.state.catalog?.agents[0]?.models?.[0]?.id).toBe('sonnet');
    expect(controller.state.catalogInvalidated).toBe(false);
    controller.close();
  });

  it('replays a stalled catalog read on the rebuilt Relay', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      readStallMs: 20,
      readTimeoutMs: 1_000,
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    const initialSync = relays[0]!.sent.find(message => message.method === 'state.refresh');
    await relays[0]!.emit({
      type: 'command.result',
      command_id: String(initialSync!.command_id),
      ok: true,
      data: { ...sampleSnapshot(hostId, 'Office Mac'), event_sequence: 5 },
    });

    controller.actions.refreshCatalog();
    await viWait(async () => relays[0]!.sent.some(message => message.method === 'catalog.read'));
    const first = relays[0]!.sent.find(message => message.method === 'catalog.read')!;
    await viWait(async () => relays.length === 2 && relays[1]!.sent.some(message => (
      message.method === 'catalog.read'
    )));
    const replay = relays[1]!.sent.find(message => message.method === 'catalog.read')!;
    expect(replay.command_id).not.toBe(first.command_id);
    expect(relays[1]!.sent.some(message => message.method === 'command.status')).toBe(false);
    await relays[1]!.emit({
      type: 'command.result',
      command_id: String(replay.command_id),
      ok: true,
      data: {
        catalog_revision: 'cat-recovered',
        workspaces: [],
        agents: [],
        tasks: [],
      },
    });

    await viWait(async () => controller.state.catalog?.catalog_revision === 'cat-recovered');
    controller.close();
  });

  it('rejects a malformed command result without closing the Relay', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    controller.actions.openNewChat(generateCanonicalId());
    await viWait(async () => relays.get(hostId)!.sent.some(message => (
      message.type === 'command.request' && message.method === 'catalog.read'
    )));
    const request = relays.get(hostId)!.sent.find(message => (
      message.type === 'command.request' && message.method === 'catalog.read'
    ))!;

    await expect(relays.get(hostId)!.emit({
      type: 'command.result',
      command_id: String(request.command_id),
      ok: true,
      data: { invalid: true },
    })).resolves.toBeUndefined();

    await viWait(async () => controller.state.mutations[String(request.command_id)]?.phase === 'failed');
    expect(controller.state.mutations[String(request.command_id)]?.errorCode).toBe('INVALID_FRAME');
    expect(relays.get(hostId)?.isOpen).toBe(true);
    expect(controller.state.connection.kind).toBe('online');
    controller.close();
  });

  it('requests history without waiting for subscribe and exposes the loading lifecycle', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');

    const sessionId = generateCanonicalId();
    const agentId = generateCanonicalId();
    controller.actions.refreshState();
    await viWait(async () => relays.get(hostId)!.sent.some(message => (
      message.type === 'command.request' && message.method === 'state.refresh'
    )));
    const refresh = relays.get(hostId)!.sent.find(message => (
      message.type === 'command.request' && message.method === 'state.refresh'
    ))!;
    await relays.get(hostId)!.emit({
      type: 'command.result',
      command_id: String(refresh.command_id),
      ok: true,
      data: {
        ...sampleSnapshot(hostId, 'Office Mac'),
        sessions: [{
          id: sessionId,
          revision: '1',
          name: 'History',
          task_id: null,
          workspace_id: generateCanonicalId(),
          agent: { id: agentId, name: 'Codex', proxy: 'codex' },
          model: 'gpt-5.3-codex',
          status: 'done',
          queue: { revision: '1', entries: [] },
          updated_at: new Date().toISOString(),
        }],
      },
    });

    await viWait(async () => (
      relays.get(hostId)!.sent.some(message => message.type === 'command.request' && message.method === 'session.subscribe')
      && relays.get(hostId)!.sent.some(message => message.type === 'command.request' && message.method === 'session.page')
    ));
    expect(controller.state.transcripts[sessionId]).toMatchObject({
      hydrated: false,
      loadingOlder: false,
      historyError: null,
    });

    const page = relays.get(hostId)!.sent.find(message => (
      message.type === 'command.request' && message.method === 'session.page'
    ))!;
    await relays.get(hostId)!.emit({
      type: 'command.result',
      command_id: String(page.command_id),
      ok: true,
      data: {
        session_id: sessionId,
        has_more: false,
        items: [{
          id: generateCanonicalId(),
          turn_id: generateCanonicalId(),
          turn: 1,
          ts: Date.now(),
          kind: 'assistant',
          text: 'Loaded from history',
          delta: false,
        }],
      },
    });

    await viWait(async () => controller.state.transcripts[sessionId]?.hydrated === true);
    expect(controller.state.transcripts[sessionId]?.items).toEqual([
      expect.objectContaining({ kind: 'assistant', text: 'Loaded from history' }),
    ]);
    controller.close();
  });

  it('opens the canonical session on mobile when session.create succeeds', async () => {
    const relays = new Map<string, FakeRelay>();
    const { controller } = await pairedController({
      createRelay: (input) => {
        const relay = new FakeRelay(input);
        relays.set(input.hostId, relay);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');
    controller.actions.openNewChat(generateCanonicalId());
    controller.actions.createSession({
      workspaceId: generateCanonicalId(),
      agentId: generateCanonicalId(),
      taskId: generateCanonicalId(),
    });
    await viWait(async () => Boolean(relays.get(hostId)?.sent.find((message) => (
      message.type === 'command.request' && message.method === 'session.create'
    ))));
    const request = relays.get(hostId)!.sent.find((message) => (
      message.type === 'command.request' && message.method === 'session.create'
    ))!;
    const sessionId = generateCanonicalId();
    await relays.get(hostId)!.emit({
      type: 'command.result',
      command_id: String(request.command_id),
      ok: true,
      data: {
        session: {
          id: sessionId,
          revision: '1',
          name: 'Remote mobile session',
          task_id: null,
          workspace_id: generateCanonicalId(),
          agent: { id: generateCanonicalId(), name: 'Claude', proxy: 'claude' },
          status: 'idle',
          queue: { revision: '1', entries: [] },
          updated_at: new Date().toISOString(),
        },
      },
    });

    await viWait(async () => controller.state.view.kind === 'chat');
    expect(controller.state.view).toEqual({ kind: 'chat', sessionId });
    expect(controller.state.mobilePage).toBe('chat');
    controller.close();
  });

  it('normalizes legacy Host locale to English and keeps the missing-field fallback', async () => {
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      expect(controller.state.locale).toBe('en');
      const first = relays[0]!.sent.find(message => message.method === 'state.refresh')!;
      const zh = sampleSnapshot(hostId, 'Office Mac');
      await relays[0]!.emit({
        type: 'command.result',
        command_id: String(first.command_id),
        ok: true,
        data: { ...zh, host: { ...zh.host, locale: 'zh-CN' } },
      });
      await viWait(async () => controller.state.locale === 'en' && controller.state.snapshotReceivedAt !== null);
      // A later snapshot without the field (older Host) reverts to English.
      controller.actions.refreshState();
      await viWait(async () => relays[0]!.sent.filter(message => message.method === 'state.refresh').length === 2);
      const second = relays[0]!.sent.filter(message => message.method === 'state.refresh').at(-1)!;
      await relays[0]!.emit({
        type: 'command.result',
        command_id: String(second.command_id),
        ok: true,
        data: sampleSnapshot(hostId, 'Legacy Host'),
      });
      await viWait(async () => controller.state.hosts.some(host => host.id === hostId && host.name === 'Legacy Host'));
      expect(controller.state.locale).toBe('en');
    } finally {
      controller.close();
    }
  });

  it('reuses an unexpired access token on reconnect without another auth round trip', async () => {
    const paths: string[] = [];
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      onRequest(path) {
        paths.push(path);
      },
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    try {
      controller.actions.challengeLogin(hostId);
      // Wait for the completed connection, not merely the login request.
      // Real WebSocket/DNS failure timing is unrelated to refresh reuse.
      await viWait(async () => relays[0]?.isOpen === true);
      controller.actions.challengeLogin(hostId);
      await viWait(async () => relays.length === 2 && relays[1]?.isOpen === true);
      expect(paths.filter((path) => path === '/api/v1/sessions/device-login')).toHaveLength(1);
      expect(paths.filter((path) => path === '/api/v1/sessions/refresh')).toHaveLength(0);
    } finally {
      controller.close();
    }
  });

  it('refreshes an expired access token before reconnecting', async () => {
    const paths: string[] = [];
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      accessTokenTtlMs: -1,
      onRequest(path) {
        paths.push(path);
      },
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => relays[0]?.isOpen === true);
      controller.actions.challengeLogin(hostId);
      await viWait(async () => relays.length === 2 && relays[1]?.isOpen === true);
      expect(paths.filter((path) => path === '/api/v1/sessions/refresh')).toHaveLength(1);
    } finally {
      controller.close();
    }
  });

  it('refreshes and retries once when the Server rejects a cached access token', async () => {
    const paths: string[] = [];
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      rejectSecondCachedTicket: true,
      onRequest(path) {
        paths.push(path);
      },
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => relays[0]?.isOpen === true);
      controller.actions.challengeLogin(hostId);
      await viWait(async () => relays.length === 2 && relays[1]?.isOpen === true);
      expect(paths.filter((path) => path === '/api/v1/ws-tickets')).toHaveLength(3);
      expect(paths.filter((path) => path === '/api/v1/sessions/refresh')).toHaveLength(1);
    } finally {
      controller.close();
    }
  });

  it('restores a remembered Host key when the refresh cookie is unavailable', async () => {
    const paths: string[] = [];
    const relays: FakeRelay[] = [];
    const { controller } = await pairedController({
      autoRestore: true,
      meFails: true,
      onRequest(path) {
        paths.push(path);
      },
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });

    await viWait(async () => controller.state.connection.kind === 'online');
    expect(controller.state.currentHostId).toBe(hostId);
    expect(relays).toHaveLength(1);
    expect(paths).toContain('/api/v1/sessions/device-login');
    controller.close();
  });

  it('does not let a hung encrypted snapshot cache block device-key login', async () => {
    const relays: FakeRelay[] = [];
    const cache: EncryptedHostCache = {
      async put() {},
      async get() { return new Promise(() => undefined); },
      async clear() {},
    };
    const { controller } = await pairedController({
      autoRestore: true,
      cache,
      createRelay(input) {
        const relay = new FakeRelay(input);
        relays.push(relay);
        return relay;
      },
    });

    await viWait(async () => controller.state.connection.kind === 'online');
    expect(relays).toHaveLength(1);
    controller.close();
  });

  it('surfaces a failed interaction.respond on the card instead of swallowing it', async () => {
    let relay: FakeRelay | undefined;
    const { controller } = await pairedController({
      createRelay(input) {
        relay = new FakeRelay(input);
        return relay;
      },
    });
    controller.actions.challengeLogin(hostId);
    await viWait(async () => controller.state.connection.kind === 'online');

    const sessionId = generateCanonicalId();
    const allowActionId = generateCanonicalId();
    const declineActionId = generateCanonicalId();
    const interaction = sampleInteraction({
      id: generateCanonicalId(),
      session_id: sessionId,
      turn_id: generateCanonicalId(),
      presentation: {
        title: 'Run command',
        description: 'needs approval',
        risk: 'medium',
        actions: [
          { id: allowActionId, label: 'Allow once', tone: 'default' },
          { id: declineActionId, label: 'Decline', tone: 'danger' },
        ],
      },
    });
    const refresh = relay!.sent.find(message => message.method === 'state.refresh')!;
    await relay!.emit({
      type: 'command.result',
      command_id: String(refresh.command_id),
      ok: true,
      data: {
        ...sampleSnapshot(hostId, 'Office Mac'),
        sessions: [remoteSession(sessionId)],
        interactions: [interaction],
      },
    });
    await viWait(async () => controller.state.interactions.some(item => item.id === interaction.id));

    controller.actions.respondToInteraction(interaction.id, allowActionId);
    expect(controller.state.interactionPhases[interaction.id]).toBe('responding');
    // A card already responding never fires a second mutation.
    controller.actions.respondToInteraction(interaction.id, allowActionId);
    await viWait(async () => relay!.sent.some(message => message.method === 'interaction.respond'));
    const respondRequests = relay!.sent.filter(message => message.method === 'interaction.respond');
    expect(respondRequests).toHaveLength(1);

    await relay!.emit({
      type: 'command.result',
      command_id: String(respondRequests[0]!.command_id),
      ok: false,
      error: { code: 'INTERACTION_ACTION_NOT_FOUND', message: 'Interaction action is not available.' },
    });
    await viWait(async () => controller.state.interactionPhases[interaction.id] === 'pending');
    expect(controller.state.interactionErrors[interaction.id])
      .toBe('Interaction action is not available.');
    expect(controller.state.mutations[String(respondRequests[0]!.command_id)]?.phase).toBe('failed');

    // Retrying clears the recorded error and re-enters the responding phase.
    controller.actions.respondToInteraction(interaction.id, declineActionId);
    expect(controller.state.interactionErrors[interaction.id]).toBeUndefined();
    expect(controller.state.interactionPhases[interaction.id]).toBe('responding');
    controller.close();
  });
});

describe('Remote Web reliability fixes', () => {
  function relayList() {
    const relays: FakeRelay[] = [];
    return { relays, createRelay(input: DeviceRelayClientOptions) { const relay = new FakeRelay(input); relays.push(relay); return relay; } };
  }

  async function answerInitialSnapshot(relay: FakeRelay, snapshot: RemoteStateSnapshot): Promise<void> {
    await viWait(async () => relay.sent.some(message => message.method === 'state.refresh'));
    const request = relay.sent.find(message => message.method === 'state.refresh')!;
    await relay.emit({ type: 'command.result', command_id: String(request.command_id), ok: true, data: snapshot });
  }

  it('pauses a tab whose connection another tab took, and takes it back only when asked', async () => {
    const { relays, createRelay } = relayList();
    const { controller } = await pairedController({ reconnectBaseMs: 10, reconnectMaxMs: 20, createRelay });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      // The Server closes the still-bound socket: another tab connected as this device.
      relays[0]!.close('replaced');
      expect(controller.state.connection).toEqual({ kind: 'taken_over' });
      window.dispatchEvent(new Event('online'));
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(relays).toHaveLength(1);
      expect(controller.state.connection.kind).toBe('taken_over');
      controller.actions.refreshState();
      await viWait(async () => relays.length === 2 && controller.state.connection.kind === 'online');
    } finally { controller.close(); }
  });

  it('sends a message once when Enter is pressed again before the Host answers', async () => {
    const { relays, createRelay } = relayList();
    const { controller } = await pairedController({ createRelay });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      const sessionId = generateCanonicalId();
      await answerInitialSnapshot(relays[0]!, { ...sampleSnapshot(hostId, 'Office'), sessions: [remoteSession(sessionId)] });
      controller.actions.setDraftText(sessionId, 'only once');
      controller.actions.sendDraft(sessionId);
      controller.actions.sendDraft(sessionId);
      await viWait(async () => relays[0]!.sent.some(message => message.method === 'session.send'));
      await new Promise(resolve => setTimeout(resolve, 40));
      controller.actions.sendDraft(sessionId);
      await new Promise(resolve => setTimeout(resolve, 20));
      const sends = relays[0]!.sent.filter(message => message.method === 'session.send');
      expect(sends).toHaveLength(1);
      await relays[0]!.emit({ type: 'command.result', command_id: String(sends[0]!.command_id), ok: true,
        data: { session: remoteSession(sessionId) } });
      await viWait(async () => controller.state.drafts[sessionId]?.text === '');
      controller.actions.setDraftText(sessionId, 'next one');
      controller.actions.sendDraft(sessionId);
      await viWait(async () => relays[0]!.sent.filter(message => message.method === 'session.send').length === 2);
    } finally { controller.close(); }
  });

  it('does not roll a session back to the result a recovered send stored when it first ran', async () => {
    const { relays, createRelay } = relayList();
    const { controller } = await pairedController({ reconnectBaseMs: 10, createRelay });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      const sessionId = generateCanonicalId();
      const snapshot = { ...sampleSnapshot(hostId, 'Office'), event_sequence: 5, sessions: [remoteSession(sessionId)] };
      await answerInitialSnapshot(relays[0]!, snapshot);
      controller.actions.setDraftText(sessionId, 'survive reconnect');
      controller.actions.sendDraft(sessionId);
      await viWait(async () => relays[0]!.sent.some(message => message.method === 'session.send'));
      const original = relays[0]!.sent.find(message => message.method === 'session.send')!;
      relays[0]!.close('socket_closed');
      await viWait(async () => relays.length === 2 && relays[1]!.sent.some(message => message.method === 'command.status'));
      await relays[1]!.emit({ type: 'resume.ok', host_generation: snapshot.host_generation, replay_from: 5, replay_through: 5, revision: 'rev-2' });
      await relays[1]!.emit({ type: 'event', host_generation: snapshot.host_generation, event_sequence: 5,
        event: { kind: 'session.updated', session: { ...remoteSession(sessionId), revision: 'session-rev-3', name: 'Newer' } } });
      expect(controller.state.sessions.find(session => session.id === sessionId)?.name).toBe('Newer');
      const statusRequest = relays[1]!.sent.find(message => message.method === 'command.status')!;
      await relays[1]!.emit({ type: 'command.result', command_id: String(statusRequest.command_id), ok: true, data: {
        command_id: String(original.command_id), state: 'succeeded',
        result: { session: { ...remoteSession(sessionId), revision: 'session-rev-2', name: 'Stored at first run' } },
      } });
      await viWait(async () => controller.state.drafts[sessionId]?.text === '');
      expect(controller.state.sessions.find(session => session.id === sessionId)?.name).toBe('Newer');
    } finally { controller.close(); }
  });

  it('rejects a whole snapshot that names a different Host', async () => {
    const { relays, createRelay } = relayList();
    const { controller } = await pairedController({ createRelay });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      await answerInitialSnapshot(relays[0]!, { ...sampleSnapshot(hostB, 'Impostor'), sessions: [remoteSession(generateCanonicalId())] });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(controller.state.currentHostId).toBe(hostId);
      expect(controller.state.sessions).toHaveLength(0);
      expect(controller.state.snapshotReceivedAt).toBeNull();
    } finally { controller.close(); }
  });

  it('verifies the Server identity once, not on every reconnect', async () => {
    let identityPosts = 0;
    const counted: typeof fetch = async (input, init) => { identityPosts += 1; return serverIdentityFetch(input as RequestInfo, init); };
    const { relays, createRelay } = relayList();
    const { controller } = await pairedController({ reconnectBaseMs: 10, identityFetch: counted, createRelay });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      for (let index = 0; index < 3; index += 1) {
        relays.at(-1)!.close('socket_closed');
        await viWait(async () => relays.length === index + 2 && controller.state.connection.kind === 'online');
      }
      expect(identityPosts).toBe(1);
    } finally { controller.close(); }
  });

  it('stops on a changed Server identity until the user trusts it', async () => {
    const { relays, createRelay } = relayList();
    // This browser pinned another Server identity earlier.
    localStorage.setItem('gian.remote.server_identity_fingerprint', 'f'.repeat(64));
    const { controller } = await pairedController({ reconnectBaseMs: 10, createRelay });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'server_changed');
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(relays).toHaveLength(0);
      expect(controller.state.connection.kind).toBe('server_changed');
      controller.actions.trustServerIdentity();
      expect(localStorage.getItem('gian.remote.server_identity_fingerprint')).toBeNull();
      await viWait(async () => controller.state.connection.kind === 'online');
    } finally { controller.close(); localStorage.clear(); }
  });

  it('asks to pair again, once, when this browser lost its key, and can still remove the Host', async () => {
    const identity = new MemoryBrowserIdentityStore();
    const { relays, createRelay } = relayList();
    const { controller } = await pairedController({ identity, extraHosts: [hostB], reconnectBaseMs: 10, createRelay });
    try {
      await identity.clearHost(hostId);
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'device_revoked');
      expect(controller.state.connection).toEqual({ kind: 'device_revoked', reason: 'key_missing' });
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(relays).toHaveLength(0);

      // A Host without a key leaves the list instead of failing to self-revoke.
      await identity.clearHost(hostB);
      controller.actions.disconnectHost(hostB);
      await viWait(async () => !controller.state.hosts.some(host => host.id === hostB));
    } finally { controller.close(); }
  });

  it("ends the pairing when the computer's encryption key changes after the first login", async () => {
    const first = await exportPublicJwk((await generateP256KeyPair()).publicKey);
    const second = await exportPublicJwk((await generateP256KeyPair()).publicKey);
    let logins = 0;
    const { relays, createRelay } = relayList();
    const { controller, identity } = await pairedController({
      reconnectBaseMs: 10, accessTokenTtlMs: 1, createRelay,
      // No refresh cookie: every reconnect logs in with the device key again.
      beforeRequest: (path) => { if (path === '/api/v1/sessions/refresh') throw new RemoteProtocolError('AUTH_REQUIRED', 'no cookie'); },
      hostKeySequence: async () => (logins++ === 0 ? first : second),
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      relays[0]!.close('socket_closed');
      await viWait(async () => controller.state.connection.kind === 'device_revoked');
      expect(controller.state.connection).toEqual({ kind: 'device_revoked', reason: 'host_key_changed' });
      expect(await identity.listHostIds()).toEqual([]);
    } finally { controller.close(); }
  });

  it('signs out by revoking every pairing of this browser and clearing what was on screen', async () => {
    const revoked: string[] = [];
    const { relays, createRelay } = relayList();
    const { controller, identity } = await pairedController({
      extraHosts: [hostB], createRelay,
      del: async (path, body) => { revoked.push(String((body as { host_id?: string } | undefined)?.host_id ?? path)); return { protocol: AUTH_PROTOCOL, host_id: hostId, status: 'revoked' }; },
    });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      const sessionId = generateCanonicalId();
      await answerInitialSnapshot(relays[0]!, { ...sampleSnapshot(hostId, 'Office'), sessions: [remoteSession(sessionId)] });
      controller.actions.setDraftText(sessionId, 'private');
      controller.actions.logoutBrowser();
      await viWait(async () => (await identity.listHostIds()).length === 0 && controller.state.sessions.length === 0);
      expect(revoked).toHaveLength(2);
      expect(controller.state.hosts).toEqual([]);
      expect(controller.state.drafts).toEqual({});
      expect(controller.state.currentHostId).toBeNull();
      expect(controller.state.auth.kind).toBe('pairing');
    } finally { controller.close(); }
  });
});

describe('Remote Web directory and attachments', () => {
  function directoryRelays() {
    const relays: FakeRelay[] = [];
    return {
      relays,
      createRelay(input: DeviceRelayClientOptions) {
        const relay = new FakeRelay(input);
        relay.negotiatedCapabilities = ['wire.session_directory_v1'];
        relays.push(relay);
        return relay;
      },
    };
  }

  function entry(id: string, partial: Record<string, unknown> = {}) {
    return {
      id, revision: '1', name: `Chat ${id.slice(0, 4)}`,
      workspace: { id: generateCanonicalId(), name: '~/Coding/app' },
      task: null, agent: { id: generateCanonicalId(), name: 'Codex', proxy: 'codex' },
      status: 'done', unread: false, waiting_for_user: false,
      last_activity_at: Date.now() - 60_000, completed_at: null, ...partial,
    };
  }

  function page(view: string, entries: unknown[], next: string | null, state?: 'cursor_invalid') {
    return {
      version: 1, view, as_of: Date.now(), revision: 'dir-1', entries,
      state: state ?? (next ? 'incomplete' : 'complete'), next_cursor: next,
    };
  }

  async function connected(options: Parameters<typeof pairedController>[0] = {}) {
    const { relays, createRelay } = directoryRelays();
    const paired = await pairedController({ createRelay, ...options });
    paired.controller.actions.challengeLogin(hostId);
    await viWait(async () => paired.controller.state.connection.kind === 'online');
    return { ...paired, relays };
  }

  async function answer(relay: FakeRelay, method: string, data: unknown, nth = 0): Promise<{ params?: unknown }> {
    await viWait(async () => relay.sent.filter(message => message.method === method).length > nth);
    const request = relay.sent.filter(message => message.method === method)[nth]!;
    await relay.emit({ type: 'command.result', command_id: String(request.command_id), ok: true, data });
    return request;
  }

  it('opts into the directory in hello and loads the conversations by repository after the snapshot, page by page', async () => {
    let helloOptions: unknown;
    const { relays, createRelay } = directoryRelays();
    const { controller } = await pairedController({ createRelay: input => { helloOptions = (input as { hello?: unknown }).hello; return createRelay(input); } });
    try {
      controller.actions.challengeLogin(hostId);
      await viWait(async () => controller.state.connection.kind === 'online');
      expect(helloOptions).toEqual({ sessionDirectoryV1: true, botsV1: true, botManagementV1: true });
      expect(controller.state.directory?.supported).toBe(true);
      await answer(relays[0]!, 'state.refresh', sampleSnapshot(hostId, 'Office'));
      const first = entry(generateCanonicalId());
      const second = entry(generateCanonicalId());
      const request = await answer(relays[0]!, 'directory.list', page('repos', [first], 'cursor-2'));
      expect(request.params).toMatchObject({ view: 'repos', limit: 64 });
      const next = await answer(relays[0]!, 'directory.list', page('repos', [second], null), 1);
      expect(next.params).toMatchObject({ view: 'repos', cursor: 'cursor-2' });
      await viWait(async () => controller.state.directory?.lists.repos.status === 'complete');
      expect(controller.state.directory?.lists.repos.entries.map(item => item.id)).toEqual([first.id, second.id]);
    } finally { controller.close(); }
  });

  it('starts a list over once when its cursor is no longer valid', async () => {
    const { controller, relays } = await connected();
    try {
      await answer(relays[0]!, 'state.refresh', sampleSnapshot(hostId, 'Office'));
      await answer(relays[0]!, 'directory.list', page('repos', [], 'stale'), 0);
      await answer(relays[0]!, 'directory.list', page('repos', [], null, 'cursor_invalid'), 1);
      const fresh = entry(generateCanonicalId());
      const restart = await answer(relays[0]!, 'directory.list', page('repos', [fresh], null), 2);
      expect((restart.params as { cursor?: string }).cursor).toBeUndefined();
      await viWait(async () => controller.state.directory?.lists.repos.status === 'complete');
      expect(controller.state.directory?.lists.repos.entries.map(item => item.id)).toEqual([fresh.id]);
    } finally { controller.close(); }
  });

  it('coalesces directory.changed hints into one refresh', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { controller, relays } = await connected();
    try {
      await answer(relays[0]!, 'state.refresh', sampleSnapshot(hostId, 'Office'));
      await answer(relays[0]!, 'directory.list', page('repos', [], null));
      for (let index = 0; index < 20; index += 1) {
        await relays[0]!.emit({ type: 'directory.changed', version: 1, host_generation: generateCanonicalId(), revision: `r${index}` });
      }
      await vi.advanceTimersByTimeAsync(1_600);
      expect(relays[0]!.sent.filter(message => message.method === 'directory.list')).toHaveLength(2);
    } finally { controller.close(); vi.useRealTimers(); }
  });

  it('opens a chat outside the snapshot through session.subscribe and keeps it across snapshots', async () => {
    const { controller, relays } = await connected();
    try {
      await answer(relays[0]!, 'state.refresh', sampleSnapshot(hostId, 'Office'));
      const outside = entry(generateCanonicalId(), { name: 'Outside any Task' });
      await answer(relays[0]!, 'directory.list', page('repos', [outside], null));
      await viWait(async () => controller.state.directory?.lists.repos.status === 'complete');
      controller.actions.selectSession(outside.id);
      expect(controller.state.view).toEqual({ kind: 'chat', sessionId: outside.id });
      expect(controller.state.directory?.opening).toBe(outside.id);
      const session = { ...remoteSession(outside.id), name: 'Outside any Task' };
      const interaction = { ...sampleInteraction(), id: generateCanonicalId(), session_id: outside.id, turn_id: generateCanonicalId(),
        presentation: { ...sampleInteraction().presentation, actions: [{ id: generateCanonicalId(), label: 'Allow once', tone: 'default' as const }] } };
      await answer(relays[0]!, 'session.subscribe', { session, cursor: 'c1', interactions: [interaction] });
      await viWait(async () => controller.state.sessions.some(item => item.id === outside.id));
      expect(controller.state.directory?.opening).toBeNull();
      expect(controller.state.directory?.pinned).toContain(outside.id);
      expect(controller.state.interactions.map(item => item.id)).toContain(interaction.id);
      await viWait(async () => relays[0]!.sent.some(message => message.method === 'session.page'));
      controller.actions.setDraftText(outside.id, 'kept');
      // A later snapshot does not carry it; it stays open with its draft.
      controller.actions.refreshState();
      await answer(relays[0]!, 'state.refresh', { ...sampleSnapshot(hostId, 'Office'), snapshot_id: generateCanonicalId() }, 1);
      await viWait(async () => controller.state.connection.kind === 'online');
      expect(controller.state.view).toEqual({ kind: 'chat', sessionId: outside.id });
      expect(controller.state.sessions.some(item => item.id === outside.id)).toBe(true);
      expect(controller.state.drafts[outside.id]?.text).toBe('kept');
    } finally { controller.close(); }
  });

  it('keeps the open chat when its Task completes, and re-reads it', async () => {
    const { controller, relays } = await connected();
    try {
      const sessionId = generateCanonicalId();
      const snapshot = { ...sampleSnapshot(hostId, 'Office'), event_sequence: 3, sessions: [remoteSession(sessionId)] };
      await answer(relays[0]!, 'state.refresh', snapshot);
      controller.actions.selectSession(sessionId);
      const subscribes = () => relays[0]!.sent.filter(message => message.method === 'session.subscribe').length;
      await viWait(async () => subscribes() >= 1);
      await new Promise(resolve => setTimeout(resolve, 20));
      const before = subscribes();
      await relays[0]!.emit({ type: 'state.patch', host_generation: snapshot.host_generation, event_sequence: 3,
        base_revision: 'rev-1', revision: 'rev-2', patch: { sessions: { upsert: [], remove_ids: [sessionId] } } });
      expect(controller.state.view).toEqual({ kind: 'chat', sessionId });
      expect(controller.state.sessions.some(item => item.id === sessionId)).toBe(true);
      expect(controller.state.directory?.pinned).toContain(sessionId);
      await viWait(async () => subscribes() === before + 1);
    } finally { controller.close(); }
  });

  it('drops a directory chat the Host no longer lets this device open', async () => {
    const { controller, relays } = await connected();
    try {
      await answer(relays[0]!, 'state.refresh', sampleSnapshot(hostId, 'Office'));
      const gone = entry(generateCanonicalId());
      await answer(relays[0]!, 'directory.list', page('repos', [gone], null));
      await viWait(async () => controller.state.directory?.lists.repos.status === 'complete');
      controller.actions.selectSession(gone.id);
      await viWait(async () => relays[0]!.sent.some(message => message.method === 'session.subscribe'));
      const request = relays[0]!.sent.find(message => message.method === 'session.subscribe')!;
      await relays[0]!.emit({ type: 'command.result', command_id: String(request.command_id), ok: false,
        error: { code: 'REMOTE_CAPABILITY_DENIED', message: 'conversation is not available to this device' } });
      await viWait(async () => controller.state.view.kind === 'empty');
      expect(controller.state.directory?.lists.repos.entries).toEqual([]);
    } finally { controller.close(); }
  });

  it("never carries pinned chats of one Host into another Host's snapshot", () => {
    const pinnedId = generateCanonicalId();
    const started = {
      ...emptyState(),
      currentHostId: hostB,
      sessions: [remoteSession(pinnedId)],
      drafts: { [pinnedId]: { text: 'from A', attachments: [], contextItems: [], document: null } },
      view: { kind: 'chat' as const, sessionId: pinnedId },
      directory: { ...emptyDirectoryState(hostId), supported: true, pinned: [pinnedId] },
    };
    const next = applySnapshotToState(started, sampleSnapshot(hostB, 'Laptop'));
    expect(next.sessions.map(session => session.id)).not.toContain(pinnedId);
    expect(next.drafts[pinnedId]).toBeUndefined();
    expect(next.view).toEqual({ kind: 'empty' });
  });

  it('a late subscribe answer for a chat the user already left is not adopted and does not re-subscribe', async () => {
    const { controller, relays } = await connected();
    try {
      await answer(relays[0]!, 'state.refresh', sampleSnapshot(hostId, 'Office'));
      const first = entry(generateCanonicalId());
      const second = entry(generateCanonicalId());
      await answer(relays[0]!, 'directory.list', page('repos', [first, second], null));
      await viWait(async () => controller.state.directory?.lists.repos.status === 'complete');
      controller.actions.selectSession(first.id);
      controller.actions.selectSession(second.id);
      const subscribes = () => relays[0]!.sent.filter(message => message.method === 'session.subscribe');
      await viWait(async () => subscribes().length === 2);
      // The answer for the first chat arrives after the user moved on.
      await relays[0]!.emit({ type: 'command.result', command_id: String(subscribes()[0]!.command_id), ok: true,
        data: { session: remoteSession(first.id), cursor: 'c1', interactions: [] } });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(controller.state.sessions.some(item => item.id === first.id)).toBe(false);
      expect(subscribes()).toHaveLength(2);
      // The chat on screen is adopted with one subscribe and one history read.
      await relays[0]!.emit({ type: 'command.result', command_id: String(subscribes()[1]!.command_id), ok: true,
        data: { session: remoteSession(second.id), cursor: 'c2', interactions: [] } });
      await viWait(async () => controller.state.sessions.some(item => item.id === second.id));
      await viWait(async () => relays[0]!.sent.some(message => message.method === 'session.page'));
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(subscribes()).toHaveLength(2);
      expect(relays[0]!.sent.filter(message => message.method === 'session.page')).toHaveLength(1);
    } finally { controller.close(); }
  });

  it('keeps the open directory chat when a snapshot no longer carries it', async () => {
    const { controller, relays } = await connected();
    try {
      const sessionId = generateCanonicalId();
      await answer(relays[0]!, 'state.refresh', { ...sampleSnapshot(hostId, 'Office'), sessions: [remoteSession(sessionId)] });
      controller.actions.selectSession(sessionId);
      controller.actions.setDraftText(sessionId, 'unsent');
      controller.actions.refreshState();
      await answer(relays[0]!, 'state.refresh', { ...sampleSnapshot(hostId, 'Office'), snapshot_id: generateCanonicalId() }, 1);
      await viWait(async () => controller.state.connection.kind === 'online');
      expect(controller.state.view).toEqual({ kind: 'chat', sessionId });
      expect(controller.state.drafts[sessionId]?.text).toBe('unsent');
      expect(controller.state.directory?.pinned).toContain(sessionId);
    } finally { controller.close(); }
  });

  it('replays frames held during a refresh that fails', async () => {
    const { controller, relays } = await connected();
    try {
      const snapshot = { ...sampleSnapshot(hostId, 'Office'), event_sequence: 5 };
      await answer(relays[0]!, 'state.refresh', snapshot);
      controller.actions.refreshState();
      await viWait(async () => relays[0]!.sent.filter(message => message.method === 'state.refresh').length === 2);
      const sessionId = generateCanonicalId();
      await relays[0]!.emit({ type: 'state.patch', host_generation: snapshot.host_generation, event_sequence: 5,
        base_revision: 'rev-1', revision: 'rev-2', patch: { sessions: { upsert: [remoteSession(sessionId)], remove_ids: [] } } });
      expect(controller.state.sessions.some(item => item.id === sessionId)).toBe(false);
      const refresh = relays[0]!.sent.filter(message => message.method === 'state.refresh')[1]!;
      await relays[0]!.emit({ type: 'command.result', command_id: String(refresh.command_id), ok: false,
        error: { code: 'INTERNAL_ERROR', message: 'snapshot failed' } });
      await viWait(async () => controller.state.sessions.some(item => item.id === sessionId));
    } finally { controller.close(); }
  });

  it('a paused tab stays paused when the UI reads while it has no connection', async () => {
    const { controller, relays } = await connected({ reconnectBaseMs: 10 });
    try {
      const sessionId = generateCanonicalId();
      await answer(relays[0]!, 'state.refresh', { ...sampleSnapshot(hostId, 'Office'), sessions: [remoteSession(sessionId)] });
      relays[0]!.close('replaced');
      expect(controller.state.connection.kind).toBe('taken_over');
      controller.actions.selectSession(sessionId);
      controller.actions.refreshCatalog();
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(controller.state.connection.kind).toBe('taken_over');
      window.dispatchEvent(new Event('online'));
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(relays).toHaveLength(1);
    } finally { controller.close(); }
  });

  it('a cancelled upload no longer holds Send', async () => {
    const { controller, relays } = await connected();
    try {
      const sessionId = generateCanonicalId();
      await answer(relays[0]!, 'state.refresh', { ...sampleSnapshot(hostId, 'Office'), sessions: [remoteSession(sessionId)] });
      controller.actions.setDraftText(sessionId, 'go');
      controller.actions.uploadDraftAttachment(sessionId, { name: 'slow.bin', mime: 'application/octet-stream', size: 4, bytes: new Uint8Array(4) });
      controller.actions.sendDraft(sessionId);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(relays[0]!.sent.some(message => message.method === 'session.send')).toBe(false);
      controller.actions.dismissUpload(sessionId, controller.state.uploads![sessionId]![0]!.id);
      controller.actions.sendDraft(sessionId);
      await viWait(async () => relays[0]!.sent.some(message => message.method === 'session.send'));
    } finally { controller.close(); }
  });

  it('a failed preview transfer frees its slot at once', async () => {
    const { controller, relays } = await connected();
    try {
      const sessionId = generateCanonicalId();
      await answer(relays[0]!, 'state.refresh', { ...sampleSnapshot(hostId, 'Office'), sessions: [remoteSession(sessionId)] });
      controller.actions.requestThumbnail(sessionId, { url: 'ref', mime: 'image/png', size: 4, name: 'a.png' });
      const handle = { id: generateCanonicalId(), sessionId, label: 'a.png' };
      const file = { ...previewResult(handle, generateCanonicalId(), 4).file, mime: 'image/png' };
      await answer(relays[0]!, 'file.resolve', file);
      const transferId = generateCanonicalId();
      await answer(relays[0]!, 'file.preview', { transfer_id: transferId, preview_max_bytes: MAX_FILE_PREVIEW_BYTES, file });
      await viWait(async () => relays[0]!.sent.some(message => message.type === 'download.request'));
      await relays[0]!.emit({ type: 'transfer.error', transfer_id: transferId, code: 'FILE_REFERENCE_EXPIRED', message: 'gone' });
      await viWait(async () => controller.state.thumbnails?.[`${sessionId}:ref`]?.status === 'error');
    } finally { controller.close(); }
  });

  it('creates a chat outside any Task only on directory Hosts, without a task_id', async () => {
    const { controller, relays } = await connected();
    try {
      await answer(relays[0]!, 'state.refresh', sampleSnapshot(hostId, 'Office'));
      controller.actions.createSession({ workspaceId: generateCanonicalId(), agentId: generateCanonicalId(), taskId: '' });
      const createdId = generateCanonicalId();
      const create = await answer(relays[0]!, 'session.create', remoteSession(createdId));
      expect(create.params).not.toHaveProperty('task_id');
      await viWait(async () => controller.state.view.kind === 'chat');
      const created = (controller.state.view as { sessionId: string }).sessionId;
      expect(controller.state.directory?.pinned).toContain(created);
      // The new chat subscribes and loads at once; nothing else would.
      await viWait(async () => relays[0]!.sent.some(message => message.method === 'session.subscribe'
        && (message.params as { session_id?: string }).session_id === createdId)
        && relays[0]!.sent.some(message => message.method === 'session.page'
          && (message.params as { session_id?: string }).session_id === createdId));
    } finally { controller.close(); }
  });

  it('shows an upload until the Host confirms it, holds Send meanwhile, and explains failures', async () => {
    const { controller, relays } = await connected();
    try {
      const sessionId = generateCanonicalId();
      await answer(relays[0]!, 'state.refresh', { ...sampleSnapshot(hostId, 'Office'), sessions: [remoteSession(sessionId)] });
      controller.actions.uploadDraftAttachment(sessionId, { name: 'big.bin', mime: 'application/octet-stream',
        size: 21 * 1024 * 1024, bytes: new Uint8Array(1) });
      expect(controller.state.uploads?.[sessionId]).toEqual([expect.objectContaining({ name: 'big.bin', status: 'failed', error: 'FILE_TOO_LARGE' })]);
      controller.actions.dismissUpload(sessionId, controller.state.uploads![sessionId]![0]!.id);
      expect(controller.state.uploads?.[sessionId]).toBeUndefined();

      controller.actions.setDraftText(sessionId, 'with a file');
      controller.actions.uploadDraftAttachment(sessionId, { name: 'notes.txt', mime: 'text/plain', size: 4, bytes: new Uint8Array([1, 2, 3, 4]) });
      expect(controller.state.uploads?.[sessionId]?.[0]).toMatchObject({ name: 'notes.txt', status: 'uploading' });
      controller.actions.sendDraft(sessionId);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(relays[0]!.sent.some(message => message.method === 'session.send')).toBe(false);
      // The connection drops mid-upload: the chip says so instead of vanishing.
      relays[0]!.close('socket_closed');
      await viWait(async () => controller.state.uploads?.[sessionId]?.[0]?.status === 'failed');
      expect(controller.state.uploads?.[sessionId]?.[0]?.error).toBe('UNKNOWN_OUTCOME');
    } finally { controller.close(); }
  });

  it('loads an image attachment preview over the encrypted channel, once', async () => {
    const { controller, relays } = await connected();
    try {
      const sessionId = generateCanonicalId();
      await answer(relays[0]!, 'state.refresh', { ...sampleSnapshot(hostId, 'Office'), sessions: [remoteSession(sessionId)] });
      const attachment = { url: 'attachment-ref', mime: 'image/png', size: 4, name: 'shot.png' };
      controller.actions.requestThumbnail(sessionId, attachment);
      controller.actions.requestThumbnail(sessionId, attachment);
      const key = `${sessionId}:attachment-ref`;
      expect(controller.state.thumbnails?.[key]?.status).toBe('loading');
      const handle = { id: generateCanonicalId(), sessionId, label: 'shot.png' };
      const file = { ...previewResult(handle, generateCanonicalId(), 4).file, mime: 'image/png' };
      await answer(relays[0]!, 'file.resolve', file);
      const transferId = generateCanonicalId();
      await answer(relays[0]!, 'file.preview', { transfer_id: transferId, preview_max_bytes: MAX_FILE_PREVIEW_BYTES, file });
      await viWait(async () => relays[0]!.sent.some(message => message.type === 'download.request' && message.transfer_id === transferId));
      const bytes = new Uint8Array([137, 80, 78, 71]);
      await relays[0]!.emit({ ...(await legalDownloadMetadata(transferId, 'shot.png', bytes, true)), mime: 'image/png' });
      await relays[0]!.emit(legalDownloadChunk(transferId, bytes));
      await relays[0]!.emit(await legalDownloadComplete(transferId, bytes));
      await viWait(async () => controller.state.thumbnails?.[key]?.status === 'ready');
      expect(controller.state.thumbnails?.[key]?.dataUrl).toMatch(/^data:image\/png;base64,/);
      expect(relays[0]!.sent.filter(message => message.method === 'file.resolve')).toHaveLength(1);
      // Too large or not an image: the chip stays, nothing is fetched.
      controller.actions.requestThumbnail(sessionId, { ...attachment, url: 'huge', size: MAX_FILE_PREVIEW_BYTES + 1 });
      expect(controller.state.thumbnails?.[`${sessionId}:huge`]?.status).toBe('skipped');
    } finally { controller.close(); }
  });
});

describe('Remote Web bots (wire.bots_v1)', () => {
  const botId = generateCanonicalId();
  const botSession = generateCanonicalId();

  function bot(partial: Record<string, unknown> = {}) {
    return {
      id: botId, name: 'Release bot', icon: 'rocket', color: 'teal',
      agent: { id: generateCanonicalId(), name: 'Codex', proxy: 'codex' }, session_id: botSession, state: 'idle',
      counts: { working: 0, needs_you: 0, watching: 0 }, unread: false, unseen_messages: 0, active_workers: 0,
      last_activity_at: Date.now(), ...partial,
    };
  }

  function detail(partial: Record<string, unknown> = {}) {
    return { version: 1, bot: bot(), working: false, last_seen_at: null, pending: [], asks: [], tasks: [], workers: [], notes: [], ...partial };
  }

  async function connected(capabilities = ['wire.session_directory_v1', 'wire.bots_v1'], botChannelV1 = false, channelsV1 = false,
    extra: { reconnectBaseMs?: number } = {}) {
    const relays: FakeRelay[] = [];
    let hello: unknown;
    const paired = await pairedController({ botChannelV1, channelsV1, ...extra, createRelay: (input: DeviceRelayClientOptions) => {
      hello = (input as { hello?: unknown }).hello;
      const relay = new FakeRelay(input);
      relay.negotiatedCapabilities = capabilities;
      relays.push(relay);
      return relay;
    } });
    paired.controller.actions.challengeLogin(hostId);
    await viWait(async () => paired.controller.state.connection.kind === 'online');
    return { ...paired, relays, hello };
  }

  async function answer(relay: FakeRelay, method: string, data: unknown, nth = 0): Promise<{ params?: unknown; command_id?: string }> {
    await viWait(async () => relay.sent.filter(message => message.method === method).length > nth);
    const request = relay.sent.filter(message => message.method === method)[nth]!;
    await relay.emit({ type: 'command.result', command_id: String(request.command_id), ok: true, data });
    return request;
  }

  /** Answer every request of a method sent so far (an opened chat may read
   *  a bot twice: once after bots.list, once on selection). */
  const answered = new Set<string>();
  async function answerAll(relay: FakeRelay, method: string, data: unknown): Promise<void> {
    await viWait(async () => relay.sent.some(message => message.method === method && !answered.has(String(message.command_id))));
    for (const request of relay.sent.filter(message => message.method === method && !answered.has(String(message.command_id)))) {
      answered.add(String(request.command_id));
      await relay.emit({ type: 'command.result', command_id: String(request.command_id), ok: true, data });
    }
  }

  it('lists bots after the snapshot when the Host negotiated bots with the directory', async () => {
    const { controller, relays, hello } = await connected();
    try {
      expect(hello).toEqual({ sessionDirectoryV1: true, botsV1: true, botManagementV1: true });
      expect(controller.state.bots?.supported).toBe(true);
      await answer(relays[0]!, 'state.refresh', { ...sampleSnapshot(hostId, 'Office'), sessions: [{ ...remoteSession(botSession), name: 'Release bot' }] });
      await answer(relays[0]!, 'bots.list', { version: 1, enabled: true, revision: 'g:1', bots: [bot({ state: 'working' })] });
      await viWait(async () => controller.state.bots?.status === 'ready');
      expect(controller.state.bots?.bots.map(item => item.name)).toEqual(['Release bot']);
    } finally { controller.close(); }
  });

  it('requests channel and thread pages only with an opted-in client and a negotiated Host', async () => {
    const capabilities=['wire.session_directory_v1','wire.bots_v1','wire.bot_channel_v1'];
    for (const [optIn,features] of [[false,capabilities],[true,capabilities.slice(0,2)]] as const) {
      const {controller,relays}=await connected(features,optIn);
      try {
        expect(controller.state.bots?.channel).toBe(false);
        await expect(controller.actions.botChannel!(botId)).rejects.toThrow();
        expect(relays[0]!.sent.some(m=>m.method==='bots.channel')).toBe(false);
      } finally {controller.close();}
    }
    const {controller,relays,hello}=await connected(capabilities,true);
    try {
      expect(hello).toMatchObject({botChannelV1:true});
      const relay=relays[0]!;
      const page={version:1,bot_id:botId,epoch:generateCanonicalId(),revision:1,next_cursor:null,newer_cursor:null,items:[]};
      const read=controller.actions.botChannel!(botId,{limit:4});
      const command=await answer(relay,'bots.channel',page);
      expect(command.params).toEqual({bot_id:botId,limit:4});
      expect(await read).toEqual(page);
      const root={id:generateCanonicalId(),seq:1,created_at:1,text:'Owner',kind:'message',author:'owner',reply_count:0,new_count:0,question_count:0};
      const thread=controller.actions.botThread!(botId,root.id);
      await answer(relay,'bots.thread',{...page,root});
      expect((await thread).root.id).toBe(root.id);
    } finally { controller.close(); }
  });

  it('uses the bot settings command for model edits on a management-capable Host', async () => {
    const { controller, relays } = await connected(['wire.session_directory_v1', 'wire.bots_v1', 'wire.bot_management_v1']);
    try {
      const session = remoteSession(botSession);
      await answer(relays[0]!, 'state.refresh', { ...sampleSnapshot(hostId, 'Office'), sessions: [session] });
      await answer(relays[0]!, 'bots.list', { version: 1, enabled: true, revision: 'g:1', bots: [bot()] });
      await viWait(async () => controller.state.bots?.status === 'ready');
      controller.actions.updateSessionConfig(botSession, { model: 'fixture-model' });
      const request = await answer(relays[0]!, 'bots.update', { bot_id: botId, conversation_ready: true });
      expect(request.params).toEqual({ bot_id: botId, conversation: { id: botSession, revision: session.revision }, model_id: 'fixture-model' });
    } finally { controller.close(); }
  });

  it('never asks for bots when the Host did not negotiate them', async () => {
    const { controller, relays } = await connected(['wire.session_directory_v1']);
    try {
      await answer(relays[0]!, 'state.refresh', sampleSnapshot(hostId, 'Office'));
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(controller.state.bots?.supported).toBe(false);
      expect(relays[0]!.sent.some(message => message.method === 'bots.list')).toBe(false);
    } finally { controller.close(); }
  });

  it('coalesces bots.changed hints and re-reads the open bot chat', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { controller, relays } = await connected();
    try {
      await answer(relays[0]!, 'state.refresh', { ...sampleSnapshot(hostId, 'Office'), sessions: [remoteSession(botSession)] });
      await answer(relays[0]!, 'bots.list', { version: 1, enabled: true, revision: 'g:1', bots: [bot()] });
      await viWait(async () => controller.state.bots?.status === 'ready');
      controller.actions.selectSession(botSession);
      await answerAll(relays[0]!, 'bots.read', detail());
      for (let index = 0; index < 10; index += 1) {
        await relays[0]!.emit({ type: 'bots.changed', version: 1, host_generation: generateCanonicalId(), revision: `g:${index + 2}` });
      }
      await vi.advanceTimersByTimeAsync(600);
      await answer(relays[0]!, 'bots.list', { version: 1, enabled: true, revision: 'g:12', bots: [bot({ state: 'working' })] }, 1);
      await answerAll(relays[0]!, 'bots.read', detail({ working: true }));
      expect(relays[0]!.sent.filter(message => message.method === 'bots.list')).toHaveLength(2);
      await viWait(async () => controller.state.bots?.details[botId]?.working === true);
    } finally { controller.close(); vi.useRealTimers(); }
  });

  it('sends to a bot through session.send without queue or steer, and lists the message as Sent', async () => {
    const { controller, relays } = await connected();
    try {
      await answer(relays[0]!, 'state.refresh', { ...sampleSnapshot(hostId, 'Office'),
        sessions: [{ ...remoteSession(botSession), active_turn: { id: generateCanonicalId(), turn_number: 2 } }] });
      await answer(relays[0]!, 'bots.list', { version: 1, enabled: true, revision: 'g:1', bots: [bot({ state: 'working' })] });
      await viWait(async () => controller.state.bots?.status === 'ready');
      controller.actions.selectSession(botSession);
      await answerAll(relays[0]!, 'bots.read', detail({ working: true }));
      controller.actions.setDraftText(botSession, 'Also update the changelog');
      controller.actions.sendDraft(botSession);
      expect(controller.state.drafts[botSession]?.text ?? '').toBe('');
      expect(controller.state.bots?.sending[botId]?.map(item => item.state)).toEqual(['sending']);
      const deliveryId = generateCanonicalId();
      const sent = await answer(relays[0]!, 'session.send', { session: { ...remoteSession(botSession) }, delivery_state: 'queued', delivery_id: deliveryId });
      expect(sent.params).toEqual({ session_id: botSession, text: 'Also update the changelog' });
      await viWait(async () => (controller.state.bots?.sending[botId] ?? []).length === 0);
      expect(controller.state.bots?.details[botId]?.pending.map(item => ({ id: item.id, state: item.state })))
        .toEqual([{ id: deliveryId, state: 'sent' }]);
    } finally { controller.close(); }
  });

  it('answers an open question with bots.answer', async () => {
    const { controller, relays } = await connected();
    try {
      await answer(relays[0]!, 'state.refresh', { ...sampleSnapshot(hostId, 'Office'), sessions: [remoteSession(botSession)] });
      await answer(relays[0]!, 'bots.list', { version: 1, enabled: true, revision: 'g:1', bots: [bot({ state: 'needs_you' })] });
      await viWait(async () => controller.state.bots?.status === 'ready');
      controller.actions.selectSession(botSession);
      const askId = generateCanonicalId();
      await answerAll(relays[0]!, 'bots.read', detail({ asks: [{ id: askId, question: 'Merge now?', options: ['Yes', 'No'],
        task_title: null, session_id: null, created_at: Date.now() }] }));
      await viWait(async () => controller.state.bots?.details[botId]?.asks.length === 1);
      controller.actions.answerBotAsk?.(botId, askId, 'Yes');
      expect(controller.state.bots?.answering[askId]?.phase).toBe('pending');
      const request = await answer(relays[0]!, 'bots.answer', { ask_id: askId, status: 'answered' });
      expect(request.params).toEqual({ bot_id: botId, ask_id: askId, answer: 'Yes' });
      await viWait(async () => controller.state.bots?.answering[askId] === undefined);
      expect(controller.state.bots?.details[botId]?.asks).toEqual([]);
    } finally { controller.close(); }
  });

  it('a bot delivery in a page reads as the owner\'s words and tagged lines', () => {
    const items = [{
      id: generateCanonicalId(), turn_id: generateCanonicalId(), turn: 2, ts: 10, kind: 'user' as const, text: 'Ship it',
      bot: { bot_id: botId, parts: [
        { type: 'owner' as const, id: generateCanonicalId(), text: 'Ship it' },
        { type: 'note' as const, id: generateCanonicalId(), tag: 'worker' as const, text: 'Fix flaky test finished', session_id: botSession },
        { type: 'task' as const, id: generateCanonicalId(), title: 'Release 0.7.1' },
      ] },
    }];
    const state = applyTranscriptPageForTest(items);
    expect(state.map(item => ({ kind: item.kind, text: 'text' in item ? item.text : '' }))).toEqual([
      { kind: 'user', text: 'Ship it' },
      { kind: 'status', text: 'Fix flaky test finished' },
      { kind: 'status', text: 'Started work: Release 0.7.1' },
    ]);
    expect(state[1]).toMatchObject({ tag: 'Worker', targetSessionId: botSession });
  });

  describe('channel-keyed reads (wire.channels_v1)', () => {
    const channelCaps = ['wire.session_directory_v1', 'wire.bots_v1', 'wire.channels_v1'];
    const channelId = generateCanonicalId();
    const rootId = generateCanonicalId();
    const owner = { kind: 'owner' as const, id: generateCanonicalId(), name: 'You' };
    const followedPage = (revision: number, unread = 1) => ({
      version: 1, view: 'followed_threads', revision, unread_thread_count: unread, next_cursor: null,
      items: [{ channel_id: channelId, epoch: generateCanonicalId(), channel_kind: 'group', channel_title: 'Build',
        root: { id: rootId, author: owner, excerpt: 'Check the build', seq: 1, created_at: 10 },
        reply_count: 0, unread_reply_count: 0, last_activity_at: 10, latest_reply: null, followed_reason: 'started' }],
    });
    const channelLists = (relay: FakeRelay) => relay.sent.filter(message => message.method === 'channels.list');

    it('offers the reads only when opted in and reads nothing unless the Host negotiated them', async () => {
      for (const [optIn, features] of [[false, channelCaps], [true, channelCaps.slice(0, 2)]] as const) {
        const { controller, relays, hello } = await connected([...features], false, optIn);
        try {
          expect((hello as { channelsV1?: boolean }).channelsV1).toBe(optIn ? true : undefined);
          await new Promise(resolve => setTimeout(resolve, 20));
          expect(controller.state.channels).toMatchObject({ hostId, supported: false });
          await expect(controller.actions.channels!.followedThreads()).rejects.toThrow('Channel reads are unavailable');
          controller.actions.openThreads!();
          expect(controller.state.view.kind).not.toBe('threads');
          expect(channelLists(relays[0]!)).toEqual([]);
        } finally { controller.close(); }
      }
    });

    it('stays off when the Host refuses the probe, keeping the bot channel', async () => {
      const { controller, relays } = await connected([...channelCaps, 'wire.bot_channel_v1'], true, true);
      try {
        await viWait(async () => channelLists(relays[0]!).length === 1);
        const probe = channelLists(relays[0]!)[0]!;
        expect(probe.params).toEqual({ view: 'followed_threads', limit: 1 });
        await relays[0]!.emit({ type: 'command.result', command_id: String(probe.command_id), ok: false,
          error: { code: 'REMOTE_CAPABILITY_DENIED', message: 'Channel read adapter is unavailable' } });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(controller.state.channels?.supported).toBe(false);
        expect(controller.state.bots?.channel).toBe(true);
        await expect(controller.actions.channels!.thread(channelId, rootId)).rejects.toThrow('Channel reads are unavailable');
        expect(channelLists(relays[0]!)).toHaveLength(1);
        expect(relays[0]!.sent.some(message => message.method === 'channels.thread')).toBe(false);
      } finally { controller.close(); }
    });

    it('turns Threads on after the probe, reads through the relay and follows the change notices', async () => {
      const { controller, relays } = await connected(channelCaps, false, true);
      try {
        const relay = relays[0]!;
        await answer(relay, 'channels.list', followedPage(4));
        await viWait(async () => controller.state.channels?.supported === true);
        expect(controller.state.channels).toMatchObject({ hostId, followedRevision: 4, connection: 1, invalidation: null });
        controller.actions.openThreads!({ channelId, rootId });
        expect(controller.state.view).toEqual({ kind: 'threads', open: { channelId, rootId } });

        const read = controller.actions.channels!.followedThreads({ limit: 20 });
        const request = await answer(relay, 'channels.list', followedPage(4), 1);
        expect(request.params).toEqual({ view: 'followed_threads', limit: 20 });
        expect((await read).items[0]!.root.excerpt).toBe('Check the build');
        // A malformed page is refused.
        const bad = controller.actions.channels!.followedThreads();
        await answer(relay, 'channels.list', { ...followedPage(4), unread_thread_count: -1 }, 2);
        await expect(bad).rejects.toThrow('Unexpected channels.list result');

        await relay.emit({ type: 'threads.followed.changed', version: 1, revision: 6 });
        expect(controller.state.channels?.followedRevision).toBe(6);
        await relay.emit({ type: 'threads.followed.changed', version: 1, revision: 5 });
        expect(controller.state.channels?.followedRevision).toBe(6);
        const stamp = { channel_id: channelId, epoch: generateCanonicalId(), revision: 3 };
        await relay.emit({ type: 'channels.changed', ...stamp });
        expect(controller.state.channels?.invalidation).toEqual(stamp);
        // Nothing here acknowledges a read.
        expect(relay.sent.filter(message => String(message.method ?? '').startsWith('channels.')).map(message => message.method))
          .toEqual(['channels.list', 'channels.list', 'channels.list']);
      } finally { controller.close(); }
    });

    it('turns the reads off on a reconnect until the new connection answers the probe again', async () => {
      const { controller, relays } = await connected(channelCaps, false, true, { reconnectBaseMs: 5 });
      try {
        await answer(relays[0]!, 'channels.list', followedPage(4));
        await viWait(async () => controller.state.channels?.supported === true);
        relays[0]!.close('socket_closed');
        await viWait(async () => relays.length === 2 && relays[1]!.isOpen);
        expect(controller.state.channels?.supported).toBe(false);
        await expect(controller.actions.channels!.followedThreads()).rejects.toThrow('Channel reads are unavailable');
        await answer(relays[1]!, 'channels.list', followedPage(7, 0));
        await viWait(async () => controller.state.channels?.supported === true);
        // The connection counter moved: every channel read runs again.
        expect(controller.state.channels).toMatchObject({ connection: 2, followedRevision: 7 });
      } finally { controller.close(); }
    });
  });
});

function applyTranscriptPageForTest(items: RemoteTranscriptItem[]) {
  return items.reduce<TranscriptItem[]>((current, item) => applyRemoteTranscriptItem(current, item, 'codex'), []);
}

class FakeRelay implements DeviceRelayLike {
  isOpen = false;
  negotiatedCapabilities: readonly string[] | null = null;
  private closed = false;
  readonly sent: Array<{
    type?: string;
    command_id?: string;
    method?: string;
    params?: unknown;
    transfer_id?: string;
  }> = [];

  constructor(
    private readonly input: DeviceRelayClientOptions,
    private readonly beforeConnect?: () => Promise<void>,
  ) {}

  async connect(): Promise<void> {
    await this.beforeConnect?.();
    if (this.closed) throw new RemoteProtocolError('HOST_OFFLINE', 'relay closed while connecting');
    this.isOpen = true;
  }

  async sendControl(message: object): Promise<void> {
    this.sent.push(message as (typeof this.sent)[number]);
  }

  async sendContent(message: object): Promise<void> {
    this.sent.push({ ...(message as object), type: `content:${String((message as { type?: string }).type)}` });
  }

  close(reason = 'device_closed'): void {
    if (this.closed) return;
    this.closed = true;
    this.isOpen = false;
    this.input.handlers.onClose?.(reason);
  }

  async emit(message: { type?: string; [key: string]: unknown }): Promise<void> {
    await this.input.handlers.onControl(message);
  }

  emitNotice(notice: { type: 'host.offline' | 'host.online'; host_id: string }): void {
    this.input.handlers.onNotice?.(notice as never);
  }
}

async function legalDownloadMetadata(
  transferId: string,
  name: string,
  bytes: Uint8Array,
  preview = false,
) {
  return {
    type: 'download.metadata' as const,
    transfer_id: transferId,
    name,
    mime: 'text/plain',
    size: bytes.byteLength,
    sha256: await sha256Hex(bytes),
    disposition: 'inline' as const,
    preview,
  };
}

function legalDownloadChunk(transferId: string, bytes: Uint8Array, sequence = 0, offset = 0) {
  return {
    type: 'attachment.chunk' as const,
    transfer_id: transferId,
    transfer_sequence: sequence,
    offset,
    bytes: bytesToBase64Url(bytes),
  };
}

async function legalDownloadComplete(transferId: string, bytes: Uint8Array) {
  return {
    type: 'download.complete' as const,
    transfer_id: transferId,
    size: bytes.byteLength,
    sha256: await sha256Hex(bytes),
  };
}

function previewResult(handle: RemoteFileHandle, transferId: string, size: number) {
  return {
    transfer_id: transferId,
    preview_max_bytes: MAX_FILE_PREVIEW_BYTES,
    file: {
      id: handle.id,
      session_id: handle.sessionId,
      name: handle.label,
      mime: 'text/plain',
      size,
      revision: '1',
      previewable: true,
      downloadable: true,
      expires_at: new Date().toISOString(),
    },
  };
}

async function resolvePreviewHandle(relay: FakeRelay, handle: RemoteFileHandle) {
  await viWait(async () => relay.sent.some(message => message.method === 'file.resolve'
    && (message.params as { reference?: string })?.reference === handle.id));
  const request = relay.sent.find(message => message.method === 'file.resolve'
    && (message.params as { reference?: string })?.reference === handle.id)!;
  await relay.emit({ type: 'command.result', command_id: request.command_id, ok: true,
    data: previewResult(handle, generateCanonicalId(), 4).file });
}

function sampleSnapshot(id: string, name: string): RemoteStateSnapshot {
  return {
    type: 'state.snapshot',
    snapshot_id: generateCanonicalId(),
    host_generation: generateCanonicalId(),
    revision: 'rev-1',
    event_sequence: 0,
    host: { id, name, online: true, version: '0.5.3' },
    workspaces: [],
    tasks: [],
    sessions: [],
    interactions: [],
    capabilities: {},
    attention: [],
    catalog_revision: 'cat-1',
  };
}

function remoteSession(id: string) {
  return {
    id,
    revision: 'session-rev-1',
    name: 'Mobile message',
    task_id: null,
    workspace_id: generateCanonicalId(),
    agent: { id: generateCanonicalId(), name: 'Codex', proxy: 'codex' },
    status: 'running' as const,
    queue: { revision: 'queue-rev-1', entries: [] },
    updated_at: new Date().toISOString(),
  };
}

async function pairedController(options: {
  botChannelV1?: boolean;
  channelsV1?: boolean;
  beforeGet?: () => Promise<void>;
  hostSelection?: import('../src/host-selection.js').HostSelectionStore;
  pairingHost?: string;
  extraHosts?: string[];
  directoryHostIds?: string[];
  autoRestore?: boolean;
  identityFetch?: typeof fetch;
  cache?: EncryptedHostCache;
  meFails?: boolean;
  del?: RemoteHttpClient['del'];
  onRequest?: (path: string) => void;
  beforeRequest?: (path: string, body?: unknown) => Promise<void> | void;
  createRelay?: (input: DeviceRelayClientOptions) => DeviceRelayLike;
  readStallMs?: number;
  readTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  accessTokenTtlMs?: number;
  rejectSecondCachedTicket?: boolean;
  /** Host E2E key presented by each successive device-login. */
  hostKeySequence?: () => Promise<{ kty: 'EC'; crv: 'P-256'; x: string; y: string } | undefined>;
  identity?: MemoryBrowserIdentityStore;
} = {}) {
  const identity = options.identity ?? new MemoryBrowserIdentityStore();
  const cache = options.cache ?? new MemoryEncryptedHostCache();
  await cache.put('__account__', { protocol: 'gian.remote.account/1', status: 'authorized', role: 'controller',
    installation_id: generateCanonicalId(), account: { id: '42', login: 'fixture-owner' },
    account_token: 'fixture-account-token', expires_at: Date.now() + 60_000 });
  await identity.createPending();
  await identity.bindPending(hostId);
  await cache.put(hostId, { type: 'state.snapshot', host: { id: hostId, name: 'Office' } });
  for (const extra of options.extraHosts ?? []) {
    await identity.createPending();
    await identity.bindPending(extra);
    await cache.put(extra, { type: 'state.snapshot', host: { id: extra, name: 'Laptop' } });
  }
  const hostKey = await exportPublicJwk((await generateP256KeyPair()).publicKey);
  let ticketRequests = 0;
  let pairClaimed = false;
  const http: RemoteHttpClient = {
    cookies: new MemoryCookieJar(),
    async request(path, body, token) {
      await options.beforeRequest?.(path, body);
      options.onRequest?.(path);
      if (path === '/api/v1/account/start') {
        const peer = (body as { peer: { role: 'controller'; installation_id: string; public_key: { kty: 'EC'; crv: 'P-256'; x: string; y: string } } }).peer;
        const loginId = generateCanonicalId();
        return {
          protocol: ACCOUNT_PROTOCOL, login_id: loginId,
          challenge: { type: 'gian.remote.account_challenge/1', challenge_id: loginId,
            nonce: 'account-nonce', server_identity_fingerprint: 'a'.repeat(64), peer,
            expires_at: Date.now() + 60_000 },
          user_code: 'CODE', verification_uri: 'https://github.com/login/device',
          expires_at: Date.now() + 60_000, interval_seconds: 5,
        };
      }
      if (path === '/api/v1/account/poll') {
        return { protocol: ACCOUNT_PROTOCOL, status: 'authorized',
          account: { provider: 'github', id: '99', login: 'new-owner' },
          account_token: 'new-account-token', installation_id: generateCanonicalId(), role: 'controller',
          expires_at: Date.now() + 60_000 };
      }
      if (path === '/api/v1/account/logout') return { protocol: ACCOUNT_PROTOCOL, ok: true };
      if (path === '/api/v1/pairings/claim' && options.pairingHost) {
        pairClaimed = true;
        return { protocol: AUTH_PROTOCOL, pairing_id: generateCanonicalId(), host_id: options.pairingHost,
          status: 'pending_confirmation', crypto_connection_id: generateCanonicalId() };
      }
      if (path === '/api/v1/sessions/logout') {
        return { protocol: AUTH_PROTOCOL, ok: true };
      }
      if (path === '/api/v1/sessions/device-challenge') {
        return {
          protocol: AUTH_PROTOCOL,
          challenge_id: generateCanonicalId(),
          challenge: 'challenge',
          expires_at: Date.now() + 60_000,
        };
      }
      if (path === '/api/v1/sessions/device-login') {
        const target = String((body as { host_id?: string } | undefined)?.host_id ?? hostId);
        return {
          protocol: AUTH_PROTOCOL,
          access_token: `token-${target}`,
          expires_at: Date.now() + (options.accessTokenTtlMs ?? 60_000),
          device_id: target === hostB ? deviceB : deviceA,
          host_id: target,
          crypto_connection_id: generateCanonicalId(),
          host_public_key: (await options.hostKeySequence?.()) ?? hostKey,
        };
      }
      if (path === '/api/v1/sessions/refresh') {
        return { protocol: AUTH_PROTOCOL, access_token: `refresh-${hostId}`, expires_at: Date.now() + 60_000 };
      }
      if (path === '/api/v1/ws-tickets') {
        ticketRequests += 1;
        if (
          options.rejectSecondCachedTicket
          && ticketRequests === 2
          && token?.startsWith('token-')
        ) {
          throw new RemoteProtocolError('AUTH_REQUIRED', 'cached token was invalidated');
        }
        return { protocol: AUTH_PROTOCOL, ticket: 'ticket', expires_at: Date.now() + 60_000 };
      }
      throw new Error(path);
    },
    async get(path) {
      if (path === '/api/v1/account/me') return { protocol: 'gian.remote.account/1', account: { id: '42', login: 'fixture-owner' } };
      await options.beforeGet?.();
      if (path === '/api/v1/me') {
        if (options.meFails) throw new RemoteProtocolError('AUTH_REQUIRED', 'refresh cookie unavailable');
        return {
          protocol: AUTH_PROTOCOL,
          hosts: (options.directoryHostIds ?? [hostId, ...(options.extraHosts ?? []), ...(pairClaimed && options.pairingHost ? [options.pairingHost] : [])]).map((id) => ({
            host_id: id,
            name: id === hostB ? 'Laptop' : 'Office',
            online: true,
          })),
        };
      }
      return { protocol: AUTH_PROTOCOL };
    },
    async del(path, body, token) {
      if (options.del) return options.del(path, body, token);
      return { protocol: AUTH_PROTOCOL, host_id: hostId, status: 'revoked' };
    },
  };
  const controller = createProductionController({
    baseUrl: 'https://remote.test',
    publicOrigin: 'https://remote.test',
    identity,
    cache,
    http,
    fetchFn: options.identityFetch ?? serverIdentityFetch,
    autoRestore: options.autoRestore ?? false,
    createRelay: options.createRelay,
    botChannelV1: options.botChannelV1,
    channelsV1: options.channelsV1,
    readStallMs: options.readStallMs,
    readTimeoutMs: options.readTimeoutMs,
    reconnectBaseMs: options.reconnectBaseMs,
    reconnectMaxMs: options.reconnectMaxMs,
    hostSelection: options.hostSelection,
  });
  return { identity, cache, controller, extraHosts: options.extraHosts };
}

async function viWait(check: () => Promise<boolean>, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out');
}
