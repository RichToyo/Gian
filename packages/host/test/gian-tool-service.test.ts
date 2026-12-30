// GIAN-TOOL-001: Tool v0 mutations are idempotent, deliveries survive queue
// transitions, Turn config is snapshotted, and interactions can be answered
// without going through the WebSocket UI.

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentProxyDefaults,
  ProxyNotification,
  ServerToClientMessage,
  UserAgent,
  UserAgentStatus,
} from '@gian/shared';
import { ApprovalManager } from '../src/approval/index.js';
import type { AgentManager } from '../src/agents/manager.js';
import type { ProxyManager } from '../src/proxy/manager.js';
import type {
  CreateSessionParams,
  NotificationHandler,
  ProxyClient,
  RespondInteractionParams,
  StartTurnParams,
  SteerTurnParams,
} from '../src/proxy/types.js';
import { QueueManager } from '../src/queue/index.js';
import { SessionManager, type SessionAgentResolver } from '../src/session/manager.js';
import { openDatabase } from '../src/storage/db.js';
import { TaskManager } from '../src/task/manager.js';
import { GianToolService } from '../src/tool/service.js';
import { GianToolCredentialManager, type GianToolActor } from '../src/tool/credentials.js';
import { GianSessionHostServiceIssuer } from '../src/tool/session-host-services.js';
import { GianToolAccessController } from '../src/tool/access.js';
import { PaEngine } from '../src/pa/engine.js';
import { PaStore } from '../src/pa/store.js';
import { paDelivery } from '../src/pa/engine.js';
import { localDate, PaMemory } from '../src/pa/memory.js';
import { PaBotConversations } from '../src/pa/bot-conversation.js';
import { promisify } from 'node:util';
import { ConnectorFiles } from '../src/pa/connector-files.js';
import { createSocketIngress } from '../src/web/routes/pa-ingress.js';
import { startGianToolRpc } from '../src/tool/rpc-server.js';
import { PA_BOT_TOOL_GRANTS } from '../src/pa/session-tools.js';
import { PaConnectors } from '../src/pa/connectors.js';
import { PaActivity } from '../src/pa/activity.js';
import { projectNotification } from '../src/event/project-notification.js';
import { ScheduleService } from '../src/schedule/service.js';
import type { PaRouter } from '../src/pa/routing.js';
import type { WsBroadcaster } from '../src/web/ws-broadcast.js';

const AGENT: UserAgent = {
  id: 'agent-claude-review',
  name: 'Claude Review',
  pluginId: 'claude',
  proxy: 'claude',
  cliPath: null,
  defaults: { model: 'sonnet', thinking: 'high', mode: 'ask', options: {} },
};

class FakeProxyClient implements ProxyClient {
  readonly executor = 'claude' as const;
  notificationHandlers: NotificationHandler[] = [];
  startTurnCalls: StartTurnParams[] = [];
  interactionResponses: RespondInteractionParams[] = [];
  /** Advertise `turn.steer` (a bot then gets the owner's words mid-turn). */
  steer = false;
  steerCalls: SteerTurnParams[] = [];

  isExited() { return false; }
  async initialize() {
    return {
      protocol: { name: 'gian.proxy' as const, version: '2.0' as const },
      plugin: { id: 'claude', name: 'Claude', version: 'test' },
      process: { scope: 'session' as const },
      // Gian's tools over MCP, like every Agent a bot can run on (bots are on
      // by default, and a bot conversation needs them).
      capabilities: {
        'integration.mcp.streamableHttp': 1,
        ...(this.steer ? { 'turn.steer': 1 } : {}),
      },
    };
  }
  async steerTurn(params: SteerTurnParams) {
    this.steerCalls.push(params);
    return { ok: true as const, turnId: 'steered' };
  }
  async catalog() {
    return {
      catalogRevision: 'tool-test',
      input: [{ type: 'text' as const }],
      configOptions: [
        {
          id: 'provider', displayName: 'Provider', binding: 'turn' as const,
          control: 'select' as const, required: false, defaultValue: 'vendor-a',
          choices: [
            { value: 'vendor-a', displayName: 'Vendor A' },
            { value: 'vendor-b', displayName: 'Vendor B' },
          ],
        },
        {
          id: 'model', displayName: 'Model', binding: 'turn' as const, role: 'model',
          control: 'select' as const, required: true, defaultValue: 'sonnet',
          choices: [{ value: 'sonnet', displayName: 'Sonnet' }],
        },
        {
          id: 'effort', displayName: 'Thinking', binding: 'turn' as const, role: 'effort',
          control: 'select' as const, required: true, defaultValue: 'high',
          choices: [{ value: 'high', displayName: 'High' }],
        },
        {
          id: 'mode', displayName: 'Mode', binding: 'turn' as const, role: 'approval_mode',
          control: 'select' as const, required: true, defaultValue: 'ask',
          choices: [
            { value: 'ask', displayName: 'Ask' },
            { value: 'auto', displayName: 'Auto' },
          ],
        },
      ],
      slashCommands: [],
    };
  }
  readonly creates: CreateSessionParams[] = [];
  async createSession(params: CreateSessionParams) {
    this.creates.push(params);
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
        cwd: '/tmp/tool-test',
        state: 'running' as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastError: null,
      },
      turn: { id: `provider-turn-${this.startTurnCalls.length}` },
    };
  }
  async interruptTurn() {}
  async respondInteraction(params: RespondInteractionParams) {
    this.interactionResponses.push(params);
  }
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
  lastCatalog: Record<string, unknown> | null = null;
  async getOrCreate(): Promise<ProxyClient> { return this.client; }
  get(): ProxyClient { return this.client; }
  async dispose() {}
  async forceDispose() {}
  async closeAll() {}
  async acquireInspectionHost() {
    const manager = this;
    return {
      host: {
        initialize: () => manager.client.initialize(),
        catalog: async () => {
          manager.lastCatalog = await manager.client.catalog();
          return manager.lastCatalog;
        },
      },
      shared: false,
      release: async () => {},
    };
  }
}

class CapturingBroadcaster {
  messages: ServerToClientMessage[] = [];
  add() {}
  remove() {}
  send() {}
  broadcast(message: ServerToClientMessage): void { this.messages.push(message); }
  get size() { return 0; }
}

function agentStatus(): UserAgentStatus {
  return {
    ...AGENT,
    proxyName: 'Claude Code',
    ready: true,
    cli: { state: 'ready', path: '/test/claude', version: 'test', source: 'path' },
    plugin: {
      state: 'ready',
      path: '/test/cc-proxy',
      version: 'test',
      source: 'development',
      defaults: AGENT.defaults,
    },
    officialInstallUrl: 'https://example.invalid/claude',
  };
}

function setup(agentDefaults?: AgentProxyDefaults) {
  const agent: UserAgent = agentDefaults ? { ...AGENT, defaults: agentDefaults } : AGENT;
  const dir = mkdtempSync(join(tmpdir(), 'gian-tool-test-'));
  const db = openDatabase(dir);
  const workspaceId = randomUUID();
  db.prepare('INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)')
    .run(workspaceId, 'Tool test', '/tmp/tool-test');

  const proxy = new FakeProxyManager();
  const broadcaster = new CapturingBroadcaster();
  const approvals = new ApprovalManager(broadcaster as unknown as WsBroadcaster);
  const queue = new QueueManager(db);
  const resolver: SessionAgentResolver = {
    cliPathForKind: () => null,
    cliPathForSession: () => null,
    requireCliPathForSession: () => null,
    agentRuntime: id => {
      if (id !== agent.id) throw new Error(`agent not found: ${id}`);
      return { agent, cliPath: null };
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
    new GianSessionHostServiceIssuer(new GianToolCredentialManager(db), 'http://127.0.0.1:8991/internal/mcp'),
  );
  approvals.setRespondFn((sessionId, approvalId, decision) => (
    sessions.respondApproval(sessionId, approvalId, decision)
  ));
  approvals.setGetModeFn(sessionId => sessions.getApprovalModeForActiveTurn(sessionId));

  const agents = {
    listAgents: () => [agent, {
      ...agent,
      id: 'agent-fixture-1',
      name: 'Fixture Plugin Agent',
      pluginId: 'io.gian.fixture',
      proxy: null,
      defaults: { model: '', thinking: '', mode: '', options: {} },
    }],
    getAgent: (id: string) => {
      if (id !== agent.id) throw new Error(`agent not found: ${id}`);
      return agent;
    },
    agentStatus: async (id: string) => {
      if (id === 'agent-fixture-1') {
        return {
          ...agent,
          id: 'agent-fixture-1',
          name: 'Fixture Plugin Agent',
          pluginId: 'io.gian.fixture',
          proxy: null,
          ready: false,
          defaults: { model: '', thinking: '', mode: '', options: {} },
        };
      }
      if (id !== agent.id) throw new Error(`agent not found: ${id}`);
      return { ...agentStatus(), defaults: agent.defaults };
    },
    agentRuntimePath: () => ({ proxy: agent.proxy, cliPath: null }),
    agentCapabilities: async (pluginId: string, agentId: string) => {
      if (pluginId !== agent.pluginId || agentId !== agent.id) throw new Error(`agent not found: ${agentId}`);
      const catalog = (proxy as unknown as { lastCatalog: ProxyCatalog | null }).lastCatalog
        ?? { catalogRevision: 'test-catalog', configOptions: [] } as ProxyCatalog;
      return { catalog, capabilities: {} as Record<string, number> };
    },
  } as unknown as AgentManager;
  const tasks = new TaskManager(db);
  const tool = new GianToolService({
    db,
    tasks,
    sessions,
    approvals,
    broadcaster: broadcaster as unknown as WsBroadcaster,
    agents,
  });
  return { dir, db, workspaceId, proxy, broadcaster, approvals, sessions, tasks, tool, agent };
}

function teardown(context: ReturnType<typeof setup>): void {
  context.tool.close();
  context.db.close();
  rmSync(context.dir, { recursive: true, force: true });
}

function call(
  context: ReturnType<typeof setup>,
  method: string,
  params: Record<string, unknown>,
  idempotencyKey?: string,
) {
  return context.tool.call({
    request_id: randomUUID(),
    caller_id: 'test-caller',
    method,
    params,
    ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
  });
}

function authorizedCall(
  context: ReturnType<typeof setup>,
  actor: GianToolActor,
  method: string,
  params: Record<string, unknown>,
  idempotencyKey?: string,
) {
  return context.tool.call({
    request_id: randomUUID(),
    caller_id: actor.callerId,
    method,
    params,
    ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
  }, { actor });
}

async function createToolSession(context: ReturnType<typeof setup>) {
  const result = await call(context, 'session.create', {
    workspace_id: context.workspaceId,
    agent_id: AGENT.id,
    config: { approval_mode: 'ask' },
  }, 'create-session');
  assert.equal(result.ok, true);
  return (result.data as { session: { id: string } }).session.id;
}

async function tick(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0));
}

/** Ticks until `done()` holds (at most ~2 s), for steps that take a few
 *  turns of the event loop under a loaded test run. */
async function until(done: () => boolean, limitMs = 2000): Promise<void> {
  const end = Date.now() + limitMs;
  while (!done() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5));
}

const BOT_GRANTS: GianToolActor['grants'] = ['pa.routes', 'pa.status', 'pa.delegate', 'pa.deadline', 'pa.finish', 'pa.work', 'pa.ask',
  'session.create', 'session.send', 'session.stop', 'interaction.list', 'interaction.respond', 'schedule.create', 'schedule.preview'];

/** A bot whose one conversation is `sessionId`. */
function botFor(h: ReturnType<typeof setup>, store: PaStore, sessionId: string, name = 'PA') {
  const bot = store.createBot({ name, agentId: AGENT.id, workspaceId: h.workspaceId });
  return store.setBotConversation(bot.id, sessionId);
}

function botActor(h: ReturnType<typeof setup>, sessionId: string, grants = BOT_GRANTS): GianToolActor {
  return { kind: 'internal_session', sessionId, agentId: AGENT.id, workspaceId: h.workspaceId, taskId: null,
    role: 'standard', credentialId: 'bot', callerId: 'bot-session:' + sessionId, expiresAt: '2099-01-01T00:00:00Z', grants };
}

const sentText = (h: ReturnType<typeof setup>, index = -1) => JSON.stringify(h.proxy.client.startTurnCalls.at(index)?.input ?? []);

test('Bots: a Worker receipt wakes its bot; a follow-up is a one-shot Automation the result cancels', async () => {
  const h = setup();
  const store = new PaStore(h.db);
  const schedules = new ScheduleService({ db: h.db, broadcaster: h.broadcaster as unknown as WsBroadcaster });
  const candidate={agentId:AGENT.id,agentName:AGENT.name,model:'sonnet',effort:'high',
    config:{model:'sonnet',thinking_effort:'high'}, reasons:['fixture quota and capability']};
  const engine = new PaEngine({db:h.db,sessions:h.sessions,store,tools:h.tool,schedules,
    router:{select:async()=>candidate,candidates:async()=>[candidate]} as unknown as PaRouter});
  try {
    const main=await createToolSession(h);
    const bot=botFor(h,store,main);
    const work=store.createJob({botId:bot.id,title:'Inspect CI'}).job;
    const actor=botActor(h,main);
    const access=new GianToolAccessController(h.tool,h.db);
    const invoke=(method:typeof actor.grants[number],params:Record<string,unknown>,key=randomUUID() as string)=>
      access.call(actor,{request_id:randomUUID(),method,params,idempotency_key:key});
    assert.equal((await invoke('session.create',{workspace_id:h.workspaceId,agent_id:AGENT.id})).error?.code,'PERMISSION_DENIED');
    assert.equal((await invoke('pa.routes',{difficulty:'standard'})).ok,true);
    const params={title:'Diagnose check',spec:'Read the test failure',reason:'requires careful analysis',difficulty:'standard',job_id:work.id};
    const one=await invoke('pa.delegate',params,'delegate-1');
    assert.equal(one.ok,true,JSON.stringify(one));
    assert.deepEqual((await invoke('pa.delegate',params,'delegate-1')).data,one.data);
    assert.equal(store.listAssignments(bot.id).length,1);
    const a=store.listAssignments(bot.id)[0]!;
    assert.equal(a.jobId,work.id);
    assert.equal(store.getJob(work.id)?.status,'working');
    assert.equal(h.sessions.getSession(a.sessionId).created_by_actor_id,main);
    assert.equal(h.sessions.getSession(a.sessionId).model,'sonnet');
    assert.equal(h.sessions.getSession(a.sessionId).thinking_effort,'high');
    const worker: GianToolActor = {...actor,sessionId:a.sessionId,callerId:'worker:'+a.sessionId,grants:['pa.progress','pa.routes','schedule.create']};
    const progress=await access.call(worker,{method:'pa.progress',params:{note:'Reproduced locally'},request_id:randomUUID(),idempotency_key:'report-progress'});
    assert.equal(progress.ok,true,JSON.stringify(progress));
    const note=store.events(bot.id).find(e=>e.kind==='worker.progress')!;
    assert.equal(note.wake,false);
    assert.equal(note.jobId,work.id);
    const status=await invoke('pa.status',{});
    const statusData=status.data as {job_id:string|null;assignments:{recent_note:string}[];work_items:{job_id:string}[]};
    assert.equal(statusData.assignments[0]!.recent_note,'Reproduced locally');
    assert.equal(statusData.job_id,work.id,'the only open work item');
    assert.deepEqual(statusData.work_items.map(w=>w.job_id),[work.id]);
    assert.equal((await access.call(worker,{method:'pa.routes',params:{difficulty:'simple'},request_id:randomUUID()})).error?.code,'PERMISSION_DENIED');
    assert.equal((await access.call(worker,{method:'schedule.create',params:{},request_id:randomUUID(),idempotency_key:'w-s'})).error?.code,
      'PERMISSION_DENIED','a Worker reports to its bot instead of scheduling');
    // The bot decides its own Workers' requests, and only theirs.
    assert.equal((await invoke('interaction.respond',{session_id:main,interaction_id:'own',decision:'allow_once'})).error?.code,'PERMISSION_DENIED');
    assert.equal((await invoke('interaction.respond',{session_id:a.sessionId,interaction_id:'gone',decision:'allow_once'})).error?.code,
      'INTERACTION_ALREADY_RESOLVED','an owned Worker passes the access rule');
    assert.equal((await invoke('pa.finish',{summary:'No evidence yet'})).error?.code,'CONFLICT');
    const deadline={due_at:new Date(Date.now()+120_000).toISOString(),note:'Check result',assignment_id:a.id,job_id:work.id};
    const due=await invoke('pa.deadline',deadline,'deadline-1');
    assert.equal(due.ok,true,JSON.stringify(due));
    const automationId=(due.data as {automation_id:string}).automation_id;
    const automation=schedules.getSchedule(automationId);
    assert.equal(automation.control_session_id,main,'the follow-up is an Automation on the bot conversation');
    assert.equal(automation.trigger.kind,'once');
    assert.equal(automation.status,'active');
    assert.match(automation.prompt,/Check result/);
    assert.deepEqual(schedules.listSchedules({controlSessionId:main}).schedules.map(s=>s.id),[automationId]);
    assert.equal(store.timers(bot.id)[0]!.scheduleId,automationId);
    assert.deepEqual((await invoke('pa.deadline',deadline,'deadline-1')).data,
      due.data,'a retried deadline adopts the same Automation');
    h.proxy.client.fire({method:'turn.completed',params:{sessionId:'proxy-session',data:{status:'completed'}}});
    await tick();
    engine.start();
    await tick();
    assert.equal(store.listAssignments(bot.id)[0]!.status,'completed');
    assert.equal(store.timers(bot.id)[0]!.status,'cancelled','the result supersedes its follow-up');
    assert.equal(schedules.getSchedule(automationId).status,'archived');
    const events=store.events(bot.id);
    assert.equal(events.filter(e=>e.kind==='worker.completed').length,1);
    assert.ok(events.find(e=>e.kind==='worker.completed')!.deliveryId);
    assert.equal(h.proxy.client.startTurnCalls.length,2,'one Worker turn and one bot report turn');
    assert.match(sentText(h),/\[Gian bot\]/);
    engine.wake();
    await tick();
    assert.equal(h.proxy.client.startTurnCalls.length,2,'a replay cannot send the completion twice');
    assert.equal(store.getJob(work.id)!.status,'waiting','a Worker finishing never closes the work item');
    assert.equal((await invoke('pa.finish',{summary:'Test failure analyzed; changes not requested.'})).ok,true);
    assert.equal(store.getJob(work.id)!.status,'done');
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a second Worker failure must reach the bot before acceptance', async () => {
  const h = setup(), store = new PaStore(h.db);
  const engine = new PaEngine({db:h.db,sessions:h.sessions,store,tools:h.tool});
  try {
    const main = await createToolSession(h);
    const bot = botFor(h,store,main);
    const work = store.createJob({botId:bot.id,title:'Review both reports'}).job;
    const a=store.addAssignment({botId:bot.id,jobId:work.id,sessionId:'review',deliveryId:'r'});
    const b=store.addAssignment({botId:bot.id,jobId:work.id,sessionId:'check',deliveryId:'c'});
    const read=store.settleAssignment(a.id,'completed',{report:'review complete'});
    store.claim(read.id); store.ack(read.id);
    const next=store.settleAssignment(b.id,'failed',{report:'test did not run'});
    const access=new GianToolAccessController(h.tool,h.db);
    const actor=botActor(h,main,['pa.finish','pa.status']);
    const finish=await access.call(actor,{method:'pa.finish',params:{summary:'Reviewed',job_id:work.id},request_id:randomUUID(),idempotency_key:'finish'});
    assert.equal(finish.error?.code,'CONFLICT');
    assert.equal(store.getEvent(next.id)?.state,'pending');
    store.enqueue({botId:bot.id,source:'connector',kind:'connector.status',key:'fixture',payload:{data:{state:'red'}},wake:false});
    const status=await access.call(actor,{method:'pa.status',params:{},request_id:randomUUID()});
    assert.equal((status.data as {connector_facts:{data_excerpt:string}[]}).connector_facts[0]?.data_excerpt,'{"state":"red"}');
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: IM delivery — a busy bot without steering keeps the owner’s message and gets it with other waiting events right after the turn', async () => {
  const h=setup(), store=new PaStore(h.db);
  const engine=new PaEngine({db:h.db,sessions:h.sessions,store,tools:h.tool});
  try {
    const main=await createToolSession(h);
    const bot=botFor(h,store,main);
    const work=store.createJob({botId:bot.id,title:'Triage'}).job;
    engine.start();
    const initial=engine.sendUser(bot.id,'Inspect only','initial');
    assert.equal(paDelivery(initial),'sent','accepted at once');
    await tick(); await tick();
    assert.equal(h.proxy.client.startTurnCalls.length,1);
    assert.equal(paDelivery(store.getEvent(initial.id)!),'seen','a turn started with it');
    assert.equal(engine.activity(bot.id),'working');
    // Busy, and this Agent cannot steer: nothing goes into the session queue.
    const correction=engine.sendUser(bot.id,'Do not edit.','update');
    const report=store.enqueue({botId:bot.id,jobId:work.id,source:'worker',kind:'worker.completed',key:'w-1',payload:{report:'done'},wake:true});
    engine.wake(); await tick(); await tick();
    assert.equal(h.proxy.client.startTurnCalls.length,1);
    assert.equal(h.sessions.getQueue(main).length,0,'a bot conversation has no queue');
    assert.equal(paDelivery(store.getEvent(correction.id)!),'sent');
    assert.equal(engine.view(store.requireBot(bot.id)).unseenMessages,1);
    const access=new GianToolAccessController(h.tool,h.db);
    const finish=await access.call(botActor(h,main,['pa.finish']),{method:'pa.finish',params:{summary:'Finished too early'},request_id:randomUUID(),idempotency_key:'premature'});
    assert.equal(finish.error?.code,'CONFLICT');
    assert.match(String(finish.error?.message),/owner message/);
    h.proxy.client.fire({method:'turn.completed',params:{sessionId:'proxy-session',data:{status:'completed'}}});
    await tick();
    engine.wake(); await tick(); await tick();
    assert.equal(h.proxy.client.startTurnCalls.length,2,'one turn carries everything that waited');
    assert.match(sentText(h),/2 items arrived/);
    assert.match(sentText(h),/Do not edit\./);
    assert.match(sentText(h),/worker\.completed/);
    const after=[store.getEvent(correction.id)!,store.getEvent(report.id)!];
    assert.equal(after[0]!.deliveryId,after[1]!.deliveryId,'batched into one delivery');
    assert.deepEqual(after.map(paDelivery),['seen','seen']);
    assert.equal(store.getEvent(initial.id)?.state,'handled');
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: IM delivery — the owner’s words are steered into a running turn when the Agent supports it; other events wait', async () => {
  const h=setup(), store=new PaStore(h.db);
  h.proxy.client.steer=true;
  const engine=new PaEngine({db:h.db,sessions:h.sessions,store,tools:h.tool});
  try {
    const main=await createToolSession(h);
    const bot=botFor(h,store,main);
    engine.start();
    engine.sendUser(bot.id,'Start the release','first');
    await tick(); await tick();
    assert.equal(h.proxy.client.startTurnCalls.length,1);
    const report=store.enqueue({botId:bot.id,source:'connector',kind:'connector.ci',key:'ci-1',payload:{data:{state:'red'}},wake:true});
    const steer=engine.sendUser(bot.id,'Also check the docs','second');
    engine.wake(); await tick(); await tick(); await tick();
    assert.equal(h.proxy.client.steerCalls.length,1);
    const steered=JSON.stringify(h.proxy.client.steerCalls[0]!.input);
    assert.match(steered,/Also check the docs/);
    assert.doesNotMatch(steered,/connector\.ci/,'only the owner’s words are steered');
    assert.doesNotMatch(steered,/\[Gian bot\]/,'no repeated instructions mid-turn');
    assert.equal(paDelivery(store.getEvent(steer.id)!),'seen');
    assert.equal(store.getEvent(report.id)?.state,'pending');
    h.proxy.client.fire({method:'turn.completed',params:{sessionId:'proxy-session',data:{status:'completed'}}});
    await tick();
    engine.wake(); await tick(); await tick();
    assert.equal(h.proxy.client.startTurnCalls.length,2);
    assert.match(sentText(h),/connector\.ci/);
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: restart adopts an already accepted delivery without resending', async () => {
  const h=setup(), store=new PaStore(h.db);
  let engine=new PaEngine({db:h.db,sessions:h.sessions,store,tools:h.tool});
  try {
    const main=await createToolSession(h);
    const bot=botFor(h,store,main);
    engine.start();
    const initial=engine.sendUser(bot.id,'Inspect only','initial');
    await tick(); await tick();
    assert.equal(h.proxy.client.startTurnCalls.length,1);
    const receipt=store.getEvent(initial.id)!.deliveryId;
    assert.ok(receipt);
    // Simulate losing only the mailbox-side receipt at shutdown. The exact
    // Tool request and its original delivery still exist in Host storage.
    await engine.stop();
    h.db.prepare("UPDATE pa_events SET state='claimed',delivery_id=NULL WHERE id=?").run(initial.id);
    engine=new PaEngine({db:h.db,sessions:h.sessions,store,tools:h.tool});
    engine.start();
    await tick(); await tick();
    assert.equal(h.proxy.client.startTurnCalls.length,1);
    assert.equal(store.getEvent(initial.id)?.deliveryId,receipt);
    assert.equal(store.getEvent(initial.id)?.state,'dispatched');
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: the bot’s own permission request stays with the owner and is visible until resolved', async () => {
  const h=setup(), store=new PaStore(h.db);
  const engine=new PaEngine({db:h.db,sessions:h.sessions,store,tools:h.tool});
  try {
    const sessionId=await createToolSession(h);
    const bot=botFor(h,store,sessionId,'Assistant');
    engine.start();
    engine.sendUser(bot.id,'Inspect the folder','first');
    await tick();
    const turn=h.sessions.getActiveTurn(sessionId)!;
    void h.approvals.request({sessionId,turnId:turn.id,category:'other',risk:'medium',
      description:'Allow folder access?',payload:{approvalId:'main-pa-ask'}});
    await tick();
    engine.wake(); await tick();
    assert.equal(engine.activity(bot.id),'needs_you');
    const [ask]=engine.interactions(bot.id);
    assert.equal(ask?.sessionId,sessionId);
    assert.equal(ask?.handledBy,'owner');
    assert.equal(ask?.description,'Allow folder access?');
    const access=new GianToolAccessController(h.tool,h.db);
    const self=await access.call(botActor(h,sessionId),{method:'interaction.respond',request_id:randomUUID(),idempotency_key:'self',
      params:{session_id:sessionId,interaction_id:ask!.id,decision:'allow_once'}});
    assert.equal(self.error?.code,'PERMISSION_DENIED','a bot never approves itself');
    h.approvals.resolve(ask!.id,'decline','web',sessionId);
    assert.deepEqual(engine.interactions(bot.id),[]);
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a pre-0.7 timer crossing the Provider boundary already has a canonical delivery', async () => {
  const h=setup(), store=new PaStore(h.db);
  const engine=new PaEngine({db:h.db,sessions:h.sessions,store,tools:h.tool});
  try {
    const sessionId=await createToolSession(h);
    const bot=botFor(h,store,sessionId,'Assistant');
    const work=store.createJob({botId:bot.id,title:'Follow up'}).job;
    store.addTimer({botId:bot.id,jobId:work.id,key:'watch',note:'Read the current result',dueAt:Date.now()});
    let beforeSend: string | undefined;
    const send=h.proxy.client.startTurn.bind(h.proxy.client);
    h.proxy.client.startTurn=async p => {
      const event=store.events(bot.id)[0]!;
      beforeSend=event.state;
      assert.ok(event.deliveryId);
      store.cancelJob(work.id);
      return send(p);
    };
    engine.start(); await tick();
    assert.equal(beforeSend,'dispatched');
    assert.notEqual(store.events(bot.id)[0]!.state,'suppressed');
    assert.equal(h.proxy.client.startTurnCalls.length,1);
  } finally { await engine.stop(); teardown(h); }
});

test('GIAN-TOOL-001: every mutation replays by caller id and idempotency key', async () => {
  const context = setup();
  try {
    const first = await call(context, 'task.create', { name: 'Review Tool API' }, 'task-create');
    const replay = await call(context, 'task.create', { name: 'Review Tool API' }, 'task-create');
    assert.equal(first.ok, true);
    assert.equal(replay.ok, true);
    assert.deepEqual(replay.data, first.data);
    assert.equal(context.tasks.listTasks().length, 1);

    const conflict = await call(context, 'task.create', { name: 'Different input' }, 'task-create');
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error?.code, 'IDEMPOTENCY_CONFLICT');

    const missing = await call(context, 'task.update', {
      task_id: (first.data as { task: { id: string } }).task.id,
      pinned: true,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.error?.code, 'INVALID_ARGUMENT');

    const simultaneousFirst = call(context, 'task.create', { name: 'Concurrent A' }, 'concurrent-key');
    const simultaneousConflict = await call(context, 'task.create', { name: 'Concurrent B' }, 'concurrent-key');
    assert.equal(simultaneousConflict.ok, false);
    assert.equal(simultaneousConflict.error?.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await simultaneousFirst).ok, true);
  } finally {
    teardown(context);
  }
});

test('GIAN-TOOL-003: authenticated Session creation persists stable direct ownership', async () => {
  const context = setup();
  try {
    const creatorId = await createToolSession(context);
    const internal: GianToolActor = {
      kind: 'internal_session',
      credentialId: 'credential-internal-1',
      callerId: `internal-session:${creatorId}`,
      role: 'standard',
      sessionId: creatorId,
      agentId: AGENT.id,
      workspaceId: context.workspaceId,
      taskId: null,
      grants: ['session.create'],
      expiresAt: '2026-08-27T00:00:00.000Z',
    };
    const created = await authorizedCall(context, internal, 'session.create', {
      workspace_id: context.workspaceId,
      agent_id: AGENT.id,
    }, 'owned-child');
    assert.equal(created.ok, true);
    const childId = (created.data as { session: { id: string } }).session.id;
    const child = context.db.prepare(
      `SELECT created_by_actor_kind, created_by_actor_id, created_by_session_id
         FROM sessions WHERE id = ?`,
    ).get(childId) as {
      created_by_actor_kind: string;
      created_by_actor_id: string;
      created_by_session_id: string;
    };
    assert.deepEqual(child, {
      created_by_actor_kind: 'internal_session',
      created_by_actor_id: creatorId,
      created_by_session_id: creatorId,
    });

    const external: GianToolActor = {
      kind: 'external_controller',
      credentialId: 'credential-external-1',
      callerId: 'external-controller:controller-1',
      role: 'standard',
      clientId: 'controller-1',
      grants: ['session.create'],
      expiresAt: '2026-08-27T00:00:00.000Z',
    };
    const externalCreated = await authorizedCall(context, external, 'session.create', {
      workspace_id: context.workspaceId,
      agent_id: AGENT.id,
    }, 'external-owned-child');
    assert.equal(externalCreated.ok, true);
    const externalId = (externalCreated.data as { session: { id: string } }).session.id;
    assert.deepEqual(context.db.prepare(
      `SELECT created_by_actor_kind, created_by_actor_id, created_by_session_id
         FROM sessions WHERE id = ?`,
    ).get(externalId), {
      created_by_actor_kind: 'external_controller',
      created_by_actor_id: 'controller-1',
      created_by_session_id: null,
    });
  } finally {
    teardown(context);
  }
});

test('GIAN-TOOL-003: an authorized parent can cancel a direct child delivery', async () => {
  const context = setup();
  try {
    const creatorId = await createToolSession(context);
    const parent: GianToolActor = {
      kind: 'internal_session',
      credentialId: 'credential-parent',
      callerId: `internal-session:${creatorId}`,
      role: 'standard',
      sessionId: creatorId,
      agentId: AGENT.id,
      workspaceId: context.workspaceId,
      taskId: null,
      grants: ['session.create', 'session.cancel_delivery'],
      expiresAt: '2026-08-27T00:00:00.000Z',
    };
    const access = new GianToolAccessController(context.tool, context.db);
    const childCreated = await access.call(parent, {
      request_id: randomUUID(),
      method: 'session.create',
      params: { workspace_id: context.workspaceId, agent_id: AGENT.id },
      idempotency_key: 'parent-create-child',
    });
    assert.equal(childCreated.ok, true);
    const childId = (childCreated.data as { session: { id: string } }).session.id;
    const child: GianToolActor = {
      kind: 'internal_session',
      credentialId: 'credential-child',
      callerId: `internal-session:${childId}`,
      role: 'standard',
      sessionId: childId,
      agentId: AGENT.id,
      workspaceId: context.workspaceId,
      taskId: null,
      grants: ['session.send'],
      expiresAt: '2026-08-27T00:00:00.000Z',
    };
    const first = await authorizedCall(context, child, 'session.send', {
      session_id: childId,
      text: 'active',
    }, 'child-send-active');
    assert.equal(first.ok, true);
    const queued = await authorizedCall(context, child, 'session.send', {
      session_id: childId,
      text: 'queued',
    }, 'child-send-queued');
    assert.equal(queued.ok, true);
    const deliveryId = (queued.data as { delivery_id: string }).delivery_id;

    const cancelled = await access.call(parent, {
      request_id: randomUUID(),
      method: 'session.cancel_delivery',
      params: { delivery_id: deliveryId },
      idempotency_key: 'parent-cancel-child-delivery',
    });
    assert.equal(cancelled.ok, true);
    assert.equal((cancelled.data as { state: string }).state, 'cancelled');
    assert.equal(context.sessions.getQueue(childId).length, 0);
  } finally {
    teardown(context);
  }
});

test('GIAN-TOOL-001: queued delivery attaches to its Turn and keeps the send-time config snapshot', async () => {
  const context = setup();
  try {
    const sessionId = await createToolSession(context);
    const created = await call(context, 'session.get', { session_id: sessionId });
    assert.equal((created.data as { resolved_config: { agent_id: string } }).resolved_config.agent_id, AGENT.id);
    const first = await call(context, 'session.send', {
      session_id: sessionId,
      text: 'first message',
    }, 'send-first');
    assert.equal(first.ok, true);
    assert.equal((first.data as { state: string }).state, 'started');

    const update = await call(context, 'session.update', {
      session_id: sessionId,
      config: { approval_mode: 'auto' },
    }, 'update-config');
    assert.equal(update.ok, true);
    assert.equal((update.data as { active_turn_unchanged: boolean }).active_turn_unchanged, true);

    const queued = await call(context, 'session.send', {
      session_id: sessionId,
      text: 'queued message',
    }, 'send-queued');
    assert.equal(queued.ok, true);
    assert.equal((queued.data as { state: string }).state, 'queued');
    const deliveryId = (queued.data as { delivery_id: string }).delivery_id;

    // Simulate a stop after the queue row commits but before the delivery and
    // request ledgers commit. Recovery must adopt that row, not enqueue twice.
    context.db.prepare(
      `UPDATE tool_deliveries SET state = 'pending', queue_entry_id = NULL WHERE id = ?`,
    ).run(deliveryId);
    context.db.prepare(
      `UPDATE tool_requests
          SET status = 'in_progress', result_json = NULL
        WHERE caller_id = 'test-caller' AND idempotency_key = 'send-queued'`,
    ).run();
    const recoveredQueued = await call(context, 'session.send', {
      session_id: sessionId,
      text: 'queued message',
    }, 'send-queued');
    assert.equal(recoveredQueued.ok, true);
    assert.equal((recoveredQueued.data as { state: string }).state, 'queued');
    assert.equal(context.sessions.getQueue(sessionId).length, 1);

    const firstTurn = context.db.prepare(
      'SELECT config_json FROM turns WHERE session_id = ? ORDER BY turn_number LIMIT 1',
    ).get(sessionId) as { config_json: string };
    assert.equal((JSON.parse(firstTurn.config_json) as { approval_mode: string }).approval_mode, 'ask');

    context.proxy.client.fire({
      method: 'turn.completed',
      params: { sessionId: 'proxy-session', data: { status: 'completed' } },
    });
    await tick();
    assert.equal(context.proxy.client.startTurnCalls.length, 2);

    const afterDrain = await call(context, 'session.get', { session_id: sessionId });
    const delivery = (afterDrain.data as { latest_delivery: { delivery_id: string; state: string; turn_id: string } }).latest_delivery;
    assert.equal(delivery.delivery_id, deliveryId);
    assert.equal(delivery.state, 'started');
    assert.ok(delivery.turn_id);

    const secondTurn = context.db.prepare(
      'SELECT tool_request_id, config_json FROM turns WHERE session_id = ? ORDER BY turn_number DESC LIMIT 1',
    ).get(sessionId) as { tool_request_id: string; config_json: string };
    assert.ok(secondTurn.tool_request_id);
    assert.equal((JSON.parse(secondTurn.config_json) as { approval_mode: string }).approval_mode, 'auto');

    const invalidUpdate = await call(context, 'session.update', {
      session_id: sessionId,
      name: 'Must not partially apply',
      config: { model: 'not-advertised' },
    }, 'invalid-update');
    assert.equal(invalidUpdate.ok, false);
    assert.equal(invalidUpdate.error?.code, 'INVALID_ARGUMENT');
    assert.notEqual(context.sessions.getSession(sessionId).name, 'Must not partially apply');

    context.proxy.client.fire({
      method: 'turn.completed',
      params: { sessionId: 'proxy-session', data: { status: 'completed' } },
    });
    await tick();
    const waited = await call(context, 'session.wait', {
      session_id: sessionId,
      delivery_id: deliveryId,
      timeout_ms: 50,
    });
    assert.equal(waited.ok, true);
    assert.equal((waited.data as { outcome: string }).outcome, 'completed');
  } finally {
    teardown(context);
  }
});

test('GIAN-TOOL-001: Host restart settles a started delivery whose in-memory Turn was lost', async () => {
  const context = setup();
  try {
    const sessionId = await createToolSession(context);
    const sent = await call(context, 'session.send', {
      session_id: sessionId,
      text: 'interrupted by Host restart',
    }, 'send-before-restart');
    assert.equal(sent.ok, true);
    const deliveryId = (sent.data as { delivery_id: string }).delivery_id;
    const turnId = (sent.data as { turn_id: string }).turn_id;

    // A new Host has no in-memory ActiveTurn even though the durable rows still
    // say running/started. Forgetting only runtime state reproduces that edge.
    const runtime = context.sessions as unknown as {
      turns: { forget(sessionId: string): void };
    };
    runtime.turns.forget(sessionId);
    assert.equal(context.sessions.getActiveTurn(sessionId), null);

    const snapshot = await call(context, 'session.get', { session_id: sessionId });
    assert.equal(snapshot.ok, true);
    const data = snapshot.data as {
      session: { status: string };
      active_turn: unknown;
      latest_delivery: {
        delivery_id: string;
        state: string;
        session_id: string;
        turn_id: string;
        turn_number: number;
        config_snapshot: unknown;
      };
    };
    assert.equal(data.session.status, 'done');
    assert.equal(data.active_turn, null);
    assert.equal(data.latest_delivery.delivery_id, deliveryId);
    assert.equal(data.latest_delivery.state, 'stopped');
    assert.equal(data.latest_delivery.session_id, sessionId);
    assert.equal(data.latest_delivery.turn_id, turnId);
    assert.equal(data.latest_delivery.turn_number, 1);
    assert.ok(data.latest_delivery.config_snapshot);

    const waited = await call(context, 'session.wait', {
      session_id: sessionId,
      delivery_id: deliveryId,
      timeout_ms: 0,
    });
    assert.equal(waited.ok, true);
    assert.equal((waited.data as { outcome: string }).outcome, 'stopped');
    const turn = context.db.prepare('SELECT status FROM turns WHERE id = ?').get(turnId) as { status: string };
    assert.equal(turn.status, 'stopped');
  } finally {
    teardown(context);
  }
});

test('GIAN-TOOL-001: Tool projects and answers a pending question with tool attribution', async () => {
  const context = setup();
  try {
    const sessionId = await createToolSession(context);
    await call(context, 'session.send', { session_id: sessionId, text: 'ask me' }, 'send-question');
    context.proxy.client.fire({
      method: 'approval.requested',
      params: {
        sessionId: 'proxy-session',
        data: {
          approvalId: 'question-1',
          toolName: 'AskUserQuestion',
          inputPreview: JSON.stringify({
            questions: [{
              question: 'Which path?',
              header: 'Path',
              multiSelect: false,
              options: [
                { label: 'Conservative', description: 'Use the existing architecture.' },
                { label: 'Experimental', description: 'Try a new transport.' },
              ],
            }],
          }),
        },
      },
    });
    await tick();

    const listed = await call(context, 'interaction.list', { session_id: sessionId });
    const interaction = (listed.data as {
      interactions: Array<{ id: string; kind: string; questions: Array<{ options: Array<{ value: string }> }> }>;
    }).interactions[0]!;
    assert.equal(interaction.id, 'question-1');
    assert.equal(interaction.kind, 'question');
    assert.deepEqual(interaction.questions[0]!.options.map(option => option.value), [
      'Conservative',
      'Experimental',
    ]);

    const invalid = await call(context, 'interaction.respond', {
      session_id: sessionId,
      interaction_id: interaction.id,
      answers: { 'Which path?': 'Unadvertised' },
    }, 'answer-invalid');
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error?.code, 'INVALID_INTERACTION_RESPONSE');

    const responded = await call(context, 'interaction.respond', {
      session_id: sessionId,
      interaction_id: interaction.id,
      answers: { 'Which path?': 'Conservative' },
    }, 'answer-valid');
    assert.equal(responded.ok, true);
    assert.equal(context.proxy.client.interactionResponses.length, 1);
    assert.deepEqual(context.proxy.client.interactionResponses[0]!.values, {
      'Which path?': 'Conservative',
    });

    context.db.prepare(
      `UPDATE tool_requests
          SET status = 'in_progress', result_json = NULL
        WHERE caller_id = 'test-caller' AND idempotency_key = 'answer-valid'`,
    ).run();
    const recovered = await call(context, 'interaction.respond', {
      session_id: sessionId,
      interaction_id: interaction.id,
      answers: { 'Which path?': 'Conservative' },
    }, 'answer-valid');
    assert.equal(recovered.ok, true);
    assert.equal(context.proxy.client.interactionResponses.length, 2);
    assert.equal(
      context.proxy.client.interactionResponses[1]!.responseId,
      context.proxy.client.interactionResponses[0]!.responseId,
      'crash recovery must reuse the Provider-idempotent response identity',
    );

    context.proxy.client.fire({
      method: 'approval.resolved',
      params: {
        sessionId: 'proxy-session',
        data: {
          approvalId: interaction.id,
          behavior: 'allow',
          answers: { 'Which path?': 'Conservative' },
        },
      },
    });
    await tick();
    context.db.prepare(
      `UPDATE tool_requests
          SET status = 'in_progress', result_json = NULL
        WHERE caller_id = 'test-caller' AND idempotency_key = 'answer-valid'`,
    ).run();
    const recoveredResolved = await call(context, 'interaction.respond', {
      session_id: sessionId,
      interaction_id: interaction.id,
      answers: { 'Which path?': 'Conservative' },
    }, 'answer-valid');
    assert.equal(recoveredResolved.ok, true);
    assert.equal(context.proxy.client.interactionResponses.length, 3);
    assert.equal(
      context.proxy.client.interactionResponses[2]!.responseId,
      context.proxy.client.interactionResponses[0]!.responseId,
    );
    const update = context.broadcaster.messages.find(message => (
      message.type === 'approval:updated' && message.approval.id === interaction.id
    ));
    assert.equal(update?.type, 'approval:updated');
    if (update?.type === 'approval:updated') assert.equal(update.approval.resolved_by, 'tool');

    const read = await call(context, 'session.read', {
      session_id: sessionId,
      turns: 1,
      view: 'messages',
    });
    const summaries = (read.data as {
      turns: Array<{ interactions: Array<{ id: string; status: string; decision: string }> }>;
    }).turns[0]!.interactions;
    assert.deepEqual(summaries.map(summary => ({
      id: summary.id,
      status: summary.status,
      decision: summary.decision,
    })), [{ id: interaction.id, status: 'resolved', decision: 'allow_once' }]);
  } finally {
    teardown(context);
  }
});

test('GIAN-TOOL-001: native choices expose only native_option_id responses', async () => {
  const context = setup();
  try {
    const sessionId = await createToolSession(context);
    await call(context, 'session.send', { session_id: sessionId, text: 'request native approval' }, 'send-native');
    const turnId = context.sessions.getActiveTurn(sessionId)!.id;
    void context.approvals.request({
      sessionId,
      turnId,
      category: 'other',
      risk: 'medium',
      description: 'Allow the external write?',
      payload: { approvalId: 'native-choice-1' },
      nativeOptions: [
        { optionId: 'accept', label: 'Accept', kind: 'accept' },
        { optionId: 'acceptForSession', label: 'Accept for session', kind: 'acceptForSession' },
        { optionId: 'decline', label: 'Decline', kind: 'decline' },
      ],
    });
    await tick();

    const listed = await call(context, 'interaction.list', { session_id: sessionId });
    const interaction = (listed.data as {
      interactions: Array<{
        id: string;
        kind: string;
        allowed_decisions: string[];
        native_options: Array<{ optionId: string }>;
      }>;
    }).interactions[0]!;
    assert.equal(interaction.kind, 'native_choice');
    assert.deepEqual(interaction.allowed_decisions, []);
    assert.deepEqual(interaction.native_options.map(option => option.optionId), [
      'accept',
      'acceptForSession',
      'decline',
    ]);

    const genericDecision = await call(context, 'interaction.respond', {
      session_id: sessionId,
      interaction_id: interaction.id,
      decision: 'allow_once',
    }, 'native-generic-invalid');
    assert.equal(genericDecision.ok, false);
    assert.equal(genericDecision.error?.code, 'INVALID_INTERACTION_RESPONSE');

    const responded = await call(context, 'interaction.respond', {
      session_id: sessionId,
      interaction_id: interaction.id,
      native_option_id: 'accept',
    }, 'native-valid');
    assert.equal(responded.ok, true);
    assert.equal(context.proxy.client.interactionResponses[0]!.actionId, 'accept');
  } finally {
    teardown(context);
  }
});

test('GIAN-TOOL-001: an action the Proxy marks cancel-input-optional needs no values', async () => {
  const context = setup();
  try {
    const sessionId = await createToolSession(context);
    await call(context, 'session.send', { session_id: sessionId, text: 'request a form' }, 'send-form');
    const turnId = context.sessions.getActiveTurn(sessionId)!.id;
    void context.approvals.request({
      sessionId,
      turnId,
      category: 'other',
      risk: 'low',
      description: 'Give the Agent one instruction.',
      payload: {
        approvalId: 'form-cancel-1',
        inputs: [{ id: 'answer', type: 'text', label: 'Answer', required: true }],
        cancelInputOptionalActions: ['cancel'],
      },
      nativeOptions: [
        { optionId: 'submit', label: 'Submit', kind: 'other' },
        { optionId: 'cancel', label: 'Cancel', kind: 'reject_once' },
      ],
    });
    await tick();
    const listed = await call(context, 'interaction.list', { session_id: sessionId });
    const interaction = (listed.data as { interactions: Array<{ id: string }> }).interactions[0]!;

    const submitEmpty = await call(context, 'interaction.respond', {
      session_id: sessionId,
      interaction_id: interaction.id,
      native_option_id: 'submit',
    }, 'form-submit-empty');
    assert.equal(submitEmpty.ok, false);
    assert.match(submitEmpty.error?.message ?? '', /Missing answer: Answer/);

    const cancelled = await call(context, 'interaction.respond', {
      session_id: sessionId,
      interaction_id: interaction.id,
      native_option_id: 'cancel',
    }, 'form-cancel');
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled.error));
    assert.equal(context.proxy.client.interactionResponses[0]!.actionId, 'cancel');
  } finally {
    teardown(context);
  }
});

test('GIAN-TOOL-001: minimum public-contract journey reaches a completed Task', async () => {
  const context = setup();
  try {
    const catalog = await call(context, 'catalog.get_create_options', { refresh: false });
    assert.equal(catalog.ok, true);
    assert.equal((catalog.data as { workspaces: Array<{ id: string }> }).workspaces[0]!.id, context.workspaceId);
    assert.equal((catalog.data as { agents: Array<{ id: string }> }).agents[0]!.id, AGENT.id);

    const taskResult = await call(context, 'task.create', {
      name: 'Public contract journey',
    }, 'journey-task');
    const taskId = (taskResult.data as { task: { id: string } }).task.id;
    const sessionResult = await call(context, 'session.create', {
      workspace_id: context.workspaceId,
      task_id: taskId,
      agent_id: AGENT.id,
      config: { approval_mode: 'ask' },
    }, 'journey-session');
    assert.equal(sessionResult.ok, true);
    const created = sessionResult.data as {
      session: { id: string; type: string; task_id: string };
      agent: { id: string; name: string };
    };
    assert.equal(created.session.type, 'subtask');
    assert.equal(created.session.task_id, taskId);
    assert.deepEqual(created.agent, {
      id: AGENT.id,
      name: AGENT.name,
      proxy: AGENT.proxy,
      defaults: AGENT.defaults,
    });

    const firstSend = await call(context, 'session.send', {
      session_id: created.session.id,
      text: 'Choose a path and finish the task.',
    }, 'journey-send-1');
    const firstDelivery = (firstSend.data as { delivery_id: string }).delivery_id;
    context.proxy.client.fire({
      method: 'approval.requested',
      params: {
        sessionId: 'proxy-session',
        data: {
          approvalId: 'journey-question',
          toolName: 'AskUserQuestion',
          inputPreview: JSON.stringify({
            questions: [{
              question: 'Proceed?',
              multiSelect: false,
              options: [{ label: 'Yes' }, { label: 'No' }],
            }],
          }),
        },
      },
    });
    await tick();
    const needsInteraction = await call(context, 'session.wait', {
      session_id: created.session.id,
      delivery_id: firstDelivery,
      timeout_ms: 25,
    });
    assert.equal((needsInteraction.data as { outcome: string }).outcome, 'needs_interaction');

    const answered = await call(context, 'interaction.respond', {
      session_id: created.session.id,
      interaction_id: 'journey-question',
      answers: { 'Proceed?': 'Yes' },
    }, 'journey-answer');
    assert.equal(answered.ok, true);
    context.proxy.client.fire({
      method: 'approval.resolved',
      params: {
        sessionId: 'proxy-session',
        data: { approvalId: 'journey-question', behavior: 'allow', answers: { 'Proceed?': 'Yes' } },
      },
    });
    context.proxy.client.fire({
      method: 'turn.completed',
      params: { sessionId: 'proxy-session', data: { status: 'completed' } },
    });
    await tick();
    const firstWait = await call(context, 'session.wait', {
      session_id: created.session.id,
      delivery_id: firstDelivery,
      timeout_ms: 25,
    });
    assert.equal((firstWait.data as { outcome: string }).outcome, 'completed');

    const updated = await call(context, 'session.update', {
      session_id: created.session.id,
      config: { approval_mode: 'auto' },
    }, 'journey-update');
    assert.equal((updated.data as { resolved_config: { approval_mode: string } }).resolved_config.approval_mode, 'auto');
    const secondSend = await call(context, 'session.send', {
      session_id: created.session.id,
      text: 'Finish without asking again.',
    }, 'journey-send-2');
    const secondDelivery = (secondSend.data as { delivery_id: string }).delivery_id;
    context.proxy.client.fire({
      method: 'turn.completed',
      params: { sessionId: 'proxy-session', data: { status: 'completed' } },
    });
    await tick();
    const secondWait = await call(context, 'session.wait', {
      session_id: created.session.id,
      delivery_id: secondDelivery,
      timeout_ms: 25,
    });
    assert.equal((secondWait.data as {
      outcome: string;
      turn: { config_snapshot: { approval_mode: string } };
    }).outcome, 'completed');
    assert.equal((secondWait.data as {
      turn: { config_snapshot: { approval_mode: string } };
    }).turn.config_snapshot.approval_mode, 'auto');

    const completed = await call(context, 'session.set_subtask_state', {
      session_id: created.session.id,
      state: 'completed',
    }, 'journey-complete-subtask');
    assert.ok((completed.data as { session: { completed_at: string } }).session.completed_at);
    const done = await call(context, 'task.update', {
      task_id: taskId,
      status: 'done',
    }, 'journey-complete-task');
    assert.equal((done.data as { task: { status: string } }).task.status, 'done');

    const closedSend = await call(context, 'session.send', {
      session_id: created.session.id,
      text: 'This must remain closed.',
    }, 'journey-send-closed');
    assert.equal(closedSend.ok, false);
    assert.equal(closedSend.error?.code, 'SESSION_CLOSED');

    const read = await call(context, 'session.read', {
      session_id: created.session.id,
      turns: 3,
      view: 'messages',
    });
    assert.equal((read.data as { turns: unknown[] }).turns.length, 2);
  } finally {
    teardown(context);
  }
});

test('GIAN-TOOL-001: catalog.get_create_options exposes Agent option_defaults', async () => {
  const context = setup({ model: 'sonnet', thinking: 'high', mode: 'ask', options: { provider: 'vendor-b' } });
  try {
    const catalog = await call(context, 'catalog.get_create_options', { refresh: false });
    assert.equal(catalog.ok, true);
    const agents = (catalog.data as {
      agents: Array<{ id: string; defaults: { model: string | null; option_defaults: Record<string, unknown> } }>;
    }).agents;
    assert.equal(agents[0]!.id, AGENT.id);
    assert.equal(agents[0]!.defaults.model, 'sonnet');
    assert.deepEqual(agents[0]!.defaults.option_defaults, { provider: 'vendor-b' });
  } finally {
    teardown(context);
  }
});

test('GIAN-TOOL-001: one Agent that cannot be inspected does not hide the others', async () => {
  const context = setup();
  const sessions = context.sessions as unknown as { agentCapabilities: (...args: unknown[]) => Promise<unknown> };
  const original = sessions.agentCapabilities;
  sessions.agentCapabilities = async () => {
    throw new Error('Inspection Runtime binding changed: the CLI changed on disk since it was last checked.');
  };
  try {
    const catalog = await call(context, 'catalog.get_create_options', { refresh: false });
    assert.equal(catalog.ok, true, JSON.stringify(catalog.error));
    const agents = (catalog.data as { agents: Array<{ id: string; ready: boolean; models: unknown[] }> }).agents;
    assert.deepEqual(agents.map(agent => agent.id), [AGENT.id, 'agent-fixture-1']);
    assert.deepEqual(agents[0]!.models, [], 'the failing Agent is listed without choices');

    // Nothing failed is cached: the next call inspects again.
    sessions.agentCapabilities = original;
    const again = await call(context, 'catalog.get_create_options', { refresh: false });
    assert.equal(again.ok, true);
  } finally {
    sessions.agentCapabilities = original;
    teardown(context);
  }
});

test('GIAN-TOOL-001: session.create inherits Agent option defaults and explicit config wins', async () => {
  const context = setup({ model: 'sonnet', thinking: 'high', mode: 'ask', options: { provider: 'vendor-b' } });
  try {
    const inherited = await call(context, 'session.create', {
      workspace_id: context.workspaceId,
      agent_id: AGENT.id,
    }, 'inherit-options');
    assert.equal(inherited.ok, true);
    assert.equal(
      (inherited.data as { resolved_config: { turn: Record<string, unknown> } })
        .resolved_config.turn.provider,
      'vendor-b',
    );

    const overridden = await call(context, 'session.create', {
      workspace_id: context.workspaceId,
      agent_id: AGENT.id,
      config: { turn: { provider: 'vendor-a' } },
    }, 'override-options');
    assert.equal(overridden.ok, true);
    assert.equal(
      (overridden.data as { resolved_config: { turn: Record<string, unknown> } })
        .resolved_config.turn.provider,
      'vendor-a',
    );
  } finally {
    teardown(context);
  }
});

test('GIAN-TOOL-001: catalog.get_create_options keys pure-plugin Agents on plugin_id without gating on proxy', async () => {
  const context = setup();
  try {
    const result = await call(context, 'catalog.get_create_options', {});
    assert.equal(result.ok, true);
    const agents = (result.data as {
      agents: Array<{ id: string; plugin_id?: string; proxy: string | null; ready: boolean; models: unknown[] }>;
    }).agents;
    const official = agents.find(entry => entry.id === 'agent-claude-review')!;
    assert.equal(official.plugin_id, 'claude');
    assert.equal(official.ready, true);
    const fixture = agents.find(entry => entry.id === 'agent-fixture-1')!;
    // A null proxy alias never forces ready:false — readiness tracks the
    // Runtime, and the entry carries the live plugin_id.
    assert.equal(fixture.plugin_id, 'io.gian.fixture');
    assert.equal(fixture.proxy, null);
    assert.equal(fixture.ready, false);
    assert.deepEqual(fixture.models, []);
  } finally {
    teardown(context);
  }
});

test('GIAN-TOOL-001: unknown approval_mode value fails closed with INVALID_ARGUMENT', async () => {
  const context = setup();
  try {
    const result = await call(context, 'session.create', {
      workspace_id: context.workspaceId,
      agent_id: AGENT.id,
      config: { approval_mode: 'not-a-gian-preset' },
    }, 'create-bad-mode');
    assert.equal(result.ok, false);
    assert.equal((result.error as { code: string }).code, 'INVALID_ARGUMENT');
  } finally {
    teardown(context);
  }
});

test('Bots: a bot answers approvals and questions of the Workers it owns, never others; every answer is recorded', async () => {
  const h = setup(), store = new PaStore(h.db);
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const created = async (key: string) => ((await call(h, 'session.create', { workspace_id: h.workspaceId, agent_id: AGENT.id,
      config: { approval_mode: 'ask' } }, key)).data as { session: { id: string } }).session.id;
    // A Worker the bot owns (dispatched by a pre-0.7 job chat of the same
    // bot: ownership is the assignment, not who created the session).
    const worker = await created('create-worker');
    const other = await created('create-other');
    store.addAssignment({ botId: bot.id, sessionId: worker, deliveryId: 'legacy-delivery', title: 'Publish' });
    await call(h, 'session.send', { session_id: worker, text: 'work' }, 'send-worker');
    await call(h, 'session.send', { session_id: other, text: 'work' }, 'send-other');
    const raise = (sessionId: string, approvalId: string, category: 'command' | 'question',
      nativeOptions?: Array<{ optionId: string; label: string; kind: string }>) => {
      void h.approvals.request({ sessionId, turnId: h.sessions.getActiveTurn(sessionId)!.id, category, risk: 'medium',
        description: approvalId, payload: { approvalId }, ...(nativeOptions ? { nativeOptions } : {}) });
    };
    raise(worker, 'perm-1', 'command');
    raise(other, 'perm-2', 'command');
    raise(worker, 'q-1', 'question', [{ optionId: 'submit', label: 'Submit', kind: 'submit' }, { optionId: 'cancel', label: 'Cancel', kind: 'cancel' }]);
    raise(worker, 'perm-3', 'command', [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }, { optionId: 'reject', label: 'Reject', kind: 'reject_once' }]);
    await tick();
    const access = new GianToolAccessController(h.tool, h.db);
    const actor = botActor(h, main);
    const respond = (session_id: string, interaction_id: string, extra: Record<string, unknown>) =>
      access.call(actor, { method: 'interaction.respond', request_id: randomUUID(), idempotency_key: randomUUID(),
        params: { session_id, interaction_id, ...extra } });
    const listed = await access.call(actor, { method: 'interaction.list', request_id: randomUUID(), params: {} });
    const visible = (listed.data as { interactions: Array<{ session_id: string }> }).interactions.map(i => i.session_id);
    assert.ok(visible.includes(worker));
    assert.ok(!visible.includes(other), 'another session’s requests stay hidden from the bot');
    const granted = await respond(worker, 'perm-1', { decision: 'allow_once' });
    assert.equal(granted.ok, true, JSON.stringify(granted));
    assert.equal((await respond(other, 'perm-2', { decision: 'allow_once' })).error?.code, 'PERMISSION_DENIED');
    assert.equal((await respond(worker, 'q-1', { native_option_id: 'submit' })).ok, true);
    assert.equal((await respond(worker, 'perm-3', { native_option_id: 'reject' })).ok, true);
    const records = store.events(bot.id).filter(e => e.source === 'bot');
    assert.deepEqual(records.map(e => [e.kind, e.payload.interactionId, e.state]), [
      ['approval.granted', 'perm-1', 'handled'],
      ['question.answered', 'q-1', 'handled'],
      ['approval.denied', 'perm-3', 'handled'],
    ]);
    assert.equal(records[0]!.payload.sessionId, worker);
    assert.equal(records[0]!.payload.decision, 'allow_once');
    assert.equal(records[0]!.payload.workerTitle, 'Publish');
    assert.ok(h.approvals.getPending('perm-2', other), 'the unowned request is untouched');
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a Worker request reaches its bot as an event; a Needs-you answer returns to the bot', async () => {
  const h = setup(), store = new PaStore(h.db);
  const candidate={agentId:AGENT.id,agentName:AGENT.name,model:'sonnet',effort:'high',
    config:{model:'sonnet',thinking_effort:'high'}, reasons:['fixture']};
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool,
    router:{select:async()=>candidate,candidates:async()=>[candidate]} as unknown as PaRouter });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const access = new GianToolAccessController(h.tool, h.db);
    const actor = botActor(h, main);
    const delegated = await access.call(actor, { method: 'pa.delegate', request_id: randomUUID(), idempotency_key: 'd',
      params: { title: 'Publish', spec: 'Publish the package', reason: 'release', difficulty: 'simple' } });
    assert.equal(delegated.ok, true, JSON.stringify(delegated));
    const workerId = (delegated.data as { session_id: string }).session_id;
    void h.approvals.request({ sessionId: workerId, turnId: h.sessions.getActiveTurn(workerId)!.id, category: 'command',
      risk: 'high', description: 'npm publish', payload: { approvalId: 'publish' } });
    await tick();
    engine.start(); await tick(); await tick();
    const request = store.events(bot.id).find(e => e.kind === 'worker.approval')!;
    assert.ok(request, 'the Worker request went to the bot');
    assert.equal(request.payload.interactionId, 'publish');
    assert.equal(request.payload.sessionId, workerId);
    assert.ok((request.payload.allowedDecisions as string[]).includes('allow_once'));
    assert.equal(engine.activity(bot.id), 'working', 'a Worker request is the bot’s to decide, not the owner’s');
    assert.match(sentText(h), /worker\.approval/);
    // The bot asks the owner instead of deciding.
    const asked = await access.call(actor, { method: 'pa.ask', request_id: randomUUID(), idempotency_key: 'ask-1',
      params: { question: 'Publish 0.7.0 to npm?', options: ['Publish', 'Wait'], session_id: workerId, interaction_id: 'publish' } });
    assert.equal(asked.ok, true, JSON.stringify(asked));
    const askId = (asked.data as { ask_id: string }).ask_id;
    assert.equal(engine.activity(bot.id), 'needs_you');
    assert.equal((await access.call(actor, { method: 'pa.ask', request_id: randomUUID(), idempotency_key: 'ask-2',
      params: { question: 'Not mine', session_id: main } })).error?.code, 'PERMISSION_DENIED');
    const { event } = engine.answerAsk(bot.id, askId, 'Publish');
    assert.equal(event.kind, 'ask.answered');
    assert.equal(event.source, 'user');
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick();
    engine.wake(); await tick(); await tick();
    assert.match(sentText(h), /Owner answered your question/);
    assert.match(sentText(h), /resolve it with interaction\.respond/);
    // The owner may also answer in the Worker itself; an open question about
    // it then closes on its own.
    const second = await access.call(actor, { method: 'pa.ask', request_id: randomUUID(), idempotency_key: 'ask-3',
      params: { question: 'Still publish?', session_id: workerId, interaction_id: 'publish' } });
    const secondId = (second.data as { ask_id: string }).ask_id;
    h.approvals.resolve('publish', 'allow_once', 'web', workerId);
    engine.wake(); await tick(); await tick();
    assert.equal(store.getAsk(secondId)?.status, 'closed');
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a delivery that hits a not-ready Agent is retried under a fresh key, not dropped', async () => {
  const h = setup(), store = new PaStore(h.db);
  const keys: string[] = [];
  let failuresLeft = 1;
  const tools = new Proxy(h.tool, {
    get(target, prop, receiver) {
      if (prop === 'call') {
        return async (raw: { idempotency_key: string; request_id: string }, context: unknown) => {
          keys.push(raw.idempotency_key);
          if (failuresLeft > 0) {
            failuresLeft -= 1;
            return { ok: false, request_id: raw.request_id, error: { code: 'AGENT_NOT_READY', message: 'not ready', retryable: true } };
          }
          return target.call(raw as never, context as never);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as typeof h.tool;
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools });
  try {
    const sessionId = await createToolSession(h);
    const bot = botFor(h, store, sessionId, 'Assistant');
    engine.start();
    const event = engine.sendUser(bot.id, 'Ship it', 'owner-1');
    await tick(); await tick();
    assert.equal(keys.length, 1);
    assert.match(keys[0]!, /^deliver:/);
    assert.equal(store.getEvent(event.id)?.state, 'pending', 'released for a later attempt, not failed');
    assert.equal(store.getEvent(event.id)?.attempts, 1);
    // The retry waits; nothing is sent before its time.
    engine.wake(); await tick();
    assert.equal(keys.length, 1);
    (engine as unknown as { retryAt: Map<string, number> }).retryAt.set(bot.id, 0);
    engine.wake(); await tick(); await tick();
    assert.equal(keys.length, 2);
    assert.notEqual(keys[1], keys[0], 'a fresh idempotency key');
    assert.equal(store.getEvent(event.id)?.state, 'dispatched');
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a follow-up Automation that ran is marked fired and the spent Automation archived', async () => {
  const h = setup(), store = new PaStore(h.db);
  const schedules = new ScheduleService({ db: h.db, broadcaster: h.broadcaster as unknown as WsBroadcaster });
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool, schedules });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const access = new GianToolAccessController(h.tool, h.db);
    // A deadline in the past still becomes a valid one-shot Automation.
    const due = await access.call(botActor(h, main), { method: 'pa.deadline', request_id: randomUUID(), idempotency_key: 'late',
      params: { due_at: new Date(Date.now() - 60_000).toISOString(), note: 'Look again' } });
    assert.equal(due.ok, true, JSON.stringify(due));
    const id = (due.data as { automation_id: string }).automation_id;
    assert.ok(Date.parse((due.data as { due_at: string }).due_at) > Date.now());
    const now = new Date().toISOString();
    const run = schedules.repository.insertRun({ scheduleId: id, triggerKind: 'scheduled', scheduledFor: now, now });
    engine.start(); await tick();
    assert.equal(store.timers(bot.id)[0]!.status, 'scheduled', 'not fired before its run ends');
    schedules.repository.settleRun(run.id, 'succeeded', {}, now);
    engine.wake(); await tick(); await tick();
    assert.equal(store.timers(bot.id)[0]!.status, 'fired');
    assert.equal(schedules.getSchedule(id).status, 'archived');
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: choosing a project moves the idle bot conversation there in a fresh Agent session', async () => {
  const h = setup(), store = new PaStore(h.db);
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool });
  try {
    const main = await createToolSession(h);
    const bot = store.createBot({ name: 'Duty bot', agentId: AGENT.id });
    store.setBotHome(bot.id, h.workspaceId);
    store.setBotConversation(bot.id, main);
    engine.start();
    engine.sendUser(bot.id, 'Hello', 'm-1');
    await until(() => h.proxy.client.startTurnCalls.length === 1);
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick();
    const before = h.sessions.getSession(main).native_session_id;
    const project = randomUUID();
    h.db.prepare('INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)').run(project, 'Project', '/tmp/project');
    store.setBotWorkspace(bot.id, project);
    engine.wake(); await tick(); await tick();
    assert.equal(h.sessions.getSession(main).workspace_id, project, 'the conversation follows');
    assert.equal(store.requireBot(bot.id).rotateReason, 'workspace');
    engine.sendUser(bot.id, 'Look at the repo', 'm-2');
    await until(() => h.proxy.client.startTurnCalls.length === 2);
    const after = h.sessions.getSession(main).native_session_id;
    const rotation = h.proxy.client.creates.at(-1)!;
    assert.equal(rotation.cwd, '/tmp/project');
    assert.equal(rotation.nativeSessionId, undefined);
    assert.notEqual(after, before, 'a fresh native session');
    assert.equal(h.proxy.client.startTurnCalls.length, 2);
    const marker = h.db.prepare("SELECT data FROM events WHERE session_id=? AND call_id=?").get(main, 'gian:native-continued:' + after) as { data: string };
    assert.equal((JSON.parse(marker.data) as { raw: { reason: string } }).raw.reason, 'workspace');
    assert.match(sentText(h), /continues in a fresh Agent session\. The last exchanges/, 'the new session gets the last exchanges');
    assert.match(sentText(h), /Hello/);
    engine.wake(); await tick(); await tick();
    assert.equal(store.requireBot(bot.id).rotateReason, null, 'done once the new native session runs');
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a paused bot accepts the owner’s messages and takes no turn until resumed', async () => {
  const h = setup(), store = new PaStore(h.db);
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    engine.setPaused(bot.id, true);
    engine.start();
    const message = engine.sendUser(bot.id, 'Are you there?', 'm-1');
    await tick(); await tick();
    assert.equal(h.proxy.client.startTurnCalls.length, 0);
    assert.equal(paDelivery(store.getEvent(message.id)!), 'sent');
    assert.equal(engine.activity(bot.id), 'paused');
    engine.setPaused(bot.id, false);
    await tick(); await tick();
    assert.equal(h.proxy.client.startTurnCalls.length, 1);
    assert.equal(paDelivery(store.getEvent(message.id)!), 'seen');
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a send to the bot conversation through the Tool or Remote path joins the bot queue', async () => {
  const h = setup(), store = new PaStore(h.db);
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const remote: GianToolActor = { kind: 'external_controller', credentialId: 'remote-device:d', clientId: 'remote:d',
      callerId: 'remote:d', role: 'admin', grants: ['session.send'], expiresAt: '2099-01-01T00:00:00Z' };
    const access = new GianToolAccessController(h.tool, h.db);
    const sent = await access.call(remote, { method: 'session.send', request_id: randomUUID(), idempotency_key: 'r-1',
      params: { session_id: main, text: 'From my phone' } });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const receipt = sent.data as { delivery_id: string; state: string };
    assert.equal(receipt.state, 'queued');
    const event = store.getEvent(receipt.delivery_id)!;
    assert.equal(event.source, 'user');
    assert.equal(event.payload.text, 'From my phone');
    assert.equal(h.proxy.client.startTurnCalls.length, 0, 'nothing bypassed the bot queue');
    // Another Agent may not speak for the owner in a bot conversation.
    const other = botActor(h, randomUUID(), ['session.send']);
    const refused = await h.tool.call({ request_id: randomUUID(), caller_id: other.callerId, method: 'session.send',
      idempotency_key: 'agent-1', params: { session_id: main, text: 'Pretend owner' } }, { actor: other });
    assert.equal(refused.error?.code, 'PERMISSION_DENIED');
    engine.start(); await tick(); await tick();
    assert.equal(h.proxy.client.startTurnCalls.length, 1);
    assert.match(sentText(h), /From my phone/);
    void bot;
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: memory — a new session starts with the charter and memory, Gian journals what happens, and a nightly review exists', async () => {
  const h = setup(), store = new PaStore(h.db);
  const memory = new PaMemory(h.dir);
  const schedules = new ScheduleService({ db: h.db, broadcaster: h.broadcaster as unknown as WsBroadcaster });
  const candidate={agentId:AGENT.id,agentName:AGENT.name,model:'sonnet',effort:'high',
    config:{model:'sonnet',thinking_effort:'high'}, reasons:['fixture']};
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool, memory, schedules, timezone: 'UTC',
    router:{select:async()=>candidate,candidates:async()=>[candidate]} as unknown as PaRouter });
  const roots: unknown[] = [];
  const create = h.proxy.client.createSession.bind(h.proxy.client);
  h.proxy.client.createSession = async (params) => { roots.push(params.workspaceRoots); return create(params); };
  try {
    const bot = store.createBot({ name: 'Release bot', instructions: 'Own the 0.7 release', agentId: AGENT.id, workspaceId: h.workspaceId });
    const main = randomUUID();
    h.db.prepare('INSERT INTO pa_create_requests VALUES (?,?,?,?)').run('bot:' + bot.id, 'bot-conversation', main, 1);
    await h.sessions.createSession({ id: main, workspace_id: h.workspaceId, agent_id: AGENT.id });
    store.setBotConversation(bot.id, main);
    const dir = memory.dir(bot.id);
    assert.ok((roots[0] as string[]).includes(dir), 'the memory directory is one of the Agent roots');
    writeFileSync(join(dir, 'MEMORY.md'), '# Memory\n\nThe owner ships on Fridays.\n');
    engine.start();
    engine.sendUser(bot.id, 'Ship it', 'm-1');
    await tick(); await tick();
    const first = sentText(h);
    assert.match(first, /<gian-bot>/);
    assert.match(first, /Own the 0\.7 release/);
    assert.match(first, /ships on Fridays/, 'a new native session starts with core memory');
    const stored = h.db.prepare("SELECT data FROM events WHERE session_id=? AND type='user_message'").get(main) as { data: string };
    assert.doesNotMatch(stored.data, /gian-bot/, 'the transcript shows only what was delivered');
    assert.match(stored.data, /Ship it/);
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick();
    engine.sendUser(bot.id, 'And the notes', 'm-2');
    await tick(); await tick();
    assert.match(sentText(h), /<gian-bot>/, 'the standing context goes with every turn');
    assert.doesNotMatch(sentText(h), /ships on Fridays/, 'memory only for a new native session');
    // Gian's own journal lines.
    const access = new GianToolAccessController(h.tool, h.db);
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick();
    const delegated = await access.call(botActor(h, main), { method: 'pa.delegate', request_id: randomUUID(), idempotency_key: 'd',
      params: { title: 'Build', spec: 'Build it', reason: 'release', difficulty: 'simple' } });
    assert.equal(delegated.ok, true, JSON.stringify(delegated));
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick();
    const review = store.requireBot(bot.id).reviewScheduleId!;
    engine.journalAutomationRun(main, review, 'Nightly memory review');
    engine.journalAutomationRun(main, 'other-automation', 'Morning inbox');
    const journal = readFileSync(join(dir, 'journal', localDate(Date.now()) + '.md'), 'utf8');
    assert.match(journal, /Owner: Ship it/);
    assert.match(journal, /Started Worker "Build" \(agent-claude-review, sonnet\)/);
    assert.match(journal, /Worker "Build" completed/);
    assert.match(journal, /Automation "Morning inbox" ran/);
    assert.doesNotMatch(journal, /Nightly memory review/, 'the review is not journal material');
    const schedule = schedules.getSchedule(review);
    assert.equal(schedule.control_session_id, main);
    assert.deepEqual(schedule.trigger, { kind: 'cron', expression: '0 3 * * *' });
    assert.match(schedule.prompt, /distill durable facts/);
    assert.equal(engine.view(store.requireBot(bot.id)).memoryDir, dir);
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: pa.search finds the bot’s own history and nothing else', async () => {
  const h = setup(), store = new PaStore(h.db);
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    store.addAssignment({ botId: bot.id, sessionId: 'worker-session', deliveryId: 'd' });
    const doc = h.db.prepare(`INSERT INTO search_documents (id, kind, source_id, owner_id, workspace_id, group_key, source_revision,
      title, subtitle, search_text, normalized_text, normalized_title, anchor_json, archived, sort_turn, sort_pos, updated_at)
      VALUES (?, 'message', ?, ?, NULL, 't', 'r', ?, NULL, ?, ?, ?, ?, 0, 1, 0, ?)`);
    const add = (owner: string, text: string, at: string) => doc.run(randomUUID(), randomUUID(), owner, 'Title', text,
      text.toLowerCase(), 'title', JSON.stringify({ turn: 3, message_kind: 'assistant' }), at);
    add(main, 'The release checklist lives in docs/release.md', '2026-12-01T00:00:00Z');
    add('worker-session', 'Release build passed on the CI runner', '2026-12-02T00:00:00Z');
    add('someone-else', 'Release notes of another project', '2026-12-03T00:00:00Z');
    const access = new GianToolAccessController(h.tool, h.db);
    const found = await access.call(botActor(h, main, ['pa.search']), { method: 'pa.search', request_id: randomUUID(),
      params: { query: 'release' } });
    assert.equal(found.ok, true, JSON.stringify(found));
    const results = (found.data as { results: Array<{ session_id: string; scope: string; excerpt: string; turn: number }> }).results;
    assert.deepEqual(results.map(r => [r.session_id, r.scope]), [['worker-session', 'worker'], [main, 'bot']]);
    assert.match(results[1]!.excerpt, /release checklist/);
    assert.equal(results[0]!.turn, 3);
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a large context or a new day starts a fresh native session seeded with memory and the last exchanges', async () => {
  for (const reason of ['context', 'daily'] as const) {
    const h = setup(), store = new PaStore(h.db);
    const memory = new PaMemory(h.dir);
    const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool, memory });
    try {
      const main = await createToolSession(h);
      const bot = botFor(h, store, main);
      memory.ensure(bot.id, bot.name);
      writeFileSync(join(memory.dir(bot.id), 'MEMORY.md'), '# Memory\n\nRelease train is weekly.\n');
      engine.start();
      engine.sendUser(bot.id, 'First question', 'm-1');
      await until(() => h.proxy.client.startTurnCalls.length === 1);
      h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
      await tick(); engine.wake(); await tick(); await tick();
      const before = h.sessions.getSession(main).native_session_id;
      if (reason === 'context') {
        h.db.prepare('UPDATE sessions SET context_tokens_used=?, context_window_tokens=?, context_usage_updated_at=? WHERE id=?')
          .run(150_000, 200_000, new Date(Date.now() + 1000).toISOString(), main);
      } else {
        h.db.prepare('UPDATE pa_bots SET native_started_at=? WHERE id=?').run(Date.now() - 2 * 86_400_000, bot.id);
      }
      engine.sendUser(bot.id, 'Second question', 'm-2');
      await until(() => h.proxy.client.startTurnCalls.length === 2);
      assert.equal(h.proxy.client.creates.at(-1)?.nativeSessionId, undefined, reason);
      assert.notEqual(h.sessions.getSession(main).native_session_id, before, reason);
      assert.equal(h.proxy.client.startTurnCalls.length, 2);
      const text = sentText(h);
      assert.match(text, /Release train is weekly/, 'memory for the new native session');
      assert.match(text, /The last exchanges/);
      assert.match(text, /First question/);
      const marker = h.db.prepare("SELECT data FROM events WHERE session_id=? AND type='gian.session.native-continued'").get(main) as { data: string };
      assert.equal((JSON.parse(marker.data) as { raw: { reason: string } }).raw.reason, reason);
      assert.equal(h.sessions.getSession(main).context_tokens_used ?? null, null, 'a fresh context');
      // Below the threshold, on the same day: the session stays.
      h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
      await tick(); engine.wake(); await tick(); await tick();
      const settled = h.sessions.getSession(main).native_session_id;
      engine.sendUser(bot.id, 'Third question', 'm-3');
      await until(() => h.proxy.client.startTurnCalls.length === 3);
      assert.equal(h.proxy.client.startTurnCalls.length, 3);
      assert.equal(h.sessions.getSession(main).native_session_id, settled, 'no second rotation');
    } finally { await engine.stop(); teardown(h); }
  }
});

test('Bots: a deleted bot conversation is recreated; its follow-ups keep firing and nothing waiting is lost', async () => {
  const h = setup(), store = new PaStore(h.db);
  const schedules = new ScheduleService({ db: h.db, broadcaster: h.broadcaster as unknown as WsBroadcaster });
  const conversations = new PaBotConversations(h.db, store, { sessions: h.sessions, tasks: h.tasks });
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool, schedules, conversations });
  try {
    const bot = store.createBot({ name: 'Bot', agentId: AGENT.id, workspaceId: h.workspaceId });
    const first = (await conversations.ensure(bot.id)).sessionId!;
    const access = new GianToolAccessController(h.tool, h.db);
    const due = await access.call(botActor(h, first), { method: 'pa.deadline', request_id: randomUUID(), idempotency_key: 'f',
      params: { due_at: new Date(Date.now() + 3_600_000).toISOString(), note: 'Check later' } });
    const automation = (due.data as { automation_id: string }).automation_id;
    await h.sessions.deleteSession(first);
    const waiting = engine.sendUser(bot.id, 'Still there?', 'm-1');
    engine.start();
    await until(() => {
      const sessionId = store.requireBot(bot.id).sessionId;
      return !!sessionId && sessionId !== first && store.getEvent(waiting.id)?.state === 'dispatched'
        && sentText(h).includes('Still there?');
    });
    const recreated = store.requireBot(bot.id).sessionId;
    assert.ok(recreated && recreated !== first, 'a new conversation');
    assert.equal(h.sessions.getSession(recreated).task_id, store.requireBot(bot.id).taskId, 'in the same Task');
    assert.equal(schedules.getSchedule(automation).status, 'archived');
    const timer = store.timers(bot.id)[0]!;
    assert.equal(timer.scheduleId, null, 'the follow-up now fires as a Gian timer');
    assert.equal(timer.status, 'scheduled');
    assert.equal(store.getEvent(waiting.id)?.state, 'dispatched');
    assert.match(sentText(h), /Still there\?/);
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a follow-up the bot sends to its Worker is tracked; that turn’s approval and completion reach the bot', async () => {
  const h = setup(), store = new PaStore(h.db);
  const candidate={agentId:AGENT.id,agentName:AGENT.name,model:'sonnet',effort:'high',
    config:{model:'sonnet',thinking_effort:'high'}, reasons:['fixture']};
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool,
    router:{select:async()=>candidate,candidates:async()=>[candidate]} as unknown as PaRouter });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const access = new GianToolAccessController(h.tool, h.db);
    const actor = botActor(h, main);
    const delegated = await access.call(actor, { method: 'pa.delegate', request_id: randomUUID(), idempotency_key: 'd',
      params: { title: 'Build', spec: 'Build it', reason: 'release', difficulty: 'simple' } });
    const workerId = (delegated.data as { session_id: string }).session_id;
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick();
    engine.start(); await tick(); await tick();
    assert.equal(store.listAssignments(bot.id)[0]!.status, 'completed');
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick();
    // A follow-up to the same Worker is a new tracked delivery.
    const followUp = await access.call(actor, { method: 'session.send', request_id: randomUUID(), idempotency_key: 'f',
      params: { session_id: workerId, text: 'Also run the tests' } });
    assert.equal(followUp.ok, true, JSON.stringify(followUp));
    const assignments = store.listAssignments(bot.id);
    assert.equal(assignments.length, 2);
    assert.equal(assignments[1]!.status, 'active');
    assert.equal(assignments[1]!.deliveryId, (followUp.data as { delivery_id: string }).delivery_id);
    assert.equal(assignments[1]!.title, 'Build');
    void h.approvals.request({ sessionId: workerId, turnId: h.sessions.getActiveTurn(workerId)!.id, category: 'command',
      risk: 'medium', description: 'Run the test suite', payload: { approvalId: 'tests' } });
    await tick(); engine.wake(); await tick(); await tick();
    const request = store.events(bot.id).find(e => e.kind === 'worker.approval');
    assert.equal(request?.payload.assignmentId, assignments[1]!.id, 'the follow-up turn’s request reaches the bot');
    h.approvals.resolve('tests', 'allow_once', 'web', workerId);
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick();
    assert.equal(store.getAssignment(assignments[1]!.id)?.status, 'completed');
    assert.equal(store.events(bot.id).filter(e => e.kind === 'worker.completed').length, 2, 'its completion reaches the bot too');
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a follow-up queued behind the Worker’s running turn is tracked until its own turn completes', async () => {
  const h = setup(), store = new PaStore(h.db);
  const candidate={agentId:AGENT.id,agentName:AGENT.name,model:'sonnet',effort:'high',
    config:{model:'sonnet',thinking_effort:'high'}, reasons:['fixture']};
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool,
    router:{select:async()=>candidate,candidates:async()=>[candidate]} as unknown as PaRouter });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const access = new GianToolAccessController(h.tool, h.db);
    const actor = botActor(h, main);
    const delegated = await access.call(actor, { method: 'pa.delegate', request_id: randomUUID(), idempotency_key: 'd',
      params: { title: 'Build', spec: 'Build it', reason: 'release', difficulty: 'simple' } });
    const workerId = (delegated.data as { session_id: string }).session_id;
    const followUp = await access.call(actor, { method: 'session.send', request_id: randomUUID(), idempotency_key: 'f',
      params: { session_id: workerId, text: 'Then run the tests' } });
    assert.equal((followUp.data as { state: string }).state, 'queued');
    engine.start(); await tick(); await tick();
    const [first, second] = store.listAssignments(bot.id);
    assert.equal(second!.status, 'active');
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick();
    assert.equal(store.getAssignment(first!.id)?.status, 'completed');
    assert.equal(store.getAssignment(second!.id)?.status, 'active', 'its own turn is still to come');
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick();
    assert.equal(store.getAssignment(second!.id)?.status, 'completed');
    const results = store.events(bot.id).filter(e => e.kind === 'worker.completed');
    assert.deepEqual(results.map(e => e.payload.assignmentId), [first!.id, second!.id]);
    assert.notEqual(results[0]!.payload.turnId, results[1]!.payload.turnId);
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a Worker that finished by asking something stays pending for the bot', async () => {
  const h = setup(), store = new PaStore(h.db);
  const candidate={agentId:AGENT.id,agentName:AGENT.name,model:'sonnet',effort:'high',
    config:{model:'sonnet',thinking_effort:'high'}, reasons:['fixture']};
  const tools = new Proxy(h.tool, {
    get(target, prop, receiver) {
      if (prop === 'observePaDelivery') {
        return (id: string) => {
          const observed = target.observePaDelivery(id);
          return observed?.delivery.state === 'completed'
            ? { ...observed, final: 'Build passed on macOS.\n\nShould I also run the Linux job?' }
            : observed;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as typeof h.tool;
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools,
    router:{select:async()=>candidate,candidates:async()=>[candidate]} as unknown as PaRouter });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const work = store.createJob({ botId: bot.id, title: 'CI' }).job;
    const access = new GianToolAccessController(h.tool, h.db);
    const actor = botActor(h, main);
    const delegated = await access.call(actor, { method: 'pa.delegate', request_id: randomUUID(), idempotency_key: 'd',
      params: { title: 'Build', spec: 'Build it', reason: 'release', difficulty: 'simple', job_id: work.id } });
    const workerId = (delegated.data as { session_id: string }).session_id;
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick();
    engine.start(); await tick(); await tick();
    const result = store.events(bot.id).find(e => e.kind === 'worker.completed')!;
    assert.equal(result.payload.awaitingReply, true);
    assert.match(sentText(h), /waits for a reply \(awaitingReply\)/);
    assert.equal(engine.view(store.requireBot(bot.id)).workersAwaitingReply, 1);
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick();
    const finish = await access.call(actor, { method: 'pa.finish', request_id: randomUUID(), idempotency_key: 'f1',
      params: { summary: 'Done', job_id: work.id } });
    assert.equal(finish.error?.code, 'CONFLICT');
    assert.match(String(finish.error?.message), /waits for a reply/);
    const status = await access.call(actor, { method: 'pa.status', request_id: randomUUID(), params: {} });
    assert.equal((status.data as { assignments: Array<{ awaiting_reply?: boolean }> }).assignments[0]!.awaiting_reply, true);
    // Answering the Worker clears it.
    await access.call(actor, { method: 'session.send', request_id: randomUUID(), idempotency_key: 'answer',
      params: { session_id: workerId, text: 'Yes, run it.' } });
    assert.equal(store.workersAwaitingReply(bot.id).length, 0);
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a Worker without output past the threshold is reported once as stalled; output clears it', async () => {
  const h = setup(), store = new PaStore(h.db);
  const candidate={agentId:AGENT.id,agentName:AGENT.name,model:'sonnet',effort:'high',
    config:{model:'sonnet',thinking_effort:'high'}, reasons:['fixture']};
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool,
    router:{select:async()=>candidate,candidates:async()=>[candidate]} as unknown as PaRouter });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const access = new GianToolAccessController(h.tool, h.db);
    const delegated = await access.call(botActor(h, main), { method: 'pa.delegate', request_id: randomUUID(), idempotency_key: 'd',
      params: { title: 'Long build', spec: 'Build it', reason: 'release', difficulty: 'simple' } });
    const workerId = (delegated.data as { session_id: string }).session_id;
    const turnId = h.sessions.getActiveTurn(workerId)!.id;
    assert.equal(engine.workerStallMinutes(), 10);
    engine.setWorkerStallMinutes(15);
    assert.throws(() => engine.setWorkerStallMinutes(0), /1 to 1440/);
    const quiet = (minutes: number) => {
      const at = new Date(Date.now() - minutes * 60_000).toISOString();
      h.db.prepare('UPDATE turns SET created_at=? WHERE id=?').run(at, turnId);
      h.db.prepare("UPDATE events SET created_at=? WHERE turn_id=?").run(at.replace('T', ' ').slice(0, 19), turnId);
    };
    quiet(10);
    engine.start(); await tick(); await tick();
    assert.equal(store.events(bot.id).filter(e => e.kind === 'worker.stalled').length, 0, 'below the threshold');
    quiet(20);
    engine.wake(); await tick(); await tick();
    engine.wake(); await tick(); await tick();
    const stalled = store.events(bot.id).filter(e => e.kind === 'worker.stalled');
    assert.equal(stalled.length, 1, 'once per stall');
    assert.equal(stalled[0]!.wake, true);
    assert.equal(stalled[0]!.payload.sessionId, workerId);
    assert.ok(Number(stalled[0]!.payload.minutes) >= 19);
    // Output resumes.
    h.db.prepare("UPDATE events SET created_at=? WHERE turn_id=?").run(new Date().toISOString(), turnId);
    engine.wake(); await tick(); await tick();
    const resumed = store.events(bot.id).filter(e => e.kind === 'worker.resumed');
    assert.equal(resumed.length, 1);
    assert.equal(resumed[0]!.wake, false);
    // A Worker waiting on a request is not stalled.
    void h.approvals.request({ sessionId: workerId, turnId, category: 'command', risk: 'medium', description: 'Push?',
      payload: { approvalId: 'push' } });
    await tick();
    quiet(60);
    engine.wake(); await tick(); await tick();
    assert.equal(store.events(bot.id).filter(e => e.kind === 'worker.stalled').length, 1);
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: urgent Worker events steer into a long bot turn; results and progress wait for the next turn', async () => {
  const h = setup(), store = new PaStore(h.db);
  h.proxy.client.steer = true;
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    engine.start();
    engine.sendUser(bot.id, 'Plan the release', 'm-1');
    await tick(); await tick();
    assert.equal(h.proxy.client.startTurnCalls.length, 1);
    const event = (kind: string, payload: Record<string, unknown>) =>
      store.enqueue({ botId: bot.id, source: 'worker', kind, key: kind, wake: true, payload });
    const approval = event('worker.approval', { workerTitle: 'Publish', sessionId: 'w-1', interactionId: 'npm', description: 'npm publish',
      allowedDecisions: ['allow_once', 'deny'] });
    const failed = event('worker.failed', { title: 'Tests', sessionId: 'w-2', report: 'Linux job timed out' });
    const stalled = event('worker.stalled', { workerTitle: 'Docs', sessionId: 'w-3', minutes: 12 });
    const completed = event('worker.completed', { title: 'Build', sessionId: 'w-4', report: 'Green' });
    const progress = store.enqueue({ botId: bot.id, source: 'worker', kind: 'worker.progress', key: 'p', wake: false, payload: { note: 'half' } });
    engine.wake(); await tick(); await tick(); await tick();
    assert.equal(h.proxy.client.steerCalls.length, 1);
    const steered = JSON.stringify(h.proxy.client.steerCalls[0]!.input);
    assert.match(steered, /Worker \\"Publish\\" \(session w-1\) asks for approval: npm publish \(request npm; options: allow_once, deny\)/);
    assert.match(steered, /Worker \\"Tests\\" \(session w-2\) failed: Linux job timed out/);
    assert.match(steered, /has shown no output for 12 minutes/);
    assert.doesNotMatch(steered, /Green/, 'a completion waits for the next turn');
    assert.deepEqual([approval, failed, stalled].map(e => paDelivery(store.getEvent(e.id)!)), ['seen', 'seen', 'seen']);
    assert.equal(store.getEvent(completed.id)?.state, 'pending');
    assert.equal(store.getEvent(progress.id)?.state, 'handled', 'progress is a record, never a wake');
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick();
    assert.equal(h.proxy.client.startTurnCalls.length, 2);
    assert.match(sentText(h), /worker\.completed/);
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: work is attributed to tasks: what started each, and Workers, questions, facts and runs of the current task', async () => {
  const h = setup(), store = new PaStore(h.db);
  const schedules = new ScheduleService({ db: h.db, broadcaster: h.broadcaster as unknown as WsBroadcaster });
  const candidate={agentId:AGENT.id,agentName:AGENT.name,model:'sonnet',effort:'high',
    config:{model:'sonnet',thinking_effort:'high'}, reasons:['fixture']};
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool, schedules,
    router:{select:async()=>candidate,candidates:async()=>[candidate]} as unknown as PaRouter });
  const connectors = new PaConnectors(h.db, store, () => {});
  const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions, schedules, connectors });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const access = new GianToolAccessController(h.tool, h.db);
    const actor = botActor(h, main);
    const call = (method: string, params: Record<string, unknown>, key = randomUUID()) =>
      access.call(actor, { method: method as never, request_id: randomUUID(), idempotency_key: key, params });
    engine.start();
    const asked = engine.sendUser(bot.id, 'Get #231 green before the cut', 'm-1');
    await tick(); await tick();
    // In the turn that carried the owner's message, the bot opens a task.
    const opened = await call('pa.work', { title: 'Get #231 green' });
    const taskId = (opened.data as { job_id: string }).job_id;
    const task = store.requireJob(taskId);
    assert.equal(task.startedBy, 'owner');
    assert.equal(task.triggerRef, asked.id);
    assert.equal(store.requireBot(bot.id).currentJobId, taskId);
    // Unattributed work goes to the current task.
    const delegated = await call('pa.delegate', { title: 'Fix lint', spec: 'Fix it', reason: 'r', difficulty: 'simple' });
    assert.equal(store.getAssignment((delegated.data as { assignment_id: string }).assignment_id)?.jobId, taskId);
    const asking = await call('pa.ask', { question: 'Delete 9 merged branches?' });
    assert.equal(store.getAsk((asking.data as { ask_id: string }).ask_id)?.jobId, taskId);
    // The timeline orders by millisecond; let the clock move past the ask.
    await new Promise(resolve => setTimeout(resolve, 3));
    const { token } = connectors.create(bot.id, 'GitHub CI', false);
    connectors.receive(token, { id: 'checks-1', kind: 'checks.finished', data: { lint: 'passed' } });
    assert.equal(store.events(bot.id).find(e => e.source === 'connector')?.jobId, taskId);
    const legacy = store.addAssignment({ botId: bot.id, sessionId: 'old-worker', deliveryId: 'old' });
    engine.recordResponse(main, { id: 'perm', sessionId: 'old-worker', turnId: 't', category: 'command', description: 'git push' },
      { decision: 'allow_once' });
    assert.equal(store.events(bot.id).find(e => e.kind === 'approval.granted')?.jobId, taskId);
    void legacy;
    const schedule = schedules.createSchedule({ name: 'Morning CI check', prompt: 'Check CI', trigger: { kind: 'cron', expression: '0 9 * * 1-5' },
      timezone: 'UTC', controlSessionId: main, creatorActorId: 'x' });
    engine.journalAutomationRun(main, schedule.id, schedule.name, 'run-1');
    assert.equal(store.events(bot.id).find(e => e.kind === 'automation.ran')?.jobId, taskId);
    const detail = activity.task(bot.id, taskId)!;
    assert.deepEqual(detail.entries.map(e => e.kind), ['asked', 'worker.started', 'ask', 'trigger', 'approval', 'trigger']);
    assert.equal(detail.entries[0]!.kind === 'asked' && detail.entries[0].text, 'Get #231 green before the cut');
    assert.equal(activity.activity(bot.id).counts.needsYou, 1);
    // A task opened in a turn an Automation started reads as started by it.
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick();
    const run = schedules.repository.insertRun({ scheduleId: schedule.id, triggerKind: 'scheduled', scheduledFor: new Date().toISOString(),
      now: new Date().toISOString() });
    const receipt = await h.sessions.sendMessage(main, 'Check CI');
    schedules.repository.updateRunColumns(run.id, { turnId: receipt!.turnId }, new Date().toISOString());
    engine.journalAutomationRun(main, schedule.id, schedule.name, run.id);
    const nightly = await call('pa.work', { title: 'Morning CI triage' });
    const morning = store.requireJob((nightly.data as { job_id: string }).job_id);
    assert.equal(morning.startedBy, 'automation');
    const startedBy = activity.task(bot.id, morning.id)!.entries[0]!;
    assert.ok(startedBy.kind === 'asked' && startedBy.by === 'automation' && startedBy.text === 'Morning CI check');
    // Finishing a task leaves no current task behind.
    await call('pa.finish', { summary: 'Nothing to do', job_id: morning.id });
    assert.equal(store.requireBot(bot.id).currentJobId, null);
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: the bot Agent’s plan in a turn becomes its task’s plan; a Worker can be placed under a step', async () => {
  const h = setup(), store = new PaStore(h.db);
  const candidate={agentId:AGENT.id,agentName:AGENT.name,model:'sonnet',effort:'high',
    config:{model:'sonnet',thinking_effort:'high'}, reasons:['fixture']};
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool,
    router:{select:async()=>candidate,candidates:async()=>[candidate]} as unknown as PaRouter });
  const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const access = new GianToolAccessController(h.tool, h.db);
    const call = (method: string, params: Record<string, unknown>, key = randomUUID()) =>
      access.call(botActor(h, main), { method: method as never, request_id: randomUUID(), idempotency_key: key, params });
    engine.start();
    engine.sendUser(bot.id, 'Get #231 green', 'm-1');
    await tick(); await tick();
    const taskId = ((await call('pa.work', { title: 'Get #231 green' })).data as { job_id: string }).job_id;
    const turn = h.sessions.getActiveTurn(main)!;
    // The Agent publishes its plan during the turn (a native plan update).
    h.db.prepare("INSERT INTO events (id, session_id, turn_id, call_id, type, data, created_at) VALUES (?, ?, ?, 'plan-1', 'plan.updated', ?, ?)")
      .run(randomUUID(), main, turn.id, JSON.stringify({ __gian_event: 2, provider: 'claude',
        raw: { planId: 'plan-1', title: '', steps: [
          { id: '1', text: 'Read the failing checks', status: 'completed' },
          { id: '2', text: 'Fix lint drift', status: 'in_progress' },
          { id: '3', text: 'Fix the flaky relay test', status: 'pending' },
        ] },
        display: { type: 'plan', data: { text: '- [x] Read the failing checks', delta: false } } }), new Date().toISOString());
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick();
    const summary = activity.task(bot.id, taskId)!;
    assert.deepEqual(summary.plan?.steps.map(s => s.status), ['done', 'current', 'todo']);
    assert.deepEqual(summary.task.currentStep, { index: 2, total: 3, title: 'Fix lint drift' });
    const placed = await call('pa.delegate', { title: 'Relay', spec: 'Fix it', reason: 'r', difficulty: 'simple', step: 'Fix the flaky relay test' });
    assert.equal(store.getAssignment((placed.data as { assignment_id: string }).assignment_id)?.stepIndex, 2);
    const unplaced = await call('pa.delegate', { title: 'Other', spec: 'Do it', reason: 'r', difficulty: 'simple', step: 'Deploy' });
    assert.equal(store.getAssignment((unplaced.data as { assignment_id: string }).assignment_id)?.stepIndex, null, 'no such step: by time');
    const started = activity.task(bot.id, taskId)!.entries.filter(e => e.kind === 'worker.started');
    assert.deepEqual(started.map(e => e.stepIndex), [2, undefined]);
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a Worker result carries the facts Gian observed; the bot gets them, and the task outcome gathers them', async () => {
  const h = setup(), store = new PaStore(h.db);
  const repo = mkdtempSync(join(tmpdir(), 'gian-pa-worker-repo-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  writeFileSync(join(repo, 'relay.ts'), 'export const timeout = 10;\n');
  git('add', '.'); git('commit', '-q', '-m', 'start');
  h.db.prepare('UPDATE workspaces SET path=? WHERE id=?').run(repo, h.workspaceId);
  const candidate={agentId:AGENT.id,agentName:AGENT.name,model:'sonnet',effort:'high',
    config:{model:'sonnet',thinking_effort:'high'}, reasons:['fixture']};
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool,
    router:{select:async()=>candidate,candidates:async()=>[candidate]} as unknown as PaRouter });
  const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const task = store.createJob({ botId: bot.id, title: 'Fix flaky relay test' }).job;
    const access = new GianToolAccessController(h.tool, h.db);
    const call = (method: string, params: Record<string, unknown>, key = randomUUID()) =>
      access.call(botActor(h, main), { method: method as never, request_id: randomUUID(), idempotency_key: key, params });
    const delegated = await call('pa.delegate', { title: 'Fix flaky relay test', spec: 'Fix it', reason: 'r', difficulty: 'simple', job_id: task.id });
    const sent=h.db.prepare<[string],string>("SELECT text FROM pa_task_activity WHERE job_id=? AND speaker='bot'").pluck().get(task.id);
    assert.ok(sent?.includes('Fix it'),'task activity retains the original delegated instructions');
    const { session_id: workerId, assignment_id: assignmentId } = delegated.data as { session_id: string; assignment_id: string };
    assert.ok(store.getAssignment(assignmentId)?.baselineJson, 'the checkout was noted before the Worker started');
    // The Worker's turn: an edit, a test run and a pull request.
    writeFileSync(join(repo, 'relay.ts'), 'export const timeout = 30;\nexport const retries = 3;\n');
    const turnId = h.sessions.getActiveTurn(workerId)!.id;
    const insertCommand = (callId: string, data: Record<string, unknown>) =>
      h.db.prepare("INSERT INTO events (id, session_id, turn_id, call_id, type, data, created_at) VALUES (?, ?, ?, ?, 'item.completed', ?, ?)")
        .run(randomUUID(), workerId, turnId, callId, JSON.stringify({ __gian_event: 2, provider: 'claude', raw: {},
          display: { type: 'activity.command', data } }), new Date().toISOString());
    insertCommand('c1', { command: 'pnpm test --filter relay', status: 'success', exitCode: 0, stdout: 'Tests  20 passed (20)\n' });
    insertCommand('c2', { command: 'gh pr create --fill', status: 'success', exitCode: 0, stdout: 'https://github.com/o/gian-app/pull/231\n' });
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick();
    engine.start();
    // Measuring the checkout runs Git; wait for the result and its delivery.
    for (let i = 0; i < 200 && !store.events(bot.id).find(e => e.kind === 'worker.completed')?.deliveryId; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      engine.wake();
    }
    const result = store.events(bot.id).find(e => e.kind === 'worker.completed')!;
    const facts = result.payload.facts as import('@gian/shared').PaWorkerFacts;
    assert.deepEqual(facts.files, { changed: [{ path: 'relay.ts', added: 2, removed: 1 }], total: 1, shared: false });
    assert.deepEqual(facts.checks, [{ kind: 'test', command: 'pnpm test --filter relay', status: 'passed', passed: 20 }]);
    assert.equal(facts.links[0]?.number, 231);
    assert.match(sentText(h), /Facts: 1 file changed \(relay\.ts \+2 -1\); test passed \(20 passed\)/, 'the bot gets the facts');
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick();
    const finished = await call('pa.finish', { summary: 'Relay test fixed; 20/20 pass.', job_id: task.id });
    assert.equal(finished.ok, true, JSON.stringify(finished));
    const detail = activity.task(bot.id, task.id)!;
    const outcome = detail.entries.at(-1)!;
    assert.ok(outcome.kind === 'outcome' && outcome.outcome === 'succeeded' && outcome.summary === 'Relay test fixed; 20/20 pass.');
    assert.deepEqual(outcome.kind === 'outcome' && outcome.artifacts, {
      filesChanged: 1,
      checks: [{ kind: 'test', command: 'pnpm test --filter relay', status: 'passed', passed: 20 }],
      links: [{ kind: 'pull_request', url: 'https://github.com/o/gian-app/pull/231', number: 231 }],
    });
    assert.equal(detail.task.state, 'done');
    assert.equal(detail.task.outcome?.artifacts.filesChanged, 1);
  } finally { await engine.stop(); teardown(h); rmSync(repo, { recursive: true, force: true }); }
});

test('Bots: a task outcome is the bot’s closing summary with its results, frozen at finish; it may be a failure', async () => {
  const h = setup(), store = new PaStore(h.db);
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool });
  const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const task = store.createJob({ botId: bot.id, title: 'Bump Electron' }).job;
    const facts = (path: string, status: 'passed' | 'failed') => ({
      files: { changed: [{ path, added: 1, removed: 1 }], total: 1, shared: false },
      commands: [], checks: [{ kind: 'build' as const, command: 'pnpm build', status }], links: [],
    });
    const first = store.addAssignment({ botId: bot.id, jobId: task.id, sessionId: 'w1', deliveryId: 'd1', title: 'Bump' });
    const delivered = (id: string) => { store.claim(id); store.ack(id); };
    delivered(store.settleAssignment(first.id, 'failed', { report: 'Build broke', title: 'Bump', facts: facts('package.json', 'failed') }).id);
    const late = store.addAssignment({ botId: bot.id, jobId: task.id, sessionId: 'w2', deliveryId: 'd2', title: 'Retry' });
    delivered(store.settleAssignment(late.id, 'stopped', { title: 'Retry' }).id);
    const access = new GianToolAccessController(h.tool, h.db);
    const finished = await access.call(botActor(h, main), { method: 'pa.finish', request_id: randomUUID(), idempotency_key: 'f',
      params: { summary: 'Electron 39 breaks the build; staying on 38.', job_id: task.id, outcome: 'failed' } });
    assert.equal(finished.ok, true, JSON.stringify(finished));
    const before = activity.task(bot.id, task.id)!;
    assert.equal(before.task.state, 'failed');
    assert.deepEqual(before.task.outcome, { summary: 'Electron 39 breaks the build; staying on 38.',
      artifacts: { filesChanged: 1, checks: [{ kind: 'build', command: 'pnpm build', status: 'failed' }], links: [] } });
    // A report arriving after the finish is kept on record but does not
    // change the outcome.
    const after = store.addAssignment({ botId: bot.id, sessionId: 'w3', deliveryId: 'd3', title: 'Stray' });
    h.db.prepare('UPDATE pa_assignments SET job_id=? WHERE id=?').run(task.id, after.id);
    store.settleAssignment(after.id, 'completed', { title: 'Stray', facts: facts('lockfile', 'passed') });
    const outcome = activity.task(bot.id, task.id)!.entries.find(e => e.kind === 'outcome')!;
    assert.ok(outcome.kind === 'outcome' && outcome.outcome === 'failed' && outcome.artifacts.filesChanged === 1);
    assert.equal(activity.activity(bot.id).done[0]!.state, 'failed');
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: the bot’s own memory edits in a turn are recorded for its task; Gian’s journal lines and owner edits are not', async () => {
  const h = setup(), store = new PaStore(h.db);
  const memory = new PaMemory(h.dir);
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool, memory });
  const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const dir = memory.ensure(bot.id, bot.name);
    writeFileSync(join(dir, 'notes', 'old.md'), 'old\n');
    const task = store.createJob({ botId: bot.id, title: 'Release' }).job;
    store.setCurrentJob(bot.id, task.id);
    engine.start();
    engine.sendUser(bot.id, 'Remember: we ship on Fridays', 'm-1');
    await tick(); await tick();
    // During the turn: Gian journals, the owner edits a note through the
    // API, and the bot edits its memory with its own tools.
    memory.write(bot.id, bot.name, 'notes/owner.md', '# Owner\n');
    await new Promise(resolve => setTimeout(resolve, 20));
    writeFileSync(join(dir, 'MEMORY.md'), readFileSync(join(dir, 'MEMORY.md'), 'utf8') + 'The owner ships on Fridays.\n');
    writeFileSync(join(dir, 'notes', 'release.md'), '# Release\nTrain leaves Friday 15:00.\n');
    rmSync(join(dir, 'notes', 'old.md'));
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick(); await tick();
    const updated = store.events(bot.id).filter(e => e.kind === 'memory.updated');
    assert.equal(updated.length, 1);
    assert.equal(updated[0]!.jobId, task.id, 'recorded for the task of the turn');
    assert.deepEqual(updated[0]!.payload.files, [
      { path: 'MEMORY.md', change: 'modified', firstLine: 'The owner ships on Fridays.' },
      { path: 'notes/release.md', change: 'created', firstLine: '# Release' },
      { path: 'notes/old.md', change: 'deleted' },
    ]);
    const entry = activity.task(bot.id, task.id)!.entries.find(e => e.kind === 'memory');
    assert.ok(entry && entry.kind === 'memory' && entry.files.length === 3);
    await tick();
    const journal = readFileSync(join(dir, 'journal', localDate(Date.now()) + '.md'), 'utf8');
    assert.match(journal, /Updated memory: MEMORY\.md, notes\/release\.md, notes\/old\.md/);
    // Another turn without edits records nothing; Gian's own journal line is not an edit.
    engine.sendUser(bot.id, 'Thanks', 'm-2');
    await tick(); await tick();
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick();
    assert.equal(store.events(bot.id).filter(e => e.kind === 'memory.updated').length, 1);
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: memory edits in the turn that finishes a task stay with that task, at or before its outcome', async () => {
  const h = setup(), store = new PaStore(h.db);
  const memory = new PaMemory(h.dir);
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool, memory });
  const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions });
  const pause = () => new Promise(resolve => setTimeout(resolve, 15));
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const dir = memory.ensure(bot.id, bot.name);
    const access = new GianToolAccessController(h.tool, h.db);
    const call = (method: string, params: Record<string, unknown>) =>
      access.call(botActor(h, main), { method: method as never, request_id: randomUUID(), idempotency_key: randomUUID(), params });
    engine.start();
    engine.sendUser(bot.id, 'Fix the discount bug; remember how the tests run', 'm-1');
    await tick(); await tick();
    const taskId = ((await call('pa.work', { title: 'Fix the discount bug' })).data as { job_id: string }).job_id;
    // In one turn the bot notes the test command, finishes the task, and
    // notes one more thing after finishing it.
    await pause();
    writeFileSync(join(dir, 'MEMORY.md'), readFileSync(join(dir, 'MEMORY.md'), 'utf8') + 'pa-repo tests run with node --test\n');
    await pause();
    const finished = await call('pa.finish', { job_id: taskId, summary: 'Fixed the divisor; node --test passes.' });
    assert.equal(finished.ok, true, JSON.stringify(finished));
    assert.equal(store.requireBot(bot.id).currentJobId, null, 'finished: no longer the current task');
    await pause();
    writeFileSync(join(dir, 'notes', 'pa-repo.md'), '# pa-repo\nDiscounts are percentages.\n');
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick(); await tick();
    const updated = store.events(bot.id).filter(e => e.kind === 'memory.updated');
    assert.equal(updated.length, 1);
    assert.equal(updated[0]!.jobId, taskId, 'recorded for the task the turn finished');
    const entries = activity.task(bot.id, taskId)!.entries;
    const kinds = entries.map(e => e.kind);
    assert.ok(kinds.includes('memory') && kinds.indexOf('memory') < kinds.indexOf('outcome'), kinds.join(', '));
    const edit = entries.find(e => e.kind === 'memory')!, outcome = entries.find(e => e.kind === 'outcome')!;
    assert.ok(edit.kind === 'memory' && edit.at <= outcome.at, 'shown at or before the outcome');
    assert.deepEqual(edit.kind === 'memory' && edit.files.map(f => [f.path, f.change]),
      [['MEMORY.md', 'modified'], ['notes/pa-repo.md', 'created']]);
    // A later turn about nothing keeps its own edits out of the finished task.
    engine.sendUser(bot.id, 'Thanks', 'm-2');
    await tick(); await tick();
    writeFileSync(join(dir, 'notes', 'misc.md'), '# Misc\n');
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick(); await tick();
    const later = store.events(bot.id).filter(e => e.kind === 'memory.updated');
    assert.equal(later.length, 2);
    assert.equal(later[1]!.jobId, null);
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a Worker result’s summary is one plain line of its final report, not its opening words; Kimi shell runs are its checks', async () => {
  const h = setup(), store = new PaStore(h.db);
  const candidate={agentId:AGENT.id,agentName:AGENT.name,model:'sonnet',effort:'high',
    config:{model:'sonnet',thinking_effort:'high'}, reasons:['fixture']};
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool,
    router:{select:async()=>candidate,candidates:async()=>[candidate]} as unknown as PaRouter });
  const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const task = store.createJob({ botId: bot.id, title: 'Fix the discount bug' }).job;
    const access = new GianToolAccessController(h.tool, h.db);
    const delegated = await access.call(botActor(h, main), { method: 'pa.delegate', request_id: randomUUID(), idempotency_key: 'd',
      params: { title: 'Fix discount', spec: 'Fix it', reason: 'r', difficulty: 'simple', job_id: task.id } });
    const { session_id: workerId, assignment_id: assignmentId } = delegated.data as { session_id: string; assignment_id: string };
    const turnId = h.sessions.getActiveTurn(workerId)!.id;
    // The Worker's turn as a Kimi Proxy reports it: an opening message, a
    // failing and a passing `node --test`, then its report.
    const insert = (method: string, data: Record<string, unknown>) => {
      const events = projectNotification('kimi', { jsonrpc: '2.0', method, params: { eventId: randomUUID(), streamId: 's', sequence: 1,
        sessionId: workerId, turnId: 't', sourceTurnId: 'native-t', emittedAt: new Date().toISOString(), data } } as ProxyNotification, workerId, 1);
      assert.ok(events.length && events.every(event => event.display), method + ' is a standard event');
      for (const event of events)
        h.db.prepare('INSERT INTO events (id, session_id, turn_id, call_id, type, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), workerId, turnId, event.call_id, method,
            JSON.stringify({ __gian_event: 2, provider: 'kimi', raw: event.data, display: event.display }), new Date().toISOString());
    };
    const text = (id: string, content: string) => insert('content.completed', { contentId: 'kimi:p:' + id, kind: 'text', format: 'markdown', content });
    const bash = (id: string, status: string, data: Record<string, unknown>) => insert('activity.updated', { activityId: 'kimi:p:' + id,
      kind: 'tool:Bash', title: 'Bash', status, presentation: { type: 'tool', data: { name: 'Bash', ...data } } });
    text('m1', "I'll run the project's tests (node --test), inspect the failing test, then modify price.js with a minimal fix and re-run tests. Running tests now.");
    bash('c1', 'running', { input: '{"' });
    bash('c1', 'failed', { input: { command: 'node --test' }, error: 'ℹ tests 2\nℹ pass 1\nℹ fail 1\nCommand failed with exit code: 1.' });
    bash('c2', 'succeeded', { input: { command: 'node --test' }, output: 'ℹ tests 2\nℹ pass 2\nℹ fail 0\n' });
    text('m2', [
      'Summary of actions and results', '', 'What I ran', '- Ran the project\'s tests: `node --test`', '- Made a minimal fix in **price.js**', '',
      'Final exit status and totals', '- Final `node --test` exit: success', '- Totals: 2 tests, 2 passed, 0 failed', '', 'Blockers or notes', '- None.',
    ].join('\n'));
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick();
    engine.start();
    for (let i = 0; i < 200 && !store.events(bot.id).find(e => e.kind === 'worker.completed')?.deliveryId; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      engine.wake();
    }
    const result = store.events(bot.id).find(e => e.kind === 'worker.completed')!;
    assert.equal(result.payload.summary, 'Final node --test exit: success; Totals: 2 tests, 2 passed, 0 failed');
    assert.match(String(result.payload.report), /^I'll run the project's tests[\s\S]*Blockers or notes/, 'the bot still gets the whole report');
    const facts = result.payload.facts as import('@gian/shared').PaWorkerFacts;
    assert.deepEqual(facts.checks, [
      { kind: 'test', command: 'node --test', status: 'failed', passed: 1, failed: 1 },
      { kind: 'test', command: 'node --test', status: 'passed', passed: 2, failed: 0 },
    ]);
    const entry = activity.task(bot.id, task.id)!.entries.find(e => e.kind === 'worker.result')!;
    assert.ok(entry.kind === 'worker.result' && entry.assignmentId === assignmentId);
    assert.equal(entry.kind === 'worker.result' && entry.summary, 'Final node --test exit: success; Totals: 2 tests, 2 passed, 0 failed');
  } finally { await engine.stop(); teardown(h); }
});

test('Bots: a Codex bot’s update_plan in its turn becomes the task’s plan', async () => {
  const h = setup(), store = new PaStore(h.db);
  const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool });
  const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions });
  try {
    const main = await createToolSession(h);
    const bot = botFor(h, store, main);
    const access = new GianToolAccessController(h.tool, h.db);
    engine.start();
    engine.sendUser(bot.id, 'Fix the discount bug. Plan it in three steps.', 'm-1');
    await tick(); await tick();
    const taskId = ((await access.call(botActor(h, main), { method: 'pa.work', request_id: randomUUID(), idempotency_key: 'w',
      params: { title: 'Fix the discount bug' } })).data as { job_id: string }).job_id;
    const turn = h.sessions.getActiveTurn(main)!;
    // Codex's `turn/plan/updated`, as its Proxy sends it and the Host stores it.
    const [event] = projectNotification('codex', { jsonrpc: '2.0', method: 'plan.updated', params: {
      eventId: randomUUID(), streamId: 's', sequence: 1, sessionId: main, turnId: 't', sourceTurnId: 'native-t',
      emittedAt: new Date().toISOString(), data: { planId: 'plan:t', steps: [],
        title: 'Plan for the discount bug.\n\n- [x] Reproduce the failing test\n- [ ] Fix the divisor in price.js (in progress)\n- [ ] Re-run node --test' } },
    } as ProxyNotification, main, turn.turn_number);
    h.db.prepare("INSERT INTO events (id, session_id, turn_id, call_id, type, data, created_at) VALUES (?, ?, ?, ?, 'plan.updated', ?, ?)")
      .run(randomUUID(), main, turn.id, event!.call_id,
        JSON.stringify({ __gian_event: 2, provider: 'codex', raw: event!.data, display: event!.display }), new Date().toISOString());
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    await tick(); engine.wake(); await tick(); await tick();
    const detail = activity.task(bot.id, taskId)!;
    assert.deepEqual(detail.plan?.steps, [
      { title: 'Reproduce the failing test', status: 'done' },
      { title: 'Fix the divisor in price.js', status: 'current' },
      { title: 'Re-run node --test', status: 'todo' },
    ]);
    assert.deepEqual(detail.task.currentStep, { index: 2, total: 3, title: 'Fix the divisor in price.js' });
  } finally { await engine.stop(); teardown(h); }
});

test('bot connector MCP scope, confidential sender, atomic rotation and owner revocation', async t => {
  const h = setup();
  const store = new PaStore(h.db);
  const connectors = new PaConnectors(h.db, store, () => assert.fail('record-only connector woke the bot'), new ConnectorFiles(h.dir));
  const engine = new PaEngine({ db:h.db, store, tools:h.tool, sessions:h.sessions, connectors:() => connectors });
  const rpc = await startGianToolRpc({dataDir:h.dir, service:h.tool, connectorIngress:createSocketIngress(connectors)});
  t.after(async () => { await rpc.close(); await engine.stop(); teardown(h); });
  const session = await createToolSession(h);
  const bot = botFor(h, store, session);
  const otherSession = (await h.sessions.createSession({workspace_id:h.workspaceId,executor:'claude'})).id;
  botFor(h, store, otherSession, 'Other bot');
  const access = new GianToolAccessController(h.tool,h.db);
  const actor = botActor(h,session,[...PA_BOT_TOOL_GRANTS]);
  const other = botActor(h,otherSession,[...PA_BOT_TOOL_GRANTS]);
  const logs: unknown[][] = [];
  for (const method of ['log','warn','error','debug','info'] as const)
    t.mock.method(console,method,(...args:unknown[]) => logs.push(args));
  const invoke = (method:typeof actor.grants[number], params:Record<string,unknown>, who=actor, key:string=randomUUID()) =>
    access.call(who,{method,params,request_id:randomUUID(),idempotency_key:key});
  const create = await invoke('pa.connectors.create',{name:'Build Status',description:'CI completions'},actor,'create-build');
  assert.equal(create.ok,true, JSON.stringify(create.error));
  const {binding,example} = create.data as {binding:{id:string;creatorBotId:string}, example:string};
  assert.equal(binding.creatorBotId,bot.id);
  const dir = join(h.dir,'bots',bot.id,'connectors',binding.id);
  const credential = () => {
    const file = join(dir,connectors.version(binding.id)!);
    assert.equal(statSync(file).mode & 0o777,0o600);
    return readFileSync(file,'utf8').trim().split(' ')[2]!;
  };
  const old = credential();
  const send = () => promisify(execFile)('/bin/sh',['-c',example]);
  assert.equal(JSON.parse((await send()).stdout).duplicate,false);
  const args = {binding_id:binding.id};
  assert.deepEqual((await invoke('pa.connectors.list',{},other)).data,{bindings:[]});
  assert.equal((await invoke('pa.connectors.rotate',args,other)).ok,false);
  assert.deepEqual((await invoke('pa.connectors.revoke',args,other)).data,{revoked:false});
  assert.equal((await invoke('pa.connectors.list',{}, {...actor,grants:['pa.progress']})).error?.code,'PERMISSION_DENIED');
  // Stage succeeds, but SQLite refuses the switch. Both the existing sender and
  // the credential digest must still refer to the previous committed generation.
  h.db.exec("CREATE TRIGGER reject_rotation BEFORE UPDATE OF token_hash ON pa_connectors BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  assert.equal((await invoke('pa.connectors.rotate',args)).ok,false);
  h.db.exec('DROP TRIGGER reject_rotation');
  assert.equal(credential(), old);
  assert.equal(JSON.parse((await send()).stdout).duplicate,true);
  const rotated = await invoke('pa.connectors.rotate',args,actor,'rotate-build');
  assert.equal(rotated.ok,true,JSON.stringify(rotated.error));
  const current = credential();
  assert.notEqual(current,old);
  assert.throws(() => connectors.receive(old,{}),/Invalid connector credential/);
  assert.equal(JSON.parse((await send()).stdout).duplicate,true);
  assert.deepEqual((await invoke('pa.connectors.rotate',args,actor,'rotate-build')).data,rotated.data);
  assert.equal(current,credential());
  const listed = await invoke('pa.connectors.list',{});
  assert.ok(connectors.list(bot.id)[0]!.lastEventAt);
  assert.equal(connectors.revoke(bot.id,binding.id),true);
  assert.throws(() => connectors.receive(current,{}),/Invalid connector credential/);
  assert.equal((await invoke('pa.connectors.create',{name:'  BUILD   STATUS  '})).ok,false);
  const audit = h.db.prepare('SELECT operation,actor FROM pa_connector_audit ORDER BY rowid').all();
  assert.deepEqual(audit,[{operation:'create',actor:'bot'},{operation:'rotate',actor:'bot'},{operation:'revoke',actor:'owner'}]);
  const recorded = JSON.stringify([create,rotated,listed,audit,logs,h.db.prepare('SELECT * FROM tool_requests').all(),sentText(h)]);
  for (const token of [old,current]) assert.ok(!recorded.includes(token), 'credential appeared in public data');
});

for (const costSetting of ['1', '0'] as const) test(costSetting === '1'
  ? 'enabled cost dispatch seeds each accepted native once and carries work through rotation'
  : 'cost kill switch restores the full prompt on every turn without recording a seed', async t => {
  const before = process.env.GIAN_BOT_COST_V1;
  process.env.GIAN_BOT_COST_V1 = costSetting;
  t.after(() => {
    if (before === undefined) delete process.env.GIAN_BOT_COST_V1;
    else process.env.GIAN_BOT_COST_V1 = before;
  });
  const { ChannelService } = await import('../src/pa/channel-service.js');
  const h = setup();
  const store = new PaStore(h.db,Date.now,()=>true);
  const memory = new PaMemory(h.dir);
  const engine = new PaEngine({db:h.db,sessions:h.sessions,store,tools:h.tool,memory});
  const channel = new ChannelService(h.db,store,engine,()=>true);
  engine.attachChannel(channel);
  try {
    const main = await createToolSession(h);
    const bot = botFor(h,store,main);
    h.db.prepare('INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES(?,?,?,1)').run('dm',bot.id,main);
    memory.write(bot.id,bot.name,'MEMORY.md','Synthetic private memory');
    const job = store.createJob({botId:bot.id,title:'Verify release'}).job;
    engine.start();
    const send = async (number:number) => {
      engine.sendUser(bot.id,'Check '+number,'cost-'+number);
      await until(() => h.proxy.client.startTurnCalls.length === number);
      await tick();
      return sentText(h);
    };
    const finish = async () => {
      h.proxy.client.fire({method:'turn.completed',params:{sessionId:'proxy-session',data:{status:'completed'}}});
      await tick(); engine.wake(); await tick(); await tick();
    };
    if (costSetting === '0') {
      assert.match(await send(1), /For a status question read pa.status/);
      await finish();
      assert.match(await send(2), /For a status question read pa.status/);
      assert.equal(h.db.prepare('SELECT count(*) FROM pa_native_transitions').pluck().get(), 0);
      assert.equal(h.db.prepare('SELECT count(*) FROM pa_native_seed_receipts').pluck().get(), 0);
      return;
    }
    assert.match(await send(1), /Synthetic private memory/);
    const first = h.sessions.getSession(main).native_session_id;
    assert.ok(first);
    const saved = () => h.db.prepare('SELECT native_id,continuation,accepted_receipt,pending_prompt FROM pa_native_transitions ORDER BY rowid')
      .all() as {native_id:string;continuation:string;accepted_receipt:string;pending_prompt:string|null}[];
    assert.equal(JSON.parse(saved()[0]!.accepted_receipt).nativeId,first);
    assert.equal(saved()[0]!.pending_prompt,null);
    await finish();
    assert.doesNotMatch(await send(2), /Gian bot rules|Synthetic private memory/);
    await finish();
    h.db.prepare("UPDATE sessions SET context_tokens_used=120000,context_window_tokens=200000,context_usage_updated_at=? WHERE id=?")
      .run(new Date(Date.now()+1000).toISOString(),main);
    const reseed = await send(3);
    assert.match(reseed,/Gian bot rules/);
    assert.ok(reseed.includes(job.id));
    assert.equal(saved().length,2);
    assert.equal(new Set(saved().map(s=>s.native_id)).size,2);
    assert.equal(JSON.parse(saved()[1]!.accepted_receipt).nativeId,h.sessions.getSession(main).native_session_id);
    assert.ok(saved()[1]!.continuation.includes(job.id));
    assert.equal(store.requireBot(bot.id).nativeSessionSeen,saved()[1]!.native_id);
    assert.equal(h.db.prepare('SELECT count(*) FROM pa_dm_dispatches').pluck().get(),3);
  } finally {await engine.stop(); teardown(h);}
});

for (const surface of ['session DM', 'channel post', 'thread reply', 'also-send thread reply'] as const) {
  test(`Bot composer delivers and retains rich input through ${surface}`, async t => {
    const { Hono } = await import('hono');
    const { ChannelService } = await import('../src/pa/channel-service.js');
    const { registerChannelRoutes } = await import('../src/web/routes/pa-channel.js');
    const { writeAttachment } = await import('../src/storage/attachments.js');
    const h = setup();
    const previous = process.env.GIAN_DATA_DIR;
    process.env.GIAN_DATA_DIR = h.dir;
    const store = new PaStore(h.db, Date.now, () => true);
    const engine = new PaEngine({ db: h.db, sessions: h.sessions, store, tools: h.tool });
    t.after(async () => {
      await engine.stop();
      teardown(h);
      if (previous === undefined) delete process.env.GIAN_DATA_DIR;
      else process.env.GIAN_DATA_DIR = previous;
    });
    h.db.prepare('UPDATE workspaces SET path=? WHERE id=?').run(h.dir, h.workspaceId);
    const session = await createToolSession(h);
    const bot = botFor(h, store, session);
    const channel = new ChannelService(h.db, store, engine, () => true);
    engine.attachChannel(channel);
    h.db.prepare('INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES(?,?,?,1)').run('epoch',bot.id,session);
    const dm = channel.dmStamp(bot.id)!;
    const app = new Hono();
    registerChannelRoutes(app, channel);
    const path = '/api/pa/channels/' + dm.channel_id;
    const post = (body: object) => app.request(path + '/messages', {
      method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({epoch: dm.epoch, action:'post', mentionedBotIds: [], ...body}),
    });
    const image = await writeAttachment(session, Buffer.from('synthetic image bytes'), 'image/png');
    const uploadedFile = await writeAttachment(session, Buffer.from('uploaded file'), 'text/plain', 'notes.txt');
    const localPath = join(h.dir, 'review.md');
    writeFileSync(localPath, 'working tree file content');
    const paste = 'a complete pasted paragraph\n'.repeat(450) + 'last line';
    const markdown = '**Please review**';
    const contexts = [
      {type:'pastedText', id:'paste', text:paste, lineCount:451, byteSize:Buffer.byteLength(paste)},
      {type:'file', id:'path', path:localPath, name:'review.md'},
    ];
    const document = {version:1, segments:[
      {type:'text', text:markdown},
      {type:'reference', id:'photo', referenceType:'attachment', label:'screenshot'},
      {type:'reference', id:'upload', referenceType:'attachment', label:'notes.txt'},
      {type:'reference', id:'paste', referenceType:'context', label:'large paste'},
      {type:'reference', id:'path', referenceType:'context', label:'review.md'},
    ]};
    const rich = {text:markdown, items:[{type:'localImage',path:image,name:'screenshot'}, {type:'localFile',path:uploadedFile,name:'notes.txt'}],
      context_items:contexts, composer_document:document};
    const isThread = surface.endsWith('thread reply');
    const alsoSend = surface === 'also-send thread reply';
    let rootId: string | undefined;
    if (isThread) {
      const root = await post({text:'Original topic', clientKey:'root'});
      assert.equal(root.status, 200);
      rootId = (await root.json()).rootId;
    }
    const removed = await post({clientKey:'missing', text:'', context_items:[{...contexts[1],path:join(h.dir,'missing-file')}]});
    assert.equal(removed.status, 400);
    assert.match(JSON.stringify(await removed.json()), /missing-file/);
    const foreign = await writeAttachment('another-session', Buffer.from('private image'), 'image/png');
    const denied = await post({clientKey:'foreign', text:'', items:[{type:'localImage',path:foreign}]});
    assert.equal(denied.status, 400);
    assert.equal(store.findEvent(bot.id,'user','foreign'), null);
    if (surface === 'session DM') {
      const receipt = await call(h, 'session.send', {session_id:session, ...rich}, 'owner-send');
      assert.equal(receipt.ok, true, JSON.stringify(receipt.error));
    } else {
      const receipt = await post({...rich, clientKey:'owner-send', ...(isThread ? {action:'reply',rootId,alsoSend} : {})});
      assert.equal(receipt.status, 200, await receipt.text());
    }
    if (isThread) {
      // The root is a separate genuine owner turn. Finish it before observing the reply turn.
      engine.start();
      await until(() => h.proxy.client.startTurnCalls.length === 1);
      h.proxy.client.fire({method:'turn.completed',params:{sessionId:'proxy-session',data:{status:'completed'}}});
      engine.wake();
    } else engine.start();
    await until(() => h.proxy.client.startTurnCalls.length === (isThread ? 2 : 1));
    const provider = h.proxy.client.startTurnCalls.at(-1)!.input;
    assert.ok(provider.some(item => item.type === 'localImage' && item.path === image));
    assert.ok(provider.some(item => item.type === 'localFile' && item.path === uploadedFile));
    const text = provider.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n');
    assert.ok(text.includes(markdown));
    assert.ok(text.includes(JSON.stringify(paste)));
    assert.ok(text.includes(localPath) && text.includes('working tree file content'));
    const timeline = await (await app.request(path+'/history')).json();
    const page = isThread ? await (await app.request(path+'/threads/'+rootId)).json() : timeline;
    const entry = page.items.find((row: {text:string}) => row.text === markdown);
    assert.deepEqual(entry.attachments.map((a: {kind:string}) => a.kind), ['image','file']);
    assert.deepEqual(entry.context_items, contexts);
    assert.deepEqual(entry.composer_document, document);
    assert.equal(timeline.items.some((row:{id:string})=>row.id===entry.id), !isThread || alsoSend);
  });
}

for (const executor of ['claude', 'codex'] as const) {
  test(`B0: Local owner forwards original paths without copying to attachments dir for ${executor} bot`, async t => {
    const { Hono } = await import('hono');
    const { chmod, mkdir, readdir, truncate } = await import('node:fs/promises');
    const { ChannelService } = await import('../src/pa/channel-service.js');
    const { registerChannelRoutes } = await import('../src/web/routes/pa-channel.js');
    const { MAX_ATTACHMENT_BYTES } = await import('../src/storage/attachments.js');
    const h = setup();
    const previous = process.env.GIAN_DATA_DIR;
    process.env.GIAN_DATA_DIR = h.dir;
    const store = new PaStore(h.db, Date.now, () => true);
    const engine = new PaEngine({ db:h.db, store, sessions:h.sessions, tools:h.tool });
    t.after(async () => {
      await engine.stop();
      teardown(h);
      if (previous === undefined) delete process.env.GIAN_DATA_DIR;
      else process.env.GIAN_DATA_DIR = previous;
    });
    const workingTree = join(h.dir, 'project');
    const downloads = join(h.dir, 'Downloads');
    const docsDir = join(downloads, 'spec-folder');
    await mkdir(workingTree);
    await mkdir(downloads);
    await mkdir(docsDir);
    h.db.prepare('UPDATE workspaces SET path=? WHERE id=?').run(workingTree,h.workspaceId);
    const session = await createToolSession(h);
    h.db.prepare('UPDATE sessions SET executor=?,proxy_plugin_id=? WHERE id=?').run(executor,executor,session);
    const bot = botFor(h,store,session);
    const channel = new ChannelService(h.db,store,engine,()=>true);
    engine.attachChannel(channel);
    h.db.prepare('INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES(?,?,?,1)').run('epoch',bot.id,session);
    const app = new Hono();
    registerChannelRoutes(app,channel);
    const path = '/api/pa/channels/'+channel.dmStamp(bot.id)!.channel_id+'/messages';
    const post = (input:object) => app.request(path, {method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({action:'post',epoch:'epoch',text:'**Review**',mentionedBotIds:[],...input})});
    const pdf = join(downloads,'report.pdf');
    const image = join(downloads,'plot.png');
    const notes = join(downloads,'notes.txt');
    const bytes = Buffer.from('%PDF-1.6\n\0synthetic report');
    writeFileSync(pdf,bytes);
    writeFileSync(image,Buffer.from('synthetic image'));
    writeFileSync(notes,'Selected text for the bot');
    const contextFile = (file:string) => ({type:'file',id:'notes',name:'notes.txt',path:file});
    const contextFolder = (dir:string) => ({type:'folder',id:'dir',name:'spec-folder',path:dir});
    const missing = await post({clientKey:'missing',context_items:[contextFile(join(downloads,'missing'))]});
    assert.equal(missing.status,400);
    assert.match(await missing.text(),/missing or unreadable/i);
    const unreadable = join(downloads,'unreadable.pdf');
    writeFileSync(unreadable,bytes);
    await chmod(unreadable,0);
    if (process.getuid?.() !== 0) {
      const denied = await post({clientKey:'unreadable',items:[{type:'localFile',path:unreadable}]});
      assert.equal(denied.status,400);
      assert.match(await denied.text(),/unreadable/i);
    }
    const big = join(downloads,'oversize.pdf');
    writeFileSync(big,'');
    await truncate(big, MAX_ATTACHMENT_BYTES+1);
    const tooLarge = await post({clientKey:'oversize',items:[{type:'localFile',path:pdf},{type:'localFile',path:big}]});
    assert.equal(tooLarge.status,413);
    assert.match(await tooLarge.text(),/too large to attach/i);
    const worker = await call(h,'session.create',{workspace_id:h.workspaceId,agent_id:AGENT.id},'worker');
    const workerSession = (worker.data as {session:{id:string}}).session.id;
    for (const origin of [session,workerSession]) {
      const actor = botActor(h,origin,['session.send']);
      for (const type of ['localFile','localImage']) {
        const rejected = await authorizedCall(h,actor,'session.send',{
          session_id:workerSession,text:'from agent',items:[{type,path:pdf}],
        },'agent-'+origin+type);
        assert.equal(rejected.ok,false);
        assert.match(rejected.error!.message,/invalid session attachment/i);
      }
    }
    const input = {
      clientKey:'picked',
      items:[{type:'localFile',path:pdf,name:'report.pdf'},{type:'localImage',path:image,name:'plot.png'}],
      context_items:[contextFile(notes), contextFolder(docsDir)],
      composer_document: {
        version: 1,
        segments: [
          { type: 'text', text: '**Review**' },
          { type: 'reference', id: 'att-pdf', referenceType: 'attachment', label: 'report.pdf' },
          { type: 'reference', id: 'att-img', referenceType: 'attachment', label: 'image1' },
          { type: 'reference', id: 'notes', referenceType: 'context', label: 'notes.txt', kind: 'file' },
          { type: 'reference', id: 'dir', referenceType: 'context', label: 'spec-folder' },
        ],
      },
    };
    const [first,retry] = await Promise.all([post(input),post(input)]);
    assert.equal(first.status,200, await first.clone().text());
    assert.equal(retry.status,200);
    const receipt = await first.json();
    assert.deepEqual(await retry.json(),receipt);
    const sessionFiles = join(h.dir,'attachments',session);
    const staged = await readdir(sessionFiles).catch(() => []);
    assert.deepEqual(staged, [], 'no files are copied into the session attachments store');
    engine.start();
    await until(()=>h.proxy.client.startTurnCalls.length===1);
    assert.equal(h.proxy.client.startTurnCalls.length,1);
    const blocks = h.proxy.client.startTurnCalls[0]!.input;
    const text = blocks.flatMap(i=>i.type==='text' ? [i.text] : []).join('\n');
    assert.ok(text.includes('Selected text for the bot'));
    assert.ok(text.includes(notes));
    assert.ok(text.includes(docsDir));
    const images = blocks.filter(i=>i.type==='localImage');
    assert.equal(images.length,1);
    assert.equal(images[0]!.path, image, 'provider receives original image path');
    const localFiles = blocks.filter(i=>i.type==='localFile');
    if (executor === 'claude') {
      assert.equal(localFiles.length,1);
      assert.equal(localFiles[0]!.path, pdf, 'claude receives original file path');
    } else {
      assert.equal(localFiles.length,0, 'codex downgrades localFile to text reference');
      assert.ok(text.includes(pdf), 'codex text reference carries original file path');
    }
    assert.deepEqual(await readdir(sessionFiles).catch(() => []), [], 'still no copies after dispatch');
  });
}

test('B1: attachment-only and context-only sends with empty text reach the provider on all owner paths', async t => {
  const { Hono } = await import('hono');
  const { ChannelService } = await import('../src/pa/channel-service.js');
  const { registerPaRoutes } = await import('../src/web/routes/pa.js');
  const { writeAttachment } = await import('../src/storage/attachments.js');
  const h = setup();
  const previous = process.env.GIAN_DATA_DIR;
  process.env.GIAN_DATA_DIR = h.dir;
  const store = new PaStore(h.db, Date.now, () => true);
  const engine = new PaEngine({ db:h.db, store, sessions:h.sessions, tools:h.tool });
  t.after(async () => {
    await engine.stop();
    teardown(h);
    if (previous === undefined) delete process.env.GIAN_DATA_DIR;
    else process.env.GIAN_DATA_DIR = previous;
  });
  const session = await createToolSession(h);
  const bot = botFor(h, store, session);
  const channel = new ChannelService(h.db, store, engine, () => true);
  engine.attachChannel(channel);
  h.db.prepare('INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES(?,?,?,1)').run('epoch', bot.id, session);
  const app = new Hono();
  registerPaRoutes(app, {
    channel, store, engine, sessions: h.sessions, broadcaster: h.broadcaster,
    listAgents: () => [{ id: AGENT.id, name: AGENT.name }], connectors: null,
  });
  const dm = channel.dmStamp(bot.id)!;
  const clip = await writeAttachment(session, Buffer.from('png-bytes'), 'image/png', 'shot.png');

  // 1. 0.7.4 DM post with empty text + clipboard image only
  const r1 = await app.request(`/api/pa/channels/${dm.channel_id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ epoch: dm.epoch, action: 'post', text: '', clientKey: 'b1-dm', mentionedBotIds: [], items: [{ type: 'localImage', path: clip, name: 'shot.png' }] }),
  });
  assert.equal(r1.status, 200, await r1.clone().text());
  const { rootId } = await r1.json();

  // 2. 0.7.4 Thread reply (alsoSend: true) with empty text + pastedText only
  const paste = 'empty-text folded paste\nline2';
  const r2 = await app.request(`/api/pa/channels/${dm.channel_id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      epoch: dm.epoch, action: 'reply', rootId, alsoSend: true, text: '   ', clientKey: 'b1-thread', mentionedBotIds: [],
      context_items: [{ type: 'pastedText', id: 'p1', text: paste, lineCount: 2, byteSize: Buffer.byteLength(paste) }],
    }),
  });
  assert.equal(r2.status, 200, await r2.clone().text());

  // 3. 0.7.3 flat/channel bot /messages with empty text + image only
  const r3 = await app.request(`/api/pa/bots/${bot.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'b1-bot-msg', text: '', items: [{ type: 'localImage', path: clip, name: 'shot.png' }] }),
  });
  assert.equal(r3.status, 202, await r3.clone().text());

  engine.start();
  for (let turn = 1; turn <= 3; turn++) {
    await until(() => h.proxy.client.startTurnCalls.length === turn);
    h.proxy.client.fire({ method: 'turn.completed', params: { sessionId: 'proxy-session', data: { status: 'completed' } } });
    engine.wake();
  }
  assert.equal(h.proxy.client.startTurnCalls.length, 3);
  assert.ok(h.proxy.client.startTurnCalls[0]!.input.some(i => i.type === 'localImage' && i.path === clip));
  const replyText = h.proxy.client.startTurnCalls[1]!.input.flatMap(i => i.type === 'text' ? [i.text] : []).join('\n');
  assert.ok(replyText.includes('empty-text folded paste'));
  assert.ok(h.proxy.client.startTurnCalls[2]!.input.some(i => i.type === 'localImage' && i.path === clip));
});

test('B2: read-only entry attachment routes enforce owner scope, exact ref, images-only for disk paths, and 404 on missing', async t => {
  const { Hono } = await import('hono');
  const { readdir } = await import('node:fs/promises');
  const { ChannelService } = await import('../src/pa/channel-service.js');
  const { ChannelProjection } = await import('../src/pa/channel-projection.js');
  const { registerPaRoutes } = await import('../src/web/routes/pa.js');
  const { writeAttachment } = await import('../src/storage/attachments.js');
  const h = setup();
  const previous = process.env.GIAN_DATA_DIR;
  process.env.GIAN_DATA_DIR = h.dir;
  const store = new PaStore(h.db, Date.now, () => true);
  const engine = new PaEngine({ db:h.db, store, sessions:h.sessions, tools:h.tool });
  t.after(async () => {
    await engine.stop();
    teardown(h);
    if (previous === undefined) delete process.env.GIAN_DATA_DIR;
    else process.env.GIAN_DATA_DIR = previous;
  });
  const session = await createToolSession(h);
  const bot = botFor(h, store, session);
  const channel = new ChannelService(h.db, store, engine, () => true);
  engine.attachChannel(channel);
  h.db.prepare('INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES(?,?,?,1)').run('epoch', bot.id, session);
  const app = new Hono();
  registerPaRoutes(app, {
    channel, store, engine, sessions: h.sessions, broadcaster: h.broadcaster,
    listAgents: () => [{ id: AGENT.id, name: AGENT.name }], connectors: null,
  });
  const dm = channel.dmStamp(bot.id)!;

  const clipBytes = Buffer.from('clipboard-png-data');
  const clipPath = await writeAttachment(session, clipBytes, 'image/png', 'clip.png');
  const diskPngBytes = Buffer.from('disk-png-data');
  const diskPng = join(h.dir, 'photo.png');
  const diskPdf = join(h.dir, 'manual.pdf');
  const diskTxtAsImg = join(h.dir, 'sneaky.txt');
  writeFileSync(diskPng, diskPngBytes);
  writeFileSync(diskPdf, Buffer.from('%PDF-1.4'));
  writeFileSync(diskTxtAsImg, 'not an image');

  const post = await app.request(`/api/pa/channels/${dm.channel_id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      epoch: dm.epoch, action: 'post', text: 'check', clientKey: 'b2-post', mentionedBotIds: [],
      items: [
        { type: 'localImage', path: clipPath, name: 'clip.png' },
        { type: 'localImage', path: diskPng, name: 'photo.png' },
        { type: 'localFile', path: diskPdf, name: 'manual.pdf' },
        { type: 'localImage', path: diskTxtAsImg, name: 'sneaky.txt' },
      ],
    }),
  });
  assert.equal(post.status, 200, await post.clone().text());
  const { entryId } = await post.json();

  // Also record a bot-authored message with an attachment ref to verify non-owner rejection
  const botEntryId = h.db.transaction(() =>
    new ChannelProjection(h.db).assistant(
      dm.epoch, 'assistant:t1:1:assistant:m1', Date.now(), bot.id, null, 'bot reply', false,
      [{ ref: clipPath.split('/').pop()!, name: 'clip.png', kind: 'image' }],
    ),
  )();

  const history = await (await app.request(`/api/pa/channels/${dm.channel_id}/history`)).json();
  const row = history.items.find((item: { id: string }) => item.id === entryId);
  assert.equal(row.attachments.length, 4);
  const [clipRef, diskPngRef, diskPdfRef, diskTxtRef] = row.attachments.map((a: { ref: string }) => a.ref);

  for (const base of [
    `/api/pa/channels/${dm.channel_id}/entries/${entryId}/attachments`,
    `/api/pa/bots/${bot.id}/entries/${entryId}/attachments`,
  ]) {
    // Allowed upload-store image
    const okClip = await app.request(`${base}/${clipRef}`);
    assert.equal(okClip.status, 200);
    assert.equal(okClip.headers.get('content-type'), 'image/png');
    assert.equal(okClip.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await okClip.arrayBuffer()), clipBytes);

    // Allowed path-forwarded image (streamed without copying)
    const okDisk = await app.request(`${base}/${diskPngRef}`);
    assert.equal(okDisk.status, 200);
    assert.equal(okDisk.headers.get('content-type'), 'image/png');
    assert.equal(okDisk.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await okDisk.arrayBuffer()), diskPngBytes);

    // Non-image disk path (localFile & localImage with non-image extension) -> 415
    assert.equal((await app.request(`${base}/${diskPdfRef}`)).status, 415);
    assert.equal((await app.request(`${base}/${diskTxtRef}`)).status, 415);

    // Unknown ref -> 404
    assert.equal((await app.request(`${base}/does-not-exist.png`)).status, 404);
  }

  // Non-owner (bot-authored) entry -> 404 on both routes
  assert.equal((await app.request(`/api/pa/channels/${dm.channel_id}/entries/${botEntryId}/attachments/${clipRef}`)).status, 404);
  assert.equal((await app.request(`/api/pa/bots/${bot.id}/entries/${botEntryId}/attachments/${clipRef}`)).status, 404);

  // Missing disk file after send -> 404
  rmSync(diskPng);
  assert.equal((await app.request(`/api/pa/channels/${dm.channel_id}/entries/${entryId}/attachments/${diskPngRef}`)).status, 404);
  assert.equal((await app.request(`/api/pa/bots/${bot.id}/entries/${entryId}/attachments/${diskPngRef}`)).status, 404);

  // Confirm only the single clipboard image exists in the upload store (disk files never copied)
  const storeFiles = await readdir(join(h.dir, 'attachments', session));
  assert.equal(storeFiles.length, 1);
});

test('B3 & B4: 2 MiB limit on owner message/reply routes, ~/ expansion, and directory-as-file promotion', async t => {
  const { Hono } = await import('hono');
  const { mkdir, readdir } = await import('node:fs/promises');
  const { homedir } = await import('node:os');
  const { ChannelService } = await import('../src/pa/channel-service.js');
  const { registerPaRoutes } = await import('../src/web/routes/pa.js');
  const h = setup();
  const previousData = process.env.GIAN_DATA_DIR;
  const previousHome = process.env.HOME;
  const fakeHome = join(h.dir, 'fake-home');
  await mkdir(join(fakeHome, 'docs'), { recursive: true });
  process.env.GIAN_DATA_DIR = h.dir;
  process.env.HOME = fakeHome;
  const store = new PaStore(h.db, Date.now, () => true);
  const engine = new PaEngine({ db:h.db, store, sessions:h.sessions, tools:h.tool });
  t.after(async () => {
    await engine.stop();
    teardown(h);
    if (previousData === undefined) delete process.env.GIAN_DATA_DIR;
    else process.env.GIAN_DATA_DIR = previousData;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  assert.equal(homedir(), fakeHome);
  const session = await createToolSession(h);
  const bot = botFor(h, store, session);
  const channel = new ChannelService(h.db, store, engine, () => true);
  engine.attachChannel(channel);
  h.db.prepare('INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES(?,?,?,1)').run('epoch', bot.id, session);
  const app = new Hono();
  registerPaRoutes(app, {
    channel, store, engine, sessions: h.sessions, broadcaster: h.broadcaster,
    listAgents: () => [{ id: AGENT.id, name: AGENT.name }], connectors: null,
  });
  const dm = channel.dmStamp(bot.id)!;

  // B3: > 128 KiB multi-paste payload succeeds on owner channel post, bot /messages, and bot thread reply
  const chunk = 'x'.repeat(60 * 1024);
  const bigPastes = Array.from({ length: 4 }, (_, i) => ({
    type: 'pastedText', id: `p${i}`, text: chunk, lineCount: 1, byteSize: chunk.length,
  }));
  const rBig = await app.request(`/api/pa/channels/${dm.channel_id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ epoch: dm.epoch, action: 'post', text: 'big pastes', clientKey: 'b3-dm', mentionedBotIds: [], context_items: bigPastes }),
  });
  assert.equal(rBig.status, 200, await rBig.clone().text());
  const { rootId } = await rBig.json();

  const rBigBot = await app.request(`/api/pa/bots/${bot.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'b3-bot', text: 'big bot', context_items: bigPastes }),
  });
  assert.equal(rBigBot.status, 202, await rBigBot.clone().text());

  const rBigReply = await app.request(`/api/pa/bots/${bot.id}/threads/${rootId}/replies`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientKey: 'b3-reply', text: 'big reply', context_items: bigPastes }),
  });
  assert.equal(rBigReply.status, 200, await rBigReply.clone().text());

  // Non-message /api/pa/* route still rejects > 128 KiB with 413
  const rTooBigOther = await app.request('/api/pa/bots', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agentId: AGENT.id, name: 'x', instructions: 'a'.repeat(200 * 1024) }),
  });
  assert.equal(rTooBigOther.status, 413);

  // B4: ~/ expansion for localImage & file, plus directory sent as type 'file' promoted to 'folder'
  const tildePng = join(fakeHome, 'docs', 'shot.png');
  const tildeNote = join(fakeHome, 'docs', 'note.md');
  writeFileSync(tildePng, Buffer.from('tilde-png'));
  writeFileSync(tildeNote, 'from home dir');
  const rTilde = await app.request(`/api/pa/channels/${dm.channel_id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      epoch: dm.epoch, action: 'post', text: 'home paths', clientKey: 'b4-tilde', mentionedBotIds: [],
      items: [{ type: 'localImage', path: '~/docs/shot.png', name: 'shot.png' }],
      context_items: [
        { type: 'file', id: 'f1', path: '~/docs/note.md', name: 'note.md' },
        { type: 'file', id: 'd1', path: '~/docs', name: 'docs' },
      ],
    }),
  });
  assert.equal(rTilde.status, 200, await rTilde.clone().text());
  const { entryId } = await rTilde.json();
  const history = await (await app.request(`/api/pa/channels/${dm.channel_id}/history`)).json();
  const row = history.items.find((item: { id: string }) => item.id === entryId);
  assert.equal(row.context_items[0].type, 'file');
  assert.equal(row.context_items[0].path, tildeNote);
  assert.equal(row.context_items[1].type, 'folder', 'directory sent as file is promoted to folder');
  assert.equal(row.context_items[1].path, join(fakeHome, 'docs'));

  // Tilde-expanded localImage streams via B2 read route without copying
  const imgResp = await app.request(`/api/pa/channels/${dm.channel_id}/entries/${entryId}/attachments/${row.attachments[0].ref}`);
  assert.equal(imgResp.status, 200);
  assert.deepEqual(Buffer.from(await imgResp.arrayBuffer()), Buffer.from('tilde-png'));
  assert.deepEqual(await readdir(join(h.dir, 'attachments', session)).catch(() => []), []);
});
