import { realpathSync, statSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import type { IpcMainInvokeEvent, OpenDialogOptions, OpenDialogReturnValue, WebContents } from 'electron';
import { mimeForPickedFile } from './resource-picker.js';

/** At most this many paths from one native dialog. */
export const MAX_LOCAL_PATHS = 64;

export async function pickProgram(
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  options: unknown,
  isMainWindowSender: (sender: WebContents) => boolean,
  showOpenDialog: (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>,
): Promise<string | null> {
  const trusted = () => isMainWindowSender(event.sender)
    && !!event.senderFrame && event.senderFrame === event.sender.mainFrame;
  if (!trusted()) return null;

  const input = options && typeof options === 'object' ? options : {};
  const title = 'title' in input && typeof input.title === 'string' ? input.title.trim() : '';
  const path = 'defaultPath' in input && typeof input.defaultPath === 'string' ? input.defaultPath.trim() : '';
  const dialog: OpenDialogOptions = {
    title: title && title.length <= 256 && !/[\x00-\x1f]/.test(title) ? title : 'Choose a program',
    properties: ['openFile', 'showHiddenFiles'],
  };
  if (isAbsolute(path) && !path.includes('\0')) {
    const candidate = resolve(path);
    try {
      await access(candidate);
      dialog.defaultPath = candidate;
    } catch {
      // A stale program path must not prevent the panel from opening.
    }
    if (!trusted()) return null;
  }
  const result = await showOpenDialog(dialog);
  return result.canceled ? null : result.filePaths[0] ?? null;
}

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
