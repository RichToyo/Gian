/** v0.8.4: the words of a search, read as the Host reads them (message_search_text.go), and where they are in a text. */
import { describe, expect, it } from 'vitest';
import { findTerms, highlight, highlightRanges, plainWords, searchTerms } from '../src/conversations/search-words.js';

/** Letters in their full-width form, as typed with an East Asian keyboard. */
const wide = (text: string) => [...text].map(letter => String.fromCodePoint(letter.codePointAt(0)! + 0xfee0)).join('');
const marked = (text: string, query: string) => findTerms(text, searchTerms(query)).map(({ start, end }) => text.slice(start, end));

describe('the words of a search', () => {
  it('are split at spaces, once each, without regard to case', () => {
    expect(searchTerms('  Run  runner RUN\n')).toEqual(['run', 'runner']);
    expect(searchTerms('   ')).toEqual([]);
  });

  it('stay together between double quotes; a quote that closes nothing is a character', () => {
    expect(searchTerms('"Release Notes" today')).toEqual(['release notes', 'today']);
    expect(searchTerms('5" screen')).toEqual(['5"', 'screen']);
    expect(searchTerms('"half open')).toEqual(['"half', 'open']);
    expect(searchTerms('"a"b c" d')).toEqual(['a"b c', 'd']);
    expect(searchTerms('"" x')).toEqual(['""', 'x']);
    expect(searchTerms('"  " x')).toEqual(['x']);
  });

  it('are the same in full-width letters, and without marks nobody sees', () => {
    expect(searchTerms(wide('Build'))).toEqual(['build']);
    expect(searchTerms('bu\u200bild')).toEqual(['build']);
  });
});

describe('where they are in a text', () => {
  it('every one, in order, joined where they touch', () => {
    expect(marked('The Runner runs (a+b)', 'run (a+b)')).toEqual(['Run', 'run', '(a+b)']);
    expect(marked('Runner', 'run runner')).toEqual(['Runner']);
    expect(marked('Release notes, notes on the release', '"release notes"')).toEqual(['Release notes']);
    expect(findTerms('nothing here', [])).toEqual([]);
  });

  it('in the text itself, whatever its letters are', () => {
    expect(marked(`see ${wide('BUILD')} now`, 'build')).toEqual([wide('BUILD')]);
    // A letter whose small form is longer, and one outside the basic plane, before the match.
    expect(marked('\u0130 \u{1F6A2} harbour', 'harbour')).toEqual(['harbour']);
    expect(marked('Stra\u00dfe 5', 'stra\u00dfe')).toEqual(['Stra\u00dfe']);
  });

  it('marks them, and leaves out a range that does not fit the text', () => {
    const marks = (parts: unknown[]) => parts.filter(part => typeof part !== 'string').map(part => (part as { props: { children: string } }).props.children);
    expect(marks(highlight('Build passed', ['build']))).toEqual(['Build']);
    const parts = highlightRanges('one two three', [{ start: 0, end: 3 }, { start: 2, end: 5 }, { start: 8, end: 13 }, { start: 13, end: 20 }]);
    expect(marks(parts)).toEqual(['one', 'three']);
    expect(parts.map(part => (typeof part === 'string' ? part : (part as { props: { children: string } }).props.children)).join('')).toBe('one two three');
  });
});

describe('a message in a result', () => {
  const said = (text: string, query: string) => plainWords(text, searchTerms(query));
  it('shows its words without Markdown marks', () => {
    expect(said('The [Release plan](https://docs.example.test/plan_(new)) is **done**, run `pnpm test` ~~today~~', 'plan')).toBe('The Release plan is done, run pnpm test today');
    expect(said('![crane](https://img.example.test/a.png "A crane") and [two][ref]', 'crane')).toBe('crane and [two][ref]');
    for (const text of ['2 ** 3 ** 4', 'a [note] (later)', 'snake_case and *one*', '']) expect(said(text, 'note')).toBe(text);
  });

  it('keeps them where they hold what was found', () => {
    const text = 'Read the [plan](https://docs.example.test/harbour)';
    expect(said(text, 'plan')).toBe('Read the plan');
    expect(said(text, 'harbour')).toBe(text);
    expect(said(text, 'plan harbour')).toBe(text);
    // Found in the name of a file, not in the message at all.
    expect(said(text, 'invoice')).toBe('Read the plan');
  });
});
