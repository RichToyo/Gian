import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import type { WebContents } from 'electron';
import { BrowserAutomationService } from '../src/browser-automation.js';
import type { BrowserController } from '../src/browser-controller.js';
import { AgentBrowserDriver } from '../src/agent-browser-driver.js';
import { clearBrowserCursor, showBrowserCursor, withBrowserCursor } from '../src/browser-cursor.js';
import { BROWSER_ACTIVITY_TTL_MS } from '../src/browser-domain.js';

class Layer {
  style: Record<string, unknown> = {
    setProperty: (key: string, value: string) => { this.style[key] = value; },
  };
  attributes: Record<string, string> = {};
  children: Layer[] = [];
  animations: Array<{ frames: unknown; options: unknown; cancel(): void }> = [];
  inert = false;
  isConnected = false;
  mode = '';
  setAttribute(key: string, value: string) { this.attributes[key] = value; }
  attachShadow({ mode }: { mode: string }) {
    this.mode = mode;
    return { append: (node: Layer) => this.children.push(node) };
  }
  animate(frames: unknown, options: unknown) {
    const animation = { frames, options, cancel() {} };
    this.animations.push(animation);
    return animation;
  }
  getAnimations() { return this.animations; }
  getBoundingClientRect() { return { left: 20, top: 10, width: 80, height: 30 }; }
  remove() { this.isConnected = false; }
}

// Run the exact injected code. The fake document exposes no API for scripts,
// stylesheets or text nodes. Tests also inspect the closed shadow tree.
function page(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listeners = new Map<string, (event: unknown) => void>();
  const options: Array<{ capture: boolean; passive: boolean }> = [];
  let host: Layer | undefined;
  const document = {
    activeElement: new Layer(),
    createElement: () => new Layer(),
    documentElement: { append(node: Layer) { host = node; node.isConnected = true; } },
  };
  const window = {
    addEventListener(type: string, listener: (event: unknown) => void, opts: { signal?: AbortSignal; capture: boolean; passive: boolean }) {
      listeners.set(type, listener);
      if (type !== 'pagehide') options.push(opts);
      opts.signal?.addEventListener('abort', () => listeners.delete(type));
    },
    removeEventListener(type: string) { listeners.delete(type); },
  };
  const context = createContext({ window, document, AbortController, setTimeout, clearTimeout, innerWidth: 800, innerHeight: 600 });
  const errors: unknown[] = [];
  const contents = {
    isDestroyed: () => false,
    getURL: () => 'https://example.test',
    getTitle: () => 'Example',
    async executeJavaScript(source: string) {
      try { return runInContext(source, context); }
      catch (error) { errors.push(error); throw error; }
    },
  } as unknown as WebContents;
  t.after(() => assert.deepEqual(errors, []));
  return {
    contents, listeners, options,
    get host() { return host?.isConnected ? host : undefined; },
    get pointer() { return this.host!.children[0]!; },
    get ring() { return this.host!.children[1]!; },
    get box() { return this.host!.children[2]!; },
    fire(type: string) { listeners.get(type)?.({ type, clientX: 12, clientY: 34, target: document.activeElement }); },
  };
}

test('coordinates move a text-free, inert pointer, ripple once, highlight a fill box and fade', async t => {
  const p = page(t);
  await showBrowserCursor(p.contents, 'browser.click', { x: 27.5, y: 19 });
  const host = p.host!;
  assert.equal(host.mode, 'closed');
  assert.equal(host.inert, true);
  assert.deepEqual(host.attributes, { 'aria-hidden': 'true', 'data-gian-agent-overlay': 'true' });
  assert.equal(host.style.position, 'fixed');
  assert.equal(host.style['z-index'], '2147483647');
  assert.equal(host.style['pointer-events'], 'none');
  for (const layer of host.children) {
    assert.equal(layer.style.pointerEvents, 'none');
    assert.equal(layer.attributes.role, undefined);
    assert.equal('textContent' in layer, false);
  }
  assert.match(String(p.pointer.style.transition), /transform .*cubic-bezier/);
  assert.equal(p.pointer.style.transform, 'translate(27.5px,19px)');
  assert.match(JSON.stringify(p.ring.animations[0]?.frames), /scale\(1\.6\)/);
  t.mock.timers.tick(500);
  await showBrowserCursor(p.contents, 'browser.fill', { x: 60, y: 25, width: 80, height: 30 });
  assert.equal(p.host, host);
  assert.equal(p.pointer.style.transform, 'translate(60px,25px)');
  assert.equal(p.box.style.left, '20px');
  assert.equal(p.box.style.top, '10px');
  assert.equal(p.box.style.width, '80px');
  assert.equal(p.box.animations.length, 1);
  assert.equal(p.ring.animations.length, 1);
  assert.match(JSON.stringify(p.pointer.animations.at(-1)?.frames), /"opacity":0/);
  t.mock.timers.tick(849);
  assert.equal(p.host, host);
  t.mock.timers.tick(1);
  assert.equal(p.host, undefined);
  assert.equal(p.listeners.size, 0);
});

test('agent-browser listens passively only inside the action and removes listeners even on failure', async t => {
  const p = page(t);
  await withBrowserCursor(p.contents, 'browser.click', async () => {
    assert.deepEqual([...p.listeners.keys()].sort(), ['click', 'focusin', 'mousedown', 'pagehide', 'wheel']);
    assert.equal(p.options.length, 4);
    assert.ok(p.options.every(option => option.capture && option.passive));
    p.fire('mousedown');
    p.fire('click');
    assert.equal(p.ring.animations.length, 1);
    assert.equal(p.pointer.style.transform, 'translate(12px,34px)');
  });
  assert.deepEqual([...p.listeners.keys()], ['pagehide']);
  await withBrowserCursor(p.contents, 'browser.fill', async () => p.fire('focusin'));
  assert.equal(p.box.style.height, '30px');
  assert.equal(p.pointer.style.transform, 'translate(60px,25px)');
  await withBrowserCursor(p.contents, 'browser.scroll', async () => p.fire('wheel'));
  assert.equal(p.pointer.style.transform, 'translate(12px,34px)');
  await withBrowserCursor(p.contents, 'browser.press', async () => {});
  assert.equal(p.pointer.style.transform, 'translate(60px,25px)');
  await assert.rejects(withBrowserCursor(p.contents, 'browser.click', async () => { throw new Error('stale'); }), /stale/);
  assert.equal(p.listeners.size, 0);
  assert.equal(p.host, undefined);
});

test('pagehide, explicit cleanup and the idle deadline dispose even a stalled operation', async t => {
  const p = page(t);
  for (const reason of ['pagehide', 'close', 'idle']) {
    await withBrowserCursor(p.contents, 'browser.click', async () => {
      p.fire('click');
      assert.ok(p.host);
      if (reason === 'idle') t.mock.timers.tick(BROWSER_ACTIVITY_TTL_MS);
      else if (reason === 'close') await clearBrowserCursor(p.contents);
      else p.fire('pagehide');
      assert.equal(p.host, undefined);
      assert.equal(p.listeners.size, 0);
    });
    assert.equal(p.host, undefined);
  }
});

const actor = { callerId: 'internal-session:a', sessionId: 'a' };
const tab = { tab_id: 'tab' };

function controllerFor(contents: WebContents) {
  return {
    listTabs: () => ({ tabs: [{ id: tab.tab_id }] }),
    acquireControl: () => ({}), releaseControl() {}, recordAgentAction() {},
    automationPage: () => ({ reference: { tabId: tab.tab_id, pageGeneration: 1 }, contents }),
    resolvePage: () => contents,
    getState: () => ({ url: contents.getURL(), title: contents.getTitle() }),
  } as unknown as BrowserController;
}

test('legacy-cdp uses input geometry and removes the overlay before bounded AX snapshots and DOM evaluation', async t => {
  const p = page(t);
  const mouse: unknown[] = [];
  const reads: boolean[] = [];
  Object.assign(p.contents, { debugger: {
    attach() {}, detach() {}, isAttached: () => false,
    async sendCommand(method: string, args: Record<string, unknown>) {
      switch (method) {
        case 'Accessibility.getFullAXTree':
          reads.push(!!p.host);
          return { nodes: [{ nodeId: '1', role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: 9 }] };
        case 'DOM.resolveNode': return { object: { objectId: 'obj' } };
        case 'DOM.getBoxModel': return { model: { border: [20, 10, 100, 10, 100, 40, 20, 40] } };
        case 'Runtime.callFunctionOn': return { result: { value: { x: 60, y: 25, width: 80, height: 30 } } };
        case 'Input.dispatchMouseEvent': mouse.push([args.x, args.y]); break;
        case 'Runtime.evaluate': return { result: { value: !String(args.expression).includes('visibilityState') && !!p.host } };
      }
    },
  } });
  const service = new BrowserAutomationService(controllerFor(p.contents));
  const first = await service.call('browser.snapshot', tab, actor);
  const ref = { ...tab, ref: '@e1', snapshot_id: first.snapshot_id };
  await service.call('browser.click', ref, actor);
  assert.deepEqual(mouse[1], [60, 25]);
  assert.equal(p.pointer.style.transform, 'translate(60px,25px)');
  await service.call('browser.fill', { ...ref, text: 'sample' }, actor);
  assert.equal(p.box.style.width, '80px');
  await service.call('browser.press', { ...tab, key: 'Enter' }, actor);
  assert.equal(p.pointer.style.transform, 'translate(60px,25px)');
  await service.call('browser.scroll', { ...tab, delta_y: 42 }, actor);
  assert.deepEqual(mouse.at(-1), [0, 0]);
  assert.equal(p.pointer.style.transform, 'translate(0px,0px)');
  const second = await service.call('browser.snapshot', tab, actor);
  assert.equal(first.tree, '- button "Save" [ref=@e1]');
  assert.equal(second.tree, first.tree);
  assert.deepEqual(reads, [false, false]);
  await service.call('browser.press', { ...tab, key: 'Tab' }, actor);
  const result = await service.call('browser.evaluate', { ...tab, expression: '!!document.querySelector("[data-gian-agent-overlay]")' }, actor);
  assert.equal(result.value, false);
});

test('agent-browser batches remove the cursor before snapshot and evaluate steps', async t => {
  const p = page(t);
  Object.assign(p.contents, { debugger: { isAttached: () => true, sendCommand: async () => ({ result: { value: true } }) } });
  const observed: string[] = [];
  const driver = new AgentBrowserDriver({
    cdpEndpoint: () => 'ws://localhost', artifactDirectory: '', env: { GIAN_AGENT_BROWSER_BIN: 'agent-browser' },
    execute: async (_, args) => {
      if (args[0] === '--version') return { code: 0, stdout: '0.45.1', stderr: '' };
      const command = args[6];
      if (command === 'scroll') p.fire('wheel');
      if (command !== 'get') observed.push([command, !!p.host, p.listeners.has('wheel')].join('/'));
      return { code: 0, stdout: JSON.stringify({ data: { snapshot: '- button "Save"' } }), stderr: '' };
    },
  });
  const service = new BrowserAutomationService(controllerFor(p.contents), driver);
  await service.call('browser.batch', { ...tab, operations: [
    { method: 'browser.scroll', params: { delta_y: 5 } },
    { method: 'browser.snapshot' },
    { method: 'browser.scroll', params: { delta_y: 5 } },
    { method: 'browser.evaluate', params: { expression: 'document.body.children.length' } },
  ] }, actor);
  assert.deepEqual(observed, ['scroll/true/true', 'snapshot/false/false', 'scroll/true/true', 'eval/false/false']);
  assert.equal(p.listeners.size, 0);
});

test('a lost page context cannot fail the underlying action or hide its error', async () => {
  const contents = {
    isDestroyed: () => false,
    executeJavaScript: async () => { throw new Error('page navigated'); },
  } as unknown as WebContents;
  await showBrowserCursor(contents, 'browser.press');
  assert.equal(await withBrowserCursor(contents, 'browser.fill', async () => 'filled'), 'filled');
  await assert.rejects(withBrowserCursor(contents, 'browser.click', async () => {
    throw new Error('element missing');
  }), /element missing/);
});

test('an expired agent-browser batch aborts its CLI and cannot issue another step', async t => {
  const p = page(t);
  const calls: string[] = [];
  const pending = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
  let signal: AbortSignal | undefined;
  const driver = new AgentBrowserDriver({
    cdpEndpoint: () => 'ws://localhost', artifactDirectory: '', env: { GIAN_AGENT_BROWSER_BIN: 'agent-browser' },
    execute: async (_, args, _timeout, abort) => {
      if (args[0] === '--version') return { code: 0, stdout: '0.45.1', stderr: '' };
      calls.push(args[6]!);
      signal = abort;
      return pending.promise;
    },
  });
  const service = new BrowserAutomationService(controllerFor(p.contents), driver);
  const batch = service.call('browser.batch', { ...tab, operations: [
    { method: 'browser.scroll', params: { delta_y: 5 } },
    { method: 'browser.evaluate', params: { expression: '2' } },
  ] }, actor);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(signal?.aborted, false);
  t.mock.timers.tick(32_000);
  await assert.rejects(batch, { code: 'TIMEOUT' });
  assert.equal(signal?.aborted, true);
  pending.resolve({ code: 0, stdout: '{}', stderr: '' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['scroll']);
});

test('legacy-cdp clicks once and says so only when the element got it', async t => {
  const p = page(t);
  let over: string = '', drops = false, count = 0, url = 'https://example.test/', release = Promise.resolve();
  const mouse: string[] = [];
  Object.assign(p.contents, {
    getURL: () => url,
    mainFrame: { framesInSubtree: [{ processId: 1, frameToken: 'main', executeJavaScript: async (code: string) => [1, code.includes('mousedown') ? 0 : count] }] },
    debugger: {
      attach() {}, detach() {}, isAttached: () => false,
      async sendCommand(method: string, args: Record<string, unknown>) {
        switch (method) {
          case 'Accessibility.getFullAXTree': return { nodes: [{ nodeId: '1', role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: 9 }] };
          case 'Runtime.evaluate': return { result: { value: true } };
          case 'DOM.resolveNode': return { object: { objectId: 'obj' } };
          case 'DOM.getBoxModel': return { model: { border: [20, 10, 100, 10, 100, 40, 20, 40] } };
          case 'Runtime.callFunctionOn': return { result: { value: args.returnByValue ? over : undefined } };
          case 'Input.dispatchMouseEvent':
            mouse.push(String(args.type));
            if (args.type === 'mouseMoved') return new Promise(() => {}); // As good as no answer in a hidden page.
            if (args.type === 'mousePressed' && !drops) count += 1;
            if (args.type === 'mouseReleased') await release;
        }
        return {};
      },
    },
  });
  const service = new BrowserAutomationService(controllerFor(p.contents));
  const { snapshot_id } = await service.call('browser.snapshot', tab, actor);
  const click = () => service.call('browser.click', { ...tab, ref: '@e1', snapshot_id }, actor);
  /** Lets the short pauses between two looks at the page pass. */
  const through = async <T>(operation: Promise<T>) => {
    let done = false;
    void operation.catch(() => {}).finally(() => { done = true; });
    for (let round = 0; !done && round < 200; round += 1) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(20); }
    assert.ok(done, 'the call has to answer');
    return operation;
  };

  assert.equal((await through(click())).clicked, true);
  assert.deepEqual(mouse.splice(0), ['mouseMoved', 'mousePressed', 'mouseReleased']);

  over = '<div id="cookies">';
  await assert.rejects(through(click()), { code: 'PRECONDITION_FAILED', message: /covers the element: <div id="cookies">\. Nothing was clicked/ });
  assert.deepEqual(mouse.splice(0), ['mouseMoved']);

  over = 'disabled';
  await assert.rejects(through(click()), { code: 'PRECONDITION_FAILED', message: 'The element is disabled. Nothing was clicked.' });
  assert.deepEqual(mouse.splice(0), ['mouseMoved']);

  over = '';
  drops = true;
  await assert.rejects(through(click()), { code: 'PRECONDITION_FAILED', message: /did not receive the click/ });
  assert.deepEqual(mouse.splice(0), ['mouseMoved', 'mousePressed', 'mouseReleased'], 'never a second press, and no button stays pressed');

  drops = false;
  release = new Promise(() => {}); // The page has opened a dialog.
  assert.equal((await through(click())).clicked, true);

  url = '';
  await assert.rejects(service.call('browser.press', { ...tab, key: 'a' }, actor), { code: 'PRECONDITION_FAILED', message: /Open a page/ });
});

test('legacy-cdp scrolls a page on a hidden panel without a wheel event, which it would never answer', async t => {
  const p = page(t);
  const sent: string[] = [];
  Object.assign(p.contents, { debugger: {
    attach() {}, detach() {}, isAttached: () => false,
    async sendCommand(method: string, args: Record<string, unknown>) {
      sent.push(method === 'Runtime.evaluate' ? String(args.expression) : method);
      return { result: { value: true } };
    },
  } });
  await new BrowserAutomationService(controllerFor(p.contents)).call('browser.scroll', { ...tab, delta_y: 42 }, actor);
  assert.deepEqual(sent.slice(-2), ['document.visibilityState === "hidden"', 'window.scrollBy({"left":0,"top":42,"behavior":"instant"})']);
  assert.equal(sent.includes('Input.dispatchMouseEvent'), false);
});

test('agent-browser gets a page that can take input, and an empty tab says so at once', async t => {
  const p = page(t);
  const steps: string[] = [];
  let url = 'https://example.test/';
  Object.assign(p.contents, {
    getURL: () => url,
    debugger: {
      isAttached: () => true,
      sendCommand: async (method: string) => { steps.push(method); return { result: { value: false } }; },
    },
  });
  const driver = new AgentBrowserDriver({
    cdpEndpoint: () => 'ws://localhost', artifactDirectory: '', env: { GIAN_AGENT_BROWSER_BIN: 'agent-browser' },
    execute: async (_, args) => {
      if (args[0] === '--version') return { code: 0, stdout: '0.45.1', stderr: '' };
      steps.push(args[6]!);
      return { code: 0, stdout: '{"data":{}}', stderr: '' };
    },
  });
  const service = new BrowserAutomationService(controllerFor(p.contents), driver);
  await service.call('browser.press', { ...tab, key: 'a' }, actor);
  assert.deepEqual(steps.splice(0), ['Runtime.evaluate', 'Page.captureScreenshot', 'press', 'get']);
  url = '';
  await assert.rejects(service.call('browser.press', { ...tab, key: 'a' }, actor), { code: 'PRECONDITION_FAILED', message: /Open a page/ });
  assert.deepEqual(steps, []);
});
