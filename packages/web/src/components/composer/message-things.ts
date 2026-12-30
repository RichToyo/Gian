/** What the boxes of a session and of a new session do alike with a long
 *  paste and with a session picked from "+". Conversations with bots show
 *  their pastes in another way (im-composer/). */
import type { RefObject } from 'react';
import { MAX_MESSAGE_CONTEXT_ITEMS, MAX_PASTED_TEXT_BYTES, type MessageContextItem } from '@gian/shared';
import { contextReferenceKind, contextReferenceLabel } from './draft-document.js';
import type { InlineComposerEditorHandle } from './InlineComposerEditor.js';
import { longPaste, storedPasteFile } from './long-paste.js';
import type { SessionReferenceChoice } from './session-reference-picker.js';

export interface MessageThings {
  editor: RefObject<InlineComposerEditorHandle | null>;
  /** The things whose chips are in the words. */
  shown: () => MessageContextItem[];
  add: (item: MessageContextItem) => void;
  /** Takes away the line that says what went wrong before. */
  clearError: () => void;
}

/** The thing, and its chip at the caret. */
function put({ editor, add }: MessageThings, item: MessageContextItem): void {
  const kind = contextReferenceKind(item);
  add(item);
  editor.current?.insertReference({ id: item.id, referenceType: 'context', label: contextReferenceLabel(item), ...(kind ? { kind } : {}) });
  requestAnimationFrame(() => editor.current?.focus());
}

/** The same session twice, or one more than fits, is nothing. */
export function addSessionReference(things: MessageThings, { sessionId, title, workspaceName }: SessionReferenceChoice): void {
  const shown = things.shown();
  if (shown.length >= MAX_MESSAGE_CONTEXT_ITEMS) return;
  if (shown.some(item => item.type === 'session' && item.sessionId === sessionId)) return;
  put(things, { type: 'session', id: crypto.randomUUID(), sessionId, title, ...(workspaceName ? { workspaceName } : {}) });
  things.clearError();
}

/** True: the paste is taken. False: it goes in as words. */
export function takeLongPaste(things: MessageThings, event: ClipboardEvent, { store }: {
  /** Uploads a paste that is too big for a card. Null: this agent takes no files, so the words go in. */
  store: ((file: File) => void) | null;
}): boolean {
  const paste = longPaste(event.clipboardData?.getData?.('text/plain') ?? '');
  if (!paste || things.shown().length >= MAX_MESSAGE_CONTEXT_ITEMS) return false;
  if (paste.byteSize > MAX_PASTED_TEXT_BYTES) {
    if (!store) return false;
    event.preventDefault();
    things.clearError();
    store(storedPasteFile(paste));
    return true;
  }
  event.preventDefault();
  put(things, { type: 'pastedText', id: crypto.randomUUID(), ...paste });
  things.clearError();
  return true;
}
