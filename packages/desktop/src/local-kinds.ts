import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

/** What something on this Mac is; a link is what it leads to. `none`: neither
 *  a file nor a folder, or gone. Null: it can't be told. */
export type LocalKind = 'file' | 'folder' | 'none' | null;

const GONE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

/**
 * What the page holds `File`s for (dropped, pasted), in their order: the
 * preload has their paths, the page names none. One after the other: a disk
 * that doesn't answer holds one thread, and never the app.
 */
export async function localKinds(paths: unknown): Promise<LocalKind[]> {
  const kinds: LocalKind[] = [];
  for (const path of Array.isArray(paths) ? paths as unknown[] : []) {
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) { kinds.push(null); continue; }
    kinds.push(await stat(path).then(
      at => (at.isDirectory() ? 'folder' : at.isFile() ? 'file' : 'none'),
      (error: NodeJS.ErrnoException) => (GONE.has(error.code ?? '') ? 'none' : null),
    ));
  }
  return kinds;
}
