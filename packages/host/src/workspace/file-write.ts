import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { resolveWithinWorkspace } from './safe-path.js';

/** Largest file the editor saves (the same bound the editor reads). */
export const FILE_WRITE_MAX_BYTES = 1024 * 1024;

export type FileWriteFailure =
  | { error: 'path required' | 'path escapes working tree' | 'not a file' | 'git metadata is read-only'; status: 400 }
  | { error: 'file not found'; status: 404 }
  | { error: 'file changed on disk'; status: 409 }
  | { error: 'file too large'; status: 413 }
  | { error: 'file not writable'; status: 403 }
  | { error: 'file write failed'; status: 500 };

export type FileWriteResult =
  | { ok: true; size: number; sha256: string; mtimeMs: number }
  | ({ ok: false } & FileWriteFailure);

export function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function errnoCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
}

/**
 * Saves an edited text file inside a working tree (the editor's ⌘S).
 *
 * - The path must resolve, after symlinks, inside the working tree; files
 *   under `.git/` are refused.
 * - Only an existing regular file is replaced; a symlink, a directory or a
 *   missing file is refused (the editor saves files it opened).
 * - With `baseSha256` (the hash of what the editor loaded), a file changed
 *   on disk since then is refused instead of overwritten.
 * - The new bytes go to a temporary file beside the target (same mode),
 *   are synced, and replace the target with a rename, so a crash never
 *   leaves a half-written file.
 */
export async function writeWorkingTreeFile(
  root: string,
  relativePath: string,
  content: string,
  baseSha256?: string | null,
): Promise<FileWriteResult> {
  if (!relativePath) return { ok: false, error: 'path required', status: 400 };
  const target = await resolveWithinWorkspace(root, relativePath);
  if (!target) return { ok: false, error: 'path escapes working tree', status: 400 };
  // Inside the tree after symlinks: no part of the way may be `.git`.
  let inside: string;
  try {
    inside = relative(await realpath(root), target);
  } catch {
    return { ok: false, error: 'path escapes working tree', status: 400 };
  }
  if (relativePath.split(/[\\/]+/).includes('.git') || inside.split(sep).includes('.git')) {
    return { ok: false, error: 'git metadata is read-only', status: 400 };
  }
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > FILE_WRITE_MAX_BYTES) return { ok: false, error: 'file too large', status: 413 };

  let before;
  try {
    before = await lstat(target);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, error: 'file not found', status: 404 };
    return { ok: false, error: 'file write failed', status: 500 };
  }
  if (before.isSymbolicLink() || !before.isFile()) return { ok: false, error: 'not a file', status: 400 };

  if (baseSha256) {
    let current: Buffer;
    try {
      const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        current = await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch {
      return { ok: false, error: 'file write failed', status: 500 };
    }
    if (sha256Hex(current) !== baseSha256) return { ok: false, error: 'file changed on disk', status: 409 };
  }

  const directory = dirname(target);
  const temporary = join(directory, `.${basename(target)}.gian-${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  let published = false;
  try {
    handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      before.mode & 0o777,
    );
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    // The file must still be the one checked above (not swapped for a
    // symlink or another file meanwhile).
    const current = await lstat(target);
    if (current.isSymbolicLink() || !current.isFile() || current.ino !== before.ino || current.dev !== before.dev) {
      return { ok: false, error: 'file changed on disk', status: 409 };
    }
    await rename(temporary, target);
    published = true;
    const after = await lstat(target);
    return { ok: true, size: bytes.length, sha256: sha256Hex(bytes), mtimeMs: after.mtimeMs };
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return { ok: false, error: 'file not writable', status: 403 };
    return { ok: false, error: 'file write failed', status: 500 };
  } finally {
    await handle?.close().catch(() => undefined);
    if (!published) await unlink(temporary).catch(() => undefined);
  }
}
