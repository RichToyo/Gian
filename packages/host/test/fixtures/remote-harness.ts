import { randomUUID } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProxyNotification, ServerToClientMessage, UserAgent, UserAgentStatus } from '@gian/shared';
import { parseProxyPluginId } from '@gian/shared';
import { generateUuidV7, type CommandRequest, type RemoteMethod } from '@gian/remote-protocol';
import { ApprovalManager } from '../../src/approval/index.js';
import type { AgentManager } from '../../src/agents/manager.js';
import type { ProxyManager } from '../../src/proxy/manager.js';
import type { CreateSessionParams, NotificationHandler, ProxyClient, StartTurnParams } from '../../src/proxy/types.js';
import { QueueManager } from '../../src/queue/index.js';
import { SessionManager, type SessionAgentResolver } from '../../src/session/manager.js';
import { openDatabase } from '../../src/storage/db.js';
import { TaskManager } from '../../src/task/manager.js';
import { GianToolAccessController } from '../../src/tool/access.js';
import { GianToolService } from '../../src/tool/service.js';
import { GianToolCredentialManager } from '../../src/tool/credentials.js';
import { GianSessionHostServiceIssuer } from '../../src/tool/session-host-services.js';
import type { WsBroadcaster } from '../../src/web/ws-broadcast.js';
import { TranslationService, type TranslateModel } from '../../src/translation/service.js';
import { loadConfig, saveConfig } from '../../src/storage/config.js';
import { DEFAULT_TRANSLATION_PREFERENCES } from '@gian/shared';
import { MemoryRemoteIdentity } from '../../src/remote/identity.js';
import { RemoteRuntime, type RemoteRuntimeDeps } from '../../src/remote/runtime.js';
import { defaultRemoteDeviceGrants } from '../../src/remote/grants.js';

export const HARNESS_AGENT: UserAgent = {
  id: 'agent-claude-review',
  name: 'Claude Review',
  pluginId: parseProxyPluginId('claude'),
  proxy: 'claude',
  cliPath: null,
  defaults: { model: 'sonnet', thinking: 'high', mode: 'ask' },
};

/** Deterministic stand-in for the proxy's branding.logo bytes. */
export const HARNESS_PROXY_LOGO = {
  bytes: new TextEncoder().encode('harness-png-bytes'),
  mediaType: 'image/png' as const,
};

export const HARNESS_TRANSLATION_PREFERENCES = {
  ...DEFAULT_TRANSLATION_PREFERENCES,
  agent_id: HARNESS_AGENT.id,
  model: 'luna',
};

/** Deterministic translation model: decodes the prompt's sources JSON and
 *  prefixes each string. Mutable so a test can swap behavior per case. */
export function createHarnessTranslationModel(calls?: string[]): TranslateModel {
  return async (_preferences, prompt) => {
    calls?.push(prompt);
    const line = prompt.trim().split('\n').at(-1) ?? '{}';
    const sources = (JSON.parse(line) as { sources?: string[] }).sources ?? [];
    return JSON.stringify({ translations: sources.map(source => `${String.fromCodePoint(0x8bd1)}:${source}`) });
  };
}

class FakeProxyClient implements ProxyClient {
  readonly executor = 'claude' as const;
  notificationHandlers: NotificationHandler[] = [];
  startTurnCalls: StartTurnParams[] = [];
  /** Tests opt into steer support explicitly; off by default so existing
   *  harness behavior (no turn.steer advertised) is unchanged. */
  steerAdvertised = false;
  /** Gian's tools over MCP, as a bot's Agent offers them (opt-in). */
  hostServices = false;
  steerCalls: Array<{ sessionId: string; input: unknown }> = [];

  isExited() { return false; }
  async initialize() {
    return {
      protocol: { name: 'gian.proxy' as const, version: '2.0' as const },
      plugin: { id: 'claude', name: 'Claude', version: 'test' },
      process: { scope: 'session' as const },
      capabilities: {
        ...(this.steerAdvertised ? { 'turn.steer': {} } : {}),
        ...(this.hostServices ? { 'integration.mcp.streamableHttp': 1 } : {}),
      },
    };
  }
  async catalog() {
    return {
      catalogRevision: 'remote-test',
      input: [{ type: 'text' as const }],
      configOptions: [
        { id: 'model', displayName: 'Model', binding: 'turn' as const, role: 'model' as const,
          control: 'select' as const, required: false, defaultValue: 'sonnet',
          choices: [{ value: 'sonnet', displayName: 'Sonnet' }] },
        { id: 'thinking', displayName: 'Thinking', binding: 'turn' as const, role: 'effort' as const,
          control: 'select' as const, required: false, defaultValue: 'high',
          choices: ['medium', 'high'].map(value => ({ value, displayName: value })) },
        { id: 'approval_mode', displayName: 'Approval', binding: 'turn' as const, role: 'approval_mode' as const,
          control: 'select' as const, required: false, defaultValue: 'ask',
          choices: ['ask', 'plan', 'auto'].map(value => ({ value, displayName: value })) },
      ],
      slashCommands: [],
    };
  }
  async createSession(params: CreateSessionParams) {
    return {
      session: {
        id: `proxy-${randomUUID()}`,
        cwd: params.cwd,
        state: 'idle' as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastError: null,
      },
      nativeSessionId: `native-${randomUUID()}`,
    };
  }
  async startTurn(params: StartTurnParams) {
    this.startTurnCalls.push(params);
    return {
      session: {
        id: params.sessionId,
        cwd: '/tmp/remote-test',
        state: 'running' as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastError: null,
      },
      turn: { id: `provider-turn-${this.startTurnCalls.length}` },
    };
  }
  async interruptTurn() {}
  async steerTurn(params: { sessionId: string; input: unknown }) {
    this.steerCalls.push({ sessionId: params.sessionId, input: params.input });
  }
  async respondInteraction() {}
  async closeSession() {}
  async shutdown() {}
  forceKill() {}
  onNotification(handler: NotificationHandler) {
    this.notificationHandlers.push(handler);
    return () => {
      this.notificationHandlers = this.notificationHandlers.filter(candidate => candidate !== handler);
    };
  }
  onExit() { return () => {}; }
  fire(notification: ProxyNotification): void {
    for (const handler of this.notificationHandlers) handler(notification);
  }
}

class FakeProxyManager {
  readonly client = new FakeProxyClient();
  async acquireInspectionHost(pluginId: string, options: { agentId?: string }) {
    assert.equal(pluginId, HARNESS_AGENT.pluginId);
    assert.equal(options.agentId, HARNESS_AGENT.id);
    return { host: this.client, release: async () => {} };
  }
  async getOrCreate(): Promise<ProxyClient> { return this.client; }
  get(): ProxyClient { return this.client; }
  async dispose() {}
  async forceDispose() {}
  async closeAll() {}
}

class CapturingBroadcaster {
  messages: ServerToClientMessage[] = [];
  private readonly listeners = new Set<(message: ServerToClientMessage) => void>();
  add() {}
  remove() {}
  send() {}
  onBroadcast(listener: (message: ServerToClientMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  broadcast(message: ServerToClientMessage): void {
    this.messages.push(message);
    for (const listener of this.listeners) listener(message);
  }
  get size() { return 0; }
}

function agentStatus(): UserAgentStatus {
  return {
    ...HARNESS_AGENT,
    proxyName: HARNESS_AGENT.name,
    ready: true,
    cli: { state: 'ready', path: '/test/cli', version: 'test', source: 'path' },
    plugin: {
      state: 'ready',
      path: '/test/proxy',
      version: 'test',
      source: 'development',
      defaults: HARNESS_AGENT.defaults,
    },
    officialInstallUrl: 'https://example.invalid',
  };
}

export function setupRemoteHarness(options?: {
  translationModel?: TranslateModel;
  gitRead?: (params: unknown) => Promise<unknown>;
  pushDelivery?: RemoteRuntimeDeps['pushDelivery'];
  /** The Agent offers Gian's tools over MCP, so a bot conversation can run. */
  botTools?: boolean;
  alternateAgent?: UserAgent;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'gian-remote-'));
  const previousDataDir = process.env['GIAN_DATA_DIR'];
  process.env['GIAN_DATA_DIR'] = dir;
  const db = openDatabase(dir);
  const workspaceId = randomUUID();
  db.prepare('INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)')
    .run(workspaceId, 'Remote test', dir);
  const tasks = new TaskManager(db);
  const taskId = tasks.createTask({ name: 'Remote active task' }).id;
  const proxy = new FakeProxyManager();
  proxy.client.hostServices = options?.botTools === true;
  const broadcaster = new CapturingBroadcaster();
  const approvals = new ApprovalManager(broadcaster as unknown as WsBroadcaster);
  const queue = new QueueManager(db);
  const resolver: SessionAgentResolver = {
    cliPathForKind: () => null,
    cliPathForSession: () => null,
    requireCliPathForSession: () => null,
    agentRuntime: id => {
      if (id === options?.alternateAgent?.id) return { agent: options.alternateAgent, cliPath: null };
      if (id !== HARNESS_AGENT.id) throw new Error(`agent not found: ${id}`);
      return { agent: HARNESS_AGENT, cliPath: null };
    },
    agentRuntimeProfile: async () => null,
  };
  const sessions = new SessionManager(
    db,
    proxy as unknown as ProxyManager,
    broadcaster as unknown as WsBroadcaster,
    approvals,
    queue,
    dir,
    null,
    undefined,
    undefined,
    resolver,
    ...(options?.botTools
      ? [new GianSessionHostServiceIssuer(new GianToolCredentialManager(db), 'http://127.0.0.1:8991/internal/mcp')]
      : []),
  );
  approvals.setRespondFn((sessionId, approvalId, decision) => (
    sessions.respondApproval(sessionId, approvalId, decision)
  ));
  approvals.setGetModeFn(sessionId => sessions.getApprovalModeForActiveTurn(sessionId));
  const agents = {
    listAgents: () => [HARNESS_AGENT],
    getAgent: (id: string) => {
      if (id !== HARNESS_AGENT.id) throw new Error(`agent not found: ${id}`);
      return HARNESS_AGENT;
    },
    agentStatus: async (id: string) => {
      if (id !== HARNESS_AGENT.id) throw new Error(`agent not found: ${id}`);
      return agentStatus();
    },
    agentRuntimePath: () => ({ proxy: HARNESS_AGENT.proxy, cliPath: null }),
  } as unknown as AgentManager;
  const tool = new GianToolService({
    db,
    tasks,
    sessions,
    approvals,
    broadcaster: broadcaster as unknown as WsBroadcaster,
    agents,
  });
  const access = new GianToolAccessController(tool, db);
  const identity = new MemoryRemoteIdentity();
  const clock = { nowMs: Date.now() };
  saveConfig(db, { translation: HARNESS_TRANSLATION_PREFERENCES });
  const translations = new TranslationService(db, options?.translationModel ?? createHarnessTranslationModel());
  sessions.setTranslationService(translations);
  const runtime = new RemoteRuntime({
    ...(options?.gitRead ? { gitRead: options.gitRead } : {}),
    ...(options?.pushDelivery ? { pushDelivery: options.pushDelivery } : {}),
    db,
    sessions,
    tasks,
    access,
    tool,
    identity,
    dataDir: dir,
    hostVersion: '0.0.0-test',
    now: () => new Date(clock.nowMs),
    listAgents: () => [HARNESS_AGENT],
    hostEvents: broadcaster,
    translation: translations,
    translationPreferences: () => loadConfig(db).translation ?? HARNESS_TRANSLATION_PREFERENCES,
    proxyLogo: async (proxy, variant) => {
      if (proxy !== HARNESS_AGENT.proxy || (variant !== 'light' && variant !== 'dark')) return null;
      const sha256 = createHash('sha256').update(HARNESS_PROXY_LOGO.bytes).digest('hex');
      return { bytes: HARNESS_PROXY_LOGO.bytes, mediaType: HARNESS_PROXY_LOGO.mediaType, sha256 };
    },
  });
  return { dir, db, workspaceId, taskId, proxy, sessions, tasks, tool, access, runtime, identity, approvals, broadcaster, translations, previousDataDir, clock };
}

export function teardownRemoteHarness(context: ReturnType<typeof setupRemoteHarness>): void {
  context.runtime.close();
  context.tool.close();
  void context.translations.shutdown();
  context.db.close();
  rmSync(context.dir, { recursive: true, force: true });
  if (context.previousDataDir === undefined) delete process.env['GIAN_DATA_DIR'];
  else process.env['GIAN_DATA_DIR'] = context.previousDataDir;
}

export function seedDevice(context: ReturnType<typeof setupRemoteHarness>, name = 'Phone') {
  const device = context.runtime.devices.create({
    publicKey: JSON.stringify({ kty: 'EC', crv: 'P-256', x: randomUUID().replaceAll('-', ''), y: randomUUID().replaceAll('-', '') }),
    name,
    platform: 'ios',
    grants: defaultRemoteDeviceGrants(),
  });
  context.runtime.devices.bindAccount(device.id, '42');
  return context.runtime.devices.get(device.id)!;
}

export function command(
  method: RemoteMethod,
  params: unknown,
  commandId = generateUuidV7(),
): CommandRequest {
  return {
    type: 'command.request',
    command_id: commandId,
    created_at: Date.now(),
    attempt_id: randomUUID(),
    method,
    params,
  };
}
