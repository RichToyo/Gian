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
    getScaleFactors: () => [1],
    isEmpty: () => false, getSize: () => ({ width: 400 }), toPNG: () => Buffer.from('frame'),
  } as NativeImage);
  assert.equal(await frame, 'data:image/png;base64,ZnJhbWU=');
  assert.equal(tab.attached, true);
  assert.deepEqual(events, ['capture', false, 'detach', 'attach', tab.bounds, true]);
});

test('freeze frames preserve native pixels up to the display scale', async () => {
  for (const { scale, width, factors, encoded, expected } of [
    { scale: 2, width: 1600, factors: [1], encoded: 1, expected: [] },
    { scale: 2, width: 2000, factors: [1], encoded: 1, expected: [1600] },
    { scale: 2, width: 640, factors: [1], encoded: 1, expected: [] },
    { scale: 1, width: 1600, factors: [1], encoded: 1, expected: [800] },
    { scale: 1.25, width: 1600, factors: [1], encoded: 1, expected: [1000] },
    { scale: 4, width: 3200, factors: [1], encoded: 1, expected: [2400] },
    { scale: 2, width: 800, factors: [1, 2], encoded: 2, expected: [] },
    { scale: 2, width: 800, factors: [2], encoded: 2, expected: [] },
    { scale: 1, width: 800, factors: [2, 1], encoded: 1, expected: [] },
    { scale: 1.5, width: 800, factors: [1, 2], encoded: 2, expected: [600] },
    { scale: 3, width: 800, factors: [1, 2], encoded: 2, expected: [] },
  ]) {
    const resized: number[] = [];
    const pngScales: number[] = [];
    const image = {
      isEmpty: () => false,
      getSize: () => ({ width, height: width * 5 / 8 }),
      getScaleFactors: () => factors,
      resize(options: { width: number }) { resized.push(options.width); return this; },
      toPNG({ scaleFactor }: { scaleFactor: number }) { pngScales.push(scaleFactor); return Buffer.from('frame'); },
    };
    const contents = { isDestroyed: () => false, capturePage: async () => image } as unknown as WebContents;
    assert.equal(await captureBrowserFrame(contents, 800, scale), 'data:image/png;base64,ZnJhbWU=');
    assert.deepEqual(resized, expected, `width ${width} on a ${scale}x display`);
    assert.deepEqual(pngScales, [encoded]);
  }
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
