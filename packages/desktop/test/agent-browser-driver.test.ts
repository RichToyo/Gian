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

test('agent-browser uses the pinned binary, CDP endpoint, session and tab pinning', async () => {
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
  assert.deepEqual(command.args.slice(0, 6), ['--cdp', 'ws://127.0.0.1:9000/tab-a', '--session', 'gian-session-a', '--pin-tab', '--json']);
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
  const contents = { debugger: debuggerApi, isDestroyed: () => false };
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
  const contents = { debugger: debuggerApi, isDestroyed: () => false };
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
