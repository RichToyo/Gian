/**
 * The light trackpad tap when a separator enters one of its stops (v0.8.4).
 * It is Gian's own small addon (native/haptics.m), built beside the Host for
 * the packaged app. Without it (`pnpm dev`, another system, a file that does
 * not load) nothing happens, and the log says so once.
 */
import type { IpcMain, IpcMainEvent } from 'electron';
import { createRequire } from 'node:module';

export const HAPTICS_ADDON = 'haptics.node';
export const ALIGN_CHANNEL = 'desktop:haptics:align';

/** Calling it taps. `prepare` loads the addon ahead of that: macOS checks a
 *  new file when it is first loaded, which takes a quarter of a second. */
export interface AlignmentTap { (): void; prepare(): void }

export function createAlignmentTap(path: string, {
  platform = process.platform,
  load = createRequire(import.meta.url) as (path: string) => unknown,
  log = (message: string, error: unknown) => console.warn(message, error),
}: { platform?: NodeJS.Platform; load?: (path: string) => unknown; log?: (message: string, error: unknown) => void } = {}): AlignmentTap {
  // Undefined: not loaded yet. Null: there is none.
  let align: (() => void) | null | undefined = platform === 'darwin' ? undefined : null;
  const orNone = (run: () => void) => {
    try { run(); } catch (error) { align = null; log('[desktop] No trackpad feedback', error); }
  };
  const prepare = () => {
    if (align !== undefined) return;
    orNone(() => {
      const addon = load(path) as { align?: unknown } | null;
      if (typeof addon?.align !== 'function') throw new Error('The addon has no align()');
      align = addon.align as () => void;
    });
  };
  return Object.assign(() => { prepare(); orNone(() => align?.()); }, { prepare });
}

/** One way, from the main window's page only. */
export function listenForAlignment(ipc: Pick<IpcMain, 'on'>, isTrustedSender: (sender: IpcMainEvent['sender']) => boolean, tap: () => void): void {
  ipc.on(ALIGN_CHANNEL, event => { if (isTrustedSender(event.sender)) tap(); });
}
