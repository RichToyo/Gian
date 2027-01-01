// An unpacked screen picture (v0.8.7): every pixel and the colour profile arrive
// as they are, nothing in the file is trusted, and whatever can't be used falls
// back to the PNG that Apple's tool has always written.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, stat, truncate, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { crc32 } from 'node:zlib';
import { captureMacScreen, MAX_SCREENSHOT_BYTES, ScreenPermissionError } from '../src/screenshot/native.js';
import {
  ScreenshotController, validatedPngBytes, type ScreenPermissionStatus, type ScreenshotDisplay, type ScreenshotOverlayWindow,
} from '../src/screenshot/controller.js';
import { readTiff, unpackedPng } from '../src/screenshot/unpacked.js';
import { encodePng, noise, pngChunks } from './screenshot-page.js';
import { displayProfile, pixelsOf, tagAt, tiffOf, unwrap, type TiffOptions } from './screenshot-tiff.js';

const [W, H] = [53, 40];
const pixels = pixelsOf(W, H, noise);
const good = tiffOf(W, H, pixels);
const refuses = (file: Buffer, why = /Unexpected screen picture|out of range|outside buffer bounds/) => assert.throws(() => readTiff(file, W, H), why);
/** The file with some bytes of it replaced by big-endian numbers of 32 bits. */
const patched = (at: number, ...values: number[]) => {
  const file = Buffer.from(good);
  values.forEach((value, i) => file.writeUInt32BE(value, at + i * 4));
  return file;
};

describe('an unpacked picture', () => {
  it('keeps every pixel and the profile, whatever the byte order and the strips', async () => {
    const profile = displayProfile({ table: true });
    for (const options of [{}, { big: false }, { rowsPerStrip: H }, { rowsPerStrip: 1 }, { profile }] satisfies TiffOptions[]) {
      const png = await unpackedPng(tiffOf(W, H, pixels, options), W, H);
      const found = unwrap(png);
      assert.deepEqual([found.width, found.height], [W, H]);
      assert.ok(found.pixels.equals(pixels), JSON.stringify(Object.keys(options)));
      assert.ok(found.profile.equals(options.profile ?? displayProfile()));
    }
  });

  it('is a PNG like any other, and nothing in it is packed', async () => {
    const png = await unpackedPng(good, W, H);
    const chunks = pngChunks(png);
    assert.deepEqual(chunks.map(({ type }) => type), ['IHDR', 'iCCP', 'IDAT', 'IEND']);
    const view = Buffer.from(png);
    let at = 8;
    for (const { data } of chunks) {
      const end = at + 8 + data.length;
      assert.equal(view.readUInt32BE(end), crc32(view.subarray(at + 4, end)));
      at = end + 4;
    }
    assert.equal(at, png.length);
    assert.equal(png.buffer.byteLength, png.length, 'sending it to the page copies nothing else');
    assert.ok(validatedPngBytes(png));
    assert.ok(chunks[2]!.data.length >= (W * 4 + 1) * H, 'its pixels take all the room they need');
  });

  it('fits up to a 6K display and stays below the limit', async () => {
    const [width, height] = [6016, 3384];
    const png = await unpackedPng(tiffOf(width, height, Buffer.alloc(width * height * 4, 255), { rowsPerStrip: 53 }), width, height);
    assert.ok(png.length > width * height * 4 && png.length < MAX_SCREENSHOT_BYTES);
    assert.equal(pngChunks(png)[0]!.data.readUInt32BE(0), width);
  });

  it('refuses a file that was cut off anywhere', () => {
    for (let length = 0; length < good.length; length += length < 80 || length > pixels.length ? 1 : 97) {
      refuses(good.subarray(0, length));
    }
    readTiff(good, W, H);
  });

  it('refuses places, lengths and counts that lead out of the file', () => {
    const directory = good.readUInt32BE(4);
    for (const place of [0, 1, 7, directory + 1, good.length - 1, good.length, 0x7fffffff, 0xffffffff]) refuses(patched(4, place));
    for (const tag of [256, 257, 258, 259, 262, 273, 277, 278, 279, 338, 34675]) {
      const entry = tagAt(good, tag);
      // By the count alone: on a large display, reading up to the end would take a while.
      for (const count of [0, 0x7fffffff, 0xffffffff]) refuses(patched(entry + 4, count), /Unexpected screen picture/);
    }
    for (const tag of [258, 273, 279, 34675]) {
      for (const place of [0, good.length - 3, good.length, 0xfffffff0, 0xffffffff]) refuses(patched(tagAt(good, tag) + 8, place));
    }
  });

  it('refuses strips that overlap, leave a gap or don\'t add up', () => {
    const lists = [273, 279].map(tag => good.readUInt32BE(tagAt(good, tag) + 8));
    const [offsets, lengths] = lists as [number, number];
    const row = W * 4;
    refuses(patched(offsets, 68, 68), /strips/);
    refuses(patched(offsets, 68, 68 + 17 * row + 4), /strips/);
    refuses(patched(offsets, 68 + 17 * row, 68), /strips/);
    refuses(patched(offsets, 0xffffffff), /strips/);
    refuses(patched(lengths, 17 * row - 1), /strips/);
    refuses(patched(lengths, 0), /strips/);
    refuses(tiffOf(W, H, pixels, { tags: { 278: { type: 3, data: [0] } } }), /strips/);
    refuses(tiffOf(W, H, pixels, { tags: { 278: { type: 3, data: [16] } } }), /strips/);
    refuses(tiffOf(W, H, pixels, { tags: { 278: null } }), /strips/);
    const extra = [0, 1, 2, 3].map(i => Math.min(17, Math.max(0, H - i * 17)) * row);
    refuses(tiffOf(W, H, pixels, { tags: { 273: { type: 4, data: [0, 1, 2, 3].map(i => 68 + i * 17 * row) }, 279: { type: 4, data: extra } } }), /strips/);
    // One strip whose rows are all there but which starts too late.
    refuses(tiffOf(W, H, pixels, { tags: { 273: { type: 4, data: [good.length] }, 278: { type: 3, data: [H] }, 279: { type: 4, data: [row * H] } } }), /cut/);
  });

  it('refuses any other layout', () => {
    const others: Record<string, Record<number, { type: number; data: number[] } | null>> = {
      'another width': { 256: { type: 3, data: [W + 1] } }, 'another height': { 257: { type: 3, data: [H - 1] } },
      '16 bits': { 258: { type: 3, data: [16, 16, 16, 16] } }, 'no bits': { 258: null },
      'LZW': { 259: { type: 3, data: [5] } }, 'CMYK': { 262: { type: 3, data: [5] } },
      'three samples': { 277: { type: 3, data: [3] } }, 'upside down': { 274: { type: 3, data: [3] } },
      'a plane per colour': { 284: { type: 3, data: [2] } }, 'floating point': { 339: { type: 3, data: [3, 3, 3, 3] } },
      'tiles': { 273: null, 279: null }, 'no alpha': { 338: null }, 'two extra samples': { 338: { type: 3, data: [1, 0] } },
      'odd type': { 256: { type: 5, data: [W] } }, 'no profile': { 34675: null },
    };
    for (const [name, tags] of Object.entries(others)) {
      assert.throws(() => readTiff(tiffOf(W, H, pixels, { tags }), W, H), /Unexpected screen picture/, name);
    }
    for (const text of ['', 'BM', 'MM\0+', 'II\0*', '<html>']) refuses(Buffer.from(text, 'latin1'), /no TIFF/);
    refuses(encodePng(W, H, noise), /no TIFF/);
    const clear = Buffer.from(pixels);
    clear[clear.length - 1] = 254;
    refuses(tiffOf(W, H, clear), /transparent/);
  });

  it('refuses colours it can\'t pass on exactly', async () => {
    const profile = displayProfile();
    const change = (at: number, text: string) => { const out = Buffer.from(profile); out.write(text, at, 'latin1'); return out; };
    for (const [name, broken] of Object.entries({
      short: profile.subarray(0, 100), 'longer than it says': Buffer.concat([profile, Buffer.alloc(4)]),
      'not a profile': change(36, 'nope'), 'for printing': change(16, 'CMYK'),
      // Its number says how the colours are meant, and the system's PNG has that too.
      numbered: displayProfile({ extra: ['cicp', Buffer.from([0x63, 0x69, 0x63, 0x70, 0, 0, 0, 0, 12, 13, 0, 1])] }),
    })) assert.throws(() => readTiff(tiffOf(W, H, pixels, { profile: broken }), W, H), /Unexpected screen picture/, name);
    for (const name of ['Display P3', 'ITU-709', 'ITU-2020']) {
      const system = await readFile(`/System/Library/ColorSync/Profiles/${name}.icc`).catch(() => null);
      if (system) refuses(tiffOf(W, H, pixels, { profile: system }), /number/);
    }
  });

  it('either refuses a damaged file or gives a whole picture from inside it', async () => {
    let seed = 7;
    const next = (limit: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % limit; };
    const from = good.readUInt32BE(4);
    let whole = 0;
    for (let i = 0; i < 4_000; i++) {
      const file = Buffer.from(good);
      for (let n = next(3) + 1; n > 0; n--) file[next(4) ? from + next(good.length - from) : next(8)] = next(256);
      let found;
      try {
        found = readTiff(file, W, H);
      } catch (error) {
        assert.ok(error instanceof Error);
        continue;
      }
      whole++;
      assert.equal(found.pixels.length, pixels.length);
      assert.ok(found.pixels.byteOffset + found.pixels.length <= file.byteOffset + file.length);
    }
    assert.ok(whole > 100 && whole < 3_900, `${whole} of 4000 were still whole`);
  });
});

const DISPLAY: ScreenshotDisplay = { id: 1, bounds: { x: 0, y: 0, width: W, height: H }, scaleFactor: 1 };
const PNG = encodePng(W, H, noise);
type Tool = (file: string, format: string, signal?: AbortSignal) => Promise<unknown>;

function setup(tool: Tool, { permission = (): ScreenPermissionStatus => 'granted', display = DISPLAY } = {}) {
  const calls: string[] = [];
  const files: string[] = [];
  const errors: string[] = [];
  const lines: string[] = [];
  const changed = new Set<() => void>();
  let sent: Uint8Array | null = null;
  let help = 0;
  let id = 0;
  const controller: ScreenshotController = new ScreenshotController({
    platform: 'darwin', overlayHtmlPath: '', overlayPreloadPath: '', pinHtmlPath: '', pinPreloadPath: '',
    executeMacCapture: async (file, args, { signal }) => {
      assert.equal(file, '/usr/sbin/screencapture');
      assert.deepEqual(args.slice(0, 3), ['-x', '-m', '-t']);
      assert.equal(args.length, 5);
      calls.push(args[3]!);
      files.push(args[4]!);
      return tool(args[4]!, args[3]!, signal);
    },
    listDisplays: () => [display],
    getCursorPoint: () => ({ x: 1, y: 1 }),
    captureScreens: async () => assert.fail('No thumbnails for one display'),
    createOverlayWindow: () => {
      const window = {
        webContents: {
          id: 100, isDestroyed: () => false, once() { return this; },
          send: (channel: string, capture?: { captureId: string; imagePngBytes: Uint8Array }) => {
            if (!channel.endsWith(':refresh')) return;
            sent = capture!.imagePngBytes;
            queueMicrotask(() => controller.markOverlayPainted(100, { captureId: capture!.captureId, received: Date.now(), decode: 1, paint: 1 }));
          },
        },
        isDestroyed: () => false, once() { return this; }, loadFile: async () => {},
        hide() {}, show() {}, showInactive() {}, focus() {}, destroy() {}, setAlwaysOnTop() {}, setVisibleOnAllWorkspaces() {},
      };
      return window as unknown as ScreenshotOverlayWindow;
    },
    createPinWindow: () => assert.fail('No pin'),
    getScreenPermissionStatus: permission,
    showScreenPermissionHelp: async () => { help++; },
    windowInFront: () => null,
    prepareMainWindow: async () => null, restoreMainWindow: async () => {}, waitForDesktopToSettle: async () => {},
    watchDisplayChanges: listener => { changed.add(listener); return () => { changed.delete(listener); }; },
    registerGlobalShortcut: () => assert.fail('No shortcut'), unregisterGlobalShortcut: () => {},
    randomId: () => `capture-${++id}`, now: () => new Date(0), writePngToClipboard: () => null,
    onCaptured: () => {}, onError: error => { errors.push(error); }, onTiming: line => { lines.push(line); },
  });
  return {
    controller, calls, files, errors, lines, help: () => help, sent: () => sent,
    changeDisplays: () => { for (const listener of [...changed]) listener(); },
    capture: async () => { const result = await controller.start(); if (result.ok) await controller.cancelFromOverlay(100); return result; },
    left: () => files.filter(file => existsSync(dirname(file))),
  };
}
const writes = (tiff: Buffer): Tool => (file, format) => writeFile(file, format === 'tiff' ? tiff : PNG);

describe('capturing a single Mac display', () => {
  it('brings the unpacked picture to the page and says so in the timing line', async () => {
    let mode = 0;
    const run = setup(async (file, format) => { mode = (await stat(dirname(file))).mode & 0o777; await writes(good)(file, format); });
    assert.deepEqual(await run.capture(), { ok: true });
    assert.deepEqual(await run.controller.start(), { ok: true });
    assert.deepEqual(run.calls, ['tiff', 'tiff']);
    assert.deepEqual(run.left(), [], 'the file is gone while the overlay is still up');
    assert.ok(unwrap(run.sent()!).pixels.equals(pixels));
    if (process.platform !== 'win32') assert.equal(mode, 0o700);
    assert.match(run.lines[1]!, /; 53x40 by screencapture, unpacked$/);
  });

  it('takes the PNG in the same capture when the file is no use, and from then on at once', async () => {
    const files: Record<string, Tool> = {
      empty: writes(Buffer.alloc(0)), cut: writes(good.subarray(0, 5_000)), strange: writes(Buffer.from('%PDF-1.7')),
      '16 bits': writes(tiffOf(W, H, pixels, { tags: { 258: { type: 3, data: [16, 16, 16, 16] } } })),
      'another size': writes(tiffOf(W - 1, H, pixelsOf(W - 1, H, noise))),
      missing: async (file, format) => { if (format === 'png') await writeFile(file, PNG); },
      'too large': async (file, format) => { await writeFile(file, format === 'png' ? PNG : good); if (format === 'tiff') await truncate(file, MAX_SCREENSHOT_BYTES + 1); },
      'a failing tool': async (file, format) => { if (format === 'tiff') throw Object.assign(new Error('exit 1'), { code: 1, stderr: 'could not write' }); await writeFile(file, PNG); },
    };
    for (const [name, tool] of Object.entries(files)) {
      const run = setup(tool);
      assert.deepEqual(await run.capture(), { ok: true }, name);
      assert.ok(PNG.equals(run.sent()!), name);
      assert.deepEqual(await run.capture(), { ok: true }, name);
      assert.deepEqual(run.calls, ['tiff', 'png', 'png'], name);
      assert.deepEqual(run.left(), [], name);
      assert.deepEqual(run.errors, [], name);
      assert.match(run.lines[0]!, / by screencapture, first since the start$/, name);
    }
  });

  it('fails as before when the PNG is no use either', async () => {
    const run = setup(file => writeFile(file, 'nothing'));
    assert.deepEqual(await run.capture(), { ok: false, error: 'capture-failed' });
    assert.deepEqual([run.calls, run.errors, run.left()], [['tiff', 'png'], ['capture-failed'], []]);
  });

  it('takes no second picture when the first took so long that the screen has moved on', async (t: TestContext) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const run = setup(async (file, format) => { now += 1_001; await writes(Buffer.alloc(0))(file, format); });
    assert.deepEqual(await run.capture(), { ok: false, error: 'capture-failed' });
    assert.deepEqual([run.calls, run.errors, run.left()], [['tiff'], ['capture-failed'], []]);
    assert.deepEqual(await run.capture(), { ok: true });
    assert.deepEqual(run.calls, ['tiff', 'png']);
  });

  it('goes straight to the PNG until the permission is certain', async () => {
    // The first capture is the one that makes the system ask.
    let status: ScreenPermissionStatus = 'not-determined';
    const run = setup(async (file, format) => { status = 'granted'; await writes(good)(file, format); }, { permission: () => status });
    assert.deepEqual(await run.capture(), { ok: true });
    assert.deepEqual(await run.capture(), { ok: true });
    assert.deepEqual(run.calls, ['png', 'tiff']);
    const unknown = setup(writes(good), { permission: () => 'unknown' });
    assert.deepEqual(await unknown.capture(), { ok: true });
    assert.deepEqual(unknown.calls, ['png']);
  });

  it('asks nobody twice when the permission is refused', async () => {
    const run = setup(async file => { await writeFile(file, good); throw Object.assign(new Error(), { code: 1, stderr: 'Screen recording is not permitted' }); });
    assert.deepEqual(await run.capture(), { ok: false, error: 'permission-denied' });
    assert.deepEqual([run.calls, run.help(), run.left()], [['tiff'], 1, []]);
    await assert.rejects(captureMacScreen(DISPLAY, new AbortController().signal, async () => { throw Object.assign(new Error(), { stderr: 'not authorized' }); }, { onRefused: () => assert.fail('It was no file at all') }), ScreenPermissionError);
  });

  it('leaves out the unpacked picture only where it would not fit', async () => {
    for (const [width, height, format] of [[2560, 1440, 'tiff'], [3008, 1692, 'tiff'], [3200, 1800, 'tiff'], [3360, 1890, 'png'], [3840, 2160, 'png']] as const) {
      const run = setup(async () => { throw new Error('The size is known before the capture'); }, { display: { ...DISPLAY, bounds: { x: 0, y: 0, width, height }, scaleFactor: 2 } });
      await run.capture();
      assert.equal(run.calls[0], format, `${width * 2}x${height * 2}`);
    }
  });

  it('has nothing left on the disk as soon as the capture is called off or the app quits', async () => {
    for (const end of ['quit', 'display change'] as const) {
      const started = Promise.withResolvers<void>();
      const run = setup(async (file, _format, signal) => {
        await writeFile(file, good);
        started.resolve();
        await new Promise((_, reject) => { signal!.addEventListener('abort', () => { reject(signal!.reason); }); });
      });
      const capture = run.controller.start();
      await started.promise;
      assert.equal(run.left().length, 1);
      if (end === 'quit') run.controller.dispose();
      else run.changeDisplays();
      assert.deepEqual(run.left(), [], `${end}: gone before anything else happens`);
      assert.deepEqual(await capture, { ok: false, error: 'capture-failed' });
      assert.deepEqual([run.calls, run.left()], [['tiff'], []], 'no second picture');
    }
  });

  it('starts nothing for a capture that is already over', async () => {
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(captureMacScreen(DISPLAY, abort.signal, async () => assert.fail('The tool ran'), { onRefused() {} }), { name: 'AbortError' });
  });
});
