/** The text box of a session and of New Session: the one editor (`RichEditor`)
 *  with a document as its draft, words and chips in their order. */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import type { ComposerDocument, ComposerReferenceSegment } from '@gian/shared';
import { composerDocumentUserText } from '@gian/shared';
import type { ComposerFileOption } from './capabilities.js';
import { documentFormat } from './editor-formats.js';
import { RichEditor, type RichEditorHandle } from './RichEditor.js';
import { useFileSource, useSources, type ComposerFileReference } from './suggest-sources.js';
import type { SuggestSource } from './suggest.js';

export type { ComposerFileReference } from './suggest-sources.js';

export interface InlineComposerEditorHandle extends Omit<RichEditorHandle<ComposerDocument>, 'set'> {
  /** `place`: another session's draft, so undo doesn't lead back over the switch. */
  setDocument(document: ComposerDocument, options?: { place?: boolean }): void;
}

export interface InlineComposerEditorProps {
  initialDocument: ComposerDocument;
  /** The session whose draft it is: the caret is where it was when you come back. */
  place?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  placeholder: string;
  ariaLabel?: string;
  testId?: string;
  onChange: (document: ComposerDocument, userText: string) => void;
  onKeyDown?: (event: KeyboardEvent) => boolean;
  onPaste?: (event: ClipboardEvent) => boolean;
  onReferenceActivate?: (id: string, referenceType: ComposerReferenceSegment['referenceType'], anchorEl: HTMLElement) => void;
  /** The files `@` offers. Without it, and in a disabled box, `@` stays plain text. */
  onFileQuery?: ((query: string) => Promise<ComposerFileOption[]>) | undefined;
  /** The box has a file's chip: the draft adds the `file` context item under the same ID. */
  onFileReference?: ((file: ComposerFileReference) => void) | undefined;
  /** `/`: the agent's commands. */
  commands?: SuggestSource | null;
  /** The formatting row's test ID while the row shows. */
  formatRow?: string | null;
}

export const InlineComposerEditor = forwardRef<InlineComposerEditorHandle, InlineComposerEditorProps>(function InlineComposerEditor({
  initialDocument, place, disabled = false, autoFocus = false, placeholder, ariaLabel, testId, onChange, onKeyDown, onPaste, onReferenceActivate, onFileQuery, onFileReference,
  commands = null, formatRow = null,
}, ref) {
  const editor = useRef<RichEditorHandle<ComposerDocument>>(null);
  useImperativeHandle(ref, () => ({
    ...editor.current!,
    setDocument: (document, options) => editor.current!.set(document, options),
  }), []);
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const report = useCallback((document: ComposerDocument) => changeRef.current(document, composerDocumentUserText(document)), []);
  const suggest = useSources(commands, useFileSource(onFileQuery, onFileReference));
  useEffect(() => { if (autoFocus) editor.current?.focus(); }, [autoFocus]);
  return (
    <RichEditor handle={editor} place={place} format={documentFormat} initial={initialDocument} enterInCode="submit" disabled={disabled} placeholder={placeholder} ariaLabel={ariaLabel}
                testId={testId} onChange={report} onKeyDown={onKeyDown} onPaste={onPaste} onReferenceActivate={onReferenceActivate} suggest={suggest} formatRow={formatRow} />
  );
});
