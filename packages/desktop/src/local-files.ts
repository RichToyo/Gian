import { realpathSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { mimeForPickedFile } from './resource-picker.js';

/** At most this many paths from one native dialog. */
export const MAX_LOCAL_PATHS = 64;

/** A file or folder the owner picked, by its absolute (real) path. */
export interface LocalPathEntry {
  kind: 'file' | 'folder';
  path: string;
  name: string;
  /** A file's type by extension; null for a folder. */
  mime: string | null;
}

export interface LocalPathPick {
  paths: LocalPathEntry[];
  /** Names of selections that are neither a file nor a folder, or vanished. */
  rejected: string[];
}

/**
 * The native dialog's selections as absolute paths: nothing is read, copied
 * or size-capped (the IM composer forwards paths; the Host reads them where
 * they are). Folders are never enumerated.
 */
export function readLocalPaths(selected: readonly string[]): LocalPathPick {
  const paths: LocalPathEntry[] = [];
  const rejected: string[] = [];
  for (const choice of selected.slice(0, MAX_LOCAL_PATHS)) {
    try {
      const path = realpathSync.native(choice);
      const stat = statSync(path);
      const name = basename(path) || path;
      if (stat.isDirectory()) paths.push({ kind: 'folder', path, name, mime: null });
      else if (stat.isFile()) paths.push({ kind: 'file', path, name, mime: mimeForPickedFile(path) });
      else rejected.push(name);
    } catch {
      rejected.push(basename(choice) || choice);
    }
  }
  return { paths, rejected };
}
