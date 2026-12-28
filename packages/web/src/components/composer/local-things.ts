/**
 * What was dropped on a message box or pasted into it (v0.8.5): a file or a
 * folder. The browser can't always say (a link to a folder, anything that is
 * pasted), the desktop can: it looks where the thing is on disk. Without the
 * desktop it is the browser's word, and else a file.
 */
import { useEffect, useState } from 'react';
import { desktopBridge } from '../../desktop-bridge.js';

/** `folder`: what the browser says. */
export interface DroppedFile { file: File; folder: boolean }

/** Longer than any disk that is there; then the browser's word has to do. */
const PATIENCE = 10_000;
/** An answer that comes sooner shows only what the thing is, and no card that waits. */
const AT_ONCE = 100;

/** Where it is on disk; '' when only the page has it (a screenshot), or in a browser. */
export function pathOf(file: File): string {
  try { return desktopBridge()?.files?.pathForFile(file) || ''; } catch { return ''; }
}

/** There is somebody to ask about it: until the answer its card has no kind. */
export const canAsk = (file: File): boolean => Boolean(desktopBridge()?.files?.kinds) && pathOf(file) !== '';

/** What each of them is, in their order. `none`: neither a file nor a folder, or gone. */
export async function kindsOf(things: readonly DroppedFile[]): Promise<Array<'file' | 'folder' | 'none'>> {
  let late: ReturnType<typeof setTimeout> | undefined;
  const told = await Promise.race([
    Promise.resolve(desktopBridge()?.files?.kinds?.(things.map(({ file }) => file))).catch(() => null),
    new Promise<null>(done => { late = setTimeout(() => done(null), PATIENCE); }),
  ]);
  clearTimeout(late);
  return things.map(({ folder }, at) => told?.[at] ?? (folder ? 'folder' : 'file'));
}

/** Something waits for an answer, and has for long enough to say so. */
export function useLongWait(waits: boolean): boolean {
  const [long, setLong] = useState(false);
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(() => setLong(true), AT_ONCE);
    return () => { clearTimeout(timer); setLong(false); };
  }, [waits]);
  return waits && long;
}
