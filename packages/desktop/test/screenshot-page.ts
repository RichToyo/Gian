// Loads the real screenshot pages in a headless browser with a fake bridge and
// synthetic images. Nothing here captures a screen, opens a window or uses a port.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { extname } from 'node:path';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { chromium, errors, type Browser, type Page } from 'playwright';
import { startBrowser } from '../../../scripts/start-browser.mjs';

export type Pixel = [number, number, number];
export type Bitmap = { width: number; height: number; at(x: number, y: number): Pixel };

export const ORIGIN = 'https://screenshot.example.test';
const TYPES: Record<string, string> = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
};

/** The installed Chrome, or Playwright's own Chromium. Null if there is neither; one that hangs is a failure. */
export async function launchBrowser(): Promise<Browser | null> {
  for (const channel of ['chrome', undefined]) {
    try {
      return await startBrowser(() => chromium.launch({ channel, headless: true }));
    } catch (error) {
      if (error instanceof errors.TimeoutError) throw error;
      // Try the next one.
    }
  }
  return null;
}

/** An opaque 8-bit RGB PNG from a pixel function. */
export function encodePng(width: number, height: number, pixel: (x: number, y: number) => Pixel): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), out.length - 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0, i = 0; y < height; y++) {
    i++;
    for (let x = 0; x < width; x++) for (const value of pixel(x, y)) rows[i++] = value;
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function pngChunks(png: Uint8Array): { type: string; data: Buffer }[] {
  const bytes = Buffer.from(png);
  const chunks = [];
  for (let i = 8; i < bytes.length;) {
    const length = bytes.readUInt32BE(i);
    chunks.push({ type: bytes.toString('latin1', i + 4, i + 8), data: bytes.subarray(i + 8, i + 8 + length) });
    i += length + 12;
  }
  return chunks;
}

/** Decode an 8-bit RGB or RGBA PNG without the browser that produced it. */
export function decodePng(png: Uint8Array): Bitmap {
  const chunks = pngChunks(png);
  const header = chunks[0]!.data;
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const bpp = { 2: 3, 6: 4 }[header[9]!]!;
  const raw = inflateSync(Buffer.concat(chunks.filter(({ type }) => type === 'IDAT').map(({ data }) => data)));
  const stride = width * bpp;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let i = 0; i < stride; i++) {
      const left = i < bpp ? 0 : out[y * stride + i - bpp]!;
      const up = y ? out[(y - 1) * stride + i]! : 0;
      const corner = y && i >= bpp ? out[(y - 1) * stride + i - bpp]! : 0;
      const estimate = left + up - corner;
      const [a, b, c] = [left, up, corner].map(value => Math.abs(estimate - value)) as Pixel;
      const paeth = a <= b && a <= c ? left : b <= c ? up : corner;
      out[y * stride + i] = raw[y * (stride + 1) + 1 + i]! + [0, left, up, (left + up) >> 1, paeth][filter]!;
    }
  }
  return {
    width, height,
    at: (x, y) => [...out.subarray(y * stride + x * bpp, y * stride + x * bpp + 3)] as unknown as Pixel,
  };
}

/** Serve the renderer files, compiling the shared modules straight from source. */
export async function openPage(browser: Browser, width: number, height: number, scale: number): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale });
  // Local files only, so a longer wait is always a failure.
  page.setDefaultTimeout(5_000);
  page.on('pageerror', error => { throw error; });
  // The test loader wraps named functions in this helper, which the page lacks.
  await page.addInitScript({ content: 'globalThis.__name = value => value;' });
  await page.route(`${ORIGIN}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    const module = /^\/dist\/(.+)\.js$/.exec(path);
    const file = new URL(module ? `../src/${module[1]}.ts` : `..${path}`, import.meta.url);
    const source = await readFile(file);
    await route.fulfill({
      contentType: TYPES[extname(path)],
      body: module ? stripTypeScriptTypes(source.toString()) : source,
    });
  });
  return page;
}

export type Completed = { bytes: Buffer; action?: string; extra?: unknown };

export class OverlayPage {
  private constructor(readonly page: Page, readonly scale: number) {}

  static async open(
    browser: Browser, png: Uint8Array,
    { width, height, scale }: { width: number; height: number; scale: number },
  ): Promise<OverlayPage> {
    const page = await openPage(browser, width, height, scale);
    await page.addInitScript(() => {
      const bridge = { image: '', captures: 0, claims: true, completed: [] as unknown[], result: true as unknown, cancelled: 0, painted: 0, report: undefined as unknown, refresh: (_capture: unknown) => {}, clear: () => {} };
      Object.assign(window, {
        bridge,
        gianScreenshotOverlay: {
          claim: async () => bridge.claims,
          cancel: async () => { bridge.cancelled++; return true; },
          painted: (report: unknown) => { bridge.painted++; bridge.report = report; },
          onRefresh: (listener: (capture: unknown) => void) => { bridge.refresh = listener; },
          onClear: (listener: () => void) => { bridge.clear = listener; },
          complete: async (_id: string, bytes: Uint8Array, action?: string, extra?: unknown) => {
            bridge.completed.push({ bytes, action, extra });
            return bridge.result;
          },
        },
      });
    });
    await page.goto(`${ORIGIN}/renderer/screenshot.html`);
    const overlay = new OverlayPage(page, scale);
    await overlay.refresh(png);
    return overlay;
  }

  /** Start a capture, as the controller does, with a new image or the same one. */
  async refresh(png?: Uint8Array): Promise<void> {
    await this.page.evaluate(image => {
      const { bridge } = window as any;
      if (image) bridge.image = image;
      bridge.painted = 0;
      bridge.captures++;
      bridge.refresh({
        captureId: 'capture-1',
        imagePngBytes: Uint8Array.from(atob(bridge.image), char => char.charCodeAt(0)),
        targetLabel: 'Example session',
        clipboardOnly: false,
      });
    }, png && Buffer.from(png).toString('base64'));
    await this.page.waitForFunction(() => (window as any).bridge.painted === 1);
  }

  /** Drag between two points in CSS pixels. */
  async drag(x1: number, y1: number, x2: number, y2: number, steps = 4): Promise<void> {
    await this.page.mouse.move(x1, y1);
    await this.page.mouse.down();
    await this.page.mouse.move(x2, y2, { steps });
    await this.page.mouse.up();
  }

  async click(...points: [number, number][]): Promise<void> {
    for (const [x, y] of points) await this.page.mouse.click(x, y);
  }

  async press(...keys: string[]): Promise<void> {
    for (const key of keys) await this.page.keyboard.press(key);
  }

  /** Choose a color, a size or a kind in the menu of the tool in use, which is
   * shut once something was drawn. */
  async choose(option: string): Promise<void> {
    if (!await this.page.isVisible('#options')) await this.page.click('[data-tool][aria-pressed="true"]');
    await this.page.click(`#options [data-${option}]`);
  }

  /** Press a finishing shortcut and return what the bridge received. The fake
   * main process refuses it by default, which keeps the capture open. */
  async complete(keys = 'Meta+c', accept = false): Promise<Completed> {
    const count = await this.page.evaluate(result => {
      const { bridge } = window as any;
      bridge.result = result;
      return bridge.completed.length;
    }, accept ? true : 'cancelled' as unknown);
    await this.press(keys);
    await this.page.waitForFunction(n => (window as any).bridge.completed.length > n, count);
    const { base64, ...rest } = await this.page.evaluate(() => {
      const { bytes, action, extra } = (window as any).bridge.completed.at(-1);
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return { base64: btoa(binary), action, extra };
    });
    return { ...rest, bytes: Buffer.from(base64, 'base64') };
  }

  async export(): Promise<Bitmap> {
    return decodePng((await this.complete()).bytes);
  }

  async close(): Promise<void> {
    await this.page.close();
  }
}

/** The page of a pinned screenshot, with a bridge that logs what it asks for. */
export class PinPage {
  private constructor(readonly page: Page) {}

  static async open(
    browser: Browser, png: Uint8Array | null,
    { width, height, scale }: { width: number; height: number; scale: number },
  ): Promise<PinPage> {
    const page = await openPage(browser, width, height, scale);
    await page.addInitScript(encoded => {
      const log: string[] = [];
      Object.assign(window, {
        log,
        gianScreenshotPin: {
          getImage: async () => encoded === null ? null : Uint8Array.from(atob(encoded), char => char.charCodeAt(0)),
          ready: () => { log.push('ready'); },
          drag: (phase: string) => { log.push(phase); },
          close: () => { log.push('close'); },
        },
      });
    }, png && Buffer.from(png).toString('base64'));
    await page.goto(`${ORIGIN}/renderer/screenshot-pin.html`);
    await page.waitForFunction(() => (window as any).log.length > 0);
    return new PinPage(page);
  }

  log(): Promise<string[]> {
    return this.page.evaluate(() => (window as any).log);
  }
}

/** Tall enough for the toolbar to stay below the 400 x 200 crop these tests use. */
export const VIEW = { width: 700, height: 420 };

/** Every pixel differs from its neighbours, so any shift or blend shows. */
export const noise = (x: number, y: number): Pixel =>
  [(x * 37 + y * 11) & 255, (x * 5 + y * 53) & 255, (x * 91 ^ y * 17) & 255];

/** An image of the whole view at a scale, from a function of image pixels. */
export const viewPng = (scale: number, pixel: (x: number, y: number) => Pixel) =>
  encodePng(VIEW.width * scale, VIEW.height * scale, pixel);

/** Compare without building a message for each of a few hundred thousand pixels. */
export function assertPixel(actual: Pixel, expected: Pixel, message: string): void {
  if (actual.some((value, i) => value !== expected[i])) assert.deepEqual(actual, expected, message);
}
