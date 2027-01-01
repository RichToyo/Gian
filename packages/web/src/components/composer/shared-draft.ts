/**
 * One draft in all windows of Gian (v0.8.8), for a session's box and for New
 * Session. The stored draft is the one they share: what another window stores
 * shows here at once, and one that went out there is gone from here. Not in the
 * box somebody is writing in: its words stay, and what came meanwhile, a file
 * or other words, is added once they stop. (IM: conversations/scope-memory.ts.)
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { composerDocumentUserText, normalizeComposerDocument, type ComposerDocument } from '@gian/shared';
import { onStored, THIS_PAGE } from '../../other-pages.js';
import { composerReferenceIds } from './draft-document.js';
import { draftAuthor } from './draft-store.js';

/** What stands here, then from there the chips that are not here and, with `words`, the words, unless they are here. */
export function joinDocuments(here: ComposerDocument, there: ComposerDocument, words: boolean): ComposerDocument {
  const ids = composerReferenceIds(here);
  const theirs = composerDocumentUserText(there).trim();
  const all = words && theirs !== '' && !composerDocumentUserText(here).includes(theirs);
  const added = there.segments.flatMap(segment => (segment.type === 'reference'
    ? ids.has(segment.id) ? [] : all ? [segment] : [segment, { type: 'text' as const, text: ' ' }]
    : all ? [segment] : []));
  if (added.length === 0) return here;
  const between = all && here.segments.length > 0 ? [{ type: 'text' as const, text: '\n\n' }] : [];
  return normalizeComposerDocument({ version: 1, segments: [...here.segments, ...between, ...added] }) ?? here;
}

/** Both lists, each thing once. */
export function joinThings<Thing extends { id: string }>(here: readonly Thing[], there: readonly Thing[]): Thing[] {
  const ids = new Set(here.map(item => item.id));
  return [...here, ...there.filter(item => !ids.has(item.id))];
}

export interface DraftBox<Parts> {
  /** The draft in the box now. */
  latest(): Parts;
  /** The stored one. */
  read(): Parts;
  /** Puts a draft into the box: the stored one, or (`changed`) one that is to be stored. */
  show(parts: Parts, changed: boolean): void;
  /** What is here, and from there what is missing. */
  join(here: Parts, there: Parts, words: boolean): Parts;
}

export interface SharedDraft<Parts> {
  /** For the element around the box: whether somebody writes in it. The caret alone is not writing. */
  writing: { onKeyDownCapture(): void; onInputCapture(): void; onBlur(): void };
  /** The draft as it leaves the box for another one: with what came meanwhile. */
  outgoing(): Parts;
  /** Somebody writes in it now. */
  isWriting(): boolean;
}

export function useSharedDraft<Parts>(key: string | null, box: DraftBox<Parts>): SharedDraft<Parts> {
  const now = useRef(box);
  const writes = useRef(false);
  const missed = useRef<{ parts: Parts; words: boolean } | null>(null);
  const outgoing = useCallback((): Parts => {
    const { latest, join } = now.current, there = missed.current;
    writes.current = false;
    missed.current = null;
    return there ? join(latest(), there.parts, there.words) : latest();
  }, []);
  const stop = useCallback(() => {
    writes.current = false;
    if (missed.current) now.current.show(outgoing(), true);
  }, [outgoing]);
  useEffect(() => { now.current = box; });
  useEffect(() => {
    if (key === null) return;
    const deaf = onStored(key, () => {
      const parts = now.current.read();
      if (writes.current) missed.current = { parts, words: draftAuthor(key) !== THIS_PAGE };
      else now.current.show(parts, false);
    });
    window.addEventListener('pagehide', stop);
    return () => {
      deaf();
      window.removeEventListener('pagehide', stop);
      stop();
    };
  }, [key, stop]);
  const writing = useMemo(() => {
    const begin = () => { writes.current = true; };
    return { onKeyDownCapture: begin, onInputCapture: begin, onBlur: stop };
  }, [stop]);
  const isWriting = useCallback(() => writes.current, []);
  return { writing, outgoing, isWriting };
}
