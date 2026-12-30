/** A long paste, in every message box: a card instead of words. Over
 *  MAX_PASTED_TEXT_BYTES it is a text file, which the Host stores. */

const CHARS = 800;
const LINES = 8;

export interface LongPaste { text: string; lineCount: number; byteSize: number }

/** The paste when it is long: more than 800 characters or more than 8 lines. */
export function longPaste(text: string): LongPaste | null {
  const lineCount = text.split(/\r\n|\r|\n/).length;
  if (text.length <= CHARS && lineCount <= LINES) return null;
  return { text, lineCount, byteSize: new Blob([text]).size };
}

export const storedPasteFile = ({ text }: LongPaste): File => new File([text], `pasted-text-${Date.now()}.txt`, { type: 'text/plain' });
export const isStoredPasteName = (name: string): boolean => /^pasted-text-\d+\.txt$/.test(name);
