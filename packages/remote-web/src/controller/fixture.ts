/**
 * Fixture implementation of `RemoteUiController` — the single driver for all
 * component tests and screenshots. It implements the real contract (mutation
 * state machine, revision preconditions, queue replacement on conflict,
 * per-Host state partitioning) with scripted outcomes instead of a transport.
 *
 * Nothing here fakes a production success path: the production controller
 * (relay/E2EE/cache adapter) is a separate typed integration point.
 *
 * Mutation lifecycle: an action creates a pending command; only
 * `test.resolveNext/resolveAll` settles it (a relay ACK never would). The
 * canonical effect applies at settle time — never optimistically.
 */

import type { MsgItem, TranscriptItem } from '@gian/chat-ui';
import {
  DIRECTORY_RECENT_MS,
  generateCanonicalId,
  RemoteProtocolError,
  type BotsReadResult,
  type EffectiveCapabilities,
  type RemoteBot,
  type RemoteDirectoryEntry,
  type RemoteInteraction,
  type RemoteQueueEntry,
  type RemoteSession,
  type RemoteTask,
  type RemoteTranscriptItem,
} from '@gian/remote-protocol';
import type { Locale } from '../i18n/messages.js';
import type {
  AuthState,
  ConnectionState,
  CreateSessionInput,
  DraftAttachment,
  DraftContextItem,
  DraftDocument,
  FileViewerState,
  InteractionPhase,
  MainView,
  MobilePage,
  PairingFailure,
  RemoteCatalog,
  RemoteFileHandle,
  RemoteHostEntry,
  RemoteUiActions,
  RemoteUiController,
  RemoteUiState,
} from './types.js';
import { emptyBotsState, emptyChannelsState, emptyDirectoryList, emptyDirectoryState, emptyDraft, emptyTranslationUiState, mutationsEnabled } from './types.js';
import type { BotsUiState, ChannelsUiState } from './types.js';
import { CHANNEL_READ_FEATURES, createChannelsReader, type ChannelsMethod } from './channels.js';
import { fixtureChannelsCall } from './channels-fixture.js';
import { botForSession, botKnowsSession, withPendingMessage } from './bots.js';
import { createFixtureChannelAdapter, type FixtureChannelScene } from './channel-fixture.js';
import { runFixtureBotCommand, type FixtureBotCall, type FixtureBotManage } from './fixture-bot-management.js';
import type { DirectoryUiState } from './types.js';
import type { RemoteTranslationUiState } from './types.js';
import { applyCanonicalEvent, applyRemoteTranscriptItem } from './apply-control.js';

// ---------------------------------------------------------------------------
// Scenario / scripting
// ---------------------------------------------------------------------------

export type ScriptedOutcome = 'success' | 'error' | 'unknown';

export interface FixtureScenario {
  auth?: AuthState;
  connection?: ConnectionState;
  hosts?: RemoteHostEntry[];
  currentHostId?: string | null;
  /** UI locale the (fixture) Host snapshot delivered; defaults to 'en'. */
  locale?: Locale;
  /** Per-Host partitioned state; keyed by host id. Hosts without an entry
   *  get a default empty workspace. */
  hostData?: Record<string, HostData>;
  view?: MainView;
  mobilePage?: MobilePage;
  queueNotice?: RemoteUiState['queueNotice'];
  fileViewer?: FileViewerState | null;
  unknownCommandId?: string | null;
  settings?: RemoteUiState['settings'];
  snapshotReceivedAt?: number | null;
}

export interface HostData {
  workspaces?: Array<{ id: string; name: string }>;
  tasks?: RemoteTask[];
  sessions?: RemoteSession[];
  interactions?: RemoteInteraction[];
  interactionPhases?: Record<string, InteractionPhase>;
  capabilities?: EffectiveCapabilities;
  catalogRevision?: string;
  catalog?: RemoteCatalog | null;
  catalogInvalidated?: boolean;
  logos?: RemoteUiState['logos'];
  snapshotReceivedAt?: number | null;
  transcripts?: Record<string, TranscriptItem[]>;
  transcriptsStreaming?: Record<string, boolean>;
  /** Per-session translation UI projection overrides (merged onto the empty
   *  default — a fixture only sets the fields its scenario exercises). */
  translations?: Record<string, Partial<RemoteTranslationUiState>>;
  /** Every conversation the directory lists; undefined = a Host that
   *  predates wire.session_directory_v1. */
  directory?: RemoteDirectoryEntry[];
  /** Image previews by attachment url (data: URLs). */
  thumbnails?: Record<string, string>;
  /** Uploads to show in the composer, per session. */
  uploads?: RemoteUiState['uploads'];
  /** The Host's bots (wire.bots_v1); undefined = a Host without bots. */
  bots?: {
    enabled?: boolean; list: RemoteBot[]; details?: Record<string, BotsReadResult>;
    /** wire.bot_management_v1 negotiated (0.7.3 Hosts). */
    management?: boolean;
    /** wire.bot_channel_v1 negotiated with a channel adapter. */
    channel?: boolean;
    /** Which shared Release captain scene the channel adapter serves. */
    channelScene?: FixtureChannelScene;
    /** Per-bot management data the fixture Host serves. */
    manage?: Record<string, FixtureBotManage>;
  };
  /** wire.channels_v1 negotiated with ready adapters (the frozen 0.7.4
   *  conversation scene); undefined = a Host without the channel reads.
   *  `visibleGroupIds` are the group channels granted to this device
   *  (default: the scene's Build group). */
  channels?: { visibleGroupIds?: string[]; pagedHistory?: boolean };
}

export interface FixtureTestHooks {
  /** Settle the oldest pending mutation. Without an explicit outcome the
   *  scripted outcome for that command's op kind is used. */
  resolveNext(outcome?: ScriptedOutcome, errorMessage?: string): void;
  resolveAll(outcome?: ScriptedOutcome): void;
  /** Pending command ids, oldest first (assertion aid). */
  pendingCommandIds(): string[];
  /** Make the next queue mutation settle with PRECONDITION_FAILED; the queue
   *  is then replaced wholesale by the Host's canonical queue (§14). */
  failNextQueueMutation(replacement: RemoteQueueEntry[], revision: string): void;
  scriptSend(outcome: ScriptedOutcome): void;
  scriptCreate(outcome: ScriptedOutcome, errorMessage?: string): void;
  scriptRespond(outcome: ScriptedOutcome): void;
  /** Drive connection changes (relay notices / resync lifecycle). */
  setConnection(connection: ConnectionState): void;
  /** Host-side: another device resolved an interaction. */
  resolveInteractionElsewhere(interactionId: string): void;
  /** Host-side: an interaction expired. */
  expireInteraction(interactionId: string): void;
  /** Pairing outcomes while waiting. */
  pairingFail(reason: PairingFailure): void;
  pairingSucceed(): void;
  /** File viewer resolution control (openFile stays 'loading' until called
   *  when `autoResolveFile` is false). */
  resolveFile(viewer: FileViewerState): void;
  setDownload(pct: number): void;
  failDownload(message: string): void;
  /** Catalog invalidation notice from a state.patch. */
  invalidateCatalog(): void;
  refreshCatalogResult(catalog: RemoteCatalog): void;
  /** Bot management commands this controller ran, oldest first. */
  botCommands(): FixtureBotCall[];
  /** Make the next bot management command fail with this Host error. */
  failNextBotCommand(code: string, message?: string): void;
  /** The current Host's channel reads (calls made, followed revision). */
  channelReads(): ReturnType<typeof fixtureChannelsCall> | null;
  /** Host-side: the owner read a followed thread elsewhere
   *  (`threads.followed.changed` follows). */
  markFollowedRead(channelId: string, rootId: string): void;
  /** Host-side: a `channels.changed` invalidation for one channel. */
  invalidateChannel(stamp: { channel_id: string; epoch: string; revision: number }): void;
}

export interface FixtureController extends RemoteUiController {
  readonly test: FixtureTestHooks;
  /** When true (default), openFile resolves immediately to `scriptedFile`. */
  autoResolveFile: boolean;
  scriptedFile: FileViewerState;
}

// ---------------------------------------------------------------------------
// Sample data builders (shared by tests and screenshot scenarios)
// ---------------------------------------------------------------------------

let seq = 0;
function id(prefix: string): string {
  seq += 1;
  return `${prefix}-${String(seq).padStart(4, '0')}`;
}

export function sampleHosts(): RemoteHostEntry[] {
  return [
    { id: 'host-home', name: 'MacBook Pro · Home', online: true, sessionCount: 3, latencyMs: 84 },
    { id: 'host-work', name: 'iMac · Office', online: true, sessionCount: 3 },
    { id: 'host-lab', name: 'Old ThinkPad · Lab', online: false, sessionCount: 0, lastSeenAt: Date.now() - 2 * 86400_000 },
  ];
}

export function sampleQueueEntry(text: string, sessionId: string): RemoteQueueEntry {
  return {
    id: id('q'),
    session_id: sessionId,
    text,
    created_at: new Date().toISOString(),
  };
}

export function sampleSession(partial: Partial<RemoteSession> & { id: string }): RemoteSession {
  return {
    revision: 'rev-1',
    name: null,
    task_id: null,
    workspace_id: 'ws-1',
    agent: { id: 'agent-codex', name: 'Codex', proxy: 'codex' },
    model: 'gpt-5.3-codex',
    thinking: 'medium',
    service_tier: null,
    status: 'done',
    unread: false,
    queue: { revision: 'qrev-1', entries: [] },
    updated_at: new Date().toISOString(),
    ...partial,
  };
}

export function sampleTasks(): RemoteTask[] {
  return [
    { id: 'task-1', name: 'Gian 0.5.4 release', updated_at: new Date().toISOString(), session_ids: ['s-1', 's-2'] },
    { id: 'task-2', name: 'Data sync investigation', updated_at: new Date().toISOString(), session_ids: ['s-3'] },
  ];
}

export function sampleSessions(): RemoteSession[] {
  return [
    sampleSession({
      id: 's-1',
      name: 'Wire verify:quick into the pre-push hook',
      task_id: 'task-1',
      status: 'running',
      active_turn: { id: 'turn-1', turn_number: 3 },
      queue: {
        revision: 'qrev-1',
        entries: [
          sampleQueueEntry("Don't forget the --base flag in the hook", 's-1'),
          sampleQueueEntry('After it passes, update the Verification section in the README', 's-1'),
        ],
      },
    }),
    sampleSession({ id: 's-2', name: 'Remote Web protocol §12 review', task_id: 'task-1', status: 'pending' }),
    sampleSession({ id: 's-3', name: 'Model result review', task_id: 'task-2', status: 'done', unread: true }),
  ];
}

/** Directory rows for the sample Host: the Doing sessions plus finished,
 *  Task-less and older conversations the snapshot never carries. */
export function sampleDirectory(): RemoteDirectoryEntry[] {
  const now = Date.now();
  const ws1 = { id: 'ws-1', name: '~/Coding/Gian-Dev' };
  const ws2 = { id: 'ws-2', name: '~/Coding/notes' };
  const codex = { id: 'agent-codex', name: 'Codex', proxy: 'codex' };
  const claude = { id: 'agent-claude', name: 'Claude', proxy: 'claude' };
  const release = { id: 'task-1', name: 'Gian 0.5.4 release', status: 'open' as const };
  const sync = { id: 'task-2', name: 'Data sync investigation', status: 'open' as const };
  const shipped = { id: 'task-0', name: 'Gian 0.5.3 release', status: 'done' as const };
  const row = (partial: Partial<RemoteDirectoryEntry> & { id: string; name: string }): RemoteDirectoryEntry => ({
    revision: 'rev-1', workspace: ws1, task: null, agent: codex, status: 'done', unread: false,
    waiting_for_user: false, last_activity_at: now - 3_600_000, completed_at: null, ...partial,
  });
  return [
    row({ id: 's-1', name: 'Wire verify:quick into the pre-push hook', task: release, status: 'running', last_activity_at: now - 20_000 }),
    row({ id: 's-2', name: 'Remote Web protocol §12 review', task: release, status: 'pending', waiting_for_user: true, last_activity_at: now - 300_000 }),
    row({ id: 's-4', name: 'Changelog draft for 0.5.4', task: release, agent: claude, last_activity_at: now - 26 * 3_600_000 }),
    row({ id: 's-3', name: 'Model result review', task: sync, unread: true, last_activity_at: now - 2 * 3_600_000 }),
    row({ id: 's-5', name: 'Why does the cache miss on cold start?', workspace: ws2, agent: claude, last_activity_at: now - 50 * 60_000 }),
    row({ id: 's-6', name: 'Rename helper scripts', last_activity_at: now - 3 * 86_400_000 }),
    row({ id: 's-7', name: 'Notarization fix', task: shipped, last_activity_at: now - 12 * 86_400_000 }),
  ];
}

export function sampleCatalog(): RemoteCatalog {
  return {
    catalog_revision: 'cat-1',
    workspaces: [
      { id: 'ws-1', name: '~/Coding/Gian-Dev' },
      { id: 'ws-2', name: '~/Coding/notes' },
    ],
    agents: [
      {
        id: 'agent-codex', name: 'Codex', proxy: 'codex', readiness: 'ready',
        defaults: { model: 'gpt-5.3-codex', thinking: 'medium' },
        models: [
          { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', is_default: true, supported_thinking: ['medium', 'high'] },
          { id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', is_default: false, supported_thinking: ['medium', 'high'] },
        ],
      },
      {
        id: 'agent-claude', name: 'Claude', proxy: 'claude', readiness: 'ready',
        defaults: { model: 'claude-sonnet-4.6', thinking: 'high' },
        models: [
          { id: 'claude-sonnet-4.6', label: 'Claude Sonnet 4.6', is_default: true, supported_thinking: ['high'] },
        ],
      },
      { id: 'agent-kimi', name: 'Kimi', proxy: 'kimi', readiness: 'unavailable', models: [] },
    ],
    tasks: [
      { id: 'task-1', name: 'Gian 0.5.4 release' },
      { id: 'task-2', name: 'Data sync investigation' },
    ],
  };
}

export function sampleCapabilities(): EffectiveCapabilities {
  return {
    'catalog.read': { state: 'supported' },
    'state.refresh': { state: 'supported' },
    'task.read': { state: 'supported' },
    'session.read': { state: 'supported' },
    'session.create': { state: 'supported' },
    'session.update': { state: 'supported' },
    'session.send': { state: 'supported' },
    'session.stop': { state: 'supported' },
    'queue.read': { state: 'supported' },
    'queue.add': { state: 'supported' },
    'queue.update': { state: 'supported' },
    'queue.remove': { state: 'supported' },
    'queue.clear': { state: 'supported' },
    'queue.send_now': { state: 'supported' },
    'turn.steer': { state: 'supported' },
    'interaction.read': { state: 'supported' },
    'interaction.respond': { state: 'supported' },
    'attachment.upload': { state: 'supported' },
    'attachment.read': { state: 'supported' },
    'file.read': { state: 'supported' },
    'file.download': { state: 'supported' },
    'composer.context': { state: 'supported' },
    'composer.document': { state: 'supported' },
  } as EffectiveCapabilities;
}

export function sampleTranscript(): TranscriptItem[] {
  const base = Date.now() - 600_000;
  return [
    {
      kind: 'status',
      id: id('st'),
      text: 'turn started',
      ts: base,
      turn: 1,
    },
    {
      kind: 'user',
      id: id('msg'),
      text: 'Attach verify:quick to the pre-push hook',
      exec: 'codex',
      ts: base + 1_000,
      turn: 1,
    },
    {
      kind: 'assistant',
      id: id('msg'),
      text: "I'll inspect the current hook and the scripts in `package.json`, then connect the gate.",
      exec: 'codex',
      ts: base + 5_000,
      turn: 1,
    },
    {
      kind: 'tool',
      id: id('tool'),
      name: 'Bash',
      summary: 'ls .husky .git/hooks 2>/dev/null',
      status: 'running',
      ts: base + 8_000,
      turn: 1,
    } satisfies TranscriptItem,
  ];
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

const CROCKFORD = /^[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}$/i;

type QueueOp =
  | { kind: 'edit'; sessionId: string; queueId: string; text: string }
  | { kind: 'remove'; sessionId: string; queueId: string }
  | { kind: 'clear'; sessionId: string }
  | { kind: 'send-now'; sessionId: string };

type Op =
  | ({ op: 'queue' } & QueueOp)
  | { op: 'send'; sessionId: string; text: string; queued: boolean }
  | { op: 'create'; input: CreateSessionInput }
  | { op: 'respond'; interactionId: string }
  | { op: 'bot-send'; botId: string; key: string; text: string }
  | { op: 'bot-answer'; botId: string; askId: string }
  | { op: 'stop'; sessionId: string }
  | {
      op: 'session-config';
      sessionId: string;
      config: { model?: string; thinking?: string; service_tier?: 'standard' | 'fast'; approval_mode?: string };
    }
  | { op: 'other' };

export function createFixtureController(scenario: FixtureScenario = {}): FixtureController {
  const listeners = new Set<() => void>();
  let commandSeq = 0;
  const pending = new Map<string, Op>();
  let nextQueueConflict: { entries: RemoteQueueEntry[]; revision: string } | null = null;
  let sendOutcome: ScriptedOutcome = 'success';
  let createOutcome: { outcome: ScriptedOutcome; errorMessage?: string } = { outcome: 'success' };
  let respondOutcome: ScriptedOutcome = 'success';

  const hosts = scenario.hosts ?? sampleHosts();
  const currentHostId = scenario.currentHostId === undefined ? hosts[0]?.id ?? null : scenario.currentHostId;
  const hostData = new Map<string, HostData>();
  for (const host of hosts) {
    hostData.set(host.id, scenario.hostData?.[host.id] ?? defaultHostData(host.id));
  }

  function defaultHostData(hostId: string): HostData {
    if (hostId === hosts[0]?.id) {
      return {
        workspaces: sampleCatalog().workspaces,
        tasks: sampleTasks(),
        sessions: sampleSessions(),
        interactions: [],
        capabilities: sampleCapabilities(),
        catalogRevision: 'cat-1',
        catalog: sampleCatalog(),
        snapshotReceivedAt: Date.now(),
        transcripts: { 's-1': sampleTranscript() },
        transcriptsStreaming: { 's-1': true },
        directory: sampleDirectory(),
      };
    }
    return {
      workspaces: [{ id: `ws-${hostId}`, name: `~/work/${hostId}` }],
      tasks: [],
      sessions: [],
      interactions: [],
      capabilities: sampleCapabilities(),
      catalogRevision: 'cat-1',
      catalog: sampleCatalog(),
      snapshotReceivedAt: Date.now(),
      transcripts: {},
    };
  }

  function loadHost(hostId: string | null): HostData {
    const data = (hostId && hostData.get(hostId)) || {};
    // Fill sane defaults so partial scenario entries stay usable.
    return {
      capabilities: sampleCapabilities(),
      catalog: sampleCatalog(),
      catalogRevision: 'cat-1',
      snapshotReceivedAt: Date.now(),
      ...data,
      workspaces: data.workspaces ?? [],
      tasks: data.tasks ?? [],
      sessions: data.sessions ?? [],
      interactions: data.interactions ?? [],
      transcripts: data.transcripts ?? {},
    };
  }

  /** The fixture answers directory reads synchronously from HostData. */
  function directoryOf(data: HostData, hostId: string | null): DirectoryUiState {
    const rows = data.directory;
    const base = emptyDirectoryState(hostId);
    if (!rows) return base;
    const asOf = Date.now();
    return {
      ...base,
      supported: true,
      lists: {
        repos: {
          entries: rows.filter(entry => entry.status === 'running' || entry.waiting_for_user
            || (entry.last_activity_at !== null && entry.last_activity_at >= asOf - DIRECTORY_RECENT_MS)),
          status: 'complete', cursor: null,
        },
        search: emptyDirectoryList(),
      },
    };
  }

  /** The fixture answers bot reads synchronously from HostData. */
  /** Per Host: the fixture channel reads (kept across Host switches, as a Host would). */
  const channelReads = new Map<string, ReturnType<typeof fixtureChannelsCall>>();
  function channelReadsOf(hostId: string | null): ReturnType<typeof fixtureChannelsCall> | null {
    const data = hostData.get(hostId ?? '');
    if (!hostId || !data?.channels) return null;
    let reads = channelReads.get(hostId);
    if (!reads) {
      const visible = data.channels.visibleGroupIds;
      reads = fixtureChannelsCall({ ...(visible ? { visibleGroupIds: new Set(visible) } : {}), ...(data.channels.pagedHistory ? { pagedHistory: true } : {}) });
      channelReads.set(hostId, reads);
    }
    return reads;
  }

  function channelsOf(data: HostData, hostId: string | null): ChannelsUiState {
    if (!data.channels) return emptyChannelsState(hostId);
    return { ...emptyChannelsState(hostId), supported: true, followedRevision: channelReadsOf(hostId)?.followedRevision() ?? 0 };
  }

  function botsOf(data: HostData, hostId: string | null): BotsUiState {
    if (!data.bots) return emptyBotsState(hostId);
    return { ...emptyBotsState(hostId), supported: true, enabled: data.bots.enabled ?? true, status: 'ready',
      bots: data.bots.list, details: { ...(data.bots.details ?? {}) }, revision: 'fixture-0',
      ...(data.bots.management ? { management: true } : {}), ...(data.bots.channel ? { channel: true } : {}) };
  }

  const initial = loadHost(currentHostId);

  let state: RemoteUiState = {
    auth: scenario.auth ?? { kind: 'authenticated' },
    connection: scenario.connection ?? { kind: 'online' },
    hosts,
    currentHostId,
    locale: 'en',
    workspaces: initial.workspaces ?? [],
    tasks: initial.tasks ?? [],
    sessions: initial.sessions ?? [],
    interactions: initial.interactions ?? [],
    interactionPhases: initial.interactionPhases ?? {},
    interactionErrors: {},
    capabilities: initial.capabilities ?? {},
    catalogRevision: initial.catalogRevision ?? '',
    catalog: initial.catalog ?? null,
    catalogInvalidated: initial.catalogInvalidated ?? false,
    logos: initial.logos ?? {},
    snapshotReceivedAt: scenario.snapshotReceivedAt !== undefined
      ? scenario.snapshotReceivedAt
      : initial.snapshotReceivedAt ?? null,
    view: scenario.view ?? (initial.sessions?.length
      ? { kind: 'chat', sessionId: initial.sessions[0]!.id }
      : { kind: 'empty' }),
    mobilePage: scenario.mobilePage ?? 'chat',
    transcripts: transcriptsOf(initial),
    drafts: {},
    translations: translationsOf(initial),
    queueNotice: scenario.queueNotice ?? null,
    fileViewer: scenario.fileViewer ?? null,
    fileDownload: { status: 'idle' },
    mutations: {},
    unknownCommandId: scenario.unknownCommandId ?? null,
    settings: scenario.settings ?? { theme: 'light', accent: 'plum' },
    directory: directoryOf(initial, currentHostId),
    bots: botsOf(initial, currentHostId),
    channels: channelsOf(initial, currentHostId),
    uploads: initial.uploads ?? {},
    thumbnails: {},
  };

  function transcriptsOf(data: HostData): RemoteUiState['transcripts'] {
    return Object.fromEntries(
      Object.entries(data.transcripts ?? {}).map(([sid, items]) => [
        sid,
        {
          items,
          hydrated: true,
          streaming: data.transcriptsStreaming?.[sid] ?? false,
          hasOlder: false,
          loadingOlder: false,
          historyError: null,
        },
      ]),
    );
  }

  function translationsOf(data: HostData): RemoteUiState['translations'] {
    return Object.fromEntries(
      Object.entries(data.translations ?? {}).map(([sid, value]) => [
        sid,
        { ...emptyTranslationUiState(), ...value },
      ]),
    );
  }

  function update(patch: Partial<RemoteUiState>): void {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function startMutation(label: string, op: Op): string {
    commandSeq += 1;
    const commandId = `cmd-${String(commandSeq).padStart(4, '0')}`;
    pending.set(commandId, op);
    update({
      mutations: {
        ...state.mutations,
        [commandId]: { commandId, label, phase: 'pending', startedAt: Date.now() },
      },
    });
    return commandId;
  }

  function scriptedFor(op: Op): { outcome: ScriptedOutcome; errorMessage?: string } {
    if (op.op === 'send') return { outcome: sendOutcome };
    if (op.op === 'create') return createOutcome;
    if (op.op === 'respond') return { outcome: respondOutcome };
    if (op.op === 'bot-send') return { outcome: sendOutcome };
    return { outcome: 'success' };
  }

  /** Canonical settlement — only ever called from the (fixture) transport
   *  side via the test hooks, never optimistically. */
  function settle(commandId: string, outcome: ScriptedOutcome, errorMessage?: string): void {
    const record = state.mutations[commandId];
    const op = pending.get(commandId);
    if (!record || !op) return;
    pending.delete(commandId);

    // Queue conflict: PRECONDITION_FAILED replaces the queue wholesale with
    // the Host's canonical queue and flags the notice (§14).
    if (op.op === 'queue' && nextQueueConflict) {
      const conflict = nextQueueConflict;
      nextQueueConflict = null;
      const session = sessionById(op.sessionId);
      if (session) {
        replaceSession({ ...session, queue: { revision: conflict.revision, entries: conflict.entries } });
      }
      finishRecord(record, 'failed', 'PRECONDITION_FAILED', 'queue revision mismatch');
      update({ queueNotice: { kind: 'replaced-remotely' } });
      return;
    }

    finishRecord(
      record,
      outcome === 'success' ? 'succeeded' : outcome === 'unknown' ? 'unknown' : 'failed',
      outcome === 'error' ? 'COMMAND_FAILED' : outcome === 'unknown' ? 'UNKNOWN_OUTCOME' : undefined,
      errorMessage,
    );
    if (outcome === 'unknown') {
      update({ unknownCommandId: commandId });
    }
    if (outcome !== 'success') {
      if (op.op === 'respond') {
        update({ interactionPhases: { ...state.interactionPhases, [op.interactionId]: 'pending' } });
      }
      if (op.op === 'bot-send') setBotSend(op.botId, op.key, { key: op.key, text: op.text, at: Date.now(), state: 'failed', error: errorMessage });
      if (op.op === 'bot-answer') {
        const bots = state.bots ?? emptyBotsState();
        update({ bots: { ...bots, answering: { ...bots.answering, [op.askId]: { phase: 'failed', error: errorMessage } } } });
      }
      return;
    }
    applyCanonicalEffect(op);
  }

  function finishRecord(
    record: { commandId: string; label: string; startedAt: number },
    phase: 'succeeded' | 'failed' | 'unknown',
    errorCode?: string,
    errorMessage?: string,
  ): void {
    update({
      mutations: {
        ...state.mutations,
        [record.commandId]: { ...record, phase, errorCode, errorMessage },
      },
    });
  }

  function applyCanonicalEffect(op: Op): void {
    switch (op.op) {
      case 'queue': {
        const session = sessionById(op.sessionId);
        if (!session) return;
        let entries = session.queue.entries;
        if (op.kind === 'edit') {
          entries = entries.map((e) => (e.id === op.queueId ? { ...e, text: op.text } : e));
        } else if (op.kind === 'remove') {
          entries = entries.filter((e) => e.id !== op.queueId);
        } else if (op.kind === 'clear' || op.kind === 'send-now') {
          entries = [];
        }
        replaceSession({ ...session, queue: { revision: `${session.queue.revision}+1`, entries } });
        update({ queueNotice: null });
        return;
      }
      case 'send': {
        const session = sessionById(op.sessionId);
        if (!session) return;
        if (op.queued) {
          replaceSession({
            ...session,
            queue: {
              revision: `${session.queue.revision}+1`,
              entries: [...session.queue.entries, sampleQueueEntry(op.text, session.id)],
            },
          });
        } else {
          const transcript = state.transcripts[op.sessionId];
          if (transcript) {
            update({
              transcripts: {
                ...state.transcripts,
                [op.sessionId]: {
                  ...transcript,
                  items: [
                    ...transcript.items,
                    {
                      kind: 'user',
                      id: id('msg'),
                      text: op.text,
                      exec: session.agent.proxy as MsgItem['exec'],
                      ts: Date.now(),
                      turn: (session.active_turn?.turn_number ?? 0) + 1,
                    },
                  ],
                },
              },
            });
          }
          replaceSession({
            ...session,
            status: 'running',
            active_turn: { id: id('turn'), turn_number: (session.active_turn?.turn_number ?? 0) + 1 },
          });
        }
        return;
      }
      case 'create': {
        const session = sampleSession({
          id: id('s'),
          name: op.input.name ?? null,
          task_id: op.input.taskId || null,
          workspace_id: op.input.workspaceId,
          status: 'new',
        });
        // Enter chat only with the canonical Host session in hand.
        update({
          sessions: [...state.sessions, session],
          view: { kind: 'chat', sessionId: session.id },
          mobilePage: 'chat',
          transcripts: { ...state.transcripts, [session.id]: {
            items: [], hydrated: true, streaming: false, hasOlder: false, loadingOlder: false, historyError: null,
          } },
          ...(!session.task_id && state.directory
            ? { directory: { ...state.directory, pinned: [session.id, ...state.directory.pinned] } } : {}),
        });
        return;
      }
      case 'respond': {
        // The interaction stays in the snapshot with a resolved phase so the
        // transcript can render the compressed resolved line.
        update({
          interactionPhases: { ...state.interactionPhases, [op.interactionId]: 'resolved-here' },
        });
        return;
      }
      case 'stop': {
        const session = sessionById(op.sessionId);
        if (!session) return;
        const next = { ...session, status: 'done' as const };
        delete next.active_turn;
        replaceSession(next);
        return;
      }
      case 'session-config': {
        const session = sessionById(op.sessionId);
        if (!session) return;
        replaceSession({
          ...session,
          revision: `${session.revision}+1`,
          ...(op.config.model !== undefined ? { model: op.config.model } : {}),
          ...(op.config.thinking !== undefined ? { thinking: op.config.thinking } : {}),
          ...(op.config.service_tier !== undefined
            ? { service_tier: op.config.service_tier === 'fast' ? 'fast' : null }
            : {}),
          ...(op.config.approval_mode !== undefined ? { approval_mode: op.config.approval_mode } : {}),
        });
        return;
      }
      case 'bot-send': {
        // The Host has the message: Sent, on its way to the bot.
        const bots = state.bots ?? emptyBotsState();
        setBotSend(op.botId, op.key, null);
        const detail = withPendingMessage(bots.details[op.botId], { id: generateCanonicalId(), text: op.text, at: Date.now() });
        if (detail) update({ bots: { ...(state.bots ?? bots), details: { ...(state.bots ?? bots).details, [op.botId]: detail } } });
        return;
      }
      case 'bot-answer': {
        const bots = state.bots ?? emptyBotsState();
        const { [op.askId]: _done, ...answering } = bots.answering;
        const detail = bots.details[op.botId];
        update({ bots: { ...bots, answering,
          ...(detail ? { details: { ...bots.details, [op.botId]: { ...detail, asks: detail.asks.filter(ask => ask.id !== op.askId) } } } : {}) } });
        return;
      }
      case 'other':
        return;
    }
  }

  function setBotSend(botId: string, key: string, entry: BotsUiState['sending'][string][number] | null): void {
    const bots = state.bots ?? emptyBotsState();
    const others = (bots.sending[botId] ?? []).filter(item => item.key !== key);
    update({ bots: { ...bots, sending: { ...bots.sending, [botId]: entry ? [...others, entry] : others } } });
  }

  function sessionById(sessionId: string): RemoteSession | undefined {
    return state.sessions.find((s) => s.id === sessionId);
  }

  function replaceSession(session: RemoteSession): void {
    update(applyCanonicalEvent(state, {
      type: 'event', host_generation: 'fixture', event_sequence: 0,
      event: { kind: 'session.updated', session },
    }));
  }

  /** Mutations require an online connection (§7.4). The UI disables controls
   *  up-front; reaching this guard means a crafted/stale call and the action
   *  refuses without side effects. */
  function guardMutation(): boolean {
    return mutationsEnabled(state.connection);
  }

  function capability(capId: keyof EffectiveCapabilities): boolean {
    return state.capabilities[capId]?.state === 'supported';
  }

  /** The channel adapter for the current Host (refused when not negotiated). */
  function channelAdapter() {
    const data = hostData.get(state.currentHostId ?? '');
    if (!state.bots?.channel || !data?.bots?.channel) {
      const refuse = () => Promise.reject(new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'bot channel is not negotiated'));
      return { channel: refuse, thread: refuse };
    }
    return createFixtureChannelAdapter(data.bots.channelScene ?? 'release');
  }

  const botCalls: FixtureBotCall[] = [];
  const botHosts = new Map<string, { list: RemoteBot[]; manage: Record<string, FixtureBotManage> }>();
  let botFailure: { code: string; message?: string } | null = null;
  let botRevision = 0;
  /** The fixture Host's bots changed: list them again (bots.changed). */
  function syncBotsFromHost(list: RemoteBot[]): void {
    const bots = state.bots ?? emptyBotsState();
    botRevision += 1;
    const details = Object.fromEntries(Object.entries(bots.details)
      .filter(([id]) => list.some(bot => bot.id === id))
      .map(([id, detail]) => [id, { ...detail, bot: list.find(bot => bot.id === id)! }]));
    update({ bots: { ...bots, bots: list, details, revision: `fixture-${botRevision}` } });
  }

  const actions: RemoteUiActions = {
    restoreBrowserSession() {},

    openBots() {
      if (!state.bots?.management) return;
      update({ view: { kind: 'bots' }, mobilePage: 'bots', fileViewer: null });
    },
    openBot(botId, tab = 'activity', from) {
      if (!state.bots?.management) return;
      update({ view: { kind: 'bot', botId, tab, ...(from ? { from } : {}) }, mobilePage: 'bot', fileViewer: null });
    },
    openNewBot() {
      if (!state.bots?.management) return;
      update({ view: { kind: 'bot-new' }, mobilePage: 'bot-new', fileViewer: null });
    },
    // The current Host's reads; refused when it does not serve them.
    channels: createChannelsReader((method: ChannelsMethod, params: unknown) => {
      const reads = state.channels?.supported ? channelReadsOf(state.currentHostId) : null;
      if (!reads) return Promise.reject(new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'Channel read adapter is unavailable'));
      return reads.call(method, params);
    }, { capabilities: CHANNEL_READ_FEATURES, ready: true })!,
    openThreads(open) {
      if (!state.channels?.supported) return;
      update({ view: { kind: 'threads', ...(open ? { open } : {}) }, mobilePage: 'threads', fileViewer: null });
    },
    openChannel(channelId, rootId) {
      if (!state.channels?.supported) return;
      update({ view: { kind: 'channel', channelId, ...(rootId ? { rootId } : {}) }, mobilePage: 'channel', fileViewer: null });
    },
    botChannel(botId, query) {
      return channelAdapter().channel(botId, query);
    },
    botThread(botId, rootId, query) {
      return channelAdapter().thread(botId, rootId, query);
    },
    readBotDetail() {
      // The fixture's details are already in state (bots.read answered).
    },
    async botCommand(method, params, options = {}) {
      botCalls.push({ method, params, ...(options.commandId ? { commandId: options.commandId } : {}) });
      await Promise.resolve();
      if (!state.bots?.management) throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'bot management is not negotiated');
      if (botFailure) {
        const failure = botFailure;
        botFailure = null;
        throw new RemoteProtocolError(failure.code as never, failure.message ?? failure.code);
      }
      const hostId = state.currentHostId ?? '';
      const data = hostData.get(hostId);
      if (!data?.bots) throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'no bots');
      // This controller's own copy: scenarios are shared between tests.
      let botsData = botHosts.get(hostId);
      if (!botsData) {
        botsData = structuredClone({ list: state.bots?.bots ?? data.bots.list, manage: data.bots.manage ?? {} });
        botHosts.set(hostId, botsData);
      }
      const host = botsData;
      const result = runFixtureBotCommand({
        list: () => host.list,
        setList: (next) => { host.list = next; },
        manage: host.manage,
        newId: prefix => `${prefix}-${generateCanonicalId().slice(0, 8)}`,
      }, method, params);
      if (!['bots.settings', 'bots.work', 'bots.memory.list', 'bots.memory.read', 'bots.connectors.list'].includes(method)) {
        syncBotsFromHost(host.list);
      }
      return result;
    },
    startPairing() {
      update({ addingHost: true, auth: { kind: 'pairing', pairing: { kind: 'enter-code', attemptsLeft: 5 } } });
    },

    selectHost(hostId) {
      if (hostId === state.currentHostId || !hostData.has(hostId)) return;
      const data = loadHost(hostId);
      // Per-Host partitioning: pending mutations, drafts, caches and the
      // queue notice never cross a Host switch (§5.9).
      pending.clear();
      const host = hosts.find((h) => h.id === hostId);
      state = {
        ...state,
        currentHostId: hostId,
        workspaces: data.workspaces ?? [],
        tasks: data.tasks ?? [],
        sessions: data.sessions ?? [],
        interactions: data.interactions ?? [],
        interactionPhases: data.interactionPhases ?? {},
        capabilities: data.capabilities ?? {},
        catalogRevision: data.catalogRevision ?? '',
        catalog: data.catalog ?? null,
        catalogInvalidated: data.catalogInvalidated ?? false,
        logos: data.logos ?? {},
        snapshotReceivedAt: data.snapshotReceivedAt ?? null,
        transcripts: transcriptsOf(data),
        drafts: {},
        translations: translationsOf(data),
        directory: directoryOf(data, hostId),
        bots: botsOf(data, hostId),
        channels: channelsOf(data, hostId),
        queueNotice: null,
        fileViewer: null,
        fileDownload: { status: 'idle' },
        mutations: {},
        unknownCommandId: null,
        view: data.sessions?.length ? { kind: 'chat', sessionId: data.sessions[0]!.id } : { kind: 'empty' },
        mobilePage: 'chat',
        connection: host?.online
          ? { kind: 'online' }
          : { kind: 'host_offline', lastSeenAt: host?.lastSeenAt ?? Date.now() },
      };
      emit();
    },

    selectSession(sessionId) {
      if (!sessionById(sessionId)) {
        const entry = (hostData.get(state.currentHostId ?? '')?.directory ?? []).find(row => row.id === sessionId);
        if (!entry || !state.directory) {
          if (!botKnowsSession(state, sessionId)) return;
          const bot = botForSession(state, sessionId);
          update({ sessions: [...state.sessions, sampleSession({ id: sessionId, name: bot?.name ?? 'Worker',
            ...(bot?.agent ? { agent: bot.agent } : {}) })],
            transcripts: { ...state.transcripts, [sessionId]: state.transcripts[sessionId] ?? {
              items: [], hydrated: true, streaming: false, hasOlder: false, loadingOlder: false, historyError: null,
            } } });
          update({ view: { kind: 'chat', sessionId }, mobilePage: 'chat', fileViewer: null });
          return;
        }
        // A directory chat outside the snapshot: pinned like production.
        update({
          sessions: [...state.sessions, sampleSession({
            id: entry.id, name: entry.name, task_id: entry.task?.id ?? null, workspace_id: entry.workspace.id,
            agent: entry.agent, status: entry.status, unread: entry.unread, revision: entry.revision,
          })],
          directory: { ...state.directory, pinned: [entry.id, ...state.directory.pinned] },
          transcripts: { ...state.transcripts, [entry.id]: state.transcripts[entry.id] ?? {
            items: [], hydrated: true, streaming: false, hasOlder: false, loadingOlder: false, historyError: null,
          } },
        });
      }
      update({ view: { kind: 'chat', sessionId }, mobilePage: 'chat', fileViewer: null });
    },

    openNewChat(presetTaskId) {
      update({ view: { kind: 'new-chat', presetTaskId }, mobilePage: 'new-chat' });
    },

    openSettings() {
      update({ view: { kind: 'settings' }, mobilePage: 'settings' });
    },

    openMobilePage(page) {
      update({ mobilePage: page });
    },

    backToChat() {
      const view: MainView = state.view.kind === 'chat'
        ? state.view
        : state.sessions.length
          ? { kind: 'chat', sessionId: state.sessions[0]!.id }
          : { kind: 'empty' };
      update({ view, mobilePage: 'chat', fileViewer: null });
    },

    refreshCatalog() {
      if (!guardMutation() || !capability('catalog.read')) return;
      update({ catalogInvalidated: false });
    },

    setDirectoryQuery(query) {
      if (!state.directory) return;
      const needle = query.trim().toLowerCase();
      const rows = hostData.get(state.currentHostId ?? '')?.directory ?? [];
      const entries = needle ? rows.filter(entry => [entry.name ?? '', entry.workspace.name, entry.task?.name ?? '']
        .join('\n').toLowerCase().includes(needle)) : [];
      update({ directory: { ...state.directory, query, lists: { ...state.directory.lists,
        search: needle ? { entries, status: 'complete', cursor: null, query: query.trim() } : emptyDirectoryList() } } });
    },
    loadMoreDirectory() {},
    refreshDirectory() {},

    createSession(input) {
      if (!guardMutation() || !capability('session.create')) return;
      if (!input.workspaceId || !input.agentId) return;
      if (state.catalogInvalidated) return;
      if (input.taskId ? !state.catalog?.tasks.some((task) => task.id === input.taskId) : !state.directory?.supported) return;
      const agent = state.catalog?.agents.find((a) => a.id === input.agentId);
      if (!agent || agent.readiness !== 'ready') return;
      startMutation('session.create', { op: 'create', input });
    },

    setDraftText(sessionId, text) {
      const draft = state.drafts[sessionId] ?? emptyDraft();
      update({ drafts: { ...state.drafts, [sessionId]: { ...draft, text } } });
    },
    addDraftAttachment(sessionId, attachment: DraftAttachment) {
      const draft = state.drafts[sessionId] ?? emptyDraft();
      update({ drafts: { ...state.drafts, [sessionId]: { ...draft, attachments: [...draft.attachments, attachment] } } });
    },
    uploadDraftAttachment(sessionId, file) {
      actions.addDraftAttachment(sessionId, {
        id: generateCanonicalId(),
        name: file.name,
        mime: file.mime,
        size: file.size,
      });
    },
    addDraftContextItem(sessionId, item: DraftContextItem) {
      const draft = state.drafts[sessionId] ?? emptyDraft();
      update({ drafts: { ...state.drafts, [sessionId]: { ...draft, contextItems: [...draft.contextItems, item] } } });
    },
    setDraftDocument(sessionId, doc: DraftDocument | null) {
      const draft = state.drafts[sessionId] ?? emptyDraft();
      update({ drafts: { ...state.drafts, [sessionId]: { ...draft, document: doc } } });
    },
    removeDraftAttachment(sessionId, attachmentId) {
      const draft = state.drafts[sessionId] ?? emptyDraft();
      update({ drafts: { ...state.drafts, [sessionId]: { ...draft, attachments: draft.attachments.filter((a) => a.id !== attachmentId) } } });
    },
    removeDraftContextItem(sessionId, itemId) {
      const draft = state.drafts[sessionId] ?? emptyDraft();
      update({ drafts: { ...state.drafts, [sessionId]: { ...draft, contextItems: draft.contextItems.filter((c) => c.id !== itemId) } } });
    },
    dismissUpload(sessionId, uploadId) {
      const uploads = { ...(state.uploads ?? {}) };
      uploads[sessionId] = (uploads[sessionId] ?? []).filter(upload => upload.id !== uploadId);
      update({ uploads });
    },
    requestThumbnail(sessionId, attachment) {
      const key = `${sessionId}:${attachment.url}`;
      if (state.thumbnails?.[key]) return;
      const dataUrl = hostData.get(state.currentHostId ?? '')?.thumbnails?.[attachment.url];
      update({ thumbnails: { ...(state.thumbnails ?? {}), [key]: dataUrl ? { status: 'ready', dataUrl } : { status: 'skipped' } } });
    },

    sendDraft(sessionId) {
      if (!guardMutation() || !capability('session.send')) return;
      const session = sessionById(sessionId);
      const draft = state.drafts[sessionId] ?? emptyDraft();
      if (!session) return;
      if (draft.text.trim() === '' && draft.attachments.length === 0 && draft.contextItems.length === 0 && !draft.document) return;
      const bot = botForSession(state, sessionId);
      if (bot) {
        // IM: the composer clears and the message shows as Sending until the
        // Host has it, whatever the bot is doing.
        const key = generateCanonicalId();
        setBotSend(bot.id, key, { key, text: draft.text, at: Date.now(), state: 'sending', draft });
        update({ drafts: { ...state.drafts, [sessionId]: emptyDraft() } });
        startMutation('session.send', { op: 'bot-send', botId: bot.id, key, text: draft.text });
        return;
      }
      const queued = Boolean(session.active_turn);
      startMutation('session.send', { op: 'send', sessionId, text: draft.text, queued });
      // The draft clears once the command is accepted for transport; the
      // canonical result settles the mutation later.
      update({ drafts: { ...state.drafts, [sessionId]: emptyDraft() } });
    },

    stopSession(sessionId) {
      if (!guardMutation() || !capability('session.stop')) return;
      const session = sessionById(sessionId);
      if (!session?.active_turn) return;
      startMutation('session.stop', { op: 'stop', sessionId });
    },

    updateSessionConfig(sessionId, config) {
      if (!guardMutation() || !capability('session.update')) return;
      // Match production: keep the visible Session unchanged until the
      // canonical command result arrives from the Host.
      if (!sessionById(sessionId)) return;
      startMutation('session.update', { op: 'session-config', sessionId, config });
    },

    retryTranscript() {},

    answerBotAsk(botId, askId, answer) {
      if (!guardMutation() || !answer.trim()) return;
      const bots = state.bots ?? emptyBotsState();
      if (bots.answering[askId]?.phase === 'pending') return;
      update({ bots: { ...bots, answering: { ...bots.answering, [askId]: { phase: 'pending' } } } });
      startMutation('bots.answer', { op: 'bot-answer', botId, askId });
    },

    retryBotSend(botId, text, key) {
      if (!guardMutation()) return;
      setBotSend(botId, key, { key, text, at: Date.now(), state: 'sending' });
      startMutation('session.send', { op: 'bot-send', botId, key, text });
    },

    loadOlderTranscript() {},

    setAutoTranslation(sessionId, enabled) {
      const ui = state.translations[sessionId] ?? emptyTranslationUiState();
      if (!ui.supported || !guardMutation()) return;
      if (enabled && !ui.configured) {
        update({ translations: { ...state.translations, [sessionId]: { ...ui, error: 'translation.configureFirst' } } });
        return;
      }
      update({
        translations: {
          ...state.translations,
          [sessionId]: { ...ui, enabled, error: '', revision: ui.revision + 1 },
        },
      });
    },

    toggleReadTranslation(sessionId, sourceId) {
      const ui = state.translations[sessionId] ?? emptyTranslationUiState();
      if (!ui.supported) return;
      const expanded = !(ui.expandOverrides[sourceId] ?? ui.enabled);
      update({
        translations: {
          ...state.translations,
          [sessionId]: { ...ui, expandOverrides: { ...ui.expandOverrides, [sourceId]: expanded } },
        },
      });
    },

    retryReadTranslation() {},

    retryTranslationText() {},

    retryTranslationSend() {},

    sendOriginalTranslation() {},

    reclaimTranslationSend(sessionId) {
      const ui = state.translations[sessionId];
      const gate = ui?.send;
      if (!gate || gate.phase === 'dispatching' || gate.phase === 'unknown') return;
      const echoId = `translation-echo:${gate.submissionId}`;
      const transcript = state.transcripts[sessionId];
      update({
        drafts: { ...state.drafts, [sessionId]: gate.draft },
        translations: { ...state.translations, [sessionId]: { ...ui, send: null } },
        ...(transcript
          ? { transcripts: { ...state.transcripts, [sessionId]: { ...transcript, items: transcript.items.filter(item => item.id !== echoId) } } }
          : {}),
      });
    },

    editQueueEntry(sessionId, queueId, text) {
      if (!guardMutation() || !capability('queue.update')) return;
      if (!sessionById(sessionId)?.queue.entries.some((e) => e.id === queueId)) return;
      startMutation('queue.update', { op: 'queue', kind: 'edit', sessionId, queueId, text });
    },

    removeQueueEntry(sessionId, queueId) {
      if (!guardMutation() || !capability('queue.remove')) return;
      startMutation('queue.remove', { op: 'queue', kind: 'remove', sessionId, queueId });
    },

    clearQueue(sessionId) {
      if (!guardMutation() || !capability('queue.clear')) return;
      startMutation('queue.clear', { op: 'queue', kind: 'clear', sessionId });
    },

    sendQueueNow(sessionId) {
      if (!guardMutation() || !capability('queue.send_now')) return;
      startMutation('queue.send_now', { op: 'queue', kind: 'send-now', sessionId });
    },

    respondToInteraction(interactionId, actionId, values) {
      if (!guardMutation() || !capability('interaction.respond')) return;
      const interaction = state.interactions.find((i) => i.id === interactionId);
      if (!interaction) return;
      // Crafted-callback guard: the action id must be one the Host offered,
      // and a non-pending card never responds twice.
      if (!interaction.presentation.actions.some((a) => a.id === actionId)) return;
      const phase = state.interactionPhases[interactionId] ?? 'pending';
      if (phase !== 'pending') return;
      void values;
      startMutation('interaction.respond', { op: 'respond', interactionId });
      update({ interactionPhases: { ...state.interactionPhases, [interactionId]: 'responding' } });
    },

    openFile(handle: RemoteFileHandle) {
      if (!capability('file.read')) return;
      update({
        fileViewer: { status: 'loading', handle },
        mobilePage: state.mobilePage === 'chat' || state.mobilePage === 'file' ? 'file' : state.mobilePage,
        fileDownload: { status: 'idle' },
      });
      if (controller.autoResolveFile) {
        update({ fileViewer: { ...controller.scriptedFile, handle } as FileViewerState });
      }
    },

    closeFile() {
      update({
        fileViewer: null,
        fileDownload: { status: 'idle' },
        mobilePage: state.mobilePage === 'file' ? 'chat' : state.mobilePage,
      });
    },

    reloadFile() {
      const viewer = state.fileViewer;
      if (!viewer) return;
      update({ fileViewer: { status: 'loading', handle: viewer.handle } });
      if (controller.autoResolveFile) {
        update({ fileViewer: { ...controller.scriptedFile, handle: viewer.handle } as FileViewerState });
      }
    },

    downloadFile() {
      if (!state.fileViewer || !capability('file.download')) return;
      update({ fileDownload: { status: 'downloading', pct: 0 } });
    },

    refreshState() {
      if (!capability('state.refresh')) return;
      // Fixture: a refresh settles unknown outcomes against the canonical
      // state; it never retries the command.
      update({
        unknownCommandId: null,
        ...(state.connection.kind === 'taken_over' ? { connection: { kind: 'online' as const } } : {}),
      });
    },

    trustServerIdentity() {
      if (state.connection.kind === 'server_changed') update({ connection: { kind: 'online' } });
    },

    dismissUnknown(commandId) {
      update({ unknownCommandId: state.unknownCommandId === commandId ? null : state.unknownCommandId });
    },

    setTheme(theme) {
      update({ settings: { ...state.settings, theme } });
    },
    setAccent(accent) {
      update({ settings: { ...state.settings, accent } });
    },

    disconnectHost(hostId) {
      const remaining = state.hosts.filter((h) => h.id !== hostId);
      hostData.delete(hostId);
      if (state.currentHostId === hostId) {
        const next = remaining.find((h) => h.online) ?? remaining[0];
        update({ hosts: remaining });
        if (next) actions.selectHost(next.id);
        else update({
          currentHostId: null,
          auth: { kind: 'pairing', pairing: { kind: 'enter-code', attemptsLeft: 5 } },
        });
      } else {
        update({ hosts: remaining });
      }
    },

    logoutBrowser() {
      // Like production: this browser's pairings are revoked and its keys,
      // caches and on-screen conversations are gone; using Remote again
      // means pairing again.
      pending.clear();
      update({
        auth: { kind: 'pairing', pairing: { kind: 'enter-code', attemptsLeft: 5 } },
        connection: { kind: 'browser_offline' },
        hosts: [], currentHostId: null, tasks: [], sessions: [], interactions: [], workspaces: [],
        transcripts: {}, drafts: {}, translations: {}, uploads: {}, thumbnails: {},
        view: { kind: 'empty' }, mutations: {}, unknownCommandId: null, fileViewer: null,
        directory: emptyDirectoryState(), channels: emptyChannelsState(),
      });
    },

    submitPairingCode(code) {
      if (state.auth.kind !== 'pairing') return;
      const pairing = state.auth.pairing;
      if (pairing.kind !== 'enter-code') return;
      if (!CROCKFORD.test(code.trim())) {
        const attemptsLeft = pairing.attemptsLeft - 1;
        update({
          auth: {
            kind: 'pairing',
            pairing: attemptsLeft <= 0
              ? { kind: 'failed', reason: 'attempt-limit' }
              : { kind: 'failed', reason: 'invalid' },
          },
        });
        return;
      }
      update({
        auth: {
          kind: 'pairing',
          pairing: { kind: 'waiting', deviceName: 'This browser', expiresAt: Date.now() + 300_000 },
        },
      });
    },

    setPairingDeviceName(name) {
      if (state.auth.kind === 'pairing' && state.auth.pairing.kind === 'qr-confirm') {
        update({ auth: { kind: 'pairing', pairing: { ...state.auth.pairing, deviceName: name } } });
      }
    },

    confirmQrPairing() {
      if (state.auth.kind === 'pairing' && state.auth.pairing.kind === 'qr-confirm') {
        const { deviceName } = state.auth.pairing;
        update({
          auth: { kind: 'pairing', pairing: { kind: 'waiting', deviceName, expiresAt: Date.now() + 300_000 } },
        });
      }
    },

    cancelPairing() {
      if (state.addingHost) {
        update({ addingHost: false, auth: { kind: 'authenticated' } });
        return;
      }
      if (state.auth.kind === 'pairing') {
        update({ auth: { kind: 'pairing', pairing: { kind: 'failed', reason: 'cancelled' } } });
      }
    },

    restartPairing() {
      update({ auth: { kind: 'pairing', pairing: { kind: 'enter-code', attemptsLeft: 5 } } });
    },

    challengeLogin(hostId) {
      if (state.auth.kind !== 'challenge-login') return;
      update({ auth: { kind: 'authenticated' } });
      if (hostId !== state.currentHostId) actions.selectHost(hostId);
    },
  };

  const controller: FixtureController = {
    autoResolveFile: true,
    scriptedFile: {
      status: 'ready',
      handle: { id: 'file-1', sessionId: 's-1', label: 'pre-push', dirLabel: '.husky/' },
      text: '#!/bin/sh\n# GianDev: run the quick regression gate before push\nset -e\n\npnpm verify:quick -- --base origin/main\n',
      sizeLabel: '128 B',
    },
    test: {
      resolveNext(outcome, errorMessage) {
        const [commandId, op] = pending.entries().next().value ?? [];
        if (!commandId || !op) throw new Error('no pending mutation to resolve');
        const scripted = scriptedFor(op);
        settle(commandId, outcome ?? scripted.outcome, errorMessage ?? scripted.errorMessage);
        if (op.op === 'send') sendOutcome = 'success';
        if (op.op === 'create') createOutcome = { outcome: 'success' };
        if (op.op === 'respond') respondOutcome = 'success';
      },
      resolveAll(outcome) {
        while (pending.size > 0) {
          const [commandId, op] = pending.entries().next().value as [string, Op];
          const scripted = scriptedFor(op);
          settle(commandId, outcome ?? scripted.outcome, scripted.errorMessage);
        }
      },
      pendingCommandIds() {
        return [...pending.keys()];
      },
      failNextQueueMutation(entries, revision) {
        nextQueueConflict = { entries, revision };
      },
      scriptSend(outcome) {
        sendOutcome = outcome;
      },
      scriptCreate(outcome, errorMessage) {
        createOutcome = { outcome, errorMessage };
      },
      scriptRespond(outcome) {
        respondOutcome = outcome;
      },
      setConnection(connection) {
        // Back online: every channel read is redone (a reconnect).
        const back = connection.kind === 'online' && state.connection.kind !== 'online' && state.channels;
        update({ connection, ...(back ? { channels: { ...state.channels!, connection: state.channels!.connection + 1 } } : {}) });
      },
      resolveInteractionElsewhere(interactionId) {
        update({
          interactionPhases: { ...state.interactionPhases, [interactionId]: 'resolved-elsewhere' },
        });
      },
      expireInteraction(interactionId) {
        update({
          interactionPhases: { ...state.interactionPhases, [interactionId]: 'expired' },
        });
      },
      pairingFail(reason) {
        if (state.auth.kind !== 'pairing') return;
        update({ auth: { kind: 'pairing', pairing: { kind: 'failed', reason } } });
      },
      pairingSucceed() {
        update({ auth: { kind: 'authenticated' } });
      },
      resolveFile(viewer) {
        update({ fileViewer: viewer });
      },
      setDownload(pct) {
        update({ fileDownload: { status: 'downloading', pct } });
      },
      failDownload(message) {
        update({ fileDownload: { status: 'error', message } });
      },
      invalidateCatalog() {
        update({ catalogInvalidated: true });
      },
      refreshCatalogResult(catalog) {
        update({ catalog, catalogRevision: catalog.catalog_revision, catalogInvalidated: false });
      },
      botCommands() {
        return [...botCalls];
      },
      failNextBotCommand(code, message) {
        botFailure = { code, ...(message ? { message } : {}) };
      },
      channelReads() {
        return channelReadsOf(state.currentHostId);
      },
      markFollowedRead(channelId, rootId) {
        const reads = channelReadsOf(state.currentHostId);
        if (!reads || !state.channels) return;
        update({ channels: { ...state.channels, followedRevision: reads.markRead(channelId, rootId) } });
      },
      invalidateChannel(stamp) {
        if (!state.channels) return;
        update({ channels: { ...state.channels, invalidation: stamp } });
      },
    },
    get state() {
      return state;
    },
    actions,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  return controller;
}

// ---------------------------------------------------------------------------
// Bots (wire.bots_v1) sample data: a Host with four bots; the Release bot's
// conversation (an IM chat) and two of its Workers.
// ---------------------------------------------------------------------------

export const SAMPLE_BOT_SESSION = 'bot-release-chat';
export const SAMPLE_WORKER_SESSION = 'worker-flaky-test';

export function sampleBots(now = Date.now()): RemoteBot[] {
  const codex = { id: 'agent-codex', name: 'Codex', proxy: 'codex' };
  const claude = { id: 'agent-claude', name: 'Claude', proxy: 'claude' };
  const bot = (partial: Partial<RemoteBot> & { id: string; name: string }): RemoteBot => ({
    icon: 'bot', color: 'plum', agent: codex, session_id: null, state: 'idle',
    counts: { working: 0, needs_you: 0, watching: 0 }, unread: false, unseen_messages: 0, active_workers: 0,
    last_activity_at: now - 3_600_000, ...partial,
  });
  return [
    bot({ id: 'bot-release', name: 'Release bot', icon: 'rocket', color: 'teal', session_id: SAMPLE_BOT_SESSION,
      state: 'needs_you', counts: { working: 2, needs_you: 1, watching: 3 }, unseen_messages: 1, active_workers: 1,
      last_activity_at: now - 30_000 }),
    bot({ id: 'bot-research', name: 'Research bot', icon: 'telescope', color: 'amber', agent: claude,
      session_id: 'bot-research-chat', state: 'working', counts: { working: 1, needs_you: 0, watching: 0 },
      last_activity_at: now - 4 * 60_000 }),
    bot({ id: 'bot-inbox', name: 'Inbox bot', icon: 'mail', color: 'blue', agent: claude, session_id: 'bot-inbox-chat',
      counts: { working: 0, needs_you: 0, watching: 2 }, last_activity_at: now - 2 * 3_600_000 }),
    bot({ id: 'bot-ops', name: 'Ops bot', icon: 'server', color: 'slate', session_id: 'bot-ops-chat', state: 'paused',
      counts: { working: 0, needs_you: 0, watching: 1 }, last_activity_at: now - 26 * 3_600_000 }),
  ];
}

/** The Release bot's state (bots.read). */
export function sampleBotDetail(now = Date.now()): BotsReadResult {
  const release = sampleBots(now)[0]!;
  return {
    version: 1,
    bot: release,
    working: true,
    last_seen_at: now - 6 * 60_000,
    pending: [{ id: 'msg-pending-1', text: 'And ping me before you tag it.', created_at: now - 30_000, state: 'sent' }],
    asks: [{
      id: 'ask-1',
      question: 'Notarization needs the Apple ID password from the Keychain. Approve the Keychain prompt on the Mac, or ship this build without notarization?',
      options: ['Approve on the Mac', 'Skip notarization'],
      task_title: 'Release 0.7.1',
      session_id: null,
      created_at: now - 2 * 60_000,
    }],
    tasks: [
      { id: 'job-release', title: 'Release 0.7.1', state: 'needs_you', step: { index: 3, total: 4, title: 'Sign and notarize' },
        workers: { active: 1, total: 2 }, updated_at: now - 2 * 60_000 },
      { id: 'job-changelog', title: 'Changelog for 0.7.1', state: 'working', step: null,
        workers: { active: 0, total: 0 }, updated_at: now - 5 * 60_000 },
    ],
    workers: [
      { session_id: 'worker-release-checks', title: 'Run release checks', status: 'active', awaiting_reply: false, updated_at: now - 3 * 60_000 },
      { session_id: SAMPLE_WORKER_SESSION, title: 'Fix flaky relay test', status: 'completed', awaiting_reply: false, updated_at: now - 12 * 60_000 },
    ],
    notes: [
      { at: now - 14 * 60_000, part: { type: 'note', id: 'note-approval', tag: 'approval',
        text: 'Allowed Fix flaky relay test: pnpm --filter @gian/host test', session_id: SAMPLE_WORKER_SESSION } },
      { at: now - 2 * 60_000, part: { type: 'note', id: 'note-ask', tag: 'needs_you',
        text: 'Asked you: Notarization needs the Apple ID password from the Keychain.' } },
    ],
  };
}

/** The Release bot's conversation as the Host pages it (bot deliveries
 *  carry `bot.parts`), mapped the way Remote Web maps every page. */
export function sampleBotTranscript(now = Date.now()): TranscriptItem[] {
  const turn = (n: number) => ({ turn_id: `turn-bot-${n}`, turn: n });
  const remote: RemoteTranscriptItem[] = [
    { id: 'bot-u-1', ...turn(1), ts: now - 20 * 60_000, kind: 'user', text: 'Can you get 0.7.1 ready to ship today?',
      bot: { bot_id: 'bot-release', parts: [{ type: 'owner', id: 'msg-1',
        text: 'Can you get 0.7.1 ready to ship today? CI was flaky on the relay test again.' }] } },
    { id: 'bot-a-1', ...turn(1), ts: now - 19 * 60_000, kind: 'assistant', delta: false,
      text: "On it. I'm starting a Worker on the flaky relay test first; the release checks follow once it is green." },
    { id: 'bot-u-2', ...turn(2), ts: now - 12 * 60_000, kind: 'user', text: 'Fix flaky relay test finished',
      bot: { bot_id: 'bot-release', parts: [
        { type: 'task', id: 'ev-task', title: 'Release 0.7.1', task_id: 'job-release' },
        { type: 'note', id: 'ev-worker', tag: 'worker', session_id: SAMPLE_WORKER_SESSION,
          text: 'Fix flaky relay test finished: all 12 relay tests pass (missing await in the reconnect path)' },
      ] } },
    { id: 'bot-a-2', ...turn(2), ts: now - 11 * 60_000, kind: 'assistant', delta: false,
      text: 'The flaky test is fixed — a missing `await` in the reconnect path. Release checks are running now in a second Worker; I will tell you when the build is signed.' },
    { id: 'bot-u-3', ...turn(3), ts: now - 6 * 60_000, kind: 'user', text: 'Great, also update the changelog.',
      bot: { bot_id: 'bot-release', parts: [{ type: 'owner', id: 'msg-3', text: 'Great — also update the changelog for 0.7.1.' }] } },
  ];
  return remote.reduce<TranscriptItem[]>((items, item) => applyRemoteTranscriptItem(items, item, 'codex'), []);
}

/** A Worker the Release bot started: its first message is the bot's task. */
export function sampleWorkerTranscript(now = Date.now()): TranscriptItem[] {
  const remote: RemoteTranscriptItem[] = [
    { id: 'w-u-1', turn_id: 'turn-w-1', turn: 1, ts: now - 18 * 60_000, kind: 'user',
      text: 'Fix the flaky relay test in packages/host/test/remote-host-relay.test.ts. It times out about one run in ten on CI; find the race, fix it, and run the host relay tests three times.',
      bot: { bot_id: 'bot-release' } },
    { id: 'w-a-1', turn_id: 'turn-w-1', turn: 1, ts: now - 13 * 60_000, kind: 'assistant', delta: false,
      text: 'Found it: `reconnect()` resolved before the socket finished closing, so the next bind raced the old one. Awaiting the close fixes it; the relay tests passed 3/3.' },
  ];
  return remote.reduce<TranscriptItem[]>((items, item) => applyRemoteTranscriptItem(items, item, 'codex'), []);
}

/** A Host whose bots are on: the Release bot's Task holds its conversation
 *  and two Workers; the directory lists them as ordinary conversations. */
export function sampleBotsHostData(now = Date.now()): HostData {
  const botTask: RemoteTask = { id: 'task-bot-release', name: 'Release bot', updated_at: new Date(now).toISOString(),
    session_ids: [SAMPLE_BOT_SESSION, SAMPLE_WORKER_SESSION, 'worker-release-checks'] };
  const botSession = sampleSession({ id: SAMPLE_BOT_SESSION, name: 'Release bot', task_id: botTask.id, status: 'running',
    active_turn: { id: 'turn-bot-3', turn_number: 3 } });
  const worker = sampleSession({ id: SAMPLE_WORKER_SESSION, name: 'Fix flaky relay test', task_id: botTask.id, status: 'done' });
  const checks = sampleSession({ id: 'worker-release-checks', name: 'Run release checks', task_id: botTask.id, status: 'running',
    active_turn: { id: 'turn-checks', turn_number: 1 } });
  const ws1 = { id: 'ws-1', name: '~/Coding/Gian-Dev' };
  const codex = { id: 'agent-codex', name: 'Codex', proxy: 'codex' };
  const task = { id: botTask.id, name: botTask.name, status: 'open' as const };
  const entry = (partial: Partial<RemoteDirectoryEntry> & { id: string; name: string }): RemoteDirectoryEntry => ({
    revision: 'rev-1', workspace: ws1, task, agent: codex, status: 'done', unread: false,
    waiting_for_user: false, last_activity_at: now - 3_600_000, completed_at: null, ...partial,
  });
  return {
    workspaces: sampleCatalog().workspaces,
    tasks: [botTask, ...sampleTasks()],
    sessions: [botSession, worker, checks, ...sampleSessions()],
    interactions: [],
    capabilities: sampleCapabilities(),
    catalogRevision: 'cat-1',
    catalog: sampleCatalog(),
    snapshotReceivedAt: now,
    transcripts: {
      [SAMPLE_BOT_SESSION]: sampleBotTranscript(now),
      [SAMPLE_WORKER_SESSION]: sampleWorkerTranscript(now),
      's-1': sampleTranscript(),
    },
    transcriptsStreaming: { [SAMPLE_BOT_SESSION]: true },
    directory: [
      entry({ id: SAMPLE_BOT_SESSION, name: 'Release bot', status: 'running', last_activity_at: now - 30_000 }),
      entry({ id: 'worker-release-checks', name: 'Run release checks', status: 'running', last_activity_at: now - 3 * 60_000 }),
      entry({ id: SAMPLE_WORKER_SESSION, name: 'Fix flaky relay test', last_activity_at: now - 12 * 60_000 }),
      ...sampleDirectory(),
    ],
    bots: { list: sampleBots(now), details: { 'bot-release': sampleBotDetail(now) } },
  };
}
