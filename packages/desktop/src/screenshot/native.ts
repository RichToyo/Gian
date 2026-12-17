import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

// Raw capture budget, independent of the smaller attachment transport limit.
export const MAX_SCREENSHOT_BYTES = 96 * 1024 * 1024;

const run = promisify(execFile);

export class ScreenPermissionError extends Error {}

/** One private directory per selection. Leave the output path absent so a
 * successful exit without a file (Esc on some macOS versions) is unambiguous. */
export async function captureMacScreen(
  signal: AbortSignal,
  execute: (file: string, args: string[], options: { signal: AbortSignal }) => Promise<unknown> = run,
): Promise<Uint8Array | null> {
  const dir = await mkdtemp(join(tmpdir(), 'gian-capture-'));
  const file = join(dir, 'selection.png');
  try {
    try {
      await execute('/usr/sbin/screencapture', ['-i', '-x', '-t', 'png', file], { signal });
    } catch (error) {
      const { code, stderr } = error as { code?: number; stderr?: string };
      if (/not authorized|permission denied|not permitted|screen recording/i.test(stderr ?? '')) {
        throw new ScreenPermissionError();
      }
      if (code === 1) return null;
      throw error;
    }
    const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info) return null;
    if (!info.isFile() || info.size > MAX_SCREENSHOT_BYTES) throw new Error('Invalid capture size');
    return await readFile(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
