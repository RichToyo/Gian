import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ProxyProtocolError, type ProxyNotification } from '@gian/proxy-protocol';
import {
  isProxyRequestTimeout,
  ProtocolV2Client,
  proxyRequestTimeoutError,
} from '../src/proxy/protocol-v2-client.js';
import {
  normalizeProtocolCatalog,
  PROXY_SESSION_RPC_TIMEOUT_MS,
  PROXY_SIDECHAT_RPC_TIMEOUT_MS,
  ProtocolV2Host,
  ProtocolV2SessionClient,
} from '../src/proxy/protocol-v2-session-client.js';

test('Host normalizes 2.1 Special Catalog ids for existing internal config projections', () => {
  const catalog = normalizeProtocolCatalog({
    catalogRevision: 'rev-21',
    input: [{ type: 'text' }],
    configOptions: [
      { id: 'native-model', displayName: 'Model', binding: 'turn', control: 'select', required: false, defaultValue: 'm', choices: [{ value: 'm', displayName: 'M' }] },
      { id: 'native-thinking', displayName: 'Thinking', binding: 'turn', control: 'select', required: false, defaultValue: 'high', choices: [{ value: 'high', displayName: 'High' }] },
      { id: 'native-fast', displayName: 'Fast', binding: 'turn', control: 'boolean', required: false, defaultValue: false },
      { id: 'native-approval', displayName: 'Approval', binding: 'turn', control: 'select', required: false, defaultValue: 'ask', choices: [{ value: 'ask', displayName: 'Ask' }] },
    ],
    specialCatalogs: {
      model: 'native-model',
      thinking: 'native-thinking',
      fast: 'native-fast',
      approvalMode: 'native-approval',
    },
    slashCommands: [],
  });
  assert.deepEqual(catalog.configOptions.map(option => [option.id, option.role]), [
    ['native-model', 'model'],
    ['native-thinking', 'effort'],
    ['native-fast', 'fast'],
    ['native-approval', 'approval_mode'],
  ]);
});

test('catalog invalidation keeps Special Catalog roles for an immediate session snapshot', async () => {
  const catalog = normalizeProtocolCatalog({
    catalogRevision: 'rev-21',
    input: [{ type: 'text' }],
    configOptions: [
      { id: 'model', displayName: 'Model', binding: 'turn', control: 'select', required: false, defaultValue: 'k3', choices: [{ value: 'k3', displayName: 'K3' }] },
      { id: 'thinking', displayName: 'Thinking', binding: 'turn', control: 'select', required: false, defaultValue: 'high', choices: [{ value: 'high', displayName: 'High' }] },
      { id: 'mode', displayName: 'Mode', binding: 'turn', control: 'select', required: false, defaultValue: 'yolo', choices: [{ value: 'yolo', displayName: 'YOLO' }] },
    ],
    specialCatalogs: { model: 'model', thinking: 'thinking', approvalMode: 'mode' },
    slashCommands: [],
  });
  let catalogCalls = 0;
  const client = new ProtocolV2SessionClient({
    executor: 'kimi',
    catalog: async () => {
      catalogCalls += 1;
      return catalog;
    },
  } as never, 'session-1');
  await client.catalog();

  client.deliverNotification({
    method: 'catalog.changed',
    params: {
      eventId: 'catalog-event',
      emittedAt: '2026-08-31T09:00:00.000Z',
      data: { reason: 'available-commands', revision: 'rev-22' },
    },
  } as ProxyNotification);
  client.deliverNotification({
    method: 'session.updated',
    params: {
      eventId: 'session-event',
      emittedAt: '2026-08-31T09:00:00.001Z',
      sessionId: 'session-1',
      streamId: 'stream-1',
      data: {
        turnConfigOptions: catalog.configOptions.map(({ role: _role, ...option }) => option),
        turnConfigRevision: 'turn-rev-2',
      },
    },
  } as ProxyNotification);

  const snapshot = client as unknown as {
    turnConfigOptions?: Array<{ id: string; role?: string }>;
  };
  assert.deepEqual(snapshot.turnConfigOptions?.map(option => [option.id, option.role]), [
    ['model', 'model'],
    ['thinking', 'effort'],
    ['mode', 'approval_mode'],
  ]);
  await client.catalog();
  assert.equal(catalogCalls, 2, 'the invalidated catalog still refetches on demand');
});

function fixtureSource(options: { malformedCatalog?: boolean; invalidUtf8Catalog?: boolean } = {}): string {
  return `
import { createInterface } from 'node:readline';
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const emittedAt = '2026-08-10T00:00:00.000Z';
for await (const line of input) {
  const request = JSON.parse(line);
  if (request.jsonrpc !== '2.0' || typeof request.id !== 'string') {
    throw new Error('fixture expected JSON-RPC 2.0 string ids');
  }
  if (request.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
      protocol: { name: 'gian.proxy', version: '2.0' },
      plugin: { id: process.env.GIAN_PLUGIN_ID, name: 'Fixture', version: '7.4.2' },
      process: { scope: 'shared' },
      capabilities: {},
    } }) + '\\n');
  } else if (request.method === 'catalog.list') {
    ${options.invalidUtf8Catalog
      ? "process.stdout.write(Buffer.from([0xc3, 0x28, 0x0a]));"
      : options.malformedCatalog
      ? "process.stdout.write('{bad-json\\n');"
      : "process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { catalogRevision: 'rev-1', input: [{ type: 'text' }], configOptions: [], slashCommands: [] } }) + '\\n');"}
  } else if (request.method === 'session.create') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { session: {
      id: request.params.sessionId,
      nativeSession: { id: 'native-1' },
      streamId: 'stream-1',
      state: 'idle',
      sessionConfig: request.params.config ?? {},
      createdAt: emittedAt,
      updatedAt: emittedAt,
    } } }) + '\\n');
  } else if (request.method === 'turn.start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
      accepted: true,
      turnId: request.params.turnId,
    } }) + '\\n');
    const base = {
      streamId: request.params.streamId,
      sessionId: request.params.sessionId,
      turnId: request.params.turnId,
      sourceTurnId: request.params.turnId,
      emittedAt,
    };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn.started', params: {
      ...base, eventId: 'event-1', sequence: 1, data: {},
    } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'content.delta', params: {
      ...base, eventId: 'event-2', sequence: 2,
      data: { contentId: 'content-1', kind: 'text', delta: 'hello' },
    } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'content.completed', params: {
      ...base, eventId: 'event-3', sequence: 3,
      data: { contentId: 'content-1', kind: 'text', content: 'hello' },
    } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn.completed', params: {
      ...base, eventId: 'event-4', sequence: 4,
      data: { stopReason: 'completed' },
    } }) + '\\n');
  } else if (request.method === 'session.close' || request.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } }) + '\\n');
    if (request.method === 'shutdown') break;
  }
}
`;
}

async function fixtureClient(
  t: TestContext,
  source: string,
): Promise<ProtocolV2Client> {
  const root = await mkdtemp(join(tmpdir(), 'gian-protocol-v2-client-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'proxy.mjs');
  await writeFile(entry, source);
  return new ProtocolV2Client({
    entry,
    pluginId: 'io.gian.fixture',
    pluginVersion: '7.4.2',
    processScope: 'shared',
    dataDir: join(root, 'data'),
    runtimeBin: process.execPath,
    hostVersion: '99.8.7',
  });
}

test('generic protocol v2 client validates JSON-RPC requests, responses, and notifications', async (t) => {
  const client = await fixtureClient(t, fixtureSource());
  const notifications: ProxyNotification[] = [];
  let resolveNotifications!: () => void;
  let sessionFault: Error | undefined;
  const allNotifications = new Promise<void>((resolve) => { resolveNotifications = resolve; });
  client.onSessionFault((error) => {
    sessionFault = error;
    resolveNotifications();
  });
  client.onNotification((notification) => {
    notifications.push(notification);
    if (notifications.length === 4) resolveNotifications();
  });

  const initialized = await client.initialize();
  assert.equal(initialized.plugin.id, 'io.gian.fixture');
  assert.equal(initialized.plugin.version, '7.4.2');
  assert.equal(initialized.protocol.version, '2.0');
  assert.deepEqual(await client.catalog(), {
    catalogRevision: 'rev-1',
    input: [{ type: 'text' }],
    configOptions: [],
    slashCommands: [],
  });

  const created = await client.request<{ session: { streamId: string } }>('session.create', {
    sessionId: 'session-1',
    workspace: { cwd: '/tmp/project', roots: ['/tmp/project'] },
    config: {},
  });
  assert.equal(created.session.streamId, 'stream-1');

  await client.request('turn.start', {
    sessionId: 'session-1',
    streamId: 'stream-1',
    turnId: 'turn-1',
    input: [{ type: 'text', text: 'hello' }],
    config: {},
  });
  try {
    await allNotifications;
    if (sessionFault) throw sessionFault;
    assert.deepEqual(notifications.map((value) => value.method), [
      'turn.started',
      'content.delta',
      'content.completed',
      'turn.completed',
    ]);
    await client.request('session.close', { sessionId: 'session-1', streamId: 'stream-1' });
  } finally {
    await client.shutdown().catch(() => undefined);
  }
  assert.equal(client.isExited(), true);
});

test('generic protocol v2 client treats malformed stdout as a fatal connection error', async (t) => {
  const client = await fixtureClient(t, fixtureSource({ malformedCatalog: true }));
  const exited = new Promise<void>((resolve) => client.onExit(() => resolve()));
  await client.initialize();
  await assert.rejects(client.catalog(), /Invalid JSON|PARSE_ERROR|protocol/i);
  await exited;
  assert.equal(client.isExited(), true);
});

test('generic protocol v2 client treats invalid UTF-8 stdout as fatal', async (t) => {
  const client = await fixtureClient(t, fixtureSource({ invalidUtf8Catalog: true }));
  const exited = new Promise<void>((resolve) => client.onExit(() => resolve()));
  await client.initialize();
  await assert.rejects(client.catalog(), /UTF-8|PARSE_ERROR|protocol/i);
  await exited;
  assert.equal(client.isExited(), true);
});

test('a timed-out request settles, drops its pending record, and its late response is ignored instead of killing the shared Host', async (t) => {
  const source = `
import { createInterface } from 'node:readline';
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
      protocol: { name: 'gian.proxy', version: '2.0' },
      plugin: { id: 'io.gian.fixture', name: 'Fixture', version: '7.4.2' },
      process: { scope: 'shared' },
      capabilities: { 'customization.list': 1 },
    } }) + '\\n');
  } else if (request.method === 'customization.list') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
        kind: request.params.kind,
        status: 'ok',
        completeness: 'configured',
        observedAt: '2026-09-02T00:00:00.000Z',
        items: [],
        truncated: false,
        diagnostics: [],
      } }) + '\\n');
    }, 300);
  } else if (request.method === 'session.get') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: {
      code: -32002, message: 'SESSION_NOT_FOUND',
      data: { domainCode: 'SESSION_NOT_FOUND', retryable: false, details: {} },
    } }) + '\\n');
  } else if (request.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } }) + '\\n');
    break;
  }
}
`;
  const client = await fixtureClient(t, source);
  await client.initialize();

  await assert.rejects(
    client.request('customization.list', { kind: 'skill' }, { timeoutMs: 30 }),
    /did not answer/,
  );
  // The late Response must arrive after the timeout fired.
  await new Promise((resolve) => setTimeout(resolve, 400));

  // The Host (this client) must still be alive and fully usable: the late
  // response was ignored as expected latency, never treated as an orphan
  // protocol violation that kills a shared Proxy serving live sessions.
  assert.equal(client.isExited(), false);
  await assert.rejects(
    client.request('session.get', { sessionId: 'x' }),
    /SESSION_NOT_FOUND/,
  );
  await client.shutdown().catch(() => undefined);
  assert.equal(client.isExited(), true);
});


test('late responses beyond any tombstone capacity stay harmless; only truly unknown ids are fatal', async (t) => {
  const source = `
import { createInterface } from 'node:readline';
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
      protocol: { name: 'gian.proxy', version: '2.0' },
      plugin: { id: 'io.gian.fixture', name: 'Fixture', version: '7.4.2' },
      process: { scope: 'shared' },
      capabilities: { 'customization.list': 1 },
    } }) + '\\n');
  } else if (request.method === 'customization.list') {
    // req-1 answers 5s late (far past any bounded-tombstone TTL); every
    // other request answers 300ms late — far past its 10ms timeout and after
    // 128+ further timeouts would have evicted any bounded tombstone.
    const delay = request.id === 'req-1' ? 5000 : 300;
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
        kind: request.params.kind, status: 'ok', completeness: 'configured',
        observedAt: '2026-09-02T00:00:00.000Z', items: [], truncated: false, diagnostics: [],
      } }) + '\\n');
    }, delay);
  } else if (request.method === 'session.get') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: {
      code: -32002, message: 'SESSION_NOT_FOUND',
      data: { domainCode: 'SESSION_NOT_FOUND', retryable: false, details: {} },
    } }) + '\\n');
  } else if (request.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } }) + '\\n');
    break;
  }
}
`;
  const client = await fixtureClient(t, source);
  t.after(() => { client.forceKill(); });
  await client.initialize();
  let exited = false;
  client.onExit(() => { exited = true; });

  for (let i = 1; i <= 130; i += 1) {
    await assert.rejects(
      client.request('customization.list', { kind: 'skill' }, { timeoutMs: 10 }),
      /did not answer/,
    );
  }
  // Wait for every late Response (including req-1 at 5s) to arrive.
  await new Promise(resolve => setTimeout(resolve, 5600));
  assert.equal(exited, false, 'a late Response that outlives any bounded tombstone must not kill the Host');
  await assert.rejects(
    client.request('session.get', { sessionId: 'x' }),
    /SESSION_NOT_FOUND/,
  );
  await client.shutdown().catch(() => undefined);
  assert.equal(client.isExited(), true);
});

test('a response id this client never issued is still a fatal protocol violation', async (t) => {
  const source = `
import { createInterface } from 'node:readline';
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
      protocol: { name: 'gian.proxy', version: '2.0' },
      plugin: { id: 'io.gian.fixture', name: 'Fixture', version: '7.4.2' },
      process: { scope: 'shared' },
      capabilities: {},
    } }) + '\\n');
  } else if (request.method === 'session.get') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'req-999999', result: { session: {} } }) + '\\n');
  } else if (request.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } }) + '\\n');
    break;
  }
}
`;
  const client = await fixtureClient(t, source);
  t.after(() => { client.forceKill(); });
  const exited = new Promise<void>((resolve) => client.onExit(() => resolve()));
  await client.initialize();
  await assert.rejects(client.request('session.get', { sessionId: 'x' }), /protocol|violation|no client request/i);
  await exited;
  assert.equal(client.isExited(), true);
});

test('timeoutMs must be a finite positive number', async (t) => {
  const client = await fixtureClient(t, fixtureSource());
  t.after(() => { client.forceKill(); });
  await client.initialize();
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      client.request('session.get', { sessionId: 'x' }, { timeoutMs: bad }),
      /finite positive number/,
    );
  }
  // A positive timeout still applies normally: the fixture never answers
  // session.get, so the timeout settles the request.
  await assert.rejects(
    client.request('session.get', { sessionId: 'x' }, { timeoutMs: 100 }),
    /did not answer session.get within 100ms/,
  );
  await client.shutdown().catch(() => undefined);
});

test('isProxyRequestTimeout marks only client-side timeout rejections', async (t) => {
  // Pure round-trip of the marker used by the Side Chat coordinator's
  // quarantine guard: a Proxy-reported RUNTIME_UNAVAILABLE domain error must
  // never be mistaken for a client-side deadline.
  assert.equal(isProxyRequestTimeout(proxyRequestTimeoutError('io.gian.kimi', 'turn.start', 30_000)), true);
  assert.equal(
    isProxyRequestTimeout(new ProxyProtocolError('RUNTIME_UNAVAILABLE', '[RUNTIME_UNAVAILABLE] wedged', false)),
    false,
  );
  assert.equal(isProxyRequestTimeout(new Error('did not answer')), false);

  const source = `
import { createInterface } from 'node:readline';
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
      protocol: { name: 'gian.proxy', version: '2.0' },
      plugin: { id: 'io.gian.fixture', name: 'Fixture', version: '7.4.2' },
      process: { scope: 'shared' },
      capabilities: { 'customization.list': 1 },
    } }) + '\\n');
  } else if (request.method === 'customization.list') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
        kind: request.params.kind, status: 'ok', completeness: 'configured',
        observedAt: '2026-09-17T00:00:00.000Z', items: [], truncated: false, diagnostics: [],
      } }) + '\\n');
    }, 300);
  } else if (request.method === 'session.get') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: {
      code: -32002, message: 'SESSION_NOT_FOUND',
      data: { domainCode: 'SESSION_NOT_FOUND', retryable: false, details: {} },
    } }) + '\\n');
  } else if (request.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } }) + '\\n');
    break;
  }
}
`;
  const client = await fixtureClient(t, source);
  t.after(() => { client.forceKill(); });
  await client.initialize();
  const timeoutError = await client.request(
    'customization.list',
    { kind: 'skill' },
    { timeoutMs: 30 },
  ).then(() => null, (error: unknown) => error);
  assert.match((timeoutError as Error).message, /did not answer/);
  assert.equal(isProxyRequestTimeout(timeoutError), true);
  const domainError = await client.request('session.get', { sessionId: 'x' }).then(
    () => null,
    (error: unknown) => error,
  );
  assert.match((domainError as Error).message, /SESSION_NOT_FOUND/);
  assert.equal(isProxyRequestTimeout(domainError), false);
  await client.shutdown().catch(() => undefined);
});

test('session/turn/sidechat RPCs carry bounded deadlines', async () => {
  // Unit-level wiring proof: every session/sidechat control RPC passes the
  // production deadline to the bounded client request. The client-side
  // timeout mechanics themselves (settle, late-response watermark) are
  // covered by the fixture-based tests above.
  const calls: Array<{ method: string; params?: unknown; options?: { timeoutMs?: number } }> = [];
  const sessionSnapshot = {
    id: 'session-1',
    streamId: 'stream-1',
    state: 'idle',
    createdAt: '2026-09-17T00:00:00.000Z',
    updatedAt: '2026-09-17T00:00:00.000Z',
  };
  const sidechatSnapshot = {
    id: 'sc-1',
    parentSessionId: 'session-1',
    streamId: 'stream-sc-1',
    state: 'idle',
    resumeRef: { id: 'ref-1' },
    anchor: { type: 'empty' },
    sessionConfig: {},
    createdAt: '2026-09-17T00:00:00.000Z',
    updatedAt: '2026-09-17T00:00:00.000Z',
  };
  const results: Record<string, unknown> = {
    'session.create': { session: sessionSnapshot },
    'sidechat.create': { sidechat: sidechatSnapshot },
    'sidechat.resume': { sidechat: sidechatSnapshot },
    'sidechat.close': { ok: true, sidechatId: 'sc-1', providerDataDeleted: true },
  };
  const host = {
    pluginId: 'io.gian.fixture',
    executor: 'kimi' as const,
    initialize: async () => ({ capabilities: {} }),
    catalog: async () => ({
      catalogRevision: 'rev-1',
      input: [{ type: 'text' }],
      configOptions: [],
      slashCommands: [],
    }),
    request: async (method: string, params: unknown, options?: { timeoutMs?: number }) => {
      calls.push({ method, params, options });
      return results[method] ?? {};
    },
    createSessionClient: (sessionId: string) => (
      new ProtocolV2SessionClient(host as never, sessionId)
    ),
  };
  const session = new ProtocolV2SessionClient(host as never, 'session-1');
  await session.createSession({ cwd: '/tmp/project' });
  await session.startTurn({
    sessionId: 'session-1',
    turnId: 'turn-1',
    input: [{ type: 'text', text: 'hi' }],
    config: {},
  });
  await session.interruptTurn();
  await session.resolveCatalog({ catalogRevision: 'rev-1', sessionConfig: {}, turnConfig: {} });
  await session.resolveCatalog({ catalogRevision: 'rev-1', sessionConfig: {}, turnConfig: {} }, 'global');
  assert.equal((calls.filter(call => call.method === 'catalog.resolve')[0]?.params as { sessionId: string }).sessionId, 'session-1');
  assert.equal((calls.filter(call => call.method === 'catalog.resolve')[1]?.params as { sessionId?: string }).sessionId, undefined);
  await session.respondInteraction({
    sessionId: 'session-1',
    interactionId: 'int-1',
    responseId: 'resp-1',
    actionId: 'allow_once',
    values: {},
  });
  await session.createSidechat({ sidechatId: 'sc-1' });
  await session.resumeSidechat({ sidechatId: 'sc-1', resumeRef: { id: 'ref-1' } });
  await session.closeSidechat({ sidechatId: 'sc-1', resumeRef: { id: 'ref-1' } });

  const deadlineFor = (method: string) => calls.filter((call) => call.method === method)
    .map((call) => call.options?.timeoutMs);
  assert.deepEqual(deadlineFor('session.create'), [PROXY_SESSION_RPC_TIMEOUT_MS]);
  assert.deepEqual(deadlineFor('turn.start'), [PROXY_SESSION_RPC_TIMEOUT_MS]);
  assert.deepEqual(deadlineFor('turn.interrupt'), [PROXY_SESSION_RPC_TIMEOUT_MS]);
  assert.deepEqual(deadlineFor('catalog.resolve'), [PROXY_SESSION_RPC_TIMEOUT_MS, PROXY_SESSION_RPC_TIMEOUT_MS]);
  assert.deepEqual(deadlineFor('interaction.respond'), [PROXY_SESSION_RPC_TIMEOUT_MS]);
  assert.deepEqual(deadlineFor('sidechat.create'), [PROXY_SIDECHAT_RPC_TIMEOUT_MS]);
  assert.deepEqual(deadlineFor('sidechat.resume'), [PROXY_SIDECHAT_RPC_TIMEOUT_MS]);
  assert.deepEqual(deadlineFor('sidechat.close'), [PROXY_SIDECHAT_RPC_TIMEOUT_MS]);
});


test('rejected turn configuration leaves the attached client idle without a phantom interrupt target', async () => {
  const calls: string[] = [];
  const client = new ProtocolV2SessionClient({
    pluginId: 'kimi', executor: 'kimi',
    request: async (method: string) => {
      calls.push(method);
      throw new ProxyProtocolError('CONFIG_VALUE_INVALID', 'thinking was not advertised', 'request');
    },
  } as never, 'sc-config');
  client.attachFromSnapshot('stream-sc-config');
  await assert.rejects(client.startTurn({
    sessionId: 'sc-config', turnId: 'rejected-turn',
    input: [{ type: 'text', text: 'test' }], config: { thinking: 'on' },
  }), /thinking was not advertised/);
  const snapshot = (client as unknown as { currentSession(): { state: string } }).currentSession();
  assert.equal(snapshot.state, 'idle');
  await assert.rejects(client.interruptTurn(), /active turn/i);
  assert.deepEqual(calls, ['turn.start']);
});

test('late session.create success triggers best-effort orphan session.close without closing actively reattached sessions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gian-v2-late-orphan-'));
  const entry = join(dir, 'fixture-proxy.mjs');
  const closedLog = join(dir, 'closed.json');
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const source = `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const closed = [];
const sessions = new Map();
const now = '2026-12-12T00:00:00.000Z';
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {
      protocol: { name: 'gian.proxy', version: '2.0' },
      plugin: { id: 'io.gian.fixture', name: 'Fixture', version: '7.4.2' },
      process: { scope: 'shared' },
      capabilities: {},
    } }) + '\\n');
  } else if (req.method === 'catalog.list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {
      catalogRevision: 'rev-1', input: [{ type: 'text' }], configOptions: [], slashCommands: [],
    } }) + '\\n');
  } else if (req.method === 'session.create') {
    const { sessionId } = req.params;
    const count = (sessions.get('count:' + sessionId) ?? 0) + 1;
    sessions.set('count:' + sessionId, count);
    const isSlow = count === 1;
    const streamId = isSlow ? 'stream-late-' + sessionId : 'stream-fast-' + sessionId;
    const respond = () => {
      sessions.set(sessionId, streamId);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {
        session: { id: sessionId, streamId, state: 'idle', sessionConfig: {}, createdAt: now, updatedAt: now },
      } }) + '\\n');
    };
    if (isSlow) setTimeout(respond, 180);
    else respond();
  } else if (req.method === 'session.close') {
    closed.push({ sessionId: req.params.sessionId, streamId: req.params.streamId });
    writeFileSync(${JSON.stringify(closedLog)}, JSON.stringify(closed));
    sessions.delete(req.params.sessionId);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { ok: true } }) + '\\n');
  } else if (req.method === 'shutdown') {
    writeFileSync(${JSON.stringify(closedLog)}, JSON.stringify(closed));
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { ok: true } }) + '\\n');
    break;
  }
}
`;
  await writeFile(entry, source, 'utf8');
  const logs: string[] = [];
  const host = new ProtocolV2Host({
    entry,
    pluginId: 'io.gian.fixture',
    pluginVersion: '7.4.2',
    processScope: 'shared',
    dataDir: dir,
    hostVersion: '0.7.8',
    log: (m) => logs.push(m),
  });
  t.after(() => host.forceKill());
  await host.initialize();
  await host.catalog();

  // Case 1: session.create times out and stays unattached -> late success triggers best-effort session.close.
  await assert.rejects(
    host.request(
      'session.create',
      { sessionId: 's-orphan', workspace: { cwd: dir, roots: [dir] }, config: {} },
      { timeoutMs: 30 },
    ),
    (err: unknown) => isProxyRequestTimeout(err),
  );

  // Case 2: session.create times out, THEN the Host attaches s-active before the late response arrives.
  const activeClient = host.createSessionClient('s-active');
  await assert.rejects(
    host.request(
      'session.create',
      { sessionId: 's-active', workspace: { cwd: dir, roots: [dir] }, config: {} },
      { timeoutMs: 30 },
    ),
    (err: unknown) => isProxyRequestTimeout(err),
  );
  await activeClient.createSession({ cwd: dir });
  assert.equal(activeClient.streamId(), 'stream-fast-s-active');

  // Wait for both late responses (180ms) and best-effort cleanup to settle.
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(host.isExited(), false, 'shared proxy must remain alive');
  assert.equal(activeClient.hasAttachedSession(), true, 'actively reattached session must remain attached');

  await host.shutdown().catch(() => undefined);
  const { readFile } = await import('node:fs/promises');
  const closed = JSON.parse(await readFile(closedLog, 'utf8')) as Array<{ sessionId: string; streamId: string }>;
  assert.deepEqual(closed, [{ sessionId: 's-orphan', streamId: 'stream-late-s-orphan' }]);
  assert.ok(logs.some((line) => line.includes('skipped orphan cleanup') && line.includes('s-active')));
});

test('unattached session.create CONFLICT self-heals via bounded session.get probe + session.close + single retry', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gian-v2-conflict-heal-'));
  const entry = join(dir, 'fixture-conflict-proxy.mjs');
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const source = `
import { createInterface } from 'node:readline';
const now = '2026-12-12T00:00:00.000Z';
const orphans = new Map([
  ['s-healable', { streamId: 'stream-orphan-1', token: 'old-token' }],
  ['s-stuck', { streamId: 'stream-stuck-1', token: 'old-token', sticky: true }],
]);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {
      protocol: { name: 'gian.proxy', version: '2.0' },
      plugin: { id: 'io.gian.fixture', name: 'Fixture', version: '7.4.2' },
      process: { scope: 'shared' },
      capabilities: {},
    } }) + '\\n');
  } else if (req.method === 'catalog.list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {
      catalogRevision: 'rev-1', input: [{ type: 'text' }], configOptions: [], slashCommands: [],
    } }) + '\\n');
  } else if (req.method === 'session.create') {
    const existing = orphans.get(req.params.sessionId);
    if (existing) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: {
        code: -32004,
        message: 'Session id was reused with different creation parameters.',
        data: { domainCode: 'CONFLICT', retryable: false, details: {} },
      } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {
        session: {
          id: req.params.sessionId,
          streamId: 'stream-fresh-' + req.params.sessionId,
          state: 'idle',
          sessionConfig: {},
          createdAt: now,
          updatedAt: now,
        },
      } }) + '\\n');
    }
  } else if (req.method === 'session.get') {
    const existing = orphans.get(req.params.sessionId);
    if (!existing) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: {
        code: -32002, message: 'Session not found', data: { domainCode: 'SESSION_NOT_FOUND', retryable: false, details: {} },
      } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {
        session: {
          id: req.params.sessionId,
          streamId: existing.streamId,
          state: 'idle',
          sessionConfig: {},
          createdAt: now,
          updatedAt: now,
        },
      } }) + '\\n');
    }
  } else if (req.method === 'session.close') {
    const existing = orphans.get(req.params.sessionId);
    if (existing && existing.streamId === req.params.streamId && !existing.sticky) {
      orphans.delete(req.params.sessionId);
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { ok: true } }) + '\\n');
  } else if (req.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { ok: true } }) + '\\n');
    break;
  }
}
`;
  await writeFile(entry, source, 'utf8');
  const host = new ProtocolV2Host({
    entry,
    pluginId: 'io.gian.fixture',
    pluginVersion: '7.4.2',
    processScope: 'shared',
    dataDir: dir,
    hostVersion: '0.7.8',
  });
  t.after(() => host.forceKill());

  const { openDatabase } = await import('../src/storage/db.js');
  const { SessionHistoryStore } = await import('../src/session/history-store.js');
  const { SessionRepository } = await import('../src/session/repository.js');
  const { ProxySessionCoordinator } = await import('../src/session/proxy-session-coordinator.js');
  const db = openDatabase(dir);
  t.after(() => db.close());

  const coordinator = new ProxySessionCoordinator(
    db,
    { getOrCreate: async (sessionId: string) => host.createSessionClient(sessionId) } as never,
    new SessionRepository(db),
    new SessionHistoryStore(db),
    null,
    {
      onSessionUpdated() {},
      onNotification() {},
      onProxyExit() {},
    } as never,
    dir,
  );

  // 1. Healable orphan: first session.create hits CONFLICT -> probe + close -> 1 retry succeeds.
  const healed = await coordinator.bringUp({
    sessionId: 's-healable',
    executor: 'codex',
    cwd: dir,
  });
  assert.equal(healed.proxySessionId, 's-healable');
  assert.equal(host.createSessionClient('s-healable').streamId(), 'stream-fresh-s-healable');
  assert.equal(host.isExited(), false);

  // 2. Sticky conflict: retries at most once, does NOT infinite-loop, and surfaces the real CONFLICT error.
  await assert.rejects(
    coordinator.bringUp({
      sessionId: 's-stuck',
      executor: 'codex',
      cwd: dir,
    }),
    (error: unknown) =>
      error instanceof ProxyProtocolError
      && error.code === 'CONFLICT'
      && /different creation parameters/i.test(error.message),
  );
  assert.equal(host.isExited(), false);

  // 3. Already-attached session: coordinator must NOT invoke recoverOrphanSession on CONFLICT.
  let recoverCalls = 0;
  let createCalls = 0;
  const attachedCoordinator = new ProxySessionCoordinator(
    db,
    {
      getOrCreate: async () => ({
        isExited: () => false,
        initialize: async () => ({ protocol: { name: 'gian.proxy', version: '2.0' }, plugin: { id: 'io.gian.fixture', name: 'F', version: '1.0.0' }, process: { scope: 'shared' }, capabilities: {} }),
        catalog: async () => ({ catalogRevision: 'r1', input: [{ type: 'text' }], configOptions: [], slashCommands: [] }),
        hasAttachedSession: () => true,
        createSession: async () => {
          createCalls++;
          throw new ProxyProtocolError('CONFLICT', '[CONFLICT] Session id was reused with different creation parameters.', false);
        },
        recoverOrphanSession: async () => {
          recoverCalls++;
          return true;
        },
        onNotification: () => () => {},
        onExit: () => () => {},
      }),
    } as never,
    new SessionRepository(db),
    new SessionHistoryStore(db),
    null,
    { onSessionUpdated() {}, onNotification() {}, onProxyExit() {} } as never,
    dir,
  );
  await assert.rejects(
    attachedCoordinator.bringUp({ sessionId: 's-already-attached', executor: 'codex', cwd: dir }),
    /CONFLICT/,
  );
  assert.equal(recoverCalls, 0);
  assert.equal(createCalls, 1);

  await host.shutdown().catch(() => undefined);
});
