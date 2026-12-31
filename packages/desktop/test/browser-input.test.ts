import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import type { WebContents } from 'electron';
import { CLICK_BLOCKED_BY, readyBrowserPage, sendBrowserInput, takesKey } from '../src/browser-input.js';

const viewport = { x: 0, y: 0, width: 960, height: 540 };

/** A page as Chromium treats it: input counts only once the document has a size and has painted. */
function page({ size = 0, painted = false } = {}) {
  const commands: string[] = [];
  const counted = { pointerdown: 0, mousedown: 0, keydown: 0 };
  let frames = [{
    processId: 1, frameToken: 'main',
    executeJavaScript: async (code: string) => [1, counted[/'(\w+)'/.exec(code)![1] as keyof typeof counted]] as unknown,
  }];
  const contents = {
    isDestroyed: () => false,
    get mainFrame() { return { framesInSubtree: frames }; },
  } as unknown as WebContents;
  const cdp = {
    async sendCommand(method: string, params?: { width?: number; type?: string }) {
      commands.push(method);
      if (method === 'Runtime.evaluate') return { result: { value: size > 0 && painted } };
      if (method === 'Emulation.setDeviceMetricsOverride') size = params!.width!;
      if (method === 'Page.captureScreenshot') painted = size > 0;
      if (method === 'Input.dispatchMouseEvent' && size > 0 && painted) counted.pointerdown += 1;
      return {};
    },
  };
  const press = () => cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed' });
  return { cdp, commands, contents, counted, press, setFrames: (next: typeof frames) => { frames = next; }, frame: () => frames[0]! };
}

test('a page that was never on screen gets a size and one painted frame before the press', async () => {
  const p = page();
  await readyBrowserPage(p.cdp, viewport);
  assert.deepEqual(p.commands, [
    'Runtime.evaluate', 'Emulation.setDeviceMetricsOverride', 'Page.captureScreenshot', 'Emulation.clearDeviceMetricsOverride',
  ]);
  assert.equal(await sendBrowserInput(p.contents, 'pointerdown', p.press), true);
  assert.equal(p.counted.pointerdown, 1);
});

test('a page on screen is painted without touching its size, and a painted page is left alone', async () => {
  const fresh = page({ size: 800 });
  await readyBrowserPage(fresh.cdp);
  assert.deepEqual(fresh.commands, ['Runtime.evaluate', 'Page.captureScreenshot']);
  await readyBrowserPage(fresh.cdp, viewport);
  assert.deepEqual(fresh.commands.slice(2), ['Runtime.evaluate']);
});

test('a press that Chromium dropped is reported and never sent again', async () => {
  const p = page();
  const sent = await sendBrowserInput(p.contents, 'pointerdown', p.press);
  assert.equal(sent, false);
  assert.deepEqual(p.commands, ['Input.dispatchMouseEvent']);
});

test('a press that is counted late, navigates or closes the page counts as arrived', async () => {
  const late = page();
  const pending = sendBrowserInput(late.contents, 'pointerdown', async () => { setTimeout(() => { late.counted.pointerdown += 1; }, 30); });
  assert.equal(await pending, true);

  const other = page({ size: 800, painted: true });
  assert.equal(await sendBrowserInput(other.contents, 'pointerdown', async () => {
    other.setFrames([{ ...other.frame(), frameToken: 'next document' }]);
  }), true);

  const reused = page({ size: 800, painted: true });
  assert.equal(await sendBrowserInput(reused.contents, 'pointerdown', async () => {
    reused.setFrames([{ ...reused.frame(), executeJavaScript: async () => [2, 0] }]);
  }), true, 'the next document in the same frame, with a count of its own');

  const closed = page({ size: 800, painted: true });
  assert.equal(await sendBrowserInput(closed.contents, 'pointerdown', async () => {
    Object.assign(closed.contents, { isDestroyed: () => true });
  }), true);
});

test('a page that is busy with the press, as with an open dialog, got it', async () => {
  const p = page();
  const answered = await sendBrowserInput(p.contents, 'pointerdown', async () => {
    p.setFrames([{ ...p.frame(), executeJavaScript: () => new Promise(() => {}) }]);
  });
  assert.equal(answered, true);
});

test('a press inside a frame counts, and a frame that only appeared meanwhile does not', async () => {
  const inner = (count: () => number) => ({ processId: 2, frameToken: 'inner', executeJavaScript: async () => [1, count()] as unknown });
  const p = page();
  let pressed = 0;
  const main = p.frame();
  p.setFrames([main, inner(() => pressed)]);
  assert.equal(await sendBrowserInput(p.contents, 'pointerdown', async () => { pressed += 1; }), true);
  p.setFrames([main]);
  assert.equal(await sendBrowserInput(p.contents, 'pointerdown', async () => { p.setFrames([main, inner(() => 0)]); }), false);
});

test('a page that cancels or swallows the press got it, though no mousedown follows', async () => {
  const p = page({ size: 800, painted: true });
  const sent = await sendBrowserInput(p.contents, 'pointerdown', p.press);
  assert.deepEqual([sent, p.counted.mousedown], [true, 0]);
});

test('the release goes out whatever becomes of the press', async () => {
  const p = page();
  const sent: string[] = [];
  const step = (name: string, answer: Promise<unknown>) => () => { sent.push(name); return answer; };
  const run = (press: Promise<unknown>) => sendBrowserInput(p.contents, 'pointerdown', step('press', press), step('release', Promise.resolve()));
  assert.equal(await run(Promise.resolve()), false);
  assert.equal(await run(Promise.reject(new Error('no page'))), false);
  assert.equal(await run(new Promise(() => {})), false, 'a busy page holds back the answer');
  assert.deepEqual(sent, ['press', 'release', 'press', 'release', 'press', 'release']);
});

test('only keys that Gian never uses itself are expected in the page', () => {
  assert.deepEqual([0, 8, undefined, 1, 2, 4, 12].map(takesKey), [true, true, true, false, false, false, false]);
});

interface FakeNode {
  localName: string; id: string; parentNode?: FakeNode | undefined; host?: FakeNode; control?: FakeNode;
  shadowRoot?: { elementFromPoint(): FakeNode | null };
  disabled?: boolean; matches(selector: string): boolean;
  contains(node: FakeNode): boolean; closest(selector: string): FakeNode | null;
}
function node(localName: string, id = '', parentNode?: FakeNode): FakeNode {
  return {
    localName, id, parentNode,
    matches(selector) { return selector === ':disabled' && this.disabled === true; },
    contains(other) { for (let at: FakeNode | undefined = other; at; at = at.parentNode) if (at === this) return true; return false; },
    closest(selector) { for (let at: FakeNode | undefined = this; at; at = at.parentNode) if (at.localName === selector) return at; return null; },
  };
}
function over(target: FakeNode, hit: FakeNode | null, pointerEvents = 'auto'): string {
  return runInNewContext(`(${CLICK_BLOCKED_BY}).call(target, 1, 2)`, {
    target, document: { elementFromPoint: () => hit }, getComputedStyle: () => ({ pointerEvents }),
  }) as string;
}

test('a click is refused only when something else would get it', () => {
  const body = node('body');
  const button = node('button', 'add', body);
  assert.equal(over(button, button), '');
  assert.equal(over(button, node('b', '', node('span', '', button))), '', 'its own content');
  assert.equal(over(button, node('div', 'cookies', body)), '<div id="cookies">');
  assert.equal(over(button, body), '<body>', 'scrolled away inside its parent');
  assert.equal(over(button, body, 'none'), '', 'lets the pointer through to its parent on purpose');
  assert.equal(over(button, null), 'the edge of the page');

  const off = Object.assign(node('button', 'off', body), { disabled: true });
  assert.equal(over(off, off), 'disabled');

  const label = node('label', '', body);
  const box = node('input', 'agree', label);
  label.control = box;
  assert.equal(over(box, node('span', '', label)), '', 'a drawn box over the real one, in its label');

  const host = node('x-card', '', body);
  const inner = node('i', '', undefined);
  const root = Object.assign(node('#root'), { host });
  inner.parentNode = root;
  host.shadowRoot = { elementFromPoint: () => inner };
  assert.equal(over(host, host), '', 'inside its shadow root');
  assert.equal(over(button, host), '<i>');
});
