import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ScreenshotDisplay, ScreenshotSource, ScreenPermissionStatus } from './controller.js';

// Raw capture budget, independent of the smaller attachment transport limit.
export const MAX_SCREENSHOT_BYTES = 96 * 1024 * 1024;

export class ScreenPermissionError extends Error {}

export async function withScreenPermission<T>(
  permission: () => ScreenPermissionStatus,
  capture: () => Promise<T>,
): Promise<T> {
  const status = permission();
  if (status === 'denied' || status === 'restricted') throw new ScreenPermissionError();
  const result = await capture();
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

/** With a single display there is no ambiguity about the main screen.
 * Capture it silently, without a picker, cursor or thumbnail resampling. */
export async function captureMacScreen(
  display: ScreenshotDisplay,
  signal: AbortSignal,
  execute: (file: string, args: string[], options: { signal: AbortSignal }) => Promise<unknown> = promisify(execFile),
): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'gian-capture-'));
  const file = join(dir, 'screen.png');
  try {
    await execute('/usr/sbin/screencapture', ['-x', '-m', '-t', 'png', file], { signal });
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_SCREENSHOT_BYTES) throw new Error('Invalid capture size');
    return nativePixels(display, await readFile(file, { signal }));
  } catch (error) {
    const { stderr } = error as { stderr?: string };
    if (/not authorized|permission denied|not permitted|screen recording/i.test(stderr ?? '')) {
      throw new ScreenPermissionError();
    }
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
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
