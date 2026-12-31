import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import test from 'node:test';
import { AgentBrowserDriver, boundSnapshot, diffLines, type AgentBrowserExecution } from '../src/agent-browser-driver.js';
import { BrowserAutomationService } from '../src/browser-automation.js';
import type { BrowserController } from '../src/browser-controller.js';
import { BrowserCdpEndpoint } from '../src/browser-cdp-endpoint.js';

function png(width = 640, height = 480): Buffer {
  const value = Buffer.alloc(24);
  value.writeUInt32BE(0x89504e47, 0);
  value.write('IHDR', 12, 'ascii');
  value.writeUInt32BE(width, 16);
  value.writeUInt32BE(height, 20);
  return value;
}

function harness(artifactDirectory = join(tmpdir(), 'unused')) {
  const calls: Array<{ binary: string; args: string[] }> = [];
  const execute = async (binary: string, args: string[]): Promise<AgentBrowserExecution> => {
    calls.push({ binary, args });
    if (args[0] === '--version') return { code: 0, stdout: 'agent-browser 0.45.1\n', stderr: '' };
    const command = args.slice(6);
    if (command[0] === 'snapshot') {
      return { code: 0, stdout: JSON.stringify({ success: true, data: { snapshot: '- button "One" [ref=e1]\n- link "Two" [ref=e2]', refs: { e1: {} } } }), stderr: '' };
    }
    if (command[0] === 'get') return { code: 0, stdout: JSON.stringify({ success: true, data: { url: 'https://example.test/after' } }), stderr: '' };
    if (command[0] === 'screenshot') {
      await writeFile(command[1]!, png());
      return { code: 0, stdout: JSON.stringify({ success: true, data: { path: command[1] } }), stderr: '' };
    }
    if (command[0] === 'eval') return { code: 0, stdout: JSON.stringify({ success: true, data: { result: 42 } }), stderr: '' };
    return { code: 0, stdout: JSON.stringify({ success: true, data: { ok: true } }), stderr: '' };
  };
  const driver = new AgentBrowserDriver({
    cdpEndpoint: tabId => `ws://127.0.0.1:9000/${tabId}`,
    artifactDirectory,
    env: { GIAN_AGENT_BROWSER_BIN: 'agent-browser', PATH: '' },
    execute,
  });
  return { driver, calls };
}

test('agent-browser uses the pinned binary, CDP endpoint and tab pinning, with a helper for each session and tab', async () => {
  const { driver, calls } = harness();
  assert.equal(await driver.available(), true);
  const result = await driver.call('tab-a', 'browser.click', { snapshot_id: 'unused', ref: '@e1' }, { sessionId: 'gian-session-a' })
    .catch(error => error);
  assert.equal(result.code, 'PRECONDITION_FAILED');
  const first = await driver.call('tab-a', 'browser.snapshot', {}, { sessionId: 'gian-session-a' });
  const clicked = await driver.call('tab-a', 'browser.click', { snapshot_id: first.snapshot_id, ref: '@e1' }, { sessionId: 'gian-session-a' });
  assert.equal(clicked.url, 'https://example.test/after');
  const command = calls.find(call => call.args.includes('click'))!;
  assert.equal(command.binary, 'agent-browser');
  const name = command.args[3]!;
  assert.deepEqual(command.args.slice(0, 6), ['--cdp', 'ws://127.0.0.1:9000/tab-a', '--session', name, '--pin-tab', '--json']);
  assert.match(name, /^[0-9a-f]{24}$/);
  const names = async (tab: string, sessionId: string) => {
    await driver.call(tab, 'browser.evaluate', { expression: '1' }, { sessionId });
    return calls.at(-1)!.args[3];
  };
  assert.equal(await names('tab-a', 'gian-session-a'), name);
  assert.equal(new Set([name, await names('tab-b', 'gian-session-a'), await names('tab-a', 'gian-session-b')]).size, 3);
});

test('a click that closes its page is no failure, and a number of another page says what to do', async () => {
  let answer: AgentBrowserExecution = { code: 0, stdout: '{"success":true,"data":{}}', stderr: '' };
  const driver = new AgentBrowserDriver({
    cdpEndpoint: tabId => `ws://127.0.0.1:9000/${tabId}`,
    artifactDirectory: '',
    env: { GIAN_AGENT_BROWSER_BIN: 'agent-browser' },
    execute: async (_binary, args) => {
      if (args[0] === '--version') return { code: 0, stdout: '0.45.1', stderr: '' };
      if (args.includes('get')) return { code: 1, stdout: '{"success":false,"error":"CDP connection failed"}', stderr: '' };
      return answer;
    },
  });
  const actor = { sessionId: 's1' };
  const { snapshot_id } = await driver.call('tab-a', 'browser.snapshot', {}, actor);
  const clicked = await driver.call('tab-a', 'browser.click', { snapshot_id, ref: '@e1' }, actor);
  assert.deepEqual([clicked.clicked, clicked.url], [true, '']);
  answer = { code: 1, stdout: '{"success":false,"error":"Unknown ref: e1"}', stderr: '' };
  await assert.rejects(
    driver.call('tab-a', 'browser.click', { snapshot_id, ref: '@e1' }, actor),
    { code: 'PRECONDITION_FAILED', message: 'Browser snapshot is stale; take a new snapshot' },
  );
});

test('snapshot bounds output and produces a linear diff', () => {
  const bounded = boundSnapshot(Array.from({ length: 50 }, (_, index) => `- item ${index}`).join('\n'), 3);
  assert.equal(bounded.tree.split('\n').length, 3);
  assert.equal(bounded.truncated, true);
  assert.equal(diffLines('a\nb\nc', 'a\nx\nc'), '- b\n+ x');
});

test('scroll, batch and diagnostics return structured results', async () => {
  const { driver, calls } = harness();
  const scrolled = await driver.call('tab-a', 'browser.scroll', { delta_x: -20, delta_y: 100, ref: '@e2' }, { sessionId: 's1' });
  assert.equal(scrolled.status, 'scrolled');
  assert.ok(calls.some(call => call.args.includes('left') && call.args.includes('@e2')));
  const batch = await driver.call('tab-a', 'browser.batch', {
    operations: [{ method: 'browser.evaluate', params: { expression: '40 + 2' } }, { method: 'browser.scroll', params: { delta_y: 5 } }],
  }, { sessionId: 's1' });
  assert.equal((batch.results as Array<{ ok: boolean }>).length, 2);
  assert.ok((batch.results as Array<{ ok: boolean }>).every(result => result.ok));
  const diagnostics = await driver.call('tab-a', 'browser.diagnostics', {}, { sessionId: 's1' });
  assert.deepEqual(Object.keys(diagnostics.diagnostics as object), ['console', 'network', 'errors']);
});

test('screenshot returns a managed artifact and PNG dimensions without base64', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gian-agent-artifacts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { driver } = harness(root);
  const result = await driver.call('tab-a', 'browser.screenshot', {}, { sessionId: 's1' });
  assert.equal(result.width, 640);
  assert.equal(result.height, 480);
  assert.equal(result.mime, 'image/png');
  assert.match(String(result.path), new RegExp(`^${root.replaceAll('/', '\\/')}\\/`));
  assert.equal(result.base64, undefined);
});

test('different sessions execute concurrently without sharing CLI session state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gian-agent-concurrency-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let active = 0;
  let peak = 0;
  const driver = new AgentBrowserDriver({
    cdpEndpoint: tabId => `ws://127.0.0.1/${tabId}`,
    artifactDirectory: root,
    env: { GIAN_AGENT_BROWSER_BIN: 'agent-browser' },
    execute: async (_binary, args) => {
      if (args[0] === '--version') return { code: 0, stdout: '0.45.1', stderr: '' };
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 20));
      active -= 1;
      return { code: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
    },
  });
  await Promise.all([
    driver.call('tab-a', 'browser.evaluate', { expression: '1' }, { sessionId: 'bot-a' }),
    driver.call('tab-b', 'browser.evaluate', { expression: '2' }, { sessionId: 'bot-b' }),
  ]);
  assert.equal(peak, 2);
});

test('BrowserAutomationService reports legacy-cdp when the pinned binary is missing', async () => {
  const controller = {
    listTabs: () => ({ revision: 1, tabs: [] }),
  } as BrowserController;
  const driver = new AgentBrowserDriver({
    cdpEndpoint: () => { throw new Error('not used'); },
    artifactDirectory: tmpdir(),
    env: { PATH: '' },
    execute: async () => ({ code: 1, stdout: '', stderr: 'missing' }),
  });
  const service = new BrowserAutomationService(controller, driver);
  const tabs = await service.call('browser.tabs', {}, { callerId: 'internal-session:s1', sessionId: 's1' });
  assert.equal(tabs.driver, 'legacy-cdp');
  assert.match(tabs.driver_note!, /not found/);
  assert.deepEqual((await service.status()).driver, 'legacy-cdp');
});

test('loopback CDP endpoint bridges only the requested managed tab', async t => {
  const debuggerApi = new EventEmitter() as EventEmitter & {
    attached: boolean;
    attach: () => void;
    detach: () => void;
    isAttached: () => boolean;
    sendCommand: (method: string) => Promise<unknown>;
  };
  debuggerApi.attached = false;
  debuggerApi.attach = () => { debuggerApi.attached = true; };
  debuggerApi.detach = () => { debuggerApi.attached = false; };
  debuggerApi.isAttached = () => debuggerApi.attached;
  debuggerApi.sendCommand = async method => method === 'Runtime.evaluate' ? { result: { value: 7 } } : {};
  const contents = { debugger: debuggerApi, isDestroyed: () => false, getURL: () => 'https://example.test/' };
  const controller = {
    automationPage: (tabId: string) => {
      assert.equal(tabId, 'managed-tab');
      return { contents };
    },
    getState: () => ({ title: 'Managed', url: 'https://example.test/' }),
  } as unknown as BrowserController;
  const endpoint = new BrowserCdpEndpoint(controller);
  await endpoint.start();
  t.after(() => endpoint.close());
  const socket = new WebSocket(endpoint.websocketForTab('managed-tab'));
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('CDP socket failed')), { once: true });
  });
  const response = new Promise<{ id: number; result: { result: { value: number } } }>(resolve => {
    socket.addEventListener('message', event => resolve(JSON.parse(String(event.data))), { once: true });
  });
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '3 + 4' } }));
  assert.equal((await response).result.result.value, 7);
  const targets = new Promise<{ result: { targetInfos: Array<{ targetId: string }> } }>(resolve => {
    socket.addEventListener('message', event => resolve(JSON.parse(String(event.data))), { once: true });
  });
  socket.send(JSON.stringify({ id: 2, method: 'Target.getTargets', params: {} }));
  assert.deepEqual((await targets).result.targetInfos.map(target => target.targetId), ['managed-tab']);
  assert.match(endpoint.websocketForTab('managed-tab'), /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/page\//);
  socket.close();
});

test('the agent-browser bridge scrolls and captures hidden tabs without sending a native wheel event', async t => {
  const commands: string[] = [];
  const debuggerApi = Object.assign(new EventEmitter(), {
    isAttached: () => false,
    attach() {},
    async sendCommand(method: string, params?: Record<string, unknown>) {
      commands.push(method);
      if (method === 'Runtime.evaluate') assert.match(String(params?.expression), /window\.scrollBy.*"top":200/);
      if (method === 'Page.captureScreenshot') return { data: 'frame' };
      return {};
    },
  });
  const contents = { debugger: debuggerApi, isDestroyed: () => false, getURL: () => 'https://example.test/' };
  const endpoint = new BrowserCdpEndpoint({
    automationPage: () => ({ contents, backgroundViewport: { x: 0, y: 0, width: 960, height: 540 } }),
    getState: () => ({ title: 'Hidden', url: 'https://example.test/' }),
  } as unknown as BrowserController);
  await endpoint.start();
  t.after(() => endpoint.close());
  const socket = new WebSocket(endpoint.websocketForTab('background'));
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('CDP socket failed')), { once: true });
  });
  const call = (id: number, method: string, params: Record<string, unknown>) => new Promise(resolve => {
    socket.addEventListener('message', event => resolve(JSON.parse(String(event.data))), { once: true });
    socket.send(JSON.stringify({ id, method, params, sessionId: 'gian-background' }));
  });
  assert.deepEqual(await call(1, 'Input.dispatchMouseEvent', { type: 'mouseWheel', deltaY: 200 }), { id: 1, result: {} });
  assert.deepEqual(await call(2, 'Page.captureScreenshot', { format: 'png' }), { id: 2, result: { data: 'frame' } });
  assert.deepEqual(commands, [
    'Emulation.setDeviceMetricsOverride', 'Runtime.evaluate', 'Emulation.clearDeviceMetricsOverride',
    'Emulation.setDeviceMetricsOverride', 'Page.captureScreenshot', 'Emulation.clearDeviceMetricsOverride',
  ]);
  socket.close();
});

/** The endpoint with one page behind it, and a client that keeps everything it is sent. */
async function endpointFor(t: { after(run: () => unknown): void }, url: string, sendCommand: (method: string, params: Record<string, unknown>) => Promise<unknown>) {
  const debuggerApi = Object.assign(new EventEmitter(), { isAttached: () => false, attach() { steps.push('attach'); }, sendCommand });
  const steps: string[] = [];
  let count = 0;
  const contents = Object.assign(new EventEmitter(), {
    debugger: debuggerApi, isDestroyed: () => false, getURL: () => url,
    loadURL: async (next: string) => { url = next; steps.push(`load ${next}`); },
    navigationHistory: { removeEntryAtIndex: (index: number) => { steps.push(`forget ${index}`); } },
    mainFrame: { framesInSubtree: [{ processId: 1, frameToken: 'main', executeJavaScript: async (code: string) => [1, code.includes('mousedown') ? 0 : count] }] },
  });
  const endpoint = new BrowserCdpEndpoint({
    automationPage: () => ({ contents }), getState: () => ({ title: 'Page', url }),
  } as unknown as BrowserController);
  await endpoint.start();
  t.after(() => endpoint.close());
  const socket = new WebSocket(endpoint.websocketForTab('tab'));
  const messages: Array<Record<string, unknown>> = [];
  socket.addEventListener('message', event => { messages.push(JSON.parse(String(event.data))); });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('CDP socket failed')), { once: true });
  });
  t.after(() => socket.close());
  let id = 0;
  const call = async (method: string, params: Record<string, unknown> = {}) => {
    const own = ++id;
    socket.send(JSON.stringify({ id: own, method, params, sessionId: 'gian-tab' }));
    for (const until = Date.now() + 2_000; Date.now() < until;) {
      const answer = messages.find(message => message['id'] === own);
      if (answer) return answer;
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    throw new Error(`no answer to ${method}`);
  };
  return { contents, debuggerApi, steps, messages, call, arrive: () => { count += 1; } };
}

test('a tab without a page gets a blank document before the client asks, and Back does not lead there', async t => {
  const { steps, contents } = await endpointFor(t, '', async () => ({}));
  assert.deepEqual(steps, ['load about:blank', 'attach']);
  contents.emit('did-navigate');
  contents.emit('did-navigate');
  assert.deepEqual(steps, ['load about:blank', 'attach', 'forget 0']);
  const loaded = await endpointFor(t, 'https://example.test/', async () => ({}));
  assert.deepEqual(loaded.steps, ['attach']);
});

test('events carry the session the client attached to, and Gian\'s own windows stay unseen', async t => {
  const forwarded: string[] = [];
  const { debuggerApi, messages, call } = await endpointFor(t, 'https://example.test/', async method => { forwarded.push(method); return {}; });
  assert.deepEqual((await call('Target.attachToTarget')).result, { sessionId: 'gian-tab' });
  await call('Target.setDiscoverTargets', { discover: true });
  assert.deepEqual(forwarded, []);
  debuggerApi.emit('message', {}, 'Page.loadEventFired', { timestamp: 1 }, '');
  debuggerApi.emit('message', {}, 'Page.loadEventFired', { timestamp: 2 }, 'a frame of its own');
  await call('Page.enable');
  assert.deepEqual(messages.filter(message => message['method']).map(message => message['sessionId']), ['gian-tab', 'a frame of its own']);
});

test('a press or key the page never got comes back as an error, sent once', async t => {
  const sent: unknown[] = [];
  let takes = false;
  const { call, arrive } = await endpointFor(t, 'https://example.test/', async (_method, params) => { sent.push(params['type']); if (takes) arrive(); return {}; });
  const press = await call('Input.dispatchMouseEvent', { type: 'mousePressed' });
  assert.match((press['error'] as { message: string }).message, /did not receive the click/);
  const key = await call('Input.dispatchKeyEvent', { type: 'rawKeyDown' });
  assert.match((key['error'] as { message: string }).message, /did not receive the key/);
  assert.deepEqual(sent.splice(0), ['mousePressed', 'mouseReleased', 'rawKeyDown'], 'no button stays pressed in the page');
  // Gian takes some keys for itself, and a move or a release is no press.
  for (const [method, params] of [
    ['Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 4 }],
    ['Input.dispatchMouseEvent', { type: 'mouseMoved' }],
    ['Input.dispatchMouseEvent', { type: 'mouseReleased' }],
  ] as const) assert.deepEqual((await call(method, params))['result'], {});
  sent.length = 0;
  takes = true;
  assert.deepEqual((await call('Input.dispatchMouseEvent', { type: 'mousePressed' }))['result'], {});
  assert.deepEqual((await call('Input.dispatchMouseEvent', { type: 'mouseReleased' }))['result'], {});
  assert.deepEqual(sent, ['mousePressed', 'mouseReleased'], 'the release of the client itself');
});

test('a page that is busy with the press got it, and the client goes on', async t => {
  const { call, arrive } = await endpointFor(t, 'https://example.test/', async () => { arrive(); return new Promise(() => {}); });
  assert.deepEqual((await call('Input.dispatchMouseEvent', { type: 'mousePressed' }))['result'], {});
});

test('a hidden page: the answer to a move is not waited for, and a wheel becomes a scroll', async t => {
  const sent: unknown[] = [];
  const { call } = await endpointFor(t, 'https://example.test/', async (method, params) => {
    sent.push(params['type'] ?? params['expression']);
    if (method === 'Runtime.evaluate') return { result: { value: true } };
    return new Promise(() => {});
  });
  assert.deepEqual((await call('Input.dispatchMouseEvent', { type: 'mouseMoved' }))['result'], {});
  assert.deepEqual((await call('Input.dispatchMouseEvent', { type: 'mouseWheel', deltaY: 200 }))['result'], {});
  assert.deepEqual(sent, ['mouseMoved', 'document.visibilityState === "hidden"', 'window.scrollBy({"left":0,"top":200,"behavior":"instant"})']);
});

test('a helper of agent-browser is told to end when it has nothing to do', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gian-agent-browser-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = join(directory, 'agent-browser');
  await writeFile(binary, `#!/bin/sh
[ "$1" = --version ] && echo 0.45.1 || printf '{"success":true,"data":{"result":"%s"}}' "$AGENT_BROWSER_IDLE_TIMEOUT_MS"
`, { mode: 0o755 });
  const driver = new AgentBrowserDriver({ cdpEndpoint: () => 'ws://127.0.0.1:9000/tab', artifactDirectory: '', env: { GIAN_AGENT_BROWSER_BIN: binary } });
  assert.equal((await driver.call('tab', 'browser.evaluate', { expression: '1' }, { sessionId: 's1' }) as { value: unknown }).value, '600000');
});
