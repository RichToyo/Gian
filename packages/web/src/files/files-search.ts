/**
 * Finding files by name below a folder. The Host walks the folder and says how
 * well each name fits; this asks it, stops it when the words change, and puts
 * the answers of several folders together. Desktop, Documents and Downloads
 * are left out of a search until somebody has opened them in Files or asks for
 * them here, because looking into them makes macOS ask for permission.
 */
import { useEffect, useMemo, useState } from 'react';
import { loadAllFiles, noLocalFiles, searchLocalFiles, type LocalEntry, type LocalSearchResult } from '../api.js';
import { joinPath, resolveInTrees } from '../panels8/folder-nav.js';
import { codeOf, filesTree } from './files-tree.js';

export const SHOWN_RESULTS = 200;
/** Long enough to skip the letters of a word typed quickly. */
const PAUSE = 80;

export interface FileSearch {
  /** The words these results are for; null before the first answer. */
  query: string | null;
  results: LocalEntry[];
  searching: boolean;
  /** What stopped it early: results, entries, depth, time. */
  limits: string[];
  /** Of the folders searched besides `root`: those macOS doesn't let Gian read. */
  denied: string[];
  /** Why `root` could not be searched. */
  error: string | null;
}

const NOTHING: FileSearch = { query: null, results: [], searching: false, limits: [], denied: [], error: null };
const order = new Intl.Collator(undefined, { numeric: true });
const depth = (path: string) => path.split('/').length;

export function mergeResults(lists: ReadonlyArray<readonly LocalEntry[]>): LocalEntry[] {
  return lists.flat().sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0) || depth(a.path) - depth(b.path) || order.compare(a.path, b.path));
}

/** A Host without local folders still knows the files of its workspaces. */
async function searchWorkspace(root: string, query: string): Promise<LocalSearchResult | null> {
  const hit = resolveInTrees(root, filesTree.trees);
  if (!hit) return null;
  const words = query.toLowerCase();
  const below = hit.rel ? `${hit.rel}/` : '';
  const matches = (await loadAllFiles(hit.treeId)).flatMap(path => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const at = path.startsWith(below) ? name.toLowerCase().indexOf(words) : -1;
    if (at < 0) return [];
    return [{ name, path: joinPath(root, path.slice(below.length)), kind: 'file' as const, hidden: false, modTime: '', linkTarget: null, linkIsDir: null, rank: at === 0 ? 1 : 4 }];
  });
  return { matches, limits: [], skipped: [] };
}

async function searchFolder(root: string, query: string, how: { hidden: boolean; ignored: boolean; signal: AbortSignal }) {
  try {
    return await searchLocalFiles(root, query, how);
  } catch (error) {
    const found = noLocalFiles(error) ? await searchWorkspace(root, query) : null;
    if (found) return found;
    throw error;
  }
}

/** `asked`: the protected folders below `root` that may be searched too. */
export function useFileSearch(words: string, root: string | null, asked: readonly string[], options: { hidden: boolean; ignored: boolean }): FileSearch {
  const query = words.trim();
  const [state, setState] = useState<FileSearch>(NOTHING);
  const { hidden, ignored } = options;
  const key = asked.join('\n');
  useEffect(() => {
    if (!query || !root) { setState(NOTHING); return; }
    const abort = new AbortController();
    setState(previous => ({ ...previous, searching: true }));
    const timer = setTimeout(() => {
      const folders = [root, ...(key ? key.split('\n') : [])];
      const answers: Array<LocalSearchResult | null> = folders.map(() => null);
      const denied: string[] = [];
      let error: string | null = null;
      let left = folders.length;
      for (const [index, folder] of folders.entries()) {
        void searchFolder(folder, query, { hidden, ignored, signal: abort.signal })
          .then(answer => { answers[index] = answer; }, (reason: unknown) => {
            if (index === 0) error = codeOf(reason);
            else if (codeOf(reason) === 'permission_denied') denied.push(folder);
          })
          .then(() => {
            if (abort.signal.aborted) return;
            left -= 1;
            // Something to show, or all of them have answered.
            const results = mergeResults(answers.map(answer => answer?.matches ?? []));
            if (left > 0 && results.length === 0) return;
            const limits = [...new Set(answers.flatMap(answer => answer?.limits ?? []))];
            if (results.length > SHOWN_RESULTS && !limits.includes('results')) limits.push('results');
            setState({ query, results: results.slice(0, SHOWN_RESULTS), searching: left > 0, limits, denied: [...denied], error });
          });
      }
    }, PAUSE);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [query, root, key, hidden, ignored]);
  return query ? state : NOTHING;
}

/** The parts of a name to mark for `query`. */
export function useMarks(query: string): (name: string) => Array<{ text: string; hit: boolean }> {
  return useMemo(() => {
    const words = query.normalize('NFC').toLowerCase();
    const parts = [words, ...words.split(/\s+/)].filter(part => part && !part.includes('/'));
    return name => {
      const folded = name.normalize('NFC').toLowerCase();
      if (folded.length !== name.length) return [{ text: name, hit: false }];
      for (const part of parts) {
        const at = folded.indexOf(part);
        if (at >= 0) return [{ text: name.slice(0, at), hit: false }, { text: name.slice(at, at + part.length), hit: true }, { text: name.slice(at + part.length), hit: false }].filter(item => item.text);
      }
      return [{ text: name, hit: false }];
    };
  }, [query]);
}
