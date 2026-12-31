import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ScreenshotDisplay, ScreenshotSource, ScreenPermissionStatus } from './controller.js';
import { unpackedPng } from './unpacked.js';

// Raw capture budget, independent of the smaller attachment transport limit.
export const MAX_SCREENSHOT_BYTES = 96 * 1024 * 1024;
/** What an unpacked picture needs besides its pixels, with room to spare: the
 * profile, the list of strips and a byte for each row. */
const UNPACKED_EXTRA_BYTES = 1024 * 1024;
/** Take the picture again only while it still shows what the shortcut was
 * pressed for. */
const RETRY_WITHIN_MS = 1_000;

export class ScreenPermissionError extends Error {}

export async function withScreenPermission<T>(
  permission: () => ScreenPermissionStatus,
  capture: (status: ScreenPermissionStatus) => Promise<T>,
): Promise<T> {
  const status = permission();
  if (status === 'denied' || status === 'restricted') throw new ScreenPermissionError();
  const result = await capture(status);
  // Each question to the system blocks this process for about 10 ms.
  if (status === 'granted') return result;
  // A first request may trigger TCC. A refusal can return just the wallpaper.
  const current = permission();
  if (current !== 'granted' && current !== 'unknown') throw new ScreenPermissionError();
  return result;
}

/** Never accept a logical-size image and stretch it to fill a Retina canvas. */
function nativePixels(display: ScreenshotDisplay, png: Buffer): Buffer {
  if (png.length < 24 || png.toString('ascii', 12, 16) !== 'IHDR'
    || png.readUInt32BE(16) !== Math.round(display.bounds.width * display.scaleFactor)
    || png.readUInt32BE(20) !== Math.round(display.bounds.height * display.scaleFactor)) {
    throw new Error('Screen capture did not return native display pixels');
  }
  return png;
}

type MacExecute = (file: string, args: string[], options: { signal: AbortSignal }) => Promise<unknown>;

/** With a single display there is no ambiguity about the main screen.
 * Capture it silently, without a picker, cursor or thumbnail resampling.
 *
 * With `unpacked` the tool writes plain pixels, which is much faster than a PNG.
 * If they can't be used the tool takes a PNG after all, and `onRefused` hears of
 * it, so that the next capture needn't try again. */
export async function captureMacScreen(
  display: ScreenshotDisplay,
  signal: AbortSignal,
  execute: MacExecute = promisify(execFile),
  unpacked?: { onRefused(): void },
): Promise<{ png: Uint8Array; unpacked: boolean }> {
  const width = Math.round(display.bounds.width * display.scaleFactor);
  const height = Math.round(display.bounds.height * display.scaleFactor);
  if (unpacked && width * height * 4 + UNPACKED_EXTRA_BYTES <= MAX_SCREENSHOT_BYTES) {
    const started = performance.now();
    try {
      return { png: await unpackedPng(await macScreenFile('tiff', signal, execute), width, height), unpacked: true };
    } catch (error) {
      if (signal.aborted || error instanceof ScreenPermissionError) throw error;
      unpacked.onRefused();
      if (performance.now() - started > RETRY_WITHIN_MS) throw error;
    }
  }
  return { png: new Uint8Array(nativePixels(display, await macScreenFile('png', signal, execute))), unpacked: false };
}

/** The file that Apple's tool writes. Its private folder is gone when this
 * ends, and at once when the capture is called off: the app may be quitting. */
async function macScreenFile(format: 'png' | 'tiff', signal: AbortSignal, execute: MacExecute): Promise<Buffer> {
  signal.throwIfAborted();
  const dir = mkdtempSync(join(tmpdir(), 'gian-capture-'));
  const file = join(dir, `screen.${format}`);
  const clear = () => rmSync(dir, { recursive: true, force: true });
  const clearNow = () => {
    try {
      clear();
    } catch {
      // The tool was still writing. The end below clears what is left.
    }
  };
  try {
    const written = execute('/usr/sbin/screencapture', ['-x', '-m', '-t', format, file], { signal });
    signal.addEventListener('abort', clearNow);
    await written;
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_SCREENSHOT_BYTES) throw new Error('Invalid capture size');
    return await readFile(file, { signal });
  } catch (error) {
    const { stderr } = error as { stderr?: string };
    if (/not authorized|permission denied|not permitted|screen recording/i.test(stderr ?? '')) {
      throw new ScreenPermissionError();
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', clearNow);
    clear();
  }
}

/** Electron takes one thumbnail size per request. Use only the matching
 * displays from each batch. Unlike CLI screen indices, display IDs let us
 * bind two identical monitors to the right overlays. */
export async function captureMacDisplaySources(
  displays: readonly ScreenshotDisplay[],
  capture: (size: { width: number; height: number }) => Promise<ScreenshotSource[]>,
  permission: () => ScreenPermissionStatus,
  signal: AbortSignal,
): Promise<ScreenshotSource[]> {
  const batches = new Map<string, { width: number; height: number; ids: Set<string> }>();
  for (const { id, bounds, scaleFactor } of displays) {
    const width = Math.round(bounds.width * scaleFactor);
    const height = Math.round(bounds.height * scaleFactor);
    const key = `${width}x${height}`;
    const batch = batches.get(key) ?? { width, height, ids: new Set<string>() };
    batch.ids.add(String(id));
    batches.set(key, batch);
  }

  const result: ScreenshotSource[] = [];
  for (const { width, height, ids } of batches.values()) {
    signal.throwIfAborted();
    const sources = await withScreenPermission(permission, () => capture({ width, height }));
    result.push(...sources.filter(source => ids.has(source.display_id)));
  }
  return result;
}

export function macDisplayPng(display: ScreenshotDisplay, source: ScreenshotSource): Buffer {
  const { thumbnail } = source;
  // Desktop sources may be physical 1x bitmaps or multi-representation images.
  const factors = thumbnail.getScaleFactors();
  const scaleFactor = factors.includes(display.scaleFactor) ? display.scaleFactor : 1;
  return nativePixels(display, thumbnail.toPNG({ scaleFactor }));
}

export async function saveScreenshot(
  filename: string,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<boolean> {
  const { dialog, nativeImage } = await import('electron');
  if (nativeImage.createFromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).isEmpty()) {
    throw new Error('Invalid screenshot image');
  }
  if (signal.aborted) return false;
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: 'Save Screenshot',
    defaultPath: filename,
    filters: [{ name: 'PNG Image', extensions: ['png'] }],
  });
  if (canceled || !filePath || signal.aborted) return false;
  if (!/\.png$/i.test(filePath)) throw new Error('Expected a PNG filename');
  await writeFile(filePath, bytes, { mode: 0o600 });
  return true;
}
