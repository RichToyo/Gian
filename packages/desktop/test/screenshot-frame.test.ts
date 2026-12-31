// The frozen screen inside the overlay page (v0.8.7): its colours, what the page
// reports about it, and that no picture outlives its capture.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import type { Browser } from 'playwright';
import { captureTimingLine, paintReport } from '../src/screenshot/timing.js';
import { encodePng, launchBrowser, noise, OverlayPage, pngChunks, VIEW } from './screenshot-page.js';

const browser: Browser | null = await launchBrowser();
const options = { skip: browser ? false : 'needs Google Chrome or Playwright Chromium' };
after(async () => { await browser?.close(); });

const plain = encodePng(VIEW.width, VIEW.height, noise);
/** Remember every bitmap the page makes. A closed one has no width. */
const watch = (overlay: OverlayPage) => overlay.page.evaluate(() => {
  const made: ImageBitmap[] = [];
  const real = window.createImageBitmap.bind(window);
  Object.assign(window, { made, createImageBitmap: async (...args: [Blob]) => { const bitmap = await real(...args); made.push(bitmap); return bitmap; } });
});
const open = (overlay: OverlayPage) => overlay.page.evaluate(() => (window as any).made.map((bitmap: ImageBitmap) => bitmap.width > 0));

describe('the frozen screen in the overlay', { ...options, concurrency: true }, () => {
  it('has the colours that the picture has with its profile, on screen and in the export', async () => {
    // A profile with red and green swapped: nothing that ignores it can pass.
    const profile = swappedProfile();
    const [header, data, end] = pngChunks(plain);
    const tagged = pngOf([header!, { type: 'iCCP', data: Buffer.concat([Buffer.from('p\0\0', 'latin1'), deflateSync(profile)]) }, data!, end!]);
    const overlay = await OverlayPage.open(browser!, tagged, { ...VIEW, scale: 1 });
    try {
      const expected = await overlay.page.evaluate(async encoded => {
        const image = new Image();
        image.src = `data:image/png;base64,${encoded}`;
        await image.decode();
        const context = new OffscreenCanvas(image.width, image.height).getContext('2d', { alpha: false })!;
        context.drawImage(image, 0, 0);
        return [...context.getImageData(100, 60, 400, 200).data];
      }, tagged.toString('base64'));
      await overlay.drag(100, 60, 500, 260);
      const exported = await overlay.export();
      let wrong = 0;
      let changed = 0;
      for (let y = 0; y < 200; y++) {
        for (let x = 0; x < 400; x++) {
          const pixel = exported.at(x, y);
          const source = noise(x + 100, y + 60);
          if (pixel.some((value, i) => value !== expected[(y * 400 + x) * 4 + i])) wrong++;
          if (pixel.some((value, i) => value !== source[i])) changed++;
        }
      }
      assert.equal(wrong, 0, 'as an image element shows it');
      assert.ok(changed > 70_000, `the profile was applied to ${changed} pixels`);
    } finally {
      await overlay.close();
    }
  });

  it('reports which capture it has drawn and how long that took', async () => {
    const overlay = await OverlayPage.open(browser!, plain, { ...VIEW, scale: 1 });
    try {
      const report = paintReport(await overlay.page.evaluate(() => (window as any).bridge.report));
      assert.equal(report?.captureId, 'capture-1');
      assert.ok(Math.abs(report.received - Date.now()) < 60_000);
      const marks = { trigger: 0, ready: 0, hidden: 0, sent: 0, sentAt: report.received, shown: 900, allShown: 900 };
      assert.match(captureTimingLine(marks, report, { way: 'test', sizes: ['1x1'], first: false }), /ipc 0, decode \d+, paint \d+/);
    } finally {
      await overlay.close();
    }
  });

  it('frees the picture when the capture is over', async () => {
    const overlay = await OverlayPage.open(browser!, plain, { ...VIEW, scale: 1 });
    try {
      await watch(overlay);
      await overlay.refresh(plain);
      assert.deepEqual(await open(overlay), [true]);
      await overlay.refresh(plain);
      assert.deepEqual(await open(overlay), [false, true], 'the next capture replaces it');
      await overlay.page.evaluate(() => (window as any).bridge.clear());
      assert.deepEqual(await open(overlay), [false, false]);
      const size = await overlay.page.evaluate(() => { const { width, height } = document.querySelector('canvas')!; return [width, height]; });
      assert.deepEqual(size, [1, 1]);
      // A window that is moved to another display while it is hidden draws nothing.
      await overlay.page.evaluate(() => { dispatchEvent(new Event('resize')); });
    } finally {
      await overlay.close();
    }
  });

  it('drops a picture that was still being unpacked when its capture ended or the next one came', async () => {
    const overlay = await OverlayPage.open(browser!, plain, { ...VIEW, scale: 1 });
    try {
      await watch(overlay);
      const painted = await overlay.page.evaluate(async encoded => {
        const { bridge } = window as any;
        const send = (captureId: string) => bridge.refresh({ captureId, imagePngBytes: Uint8Array.from(atob(encoded), char => char.charCodeAt(0)), targetLabel: '', clipboardOnly: false });
        const quiet = () => new Promise(resolve => { setTimeout(resolve, 400); });
        bridge.painted = 0;
        send('ended');
        bridge.clear();
        await quiet();
        const afterClear = bridge.painted;
        send('overtaken');
        send('last');
        await quiet();
        return [afterClear, bridge.painted, bridge.report.captureId];
      }, plain.toString('base64'));
      assert.deepEqual(painted, [0, 1, 'last']);
      assert.deepEqual((await open(overlay)).filter(Boolean).length, 1);
    } finally {
      await overlay.close();
    }
  });

  it('comes up with a way out when the picture is broken', async () => {
    const overlay = await OverlayPage.open(browser!, plain, { ...VIEW, scale: 1 });
    try {
      await overlay.refresh(plain.subarray(0, 40));
      assert.equal(await overlay.page.innerText('#capture-status'), 'Could not load the screen image. Press Esc to exit.');
      assert.equal(await overlay.page.evaluate(() => (window as any).bridge.report), undefined);
      await overlay.press('Escape');
      assert.equal(await overlay.page.evaluate(() => (window as any).bridge.cancelled), 1);
    } finally {
      await overlay.close();
    }
  });
});

function pngOf(chunks: { type: string; data: Buffer }[]): Buffer {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks.map(({ type, data }) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), out.length - 4);
    return out;
  })]);
}

/** A small ICC profile: sRGB's primaries with red and green swapped, gamma 2.2. */
function swappedProfile(): Buffer {
  const fixed = (...values: number[]) => { const out = Buffer.alloc(values.length * 4); values.forEach((value, i) => out.writeInt32BE(Math.round(value * 65536), i * 4)); return out; };
  const xyz = (...values: number[]) => Buffer.concat([Buffer.from('XYZ \0\0\0\0', 'latin1'), fixed(...values)]);
  const curve = Buffer.concat([Buffer.from('curv\0\0\0\0\0\0\0\x01', 'latin1'), Buffer.from([2, 0x33, 0, 0])]);
  const tags: [string, Buffer][] = [
    ['wtpt', xyz(0.9642, 1, 0.8249)],
    ['rXYZ', xyz(0.3851, 0.7169, 0.0971)], ['gXYZ', xyz(0.4361, 0.2225, 0.0139)], ['bXYZ', xyz(0.1431, 0.0606, 0.7141)],
    ['rTRC', curve], ['gTRC', curve], ['bTRC', curve],
  ];
  const table = Buffer.alloc(4 + tags.length * 12);
  table.writeUInt32BE(tags.length);
  let offset = 128 + table.length;
  tags.forEach(([name, data], i) => {
    table.write(name, 4 + i * 12, 'latin1');
    table.writeUInt32BE(offset, 8 + i * 12);
    table.writeUInt32BE(data.length, 12 + i * 12);
    offset += data.length;
  });
  const header = Buffer.alloc(128);
  header.writeUInt32BE(offset);
  header.writeUInt32BE(0x02400000, 8);
  header.write('mntrRGB XYZ ', 12, 'latin1');
  header.write('acsp', 36, 'latin1');
  fixed(0.9642, 1, 0.8249).copy(header, 68);
  return Buffer.concat([header, table, ...tags.map(([, data]) => data)]);
}
