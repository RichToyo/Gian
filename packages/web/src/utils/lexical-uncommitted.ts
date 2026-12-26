import type { LexicalEditor } from 'lexical';

/**
 * Whether the editor holds an edit it has not committed: Lexical commits in a
 * microtask, so text put in by a script that presses Enter in the same step is
 * not reported yet. `serialize` reads the editor's content as text.
 */
export function hasUncommittedEdit(editor: LexicalEditor, serialize: () => string): boolean {
  return editor.read('latest', serialize) !== editor.read('pending', serialize);
}
