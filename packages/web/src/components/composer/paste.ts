/** What came with a paste, for every text box (v0.8.5). */

const has = (data: DataTransfer, type: string): boolean => Array.from(data.types ?? []).includes(type);

/** From a code editor: its HTML is only colours, its lines are in the text. */
export const isCodeEditorPaste = (data: DataTransfer): boolean => has(data, 'vscode-editor-data');

/** From a word processor or a sheet: these put a picture of the words beside
 *  them, and it is the words somebody wants. */
export function isOfficePaste(data: DataTransfer): boolean {
  if (!data.getData?.('text/plain')) return false;
  return /urn:schemas-microsoft-com:office|content="?(?:Word|Excel|PowerPoint)\.|docs-internal-guid-|<google-sheets/i.test(data.getData('text/html'));
}

/** The files of a paste; none when they are only a picture of its words. */
export function pastedFiles(data: DataTransfer | null | undefined): File[] {
  if (!data || isOfficePaste(data)) return [];
  return Array.from(data.items ?? []).filter(item => item.kind === 'file').map(item => item.getAsFile()).filter((file): file is File => file !== null);
}
