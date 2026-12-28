import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { composerDocumentUserText, type ComposerDocument, type FolderContextItem, type MessageContextItem } from '@gian/shared';
import { useLatestState } from '../../utils/use-latest-state.js';
import type { InlineComposerEditorHandle } from './InlineComposerEditor.js';
import { composerReferenceIds } from './draft-document.js';

/**
 * The draft document of a composer (the session composer, the New Session
 * view): the one place that holds it. The editor reports every edit to
 * `record`; anything else that changes the draft goes through `replace`, which
 * also shows it in the editor. The words are always derived from the document.
 *
 * Draw with `document` and `text`. Send, save and compare with `latest()`:
 * what is on screen is what goes out, also when React has not rendered the
 * last letter yet.
 */
export interface ComposerDraft {
  editorRef: RefObject<InlineComposerEditorHandle | null>;
  /** The document and its words as last rendered: for drawing. */
  document: ComposerDocument;
  text: string;
  /** The document in the editor now. */
  latest: () => ComposerDocument;
  /** The editor's own change, or another draft before the editor shows it. */
  record: (document: ComposerDocument) => void;
  /** Another document, in the draft and in the editor. */
  replace: (document: ComposerDocument) => void;
}

/** The files and context whose chip stands in the words. The others were taken out: undo may want them back, nothing else does. */
export function inWords<Item extends { id: string }>(document: ComposerDocument, items: readonly Item[]): Item[] {
  const ids = composerReferenceIds(document);
  return items.filter(item => ids.has(item.id));
}

/** The folders among them: each has a card under the words, as a file has. */
export const foldersInWords = (document: ComposerDocument, items: readonly MessageContextItem[]): FolderContextItem[] =>
  inWords(document, items).filter(item => item.type === 'folder');

export function useComposerDraft(initial: ComposerDocument): ComposerDraft {
  const editorRef = useRef<InlineComposerEditorHandle>(null);
  const [document, record, recorded] = useLatestState(initial);
  const latest = useCallback(() => {
    editorRef.current?.flush();
    return recorded();
  }, [recorded]);
  const replace = useCallback((next: ComposerDocument) => {
    record(next);
    editorRef.current?.setDocument(next);
  }, [record]);
  return { editorRef, document, text: composerDocumentUserText(document), latest, record, replace };
}

/**
 * Stores a draft after every render that changed one of its `parts` or `deps`.
 * An edit React never got to render is stored when the composer goes away (a
 * switch to another session, a closed tab), or when the returned function asks.
 */
export function useStoredDraft<Parts extends readonly unknown[]>(
  parts: Parts,
  latest: () => Parts,
  store: (parts: Parts) => void,
  deps: readonly unknown[],
): () => void {
  const stored = useRef(parts);
  const storeNewer = useRef(() => {});
  storeNewer.current = () => {
    const newest = latest();
    if (newest.every((part, index) => part === stored.current[index])) return;
    stored.current = newest;
    store(newest);
  };
  useEffect(() => {
    stored.current = parts;
    store(parts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...parts, ...deps]);
  useEffect(() => () => storeNewer.current(), []);
  return useCallback(() => storeNewer.current(), []);
}
