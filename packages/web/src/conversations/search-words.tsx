/**
 * The words of a search, as the Host reads them, and where they are in a text
 * (the search of one conversation sends no positions). The same rules as
 * packages/host-go/internal/imv2/message_search_text.go: words between double
 * quotes are one text; case and the full-width forms of letters don't count.
 */
import type { ReactNode } from 'react';

/** A match in a text: UTF-16 offsets, `end` not included. */
export interface SearchRange { start: number; end: number }

const FULL_WIDTH = { first: 0xff01, last: 0xff5e, toPlain: 0xfee0 };

/** One character as it is compared: always one character again. */
function fold(character: string): string {
  const code = character.codePointAt(0)!;
  const plain = code >= FULL_WIDTH.first && code <= FULL_WIDTH.last ? String.fromCodePoint(code - FULL_WIDTH.toPlain) : character;
  const lower = plain.toUpperCase().toLowerCase();
  return [...lower].length === 1 ? lower : plain;
}
const foldText = (text: string) => Array.from(text, fold).join('');

/** Zero-width marks a pasted text can bring along; the Host leaves them out. */
const INVISIBLE = /[\u200b\u2060\ufeff\u202a-\u202e\u2066-\u2069]/g;

/** The closing quote: one that ends a word (5" screen has none). */
function closing(text: string): number {
  for (let at = text.indexOf('"', 1); at >= 0; at = text.indexOf('"', at + 1)) {
    if (at + 1 === text.length || text[at + 1] === ' ') return at;
  }
  return -1;
}

/** What a message must contain, all of it, in any order. */
export function searchTerms(query: string): string[] {
  const terms = new Set<string>();
  let text = foldText(query.replace(INVISIBLE, '')).replace(/\s+/g, ' ').trim();
  while (text) {
    const quote = text[0] === '"' ? closing(text) : -1;
    const space = text.indexOf(' ');
    const [end, term] = quote > 1 ? [quote + 1, text.slice(1, quote).trim()] : [space < 0 ? text.length : space, text.slice(0, space < 0 ? text.length : space)];
    if (term) terms.add(term);
    text = text.slice(end).trimStart();
  }
  return [...terms];
}

/** Where the terms are in `text`, in order and without overlaps. */
export function findTerms(text: string, terms: readonly string[]): SearchRange[] {
  if (terms.length === 0 || !text) return [];
  // A folded character can be shorter or longer than the one it stands for.
  let folded = '';
  const from: number[] = [];
  const to: number[] = [];
  let at = 0;
  for (const character of text) {
    const next = fold(character);
    for (let unit = 0; unit < next.length; unit += 1) { from.push(at); to.push(at + character.length); }
    folded += next;
    at += character.length;
  }
  const found: SearchRange[] = [];
  for (const term of terms) {
    for (let index = folded.indexOf(term); index >= 0; index = folded.indexOf(term, index + term.length)) {
      found.push({ start: from[index]!, end: to[index + term.length - 1]! });
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const ranges: SearchRange[] = [];
  for (const range of found) {
    const last = ranges.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else ranges.push(range);
  }
  return ranges;
}

/** `text` with `ranges` wrapped in a highlight mark. */
export function highlightRanges(text: string, ranges: readonly SearchRange[]): ReactNode[] {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const { start, end } of ranges) {
    if (start < at || end <= start || end > text.length) continue;
    if (start > at) parts.push(text.slice(at, start));
    parts.push(<mark key={start} className="cv-hit" data-testid="search-hit">{text.slice(start, end)}</mark>);
    at = end;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

/** What a message says without its Markdown marks: [the plan](https://…) is "the plan". */
const unmarked = (text: string) => text
  .replace(/!?\[([^\][]+)\]\(<?[^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*>?(?:\s+"[^"]*")?\)/g, '$1')
  .replace(/\*\*(?=\S)([^*]+?)\*\*|~~(?=\S)([^~]+?)~~|`+([^`]+?)`+/g, (_, bold?: string, struck?: string, code?: string) => bold ?? struck ?? code ?? '');

/** The words of a message for a result: plain, unless that would hide what was found (an address, a mark). */
export function plainWords(text: string, terms: readonly string[]): string {
  const plain = unmarked(text);
  const has = (where: string) => terms.filter(term => findTerms(where, [term]).length > 0).length;
  return plain !== text && has(plain) < has(text) ? text : plain;
}

/** `text` with every term wrapped in a highlight mark. */
export const highlight = (text: string, terms: readonly string[]): ReactNode[] => highlightRanges(text, findTerms(text, terms));
