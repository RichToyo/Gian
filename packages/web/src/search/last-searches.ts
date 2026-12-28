/**
 * What was looked for last (v0.8.5): the search shows it before a word is
 * typed. Kept on this computer only, like the other choices of the window.
 */
const KEY = 'gian.search.last';
const KEEP = 5;
/** One letter is not worth coming back to. */
const SHORTEST = 2;

export interface LastSearch {
  words: string;
  /** Looked for in messages only. */
  im?: true;
}

const same = (a: LastSearch, b: LastSearch): boolean => a.words.toLowerCase() === b.words.toLowerCase() && a.im === b.im;

function keep(searches: LastSearch[]): LastSearch[] {
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify(searches)); } catch { /* not essential */ }
  return searches;
}

export function lastSearches(): LastSearch[] {
  try {
    const kept: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? '[]');
    if (!Array.isArray(kept)) return [];
    return kept.flatMap((entry: Partial<LastSearch> | null) => (typeof entry?.words === 'string' && entry.words.trim()
      ? [{ words: entry.words, ...(entry.im === true && { im: true as const }) }] : [])).slice(0, KEEP);
  } catch { return []; }
}

export function rememberSearch(search: LastSearch): void {
  const words = search.words.trim();
  if ([...words].length < SHORTEST) return;
  const now: LastSearch = { words, ...(search.im && { im: true }) };
  keep([now, ...lastSearches().filter(other => !same(other, now))].slice(0, KEEP));
}

/** Without one: all of them. Answers what is left. */
export const forgetSearch = (search?: LastSearch): LastSearch[] => keep(search ? lastSearches().filter(other => !same(other, search)) : []);
