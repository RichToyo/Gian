import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserWindow, NativeImage, WebContents, WebContentsView } from 'electron';
import { captureBrowserFrame, setBrowserSurfaceVisible } from '../src/browser-surface.js';

test('a delayed capture cannot re-hide a restored native surface', async () => {
  const events: unknown[] = [];
  const pending = Promise.withResolvers<NativeImage>();
  const window = {
    isDestroyed: () => false,
    contentView: {
      addChildView: () => events.push('attach'),
      removeChildView: () => events.push('detach'),
    },
  } as unknown as BrowserWindow;
  const view = {
    setBounds: (bounds: unknown) => events.push(bounds),
    setVisible: (visible: boolean) => events.push(visible),
    webContents: {
      isDestroyed: () => false,
      capturePage: () => { events.push('capture'); return pending.promise; },
    },
  } as unknown as WebContentsView;
  const tab = { view, attached: true, bounds: { x: 35, y: 10, width: 400, height: 250 } };
  const frame = captureBrowserFrame(view.webContents, tab.bounds.width);
  setBrowserSurfaceVisible(window, tab, false);
  assert.equal(tab.attached, false);
  assert.deepEqual(events, ['capture', false, 'detach']);
  tab.bounds.x = 55;
  setBrowserSurfaceVisible(window, tab, true);
  pending.resolve({
    isEmpty: () => false, getSize: () => ({ width: 400 }), toPNG: () => Buffer.from('frame'),
  } as NativeImage);
  assert.equal(await frame, 'data:image/png;base64,ZnJhbWU=');
  assert.equal(tab.attached, true);
  assert.deepEqual(events, ['capture', false, 'detach', 'attach', tab.bounds, true]);
});

test('failed or stalled captures release the IPC caller without a frame', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const contents = {
    isDestroyed: () => false,
    capturePage: () => new Promise(() => {}),
  } as unknown as WebContents;
  const frame = captureBrowserFrame(contents, 300);
  t.mock.timers.tick(200);
  assert.equal(await frame, null);
  contents.capturePage = async () => { throw new Error('detached'); };
  assert.equal(await captureBrowserFrame(contents, 300), null);
});
