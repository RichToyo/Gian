import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import test, { after, before, type TestContext } from 'node:test';
import type { GianBrowserTabsSnapshot } from '@gian/shared';
import { BrowserAutomationService } from '../src/browser-automation.js';
import { BROWSER_ACTIVITY_TTL_MS } from '../src/browser-domain.js';

// Exercise the real controller and tab IPC callbacks without starting Electron.
let BrowserController: typeof import('../src/browser-controller.js').BrowserController;
let hooks: ReturnType<typeof registerHooks>;
after(() => hooks.deregister());
before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'electron' && /\/browser-(controller|automation)\.ts$/.test(context.parentURL ?? '')) {
        return { url: import.meta.url, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });

  ({ BrowserController } = await import('../src/browser-controller.js'));
});

export const Menu = {}, WebContentsView = {}, clipboard = {}, net = {}, protocol = {}, screen = {};
export const nativeImage = {
  createFromBuffer: (data: Buffer) => ({
    isEmpty: () => !data.length,
    getSize: () => ({ width: 1280, height: 800 }),
    toPNG: () => data,
  }),
};
export const session = {
  fromPartition: () => Object.assign(new EventEmitter(), {
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
    webRequest: { onBeforeRequest() {} },
    protocol: { isProtocolHandled: () => false, handle() {} },
  }),
};

const actor = { callerId: 'internal-session:a', sessionId: 'a' };

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const updates: GianBrowserTabsSnapshot[] = [];
  const requests: string[] = [];
  const controller = new BrowserController({
    window: new EventEmitter(),
    stateStore: {
      load: () => ({ preferences: { home_page: '', restore_last_page: false }, permissions: [] }),
      save() {},
    },
    extensionStore: { load: () => ({ extensions: [] }) },
    onExtensionsChanged() {},
    onTabsChanged: (snapshot: GianBrowserTabsSnapshot) => updates.push(snapshot),
    onPresentationRequested: (id: string) => requests.push(id),
  } as unknown as ConstructorParameters<typeof BrowserController>[0]);
  t.after(() => controller.destroy());
  controller.navigate = async id => controller.getState(id);
  return { controller, service: new BrowserAutomationService(controller), updates, requests };
}

test('automation never presents a tab, including activate=true, while a user open still presents it', async t => {
  const { controller, service, requests } = setup(t);
  for (const activate of [undefined, true, false]) {
    const { tab } = await service.call('browser.open', { url: 'https://example.test', activate }, actor);
    assert.equal(tab.sourceSessionId, 'a');
    assert.equal(tab.agentActivity?.lastAction, 'browser.open');
    assert.equal(tab.requestedVisible, false);
    await service.call('browser.open', { url: 'https://example.test', tab_id: tab.id, activate }, actor);
  }
  assert.deepEqual(requests, []);
  assert.equal(controller.listTabs().tabs.length, 3);
  const user = controller.createTab({ sourceSessionId: 'a', activate: true });
  assert.deepEqual(requests, [user.id]);
  assert.equal(user.agentActivity, null);
});

test('tab updates carry activity across command releases, renewals and exact idle expiry', async t => {
  const { controller, service, updates } = setup(t);
  const { id } = controller.createTab();
  const latest = () => updates.at(-1)!.tabs[0]!;
  await service.call('browser.diagnostics', { tab_id: id }, actor);
  const initial = latest();
  assert.equal(updates.at(-2)!.tabs[0]!.control, 'controlled');
  assert.equal(initial.control, 'idle');
  assert.deepEqual(initial.agentActivity, {
    active: true, actorId: actor.callerId, sessionId: 'a', lastAction: 'browser.diagnostics',
    updatedAt: 1_000, expiresAt: 13_000,
  });
  t.mock.timers.tick(11_000);
  await service.call('browser.open', { tab_id: id, url: 'https://example.test' }, actor);
  assert.equal(latest().agentActivity?.lastAction, 'browser.open');
  assert.equal(latest().agentActivity?.updatedAt, 12_000);
  assert.equal(latest().agentActivity?.expiresAt, 24_000);
  t.mock.timers.tick(BROWSER_ACTIVITY_TTL_MS - 1);
  await service.call('browser.tabs', {}, actor);
  assert.ok(updates.slice(1).every(update => update.tabs[0]?.agentActivity?.active));
  const revision = updates.at(-1)!.revision;
  t.mock.timers.tick(1);
  assert.equal(latest().agentActivity, null);
  assert.equal(updates.at(-1)!.revision, revision + 1);
  assert.equal(initial.agentActivity?.lastAction, 'browser.diagnostics');
});

test('composer captures do not renew presence and explicit teardown clears only the current owner', async t => {
  const { controller, service, updates } = setup(t);
  const { id } = controller.createTab();
  const tab = () => controller.listTabs().tabs[0]!;
  await service.call('browser.diagnostics', { tab_id: id }, actor);
  t.mock.timers.tick(500);
  controller.automationPage = () => { throw new Error('no page'); };
  await assert.rejects(service.call('browser.snapshot', { tab_id: id }, { callerId: 'browser-panel', sessionId: null }), /no page/);
  assert.equal(tab().agentActivity?.updatedAt, 1_000);
  service.endSession('b');
  assert.equal(tab().agentActivity?.sessionId, 'a');
  service.endSession('a');
  assert.equal(updates.at(-1)!.tabs[0]!.agentActivity, null);
  const lease = controller.acquireControl(id, 'tool:b', { actorId: 'b', sessionId: 'b', method: 'browser.click' });
  assert.equal(controller.releaseControl({ id: 'wrong', tabId: id }), false);
  assert.equal(tab().agentActivity?.sessionId, 'b');
  const beforeRelease = updates.length;
  controller.releaseControl(lease);
  assert.equal(updates.length, beforeRelease + 1);
  assert.equal(tab().agentActivity, null);
  await service.call('browser.close', { tab_id: id }, actor);
  assert.deepEqual(updates.at(-1)!.tabs, []);
  const count = updates.length;
  t.mock.timers.tick(20_000);
  assert.equal(updates.length, count);
});

test('queued commands cannot reactivate a session after it ends', async t => {
  const { controller, service } = setup(t);
  const { id } = controller.createTab();
  const pending = service.call('browser.diagnostics', { tab_id: id }, actor);
  service.endSession('a');
  await assert.rejects(pending, { code: 'SESSION_CLOSED' });
  assert.equal(controller.listTabs().tabs[0]!.agentActivity, null);
});

const peer = { callerId: 'internal-session:b', sessionId: 'b' };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function detachedPage(
  controller: InstanceType<typeof BrowserController>,
  sendCommand: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
) {
  let attached = false;
  const contents = {
    getURL: () => 'https://example.test',
    isDestroyed: () => false,
    executeJavaScript: async () => undefined,
    debugger: {
      attach() { attached = true; },
      detach() { attached = false; },
      isAttached: () => attached,
      sendCommand,
    },
  } as unknown as Electron.WebContents;
  controller.automationPage = id => ({
    reference: controller.getPageReference(id)!,
    contents,
    backgroundViewport: { x: 0, y: 0, width: 1280, height: 800 },
  });
  return contents;
}

test('a detached tab scrolls instantly without wheel input and captures through CDP without presentation', async t => {
  const { controller, service, requests } = setup(t);
  const { id: tab_id } = controller.createTab();
  const data = Buffer.from('captured frame').toString('base64');
  const commands: string[] = [];
  const contents = detachedPage(controller, async (method, params) => {
    commands.push(method);
    if (method === 'Emulation.setDeviceMetricsOverride') {
      assert.deepEqual(params, { width: 1280, height: 800, mobile: false, deviceScaleFactor: 1 });
    }
    if (method === 'Runtime.evaluate') {
      assert.equal(params?.expression, 'window.scrollBy({"left":-5,"top":600,"behavior":"instant"})');
    }
    if (method === 'Page.captureScreenshot') return { data };
    return {};
  });
  const result = await service.call('browser.scroll', { tab_id, delta_x: -5, delta_y: 600 }, actor);
  assert.equal(result.status, 'scrolled');
  const shot = await service.call('browser.screenshot', { tab_id }, actor);
  assert.equal(shot.base64, data);
  assert.equal(shot.width, 1280);
  assert.equal(shot.height, 800);
  assert.deepEqual(commands, [
    'Emulation.setDeviceMetricsOverride', 'Runtime.evaluate', 'Emulation.clearDeviceMetricsOverride',
    'Emulation.setDeviceMetricsOverride', 'Page.captureScreenshot', 'Emulation.clearDeviceMetricsOverride',
  ]);
  assert.equal(contents.debugger.isAttached(), false);
  assert.deepEqual(requests, []);
});

test('a stuck scroll releases its debugger and lease while another agent proceeds independently', async t => {
  const { controller, service } = setup(t);
  const { id: tab_id } = controller.createTab();
  const other = controller.createTab();
  const pending = Promise.withResolvers<unknown>();
  const commands: string[] = [];
  const contents = detachedPage(controller, async method => {
    commands.push(method);
    if (method === 'Runtime.evaluate') return pending.promise;
    return {};
  });
  const scroll = service.call('browser.scroll', { tab_id, delta_y: 100 }, actor);
  const queued = service.call('browser.diagnostics', { tab_id }, peer);
  await flush();
  assert.equal(contents.debugger.isAttached(), true);
  assert.equal(controller.listTabs().tabs.find(tab => tab.id === tab_id)?.agentActivity?.sessionId, 'a');
  const independent = await service.call('browser.diagnostics', { tab_id: other.id }, peer);
  assert.equal(independent.tab_id, other.id);
  t.mock.timers.tick(4_000);
  await assert.rejects(scroll, { code: 'TIMEOUT' });
  assert.equal((await queued).tab_id, tab_id);
  assert.equal(contents.debugger.isAttached(), false);
  assert.ok(controller.listTabs().tabs.every(tab => tab.control === 'idle'));
  pending.resolve({});
  await flush();
  assert.deepEqual(commands, ['Emulation.setDeviceMetricsOverride', 'Runtime.evaluate']);
});

test('an expired queued command never starts after a stalled navigation releases the tab', async t => {
  const { controller, service } = setup(t);
  const { id: tab_id } = controller.createTab();
  let navigation: AbortSignal | undefined;
  controller.navigate = (_tab, _url, signal) => {
    navigation = signal;
    return new Promise(() => {});
  };
  let pageCalls = 0;
  controller.automationPage = () => { pageCalls++; throw new Error('unexpected dispatch'); };
  const opening = service.call('browser.open', { tab_id, url: 'https://example.test' }, actor);
  const capture = service.call('browser.screenshot', { tab_id }, peer);
  await flush();
  t.mock.timers.tick(5_000);
  await assert.rejects(capture, { code: 'TIMEOUT' });
  t.mock.timers.tick(27_000);
  await assert.rejects(opening, { code: 'TIMEOUT' });
  assert.equal(navigation?.aborted, true);
  await service.call('browser.diagnostics', { tab_id }, peer);
  assert.equal(pageCalls, 0);
  assert.equal(controller.listTabs().tabs[0]!.control, 'idle');
});

test('stalled screenshot, evaluation, snapshot and wait calls each have a bounded lifetime', async t => {
  const { controller, service } = setup(t);
  const { id: tab_id } = controller.createTab();
  const contents = detachedPage(controller, () => new Promise(() => {}));
  contents.executeJavaScript = () => new Promise(() => {});
  for (const [run, timeout] of [
    [() => service.call('browser.screenshot', { tab_id }, actor), 5_000],
    [() => service.call('browser.evaluate', { tab_id, expression: '1' }, actor), 10_000],
    [() => service.call('browser.snapshot', { tab_id }, actor), 10_000],
    [() => service.call('browser.wait', { tab_id, condition: 'text', text: 'Ready', timeout_ms: 250 }, actor), 1_250],
  ] as const) {
    const pending = run();
    await flush();
    t.mock.timers.tick(timeout);
    await assert.rejects(pending, { code: 'TIMEOUT' });
    assert.equal(contents.debugger.isAttached(), false);
    assert.equal(controller.listTabs().tabs[0]!.control, 'idle');
  }
});
