// An unpacked screen picture on the real overlay page (v0.8.7): whatever leaves
// the page is, byte for byte, what the packed PNG of the same screen gives.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import type { Browser } from 'playwright';
import { hexColor } from '../src/screenshot/loupe.js';
import { unpackedPng } from '../src/screenshot/unpacked.js';
import { launchBrowser, noise, OverlayPage, pngChunks, VIEW } from './screenshot-page.js';
import { displayProfile, pixelsOf, tiffOf } from './screenshot-tiff.js';

const browser: Browser | null = await launchBrowser();
const options = { skip: browser ? false : 'needs Google Chrome or Playwright Chromium' };
after(async () => { await browser?.close(); });

/** The PNG that the system would have packed from the same pixels. */
function packed(width: number, height: number, pixels: Buffer, profile: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8);
  const row = width * 4;
  // Each row as its difference from the one above, as packers do.
  const rows = Buffer.alloc((row + 1) * height, 2);
  for (let y = 0; y < height; y++) for (let i = 0; i < row; i++) rows[y * (row + 1) + 1 + i] = pixels[y * row + i]! - (y ? pixels[(y - 1) * row + i]! : 0);
  const chunks: [string, Buffer][] = [
    ['IHDR', header], ['iCCP', Buffer.concat([Buffer.from('p\0\0', 'latin1'), deflateSync(profile)])], ['IDAT', deflateSync(rows)], ['IEND', Buffer.alloc(0)],
  ];
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks.map(([type, data]) => {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  })]);
}

/** Everything that somebody can get out of an overlay, by name. */
async function harvest(png: Uint8Array, scale: number): Promise<Record<string, unknown>> {
  const overlay = await OverlayPage.open(browser!, png, { ...VIEW, scale });
  const { page } = overlay;
  const found: Record<string, unknown> = {};
  const loupe = async () => page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const canvas = document.getElementById('loupe-canvas') as HTMLCanvasElement;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    return `${document.getElementById('loupe-color')!.textContent} ${data.join()}`;
  });
  try {
    for (const [x, y] of [[0, 0], [123, 77], [350, 210], [VIEW.width - 1, VIEW.height - 1]] as const) {
      await page.mouse.move(x, y);
      found[`loupe at ${x},${y}`] = await loupe();
    }
    await overlay.drag(40, 40, 440, 240);
    for (const [name, keys] of [['copy', 'Meta+c'], ['save', 'Meta+s'], ['attach', 'Enter'], ['pin', 'Meta+p']] as const) {
      const { bytes, action, extra } = await overlay.complete(keys);
      found[name] = [bytes.toString('base64'), action, extra];
    }
    for (const [name, key] of [['blur', 'b'], ['mosaic', 'm']] as const) {
      await overlay.press(key);
      await overlay.choose('width="8"');
      const y = name === 'blur' ? 90 : 180;
      await overlay.drag(60, y, 420, y, 2);
      found[name] = (await overlay.complete()).bytes.toString('base64');
    }
    await overlay.press('f');
    await overlay.drag(100, 60, 200, 200);
    found.filled = (await overlay.complete()).bytes.toString('base64');
  } finally {
    await overlay.close();
  }
  return found;
}

describe('an unpacked picture on the overlay page', { ...options, concurrency: true }, () => {
  for (const scale of [1, 2]) {
    for (const [name, profile] of Object.entries({ gamma: displayProfile({ swapped: true }), table: displayProfile({ table: true }) })) {
      it(`gives the same loupe, copy, save, attachment, pin, blur and mosaic at ${scale}x with a ${name} profile`, async () => {
        const [width, height] = [VIEW.width * scale, VIEW.height * scale];
        const pixels = pixelsOf(width, height, noise);
        const [before, now] = await Promise.all([
          harvest(packed(width, height, pixels, profile), scale),
          harvest(await unpackedPng(tiffOf(width, height, pixels, { profile }), width, height), scale),
        ]);
        assert.equal(Object.keys(before).length, 11);
        for (const key of Object.keys(before)) assert.ok(JSON.stringify(now[key]) === JSON.stringify(before[key]), `${key} is the same`);
        assert.notEqual(now.blur, now.copy);
        assert.notEqual(now.mosaic, now.blur);
        const untouched = hexColor(...noise(123 * scale, 77 * scale));
        assert.ok(!(now['loupe at 123,77'] as string).startsWith(untouched), 'the profile was applied');
        assert.ok(pngChunks(Buffer.from((now.copy as string[])[0]!, 'base64')).every(({ type }) => ['IHDR', 'sRGB', 'IDAT', 'IEND'].includes(type)), 'as a PNG of its own');
      });
    }
  }
});
